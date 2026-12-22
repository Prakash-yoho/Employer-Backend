import Employee from "../model/Employee.js";
import Leave from "../model/Leave.js";
import PayrollRelease from "../model/Payrollrelease.js";
import PayslipHistory from "../model/Paysliphistory.js";
import {
  computeSalaryViolations,
  computeViolationDeduction,
} from "./Violationgracepolicycontroller.js";
import {
  computeCycleWindow,
  getSalaryCycleStartDay,
} from "../utils/Salarycyclehelper.js";
import { getDisplayName } from "../utils/displayName.js";
import {
  calculateSalaryFromCTC,
  computeWorkedDaysAndPay,
} from "../utils/Salarycalc.js";
import { generatePayslip } from "../services/Payslipservice.js";
import { generateSalaryViolationReport } from "../services/Salaryviolationreportservice.js";
import Joi from "joi";
import dayjs from "dayjs";
import utc from "dayjs/plugin/utc.js";
dayjs.extend(utc);

const STANDARD_DAYS = 30; // fallback only

/** Days of the pay window, inclusive (cycle 21–20 → 30/31/28/29). */
function daysInWindow(startStr, endStr) {
  const d =
    dayjs
      .utc(endStr)
      .startOf("day")
      .diff(dayjs.utc(startStr).startOf("day"), "day") + 1;
  return d > 0
    ? d
    : dayjs.utc(`${String(startStr).slice(0, 7)}-01`).daysInMonth();
}
// ─── Helpers ──────────────────────────────────────────────────────────────────

async function getRelease(month) {
  let doc = await PayrollRelease.findOne({ month });
  if (!doc) doc = await PayrollRelease.create({ month });
  return doc;
}

// ── Audit helpers ─────────────────────────────────────────────────────────────

/** Full details of the HR/Admin performing the current request. */
function actorDetails(req) {
  const u = req.user || {};
  const name =
    [u.firstName, u.lastName].filter(Boolean).join(" ") || u.name || null;
  return {
    userId: u._id ? String(u._id) : u.userId ? String(u.userId) : null,
    employeeId: u.employeeId ?? null,
    name,
    email: u.email ?? null,
    role: u.role ?? null,
    phoneNumber: u.phoneNumber ?? null,
  };
}

/** Short human-readable label for legacy string fields (releasedBy etc.). */
function actorLabel(d) {
  return d?.name || d?.email || d?.employeeId || d?.userId || null;
}

/**
 * Append an entry to the month's payroll activity log.
 * `changes` = [{ field, from, to }] — exactly what was changed.
 */
function logActivity(
  release,
  action,
  by,
  {
    employeeId = null,
    employeeIds = undefined,
    changes = [],
    meta = null,
  } = {},
) {
  if (!Array.isArray(release.activityLog)) release.activityLog = [];
  release.activityLog.push({
    action,
    employeeId,
    employeeIds,
    changes,
    meta,
    by,
    at: new Date(),
  });
  release.markModified("activityLog");
}

/** Each violation day-record gets a stable id usable for skipping. */
function violationId(v) {
  // Synthetic records (not-marked) already have string ids; real ones use _id.
  return String(v._id);
}

/** Sum LOP days from APPROVED LOP leaves overlapping the cycle window. */
async function getLopDaysForWindow(employeeId, windowStart, windowEnd) {
  const leaves = await Leave.find({
    employeeId,
    leaveType: "LOP",
    status: "APPROVED",
    startDate: { $lte: dayjs.utc(windowEnd).endOf("day").toDate() },
    endDate: { $gte: dayjs.utc(windowStart).startOf("day").toDate() },
  })
    .select("startDate endDate totalDays lopDays")
    .lean();

  // Also count partial-LOP (split CL+LOP) via lopDays field on CASUAL leaves
  const splitLeaves = await Leave.find({
    employeeId,
    leaveType: "CASUAL",
    status: "APPROVED",
    lopDays: { $gt: 0 },
    startDate: { $lte: dayjs.utc(windowEnd).endOf("day").toDate() },
    endDate: { $gte: dayjs.utc(windowStart).startOf("day").toDate() },
  })
    .select("lopDays")
    .lean();

  const fullLop = leaves.reduce(
    (s, l) => s + (l.lopDays ?? l.totalDays ?? 0),
    0,
  );
  const splitLop = splitLeaves.reduce((s, l) => s + (l.lopDays ?? 0), 0);
  return fullLop + splitLop;
}

/**
 * Bulk version of getLopDaysForWindow — fetches LOP days for many employees
 * in two aggregations instead of 2 queries per employee.
 *
 * Mirrors the exact semantics of getLopDaysForWindow:
 *   - Full LOP leaves   → sum lopDays ?? totalDays ?? 0
 *   - Split CASUAL+LOP  → sum lopDays
 * Returns Map<employeeId, lopDays>.
 */
async function getLopDaysForWindowBulk(employeeIds, windowStart, windowEnd) {
  if (!employeeIds?.length) return new Map();

  const endBoundary = dayjs.utc(windowEnd).endOf("day").toDate();
  const startBoundary = dayjs.utc(windowStart).startOf("day").toDate();

  const baseMatch = {
    employeeId: { $in: employeeIds },
    status: "APPROVED",
    startDate: { $lte: endBoundary },
    endDate: { $gte: startBoundary },
  };

  const [fullLopRows, splitLopRows] = await Promise.all([
    // Full LOP leaves
    Leave.aggregate([
      { $match: { ...baseMatch, leaveType: "LOP" } },
      {
        $group: {
          _id: "$employeeId",
          days: {
            $sum: { $ifNull: ["$lopDays", { $ifNull: ["$totalDays", 0] }] },
          },
        },
      },
    ]),
    // Split CL + LOP (CASUAL with lopDays > 0)
    Leave.aggregate([
      { $match: { ...baseMatch, leaveType: "CASUAL", lopDays: { $gt: 0 } } },
      {
        $group: {
          _id: "$employeeId",
          days: { $sum: { $ifNull: ["$lopDays", 0] } },
        },
      },
    ]),
  ]);

  const map = new Map();
  for (const r of fullLopRows) map.set(r._id, (map.get(r._id) ?? 0) + r.days);
  for (const r of splitLopRows) map.set(r._id, (map.get(r._id) ?? 0) + r.days);
  return map;
}

/**
 * Filter for "employees who belong to the payroll of a cycle":
 * active employees whose date of joining is on/before the cycle END date.
 * e.g. Sep payroll (16 Aug – 15 Sep) → only DOJ <= 15 Sep.
 *      Oct payroll (16 Sep – 15 Oct) → only DOJ <= 15 Oct.
 * Employees with no DOJ on record are kept (legacy data).
 */
function joinedByCycleEndFilter(windowEndStr) {
  const cutoff = new Date(`${windowEndStr}T23:59:59.999Z`);
  return {
    isActive: true,
    $or: [
      { doj: { $lte: cutoff } },
      { doj: null },
      { doj: { $exists: false } },
    ],
  };
}

/** Resolve the cycle END date ("YYYY-MM-DD") for a payroll month ("YYYY-MM"). */
async function getCycleEndForMonth(month) {
  const startDay = await getSalaryCycleStartDay();
  const [y, m] = month.split("-").map(Number);
  const ref = new Date(y, m - 1, Math.max(1, startDay - 1));
  return computeCycleWindow(startDay, 0, ref).endDate;
}

/** Ids of active employees eligible for the given payroll month's cycle. */
async function getEligibleEmployeeIds(month) {
  const endDate = await getCycleEndForMonth(month);
  const emps = await Employee.find(joinedByCycleEndFilter(endDate))
    .select("employeeId")
    .lean();
  return emps.map((e) => e.employeeId);
}

/**
 * Build the full payroll dataset for a month (cycle window).
 * Returns { month, window, employees: [...] } where each employee has
 * salary breakdown, violation list, lop, worked days, net — with skips applied.
 */
async function buildPayroll(
  month,
  { employeeId, skipSnapshot = false, noCache = false } = {},
) {
  // Resolve cycle window from the violations engine (it knows the salary cycle).
  // We pass month=YYYY-MM so the window is that calendar month's cycle.
  const v = await computeSalaryViolations({ month, employeeId, noCache });

  const windowStart = v.windowInfo?.startDate ?? `${month}-01`;
  // const windowEnd = v.windowInfo?.endDate ?? dayjs.utc(`${month}-01`).endOf("month").format("YYYY-MM-DD");
  const windowEnd =
    v.windowInfo?.endDate ??
    dayjs.utc(`${month}-01`).endOf("month").format("YYYY-MM-DD");
  const STD_DAYS = daysInWindow(windowStart, windowEnd);

  // Read-only + without the (ever-growing) activity log; create the month doc only if missing
  const release =
    (await PayrollRelease.findOne({ month }).select("-activityLog").lean()) ??
    (await getRelease(month));
  const skipMap = {};
  for (const s of release.skipped ?? []) {
    skipMap[s.employeeId] = new Set(s.violationIds ?? []);
  }
  const skipAll = release.skipAllForEveryone;

  // Per-employee state: manual worked-days override + selective release
  const stateMap = {};
  for (const st of release.empState ?? []) {
    stateMap[st.employeeId] = st;
  }

  // Group violations by employee (computeSalaryViolations gives byEmployee)
  const byEmp = {};
  for (const e of v.byEmployee) byEmp[e.employeeId] = e;

  // Which employees to include
  let employees;
  if (employeeId) {
    const emp = await Employee.findOne({ employeeId })
      .select(
        "employeeId firstName lastName nameAsPerAadhaar fatherName designation department annualSalary officialEmail doj panNumber bankDetails salaryAccountDetails address",
      )
      .lean();
    employees = emp ? [emp] : [];
  } else {
    // Only employees who had joined by the cycle END date (e.g. DOJ <= 15 Sep for Sep payroll)
    employees = await Employee.find(joinedByCycleEndFilter(windowEnd))
      .select(
        "employeeId firstName lastName nameAsPerAadhaar fatherName designation department annualSalary officialEmail doj panNumber bankDetails salaryAccountDetails address",
      )
      .lean();
  }

  // ── Bulk LOP fetch — 2 aggregations instead of 2 queries per employee ──
  const lopDaysMap = await getLopDaysForWindowBulk(
    employees.map((e) => e.employeeId),
    windowStart,
    windowEnd,
  );

  const result = [];

  for (const emp of employees) {
    const ctcMonthly = (emp.annualSalary ?? 0) / 12;
    const breakdown = calculateSalaryFromCTC(ctcMonthly);

    const hasSalaryAcc = !!emp.salaryAccountDetails?.accountNumber;
    const salaryAcc = hasSalaryAcc
      ? emp.salaryAccountDetails
      : (emp.bankDetails ?? {});

    const empViol = byEmp[emp.employeeId];
    // const allDays = empViol?.days ?? [];
    // Copy each day so the warnings re-run below never changes the cached scan
    const allDays = (empViol?.days ?? []).map((d) => ({ ...d }));
    // Apply skips
    const empSkips = skipMap[emp.employeeId] ?? new Set();
    const activeDays = allDays.filter((d) => {
      if (skipAll) return false;
      return !empSkips.has(violationId(d));
    });

    // Recount from active (non-skipped) violations
    // let notMarkedDays = 0;
    // let otherViolationCount = 0;
    // for (const d of activeDays) {
    //   if (d.isNotMarked) {
    //     notMarkedDays += 1;
    //   } else {
    //     // Each non-not-marked violation TYPE on the day counts 0.5
    //     if (d.isLate) otherViolationCount += 1;
    //     if (d.isEarlyLogout) otherViolationCount += 1;
    //     if (d.hasBreakViolation)
    //       otherViolationCount += d.breakViolations.length;
    //     if (d.isMissedClockOut) otherViolationCount += 1;
    //   }
    // }
    // Re-run the warnings rule over ONLY the non-skipped violations, so a
    // skipped violation frees its warning slot (the next one becomes a warning).
    const gp = v.gracePolicy ?? {};
    const reSummary = computeViolationDeduction(activeDays, {
      maxWarnings: gp.maxWarningsPerCycle ?? 5,
      notMarkedDeductionDays: gp.notMarkedDeductionDays ?? 2,
      violationDayCost: gp.violationDayCost ?? 0.5,
    });
    // Skipped days cost nothing and use no warning slot
    for (const d of allDays) {
      if (skipAll || empSkips.has(violationId(d))) {
        d.violationEvents = (d.violationEvents ?? []).map((ev) => ({
          ...ev,
          isWarning: false,
        }));
        d.dayDeductionDays = 0;
        d.hasAnyWarning = false;
        d.isFullyWarning = false;
      }
    }

    // Salary days to cut = only the violations beyond the free-warning quota
    let autoDeductionDays = 0;
    for (const d of activeDays) autoDeductionDays += d.dayDeductionDays ?? 0;

    const lopDays = lopDaysMap.get(emp.employeeId) ?? 0;

    const empSt = stateMap[emp.employeeId] ?? {};
    const hasEmpState = Object.prototype.hasOwnProperty.call(
      stateMap,
      emp.employeeId,
    );
    const manualWorkedDays = empSt.manualWorkedDays;
    const manualViolations = empSt.manualViolations ?? [];

    // Manual violations add their dayCost on top of auto violation days.
    // Expressed as "otherViolationCount equivalents" so it flows through the
    // same 0.5-per-count math: a 1-day manual violation = 2 counts of 0.5.
    const manualViolationDayCost = manualViolations.reduce(
      (s, mv) => s + (Number(mv.dayCost) || 0),
      0,
    );

    let pay;
    if (manualWorkedDays != null) {
      // Manual override — use the entered number directly, ignore auto math.
      pay = computeWorkedDaysAndPay({
        breakdown,
        lopDays: 0,
        notMarkedDays: 0,
        otherViolationCount: 0,
        // standardDays: STANDARD_DAYS,
        standardDays: STD_DAYS,
        manualWorkedDays,
      });
    } else {
      pay = computeWorkedDaysAndPay({
        breakdown,
        lopDays,
        notMarkedDays: 0,
        otherViolationCount: 0,
        // Already-costed days from the warnings engine + HR manual violations
        extraViolationDayCost: autoDeductionDays + manualViolationDayCost,
        // standardDays: STANDARD_DAYS,
        standardDays: STD_DAYS,
        // notMarkedDayCost: v.gracePolicy?.notMarkedDeductionDays ?? 2,
        // perViolationDayCost: v.gracePolicy?.violationDayCost ?? 0.5,
      });
    }

    result.push({
      employeeId: emp.employeeId,
      name: getDisplayName(emp),
      designation: emp.designation ?? "",
      department: emp.department ?? "",
      email: emp.officialEmail ?? "",
      annualSalary: emp.annualSalary ?? 0,
      ctcMonthly: Math.round(ctcMonthly * 100) / 100,

      // Slip meta (exact template fields)
      joiningDate: emp.doj ? new Date(emp.doj).toISOString().split("T")[0] : "",
      // Salary is paid to the salary account when HR has filled it; otherwise the personal account.
      bankName: salaryAcc.bankName ?? "",
      accountNumber: salaryAcc.accountNumber ?? "",
      ifscCode: salaryAcc.ifscCode ?? "",
      branchName: salaryAcc.branchName ?? "",
      nameInBankAccount: salaryAcc.nameInBankAccount ?? "",
      // Raw accounts, for reports: the personal account and the HR-maintained salary account
      personalBankName: emp.bankDetails?.bankName ?? "",
      personalBranchName: emp.bankDetails?.branchName ?? "",
      personalNameInBankAccount: emp.bankDetails?.nameInBankAccount ?? "",
      personalAccountNumber: emp.bankDetails?.accountNumber ?? "",
      personalIfscCode: emp.bankDetails?.ifscCode ?? "",
      salaryBankName: emp.salaryAccountDetails?.bankName ?? "",
      salaryBranchName: emp.salaryAccountDetails?.branchName ?? "",
      salaryNameInBankAccount:
        emp.salaryAccountDetails?.nameInBankAccount ?? "",
      salaryAccountNumber: emp.salaryAccountDetails?.accountNumber ?? "",
      salaryIfscCode: emp.salaryAccountDetails?.ifscCode ?? "",
      uanNo: emp.bankDetails?.uanNumber ?? "",
      pan: emp.panNumber ?? "",
      location: emp.address?.city ?? "Chennai",

      breakdown, // full (un-prorated) component amounts
      pay, // prorated earnings, deductions, worked days, net

      // Violations (with skip status so the UI can show/toggle)
      violations: allDays.map((d) => ({
        id: violationId(d),
        date: d.date,
        isLate: d.isLate,
        lateByMinutes: d.lateByMinutes,
        isEarlyLogout: d.isEarlyLogout,
        earlyByMinutes: d.earlyByMinutes,
        hasBreakViolation: d.hasBreakViolation,
        breakViolations: d.breakViolations,
        isMissedClockOut: d.isMissedClockOut,
        isNotMarked: d.isNotMarked,
        // Salary days this entry would cost WITHOUT the free-warning quota
        dayCost: d.isNotMarked
          ? (v.gracePolicy?.notMarkedDeductionDays ?? 2)
          : ((d.isLate ? 1 : 0) +
              (d.isEarlyLogout ? 1 : 0) +
              (d.hasBreakViolation ? (d.breakViolations?.length ?? 0) : 0) +
              (d.isMissedClockOut ? 1 : 0)) *
            (v.gracePolicy?.violationDayCost ?? 0.5),
       skipped: skipAll ? true : empSkips.has(violationId(d)),
        // Warnings rule results (days actually cut / warning flags)
        violationEvents: d.violationEvents ?? [],
        dayDeductionDays: d.dayDeductionDays ?? 0,
        hasAnyWarning: d.hasAnyWarning ?? false,
        isFullyWarning: d.isFullyWarning ?? false,
      })),
      violationSummary: {
        warningCount: reSummary.warningCount,
        maxWarnings: reSummary.maxWarnings,
        deductibleCount: reSummary.deductibleCount,
        autoDeductionDays: +autoDeductionDays.toFixed(2),
      },
      activeViolationCount: activeDays.length,  
      totalViolationCount: allDays.length,
      hasViolations: allDays.length > 0 || manualViolations.length > 0,

      // Stage 1 (released): HR-verified, in reports. Per-employee authoritative.
      released: hasEmpState ? !!empSt.released : !!release.released,
      releasedAt: empSt.releasedAt ?? release.releasedAt ?? null,
      releasedBy: empSt.releasedBy ?? release.releasedBy ?? null,
      releasedByDetails:
        empSt.releasedByDetails ?? release.releasedByDetails ?? null,
      revertedAt: empSt.revertedAt ?? null,
      revertedBy: empSt.revertedBy ?? null,
      revertedByDetails: empSt.revertedByDetails ?? null,
      // Stage 2 (published): employee can see their slip.
      published: !!empSt.published,
      publishedAt: empSt.publishedAt ?? null,
      publishedBy: empSt.publishedBy ?? null,
      publishedByDetails: empSt.publishedByDetails ?? null,
      unpublishedAt: empSt.unpublishedAt ?? null,
      unpublishedBy: empSt.unpublishedBy ?? null,
      unpublishedByDetails: empSt.unpublishedByDetails ?? null,
      manualWorkedDays: manualWorkedDays ?? null,
      isManual: manualWorkedDays != null,

      // HR-added manual violations
      manualViolations: manualViolations.map((mv) => ({
        id: mv.id,
        message: mv.message,
        date: mv.date,
        dayCost: mv.dayCost,
      })),
      manualViolationDayCost,
    });
  }

  // ── Freeze: overlay frozen snapshots for released employees ──
  // A released slip must never change due to later policy/timing edits. For any
  // employee with a CURRENT history snapshot, serve the frozen pay/violation
  // data instead of the freshly computed values. Live flags (released/published)
  // still come from PayrollRelease so revert/publish work normally.
  // skipSnapshot=true returns purely LIVE data (used when creating a snapshot).
  if (!skipSnapshot) {
    // Only released employees can be frozen — don't pull snapshots for everyone
    const releasedIds = result
      .filter((r) => r.released)
      .map((r) => r.employeeId);
    const snapQuery = {
      month,
      isCurrent: true,
      employeeId: { $in: releasedIds },
    };
    const snapshots = releasedIds.length
      ? await PayslipHistory.find(snapQuery)
          .select("employeeId version snapshot")
          .lean()
      : [];
    const snapMap = {};
    for (const s of snapshots) snapMap[s.employeeId] = s;

    for (const r of result) {
      const snap = snapMap[r.employeeId];
      if (snap && r.released && snap.snapshot) {
        const f = snap.snapshot;
        r.breakdown = f.breakdown ?? r.breakdown;
        r.pay = f.pay ?? r.pay;
        r.violations = f.violations ?? r.violations;
        r.activeViolationCount =
          f.activeViolationCount ?? r.activeViolationCount;
        r.totalViolationCount = f.totalViolationCount ?? r.totalViolationCount;
        r.manualViolations = f.manualViolations ?? r.manualViolations;
        r.manualViolationDayCost =
          f.manualViolationDayCost ?? r.manualViolationDayCost;
        r.ctcMonthly = f.ctcMonthly ?? r.ctcMonthly;
        r.frozen = true;
        r.version = snap.version;
      }
    }
  }

  return {
    month,
    window: {
      startDate: windowStart,
      endDate: windowEnd,
      label: v.windowInfo?.label ?? month,
    },
    released: release.released,
    releasedAt: release.releasedAt,
    skipAllForEveryone: skipAll,
    officeTiming: v.officeTiming,
    gracePolicy: v.gracePolicy,
    employees: result,
  };
}

// ─── GET /api/payroll?month=YYYY-MM ───────────────────────────────────────────
// HR/Admin — full payroll preview for all employees (live computed).
export const getPayroll = async (req, res) => {
  try {
    const month = req.query.month || dayjs.utc().format("YYYY-MM");
    const data = await buildPayroll(month, {
      noCache: req.query.refresh === "1" || req.query.refresh === "true",
    });
    return res.status(200).json({ success: true, ...data });
  } catch (err) {
    console.error("getPayroll Error:", err);
    return res.status(500).json({ success: false, message: err.message });
  }
};

// ─── PUT /api/payroll/skip ────────────────────────────────────────────────────
// Body: { month, employeeId, violationIds: [] }  → set skipped list for one emp
/** Throws-style guard: returns true if employee's slip is released (locked). */
async function isEmployeeReleased(month, employeeId) {
  const release = await PayrollRelease.findOne({ month }).lean();
  if (!release) return false;
  const st = (release.empState ?? []).find((s) => s.employeeId === employeeId);
  if (st) return !!st.released;
  return !!release.released;
}

export const updateSkippedViolations = async (req, res) => {
  try {
    const { month, employeeId, violationIds = [] } = req.body;
    if (!month || !employeeId)
      return res
        .status(400)
        .json({ success: false, message: "month and employeeId required" });

    if (await isEmployeeReleased(month, employeeId))
      return res.status(409).json({
        success: false,
        message: "Slip is released. Revert it first to make changes.",
      });

    const by = actorDetails(req);
    const release = await getRelease(month);
    const idx = release.skipped.findIndex((s) => s.employeeId === employeeId);
    const previousIds =
      idx >= 0 ? [...(release.skipped[idx].violationIds ?? [])] : [];
    if (idx >= 0) release.skipped[idx].violationIds = violationIds;
    else release.skipped.push({ employeeId, violationIds });

    release.updatedBy = actorLabel(by);
    logActivity(release, "VIOLATIONS_SKIP_UPDATED", by, {
      employeeId,
      changes: [
        { field: "skippedViolationIds", from: previousIds, to: violationIds },
      ],
    });
    release.markModified("skipped");
    await release.save();

    return res.status(200).json({ success: true });
  } catch (err) {
    console.error("updateSkippedViolations Error:", err);
    return res.status(500).json({ success: false, message: err.message });
  }
};

// ─── PUT /api/payroll/skip-all ────────────────────────────────────────────────
// Body: { month, skipAll: true|false }  → skip every violation for everyone
export const skipAllViolations = async (req, res) => {
  try {
    const { month, skipAll = true } = req.body;
    if (!month)
      return res
        .status(400)
        .json({ success: false, message: "month required" });

    const by = actorDetails(req);
    const release = await getRelease(month);
    const previousSkipAll = !!release.skipAllForEveryone;
    release.skipAllForEveryone = !!skipAll;
    release.updatedBy = actorLabel(by);
    logActivity(release, "SKIP_ALL_VIOLATIONS_SET", by, {
      changes: [
        { field: "skipAllForEveryone", from: previousSkipAll, to: !!skipAll },
      ],
    });
    await release.save();

    return res
      .status(200)
      .json({ success: true, skipAllForEveryone: release.skipAllForEveryone });
  } catch (err) {
    console.error("skipAllViolations Error:", err);
    return res.status(500).json({ success: false, message: err.message });
  }
};

// ─── POST /api/payroll/release ────────────────────────────────────────────────
// Body: { month, employeeIds?: string[] }
//   - employeeIds omitted/empty → release ALL employees (global flag too)
//   - employeeIds present       → release only those employees (selective)
// Freeze one employee's current live slip into a new PayslipHistory version.
// Marks any previous current version as not-current. Returns the new version #.
async function snapshotEmployee(month, employeeId, by, byDetails = null) {
  // Compute LIVE (bypass any existing snapshot overlay)
  const live = await buildPayroll(month, { employeeId, skipSnapshot: true });
  const emp = live.employees[0];
  if (!emp) return null;

  // Build frozen violation report data (same shape generateSalaryViolationReport wants)
  let violationSnapshot = null;
  try {
    const vr = await computeSalaryViolations({ month, employeeId });
    const ve = vr.byEmployee.find((x) => x.employeeId === employeeId) ?? null;
    violationSnapshot = {
      employee: ve,
      manualViolations: emp.manualViolations ?? [],
      cycle: {
        label: vr.windowInfo?.label ?? month,
        startDate: vr.windowInfo?.startDate,
        endDate: vr.windowInfo?.endDate,
        startDay: vr.startDay,
      },
      officeTiming: vr.officeTiming,
      gracePolicy: vr.gracePolicy,
    };
  } catch (e) {
    violationSnapshot = { manualViolations: emp.manualViolations ?? [] };
  }

  // Determine next version
  const last = await PayslipHistory.findOne({ month, employeeId })
    .sort({ version: -1 })
    .lean();
  const nextVersion = (last?.version ?? 0) + 1;

  // Retire previous current snapshot(s)
  await PayslipHistory.updateMany(
    { month, employeeId, isCurrent: true },
    { $set: { isCurrent: false } },
  );

  await PayslipHistory.create({
    month,
    employeeId,
    version: nextVersion,
    releasedAt: new Date(),
    releasedBy: by,
    releasedByDetails: byDetails,
    isCurrent: true,
    snapshot: emp,
    violationSnapshot,
    cycleLabel: live.window?.label ?? month,
  });
  return nextVersion;
}

export const releasePayroll = async (req, res) => {
  try {
    const { month, employeeIds } = req.body;
    if (!month)
      return res
        .status(400)
        .json({ success: false, message: "month required" });

    const release = await getRelease(month);
    const now = new Date();
    const byDetails = actorDetails(req);
    const by = actorLabel(byDetails);

    const upsertEmpState = (empId, patch) => {
      const idx = release.empState.findIndex((s) => s.employeeId === empId);
      if (idx >= 0) Object.assign(release.empState[idx], patch);
      else release.empState.push({ employeeId: empId, ...patch });
    };

    // Resolve the target employee list
    let targetIds;
    if (Array.isArray(employeeIds) && employeeIds.length > 0) {
      targetIds = employeeIds;
    } else {
      targetIds = await getEligibleEmployeeIds(month);
      release.released = true;
      release.releasedAt = now;
      release.releasedBy = by;
      release.releasedByDetails = byDetails;
    }

    // Snapshot each target FIRST (freeze current live numbers), then mark released
    const releasedVersions = {};
    for (const empId of targetIds) {
      const version = await snapshotEmployee(month, empId, by, byDetails);
      if (version !== null) releasedVersions[empId] = version;
      upsertEmpState(empId, {
        released: true,
        releasedAt: now,
        releasedBy: by,
        releasedByDetails: byDetails,
        // A fresh release supersedes any earlier revert marker on this entry
        revertedAt: null,
        revertedBy: null,
        revertedByDetails: null,
      });
    }

    release.updatedBy = by;
    logActivity(release, "RELEASED", byDetails, {
      employeeIds: targetIds,
      meta: {
        scope:
          Array.isArray(employeeIds) && employeeIds.length > 0
            ? "SELECTED"
            : "ALL",
        versions: releasedVersions,
      },
    });
    release.markModified("empState");
    await release.save();

    return res.status(200).json({
      success: true,
      month,
      releasedCount: targetIds.length,
      releasedAt: now,
    });
  } catch (err) {
    console.error("releasePayroll Error:", err);
    return res.status(500).json({ success: false, message: err.message });
  }
};

// ─── POST /api/payroll/publish ────────────────────────────────────────────────
// Stage 2 — make slips visible to employees. Body: { month, employeeIds? }
//   - Only employees who are RELEASED (stage 1) can be published.
//   - employeeIds omitted/empty → publish ALL released employees.
export const publishPayroll = async (req, res) => {
  try {
    const { month, employeeIds } = req.body;
    if (!month)
      return res
        .status(400)
        .json({ success: false, message: "month required" });

    const release = await getRelease(month);
    const now = new Date();
    const byDetails = actorDetails(req);
    const by = actorLabel(byDetails);

    // Determine which empState entries are eligible (released = true)
    const releasedEntries = release.empState.filter((s) => s.released);
    if (releasedEntries.length === 0)
      return res.status(400).json({
        success: false,
        message: "No released slips to publish. Release (verify) first.",
      });

    let targets;
    if (Array.isArray(employeeIds) && employeeIds.length > 0) {
      const set = new Set(employeeIds);
      targets = releasedEntries.filter((s) => set.has(s.employeeId));
      // Block any requested id that isn't released yet
      const notReleased = employeeIds.filter(
        (id) => !releasedEntries.some((s) => s.employeeId === id),
      );
      if (notReleased.length > 0)
        return res.status(400).json({
          success: false,
          message: `Release first for: ${notReleased.join(", ")}`,
        });
    } else {
      targets = releasedEntries;
    }

    targets.forEach((s) => {
      s.published = true;
      s.publishedAt = now;
      s.publishedBy = by;
      s.publishedByDetails = byDetails;
      // A fresh publish supersedes any earlier unpublish marker
      s.unpublishedAt = null;
      s.unpublishedBy = null;
      s.unpublishedByDetails = null;
    });
    release.updatedBy = by;
    logActivity(release, "PUBLISHED", byDetails, {
      employeeIds: targets.map((s) => s.employeeId),
      meta: {
        scope:
          Array.isArray(employeeIds) && employeeIds.length > 0
            ? "SELECTED"
            : "ALL_RELEASED",
      },
    });
    release.markModified("empState");
    await release.save();

    return res.status(200).json({
      success: true,
      month,
      publishedCount: targets.length,
      publishedAt: now,
    });
  } catch (err) {
    console.error("publishPayroll Error:", err);
    return res.status(500).json({ success: false, message: err.message });
  }
};

// ─── POST /api/payroll/unpublish ──────────────────────────────────────────────
// Revoke employee visibility (keeps stage-1 released). Body: { month, employeeIds? }
export const unpublishPayroll = async (req, res) => {
  try {
    const { month, employeeIds } = req.body;
    if (!month)
      return res
        .status(400)
        .json({ success: false, message: "month required" });
    const release = await getRelease(month);
    const now = new Date();
    const byDetails = actorDetails(req);
    const by = actorLabel(byDetails);

    const unpublishedIds = [];
    const unpublish = (s) => {
      if (s.published) {
        unpublishedIds.push(s.employeeId);
        s.unpublishedAt = now;
        s.unpublishedBy = by;
        s.unpublishedByDetails = byDetails;
      }
      s.published = false;
      s.publishedAt = null;
    };

    if (Array.isArray(employeeIds) && employeeIds.length > 0) {
      const set = new Set(employeeIds);
      release.empState.forEach((s) => {
        if (set.has(s.employeeId)) unpublish(s);
      });
    } else {
      release.empState.forEach((s) => unpublish(s));
    }
    release.updatedBy = by;
    logActivity(release, "UNPUBLISHED", byDetails, {
      employeeIds: unpublishedIds,
      meta: {
        scope:
          Array.isArray(employeeIds) && employeeIds.length > 0
            ? "SELECTED"
            : "ALL",
      },
    });
    release.markModified("empState");
    await release.save();
    return res.status(200).json({ success: true, month });
  } catch (err) {
    console.error("unpublishPayroll Error:", err);
    return res.status(500).json({ success: false, message: err.message });
  }
};

// ─── PUT /api/payroll/manual-days ─────────────────────────────────────────────
// Body: { month, employeeId, workedDays: number|null }
//   workedDays = null  → clear override (back to auto math)
export const setManualWorkedDays = async (req, res) => {
  try {
    const { month, employeeId, workedDays } = req.body;
    if (!month || !employeeId)
      return res
        .status(400)
        .json({ success: false, message: "month and employeeId required" });

    if (await isEmployeeReleased(month, employeeId))
      return res.status(409).json({
        success: false,
        message: "Slip is released. Revert it first to make changes.",
      });

    // Coerce: null/""/undefined → clear override; otherwise a finite number.
    let value = null;
    if (workedDays !== null && workedDays !== "" && workedDays !== undefined) {
      value = Number(workedDays);
      if (!Number.isFinite(value) || value < 0)
        return res.status(400).json({
          success: false,
          message: "workedDays must be a non-negative number",
        });
      // Clamp to the standard cycle length
      if (value > 30) value = 30;
    }

    const by = actorDetails(req);
    const release = await getRelease(month);
    const idx = release.empState.findIndex((s) => s.employeeId === employeeId);
    const previousValue =
      idx >= 0 ? (release.empState[idx].manualWorkedDays ?? null) : null;
    if (idx >= 0) {
      release.empState[idx].manualWorkedDays = value;
    } else {
      release.empState.push({ employeeId, manualWorkedDays: value });
    }
    release.updatedBy = actorLabel(by);
    logActivity(
      release,
      value === null ? "MANUAL_WORKED_DAYS_CLEARED" : "MANUAL_WORKED_DAYS_SET",
      by,
      {
        employeeId,
        changes: [
          { field: "manualWorkedDays", from: previousValue, to: value },
        ],
      },
    );
    // Force Mongoose to persist the nested-array change.
    release.markModified("empState");
    await release.save();

    return res
      .status(200)
      .json({ success: true, employeeId, manualWorkedDays: value });
  } catch (err) {
    console.error("setManualWorkedDays Error:", err);
    return res.status(500).json({ success: false, message: err.message });
  }
};

// ─── POST /api/payroll/manual-violation ───────────────────────────────────────
// Body: { month, employeeId, message, date, dayCost }
export const addManualViolation = async (req, res) => {
  try {
    const { month, employeeId, message, date, dayCost } = req.body;
    if (!month || !employeeId || !message || !date)
      return res.status(400).json({
        success: false,
        message: "month, employeeId, message and date are required",
      });

    const cost = Number(dayCost);
    if (!Number.isFinite(cost) || cost <= 0)
      return res
        .status(400)
        .json({ success: false, message: "dayCost must be a positive number" });

    if (await isEmployeeReleased(month, employeeId))
      return res.status(409).json({
        success: false,
        message: "Slip is released. Revert it first to make changes.",
      });

    const release = await getRelease(month);
    let idx = release.empState.findIndex((s) => s.employeeId === employeeId);
    if (idx < 0) {
      release.empState.push({ employeeId, manualViolations: [] });
      idx = release.empState.length - 1;
    }
    if (!release.empState[idx].manualViolations)
      release.empState[idx].manualViolations = [];

    const entry = {
      id: `mv-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      message: String(message).trim(),
      date: String(date),
      dayCost: cost,
    };
    release.empState[idx].manualViolations.push(entry);
    const by = actorDetails(req);
    release.updatedBy = actorLabel(by);
    logActivity(release, "MANUAL_VIOLATION_ADDED", by, {
      employeeId,
      changes: [{ field: "manualViolations", from: null, to: entry }],
    });
    release.markModified("empState");
    await release.save();

    return res.status(200).json({ success: true, violation: entry });
  } catch (err) {
    console.error("addManualViolation Error:", err);
    return res.status(500).json({ success: false, message: err.message });
  }
};

// ─── POST /api/payroll/manual-bulk ────────────────────────────────────────────
// Save manual worked-days overrides and/or manual violations for MANY
// employees in one request (one DB write).
// Body: { month, entries: [{ employeeId,
//                            workedDays?: number|null,   // key present → set/clear override
//                            violation?: { message, date, dayCost } }] }
// Each entry is validated independently; invalid / released ones are reported
// in `failed` and the rest are still saved.
export const bulkUpdateManualEntries = async (req, res) => {
  try {
    const { month, entries } = req.body;
    if (!month || !Array.isArray(entries) || entries.length === 0)
      return res.status(400).json({
        success: false,
        message: "month and a non-empty entries array are required",
      });

    const by = actorDetails(req);
    const release = await getRelease(month);
    const saved = [];
    const failed = [];

    for (const entry of entries) {
      const employeeId = entry?.employeeId;
      if (!employeeId) {
        failed.push({ employeeId: null, message: "employeeId missing" });
        continue;
      }

      const st0 = release.empState.find((x) => x.employeeId === employeeId);
      const isReleased = st0 ? !!st0.released : !!release.released;
      if (isReleased) {
        failed.push({
          employeeId,
          message: "Slip is released. Revert it first to make changes.",
        });
        continue;
      }

      const hasDays = Object.prototype.hasOwnProperty.call(entry, "workedDays");
      const v = entry.violation;
      if (!hasDays && !v) {
        failed.push({ employeeId, message: "Nothing to save" });
        continue;
      }

      // ── validate everything before touching state ──
      let daysValue = null;
      if (
        hasDays &&
        entry.workedDays !== null &&
        entry.workedDays !== "" &&
        entry.workedDays !== undefined
      ) {
        daysValue = Number(entry.workedDays);
        if (!Number.isFinite(daysValue) || daysValue < 0) {
          failed.push({
            employeeId,
            message: "workedDays must be a non-negative number",
          });
          continue;
        }
        if (daysValue > 30) daysValue = 30;
      }
      let mv = null;
      if (v) {
        const cost = Number(v.dayCost);
        if (!v.message || !String(v.message).trim() || !v.date) {
          failed.push({
            employeeId,
            message: "violation needs message and date",
          });
          continue;
        }
        if (!Number.isFinite(cost) || cost <= 0) {
          failed.push({
            employeeId,
            message: "dayCost must be a positive number",
          });
          continue;
        }
        mv = {
          id: `mv-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
          message: String(v.message).trim(),
          date: String(v.date),
          dayCost: cost,
        };
      }

      let idx = release.empState.findIndex((x) => x.employeeId === employeeId);
      if (idx < 0) {
        release.empState.push({ employeeId, manualViolations: [] });
        idx = release.empState.length - 1;
      }
      const st = release.empState[idx];

      if (hasDays) {
        const previousValue = st.manualWorkedDays ?? null;
        st.manualWorkedDays = daysValue;
        logActivity(
          release,
          daysValue === null
            ? "MANUAL_WORKED_DAYS_CLEARED"
            : "MANUAL_WORKED_DAYS_SET",
          by,
          {
            employeeId,
            changes: [
              { field: "manualWorkedDays", from: previousValue, to: daysValue },
            ],
            meta: { bulk: true },
          },
        );
      }
      if (mv) {
        if (!st.manualViolations) st.manualViolations = [];
        st.manualViolations.push(mv);
        logActivity(release, "MANUAL_VIOLATION_ADDED", by, {
          employeeId,
          changes: [{ field: "manualViolations", from: null, to: mv }],
          meta: { bulk: true },
        });
      }
      saved.push(employeeId);
    }

    if (saved.length) {
      release.updatedBy = actorLabel(by);
      release.markModified("empState");
      await release.save();
    }

    return res.status(200).json({
      success: failed.length === 0,
      savedCount: saved.length,
      saved,
      failed,
    });
  } catch (err) {
    console.error("bulkUpdateManualEntries Error:", err);
    return res.status(500).json({ success: false, message: err.message });
  }
};

// ─── DELETE /api/payroll/manual-violation?month=&employeeId=&violationId= ──────
// Reads from query params (DELETE bodies are unreliable across HTTP clients).
export const removeManualViolation = async (req, res) => {
  try {
    const month = req.query.month || req.body?.month;
    const employeeId = req.query.employeeId || req.body?.employeeId;
    const violationId = req.query.violationId || req.body?.violationId;
    if (!month || !employeeId || !violationId)
      return res.status(400).json({
        success: false,
        message: "month, employeeId and violationId required",
      });

    if (await isEmployeeReleased(month, employeeId))
      return res.status(409).json({
        success: false,
        message: "Slip is released. Revert it first to make changes.",
      });

    const release = await getRelease(month);
    const idx = release.empState.findIndex((s) => s.employeeId === employeeId);
    if (idx >= 0 && release.empState[idx].manualViolations) {
      const removed =
        release.empState[idx].manualViolations.find(
          (mv) => mv.id === violationId,
        ) ?? null;
      release.empState[idx].manualViolations = release.empState[
        idx
      ].manualViolations.filter((mv) => mv.id !== violationId);
      if (removed) {
        const by = actorDetails(req);
        release.updatedBy = actorLabel(by);
        logActivity(release, "MANUAL_VIOLATION_REMOVED", by, {
          employeeId,
          changes: [{ field: "manualViolations", from: removed, to: null }],
        });
      }
      release.markModified("empState");
      await release.save();
    }
    return res.status(200).json({ success: true });
  } catch (err) {
    console.error("removeManualViolation Error:", err);
    return res.status(500).json({ success: false, message: err.message });
  }
};

// ─── POST /api/payroll/unrelease ──────────────────────────────────────────────
export const unreleasePayroll = async (req, res) => {
  try {
    const { month, employeeIds } = req.body;
    if (!month)
      return res
        .status(400)
        .json({ success: false, message: "month required" });
    const release = await getRelease(month);
    const now = new Date();
    const byDetails = actorDetails(req);
    const by = actorLabel(byDetails);

    if (Array.isArray(employeeIds) && employeeIds.length > 0) {
      // If a global release was in effect, materialize it into per-employee
      // entries for ALL active employees first, so clearing a few doesn't leave
      // the global flag contradicting per-employee state.
      if (release.released) {
        const eligibleIds = await getEligibleEmployeeIds(month);
        for (const eid of eligibleIds) {
          const i = release.empState.findIndex((s) => s.employeeId === eid);
          if (i < 0)
            release.empState.push({
              employeeId: eid,
              released: true,
              releasedAt: release.releasedAt,
            });
          else if (release.empState[i].released !== false)
            release.empState[i].released = true;
        }
        release.released = false; // global flag retired; per-employee is now source of truth
      }
      for (const empId of employeeIds) {
        const idx = release.empState.findIndex((s) => s.employeeId === empId);
        if (idx >= 0) {
          release.empState[idx].released = false;
          release.empState[idx].releasedAt = null;
          release.empState[idx].revertedAt = now;
          release.empState[idx].revertedBy = by;
          release.empState[idx].revertedByDetails = byDetails;
          // Reverting stage 1 must also revoke stage 2 (can't be visible if not released)
          release.empState[idx].published = false;
          release.empState[idx].publishedAt = null;
        } else {
          release.empState.push({
            employeeId: empId,
            released: false,
            revertedAt: now,
            revertedBy: by,
            revertedByDetails: byDetails,
          });
        }
      }
      release.markModified("empState");
      // Mark each reverted employee's current snapshot as reverted (keep history)
      await PayslipHistory.updateMany(
        { month, employeeId: { $in: employeeIds }, isCurrent: true },
        {
          $set: {
            isCurrent: false,
            revertedAt: now,
            revertedBy: by,
            revertedByDetails: byDetails,
          },
        },
      );
      release.updatedBy = by;
      logActivity(release, "REVERTED", byDetails, {
        employeeIds,
        meta: { scope: "SELECTED" },
      });
    } else {
      release.released = false;
      const revertedIds = [];
      release.empState.forEach((s) => {
        if (s.released) {
          revertedIds.push(s.employeeId);
          s.revertedAt = now;
          s.revertedBy = by;
          s.revertedByDetails = byDetails;
        }
        s.released = false;
        s.releasedAt = null;
        s.published = false;
        s.publishedAt = null;
      });
      release.markModified("empState");
      // Revert ALL current snapshots for the month (keep history)
      await PayslipHistory.updateMany(
        { month, isCurrent: true },
        {
          $set: {
            isCurrent: false,
            revertedAt: now,
            revertedBy: by,
            revertedByDetails: byDetails,
          },
        },
      );
      release.updatedBy = by;
      logActivity(release, "REVERTED", byDetails, {
        employeeIds: revertedIds,
        meta: { scope: "ALL" },
      });
    }
    await release.save();
    return res.status(200).json({ success: true, month });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
};

// ─── GET /api/payroll/slip/:employeeId?month=YYYY-MM ──────────────────────────
// Streams the payslip PDF (download/view). HR always; employee only if released
// and only their own slip.
export const downloadPayslip = async (req, res) => {
  try {
    const { employeeId } = req.params;
    const month = req.query.month || dayjs.utc().format("YYYY-MM");

    const isHR = ["EMPLOYER_HR", "EMPLOYER_ADMIN"].includes(req.user?.role);
    const isOwner = req.user?.employeeId === employeeId;

    if (!isHR && !isOwner)
      return res.status(403).json({ success: false, message: "Access denied" });

    const data = await buildPayroll(month, { employeeId });
    const emp = data.employees[0];
    if (!emp)
      return res
        .status(404)
        .json({ success: false, message: "Employee not found" });

    // Employees can only download AFTER their slip is PUBLISHED (stage 2).
    // HR can download anytime. (Released alone = HR-verified, not yet visible.)
    if (!isHR && !emp.published)
      return res
        .status(403)
        .json({ success: false, message: "Payslip not available yet" });

    const pdfBuffer = await generatePayslip({
      employee: emp,
      month,
      window: data.window,
    });

    const safeName = emp.name.replace(/\s+/g, "_");
    const fileName = `${safeName}_${employeeId}_${month}_payslip.pdf`;

    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `attachment; filename="${fileName}"`);
    res.setHeader("Content-Length", pdfBuffer.length);
    return res.send(pdfBuffer);
  } catch (err) {
    console.error("downloadPayslip Error:", err);
    return res.status(500).json({ success: false, message: err.message });
  }
};

// ─── GET /api/payroll/my-slip?month=YYYY-MM ───────────────────────────────────
// Employee — view their own released slip data (not PDF)
export const getMySlip = async (req, res) => {
  try {
    const month = req.query.month || dayjs.utc().format("YYYY-MM");
    const employeeId = req.user?.employeeId;
    if (!employeeId)
      return res
        .status(400)
        .json({ success: false, message: "No employee context" });

    const data = await buildPayroll(month, { employeeId });
    const slip = data.employees[0] ?? null;
    if (!slip || !slip.published)
      return res
        .status(403)
        .json({ success: false, message: "Payslip not available yet" });

    return res.status(200).json({
      success: true,
      month,
      window: data.window,
      released: slip.published,
      slip,
    });
  } catch (err) {
    console.error("getMySlip Error:", err);
    return res.status(500).json({ success: false, message: err.message });
  }
};

// ─── GET /api/payroll/my-slips ────────────────────────────────────────────────
// Employee — list months where THIS employee's slip has been released
export const getMyReleasedMonths = async (req, res) => {
  try {
    const employeeId = req.user?.employeeId;
    if (!employeeId)
      return res
        .status(400)
        .json({ success: false, message: "No employee context" });

    // A month is available to this employee only if their slip is PUBLISHED
    // (stage 2). Released-but-not-published slips stay hidden from employees.
    const releases = await PayrollRelease.find({
      empState: { $elemMatch: { employeeId, published: true } },
    })
      .select("month releasedAt empState")
      .sort({ month: -1 })
      .lean();

    const months = releases
      .filter((r) => {
        const st = (r.empState ?? []).find((s) => s.employeeId === employeeId);
        return !!st?.published;
      })
      .map((r) => {
        const st = (r.empState ?? []).find((s) => s.employeeId === employeeId);
        return {
          month: r.month,
          releasedAt: st?.publishedAt ?? st?.releasedAt ?? r.releasedAt,
        };
      });

    return res.status(200).json({ success: true, months });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
};

// ─── GET /api/payroll/violation-report/:employeeId?month=YYYY-MM ──────────────
// Employee can download their own violation report for a released month;
// HR can download anyone's.
export const downloadMonthViolationReport = async (req, res) => {
  try {
    const { employeeId } = req.params;
    const month = req.query.month || dayjs.utc().format("YYYY-MM");

    const isHR = ["EMPLOYER_HR", "EMPLOYER_ADMIN"].includes(req.user?.role);
    const isOwner = req.user?.employeeId === employeeId;
    if (!isHR && !isOwner)
      return res.status(403).json({ success: false, message: "Access denied" });

    const release = await getRelease(month);
    const empSt = (release.empState ?? []).find(
      (s) => s.employeeId === employeeId,
    );
    const empPublished = !!empSt?.published;
    if (!isHR && !empPublished)
      return res
        .status(403)
        .json({ success: false, message: "Not available yet" });

    // If a current frozen snapshot exists, serve the FROZEN violation data so
    // the report stays identical to release time. Otherwise compute live.
    const snap = await PayslipHistory.findOne({
      month,
      employeeId,
      isCurrent: true,
    }).lean();
    let reportPayload;
    if (snap?.violationSnapshot?.employee) {
      const vs = snap.violationSnapshot;
      reportPayload = {
        employee: vs.employee,
        manualViolations: vs.manualViolations ?? [],
        cycle: vs.cycle ?? { label: snap.cycleLabel ?? month },
        officeTiming: vs.officeTiming ?? {},
        gracePolicy: vs.gracePolicy ?? {},
        meta: {},
      };
    } else {
      const v = await computeSalaryViolations({ month, employeeId });
      const employee = v.byEmployee.find(
        (e) => e.employeeId === employeeId,
      ) ?? {
        employeeId,
        name: employeeId,
        designation: "",
        department: "",
        lateCount: 0,
        earlyLogoutCount: 0,
        breakViolationCount: 0,
        missedClockOutCount: 0,
        notMarkedCount: 0,
        totalViolationDays: 0,
        totalViolations: 0,
        days: [],
      };
      const manualViolations = (empSt?.manualViolations ?? []).map((mv) => ({
        message: mv.message,
        date: mv.date,
        dayCost: mv.dayCost,
      }));
      reportPayload = {
        employee,
        manualViolations,
        cycle: {
          label: v.windowInfo?.label ?? month,
          startDate: v.windowInfo?.startDate,
          endDate: v.windowInfo?.endDate,
          startDay: v.startDay,
        },
        officeTiming: v.officeTiming,
        gracePolicy: v.gracePolicy,
        meta: {},
      };
    }

    const employee = reportPayload.employee;
    const pdfBuffer = await generateSalaryViolationReport(reportPayload);

    const fileName = `${(employee.name || employeeId).replace(/\s+/g, "_")}_${month}_violations.pdf`;
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `attachment; filename="${fileName}"`);
    res.setHeader("Content-Length", pdfBuffer.length);
    return res.send(pdfBuffer);
  } catch (err) {
    console.error("downloadMonthViolationReport Error:", err);
    return res.status(500).json({ success: false, message: err.message });
  }
};

// ─── GET /api/payroll/report-employees?month=YYYY-MM&mode=released|overall ────
// HR/Admin — list employees for the report picker.
//   mode=released (default) → only employees whose slip is released
//   mode=overall            → every active employee, released or not
export const getReportEmployees = async (req, res) => {
  try {
    const month = req.query.month || dayjs.utc().format("YYYY-MM");
    const mode = req.query.mode === "overall" ? "overall" : "released";
    const data = await buildPayroll(month);

    const source =
      mode === "overall"
        ? data.employees
        : data.employees.filter((e) => e.released);

    const employees = source.map((e) => ({
      employeeId: e.employeeId,
      name: e.name,
      designation: e.designation,
      department: e.department,
      doj: e.joiningDate || null,
      released: !!e.released,
    }));

    return res
      .status(200)
      .json({ success: true, month, mode, employees, total: employees.length });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
};

// ─── POST /api/payroll/report ─────────────────────────────────────────────────
// HR/Admin — generate Excel or PDF report.
// Body: { month, format: "excel"|"pdf", fields: string[], employeeIds?: string[], reportType?: "released"|"overall" }
//   - reportType "released" (default) → only released slips
//   - reportType "overall"            → every active employee; unreleased rows
//     are tagged status:"Not Released" but still carry their available data
//   - employeeIds omitted/empty → all employees in scope for the chosen reportType
export const generatePayrollReport = async (req, res) => {
  try {
    const {
      month,
      format = "excel",
      fields = [],
      employeeIds,
      reportType = "released",
    } = req.body;
    if (!month)
      return res
        .status(400)
        .json({ success: false, message: "month required" });
    if (!Array.isArray(fields) || fields.length === 0)
      return res
        .status(400)
        .json({ success: false, message: "Select at least one field" });

    const { generatePayrollExcel, generatePayrollPDF } =
      await import("../services/Payrollreportservice.js");

    const data = await buildPayroll(month);

    let employees =
      reportType === "overall"
        ? data.employees
        : data.employees.filter((e) => e.released); // RELEASED ONLY

    if (Array.isArray(employeeIds) && employeeIds.length > 0) {
      const set = new Set(employeeIds);
      employees = employees.filter((e) => set.has(e.employeeId));
    }

    if (employees.length === 0)
      return res.status(404).json({
        success: false,
        message:
          reportType === "overall"
            ? "No employees found for this selection"
            : "No released slips found for this selection",
      });

    // Tag each row with a human-readable status. In "overall" mode this is
    // what lets the report show "Not Released" for slips that aren't out yet,
    // while still printing whatever employee/pay data is already available.
    employees = employees.map((e) => ({
      ...e,
      status: e.released ? "Released" : "Not Released",
    }));

    const safeMonth = month;
    if (format === "pdf") {
      const buf = await generatePayrollPDF({
        employees,
        fieldKeys: fields,
        month,
        reportType,
      });
      res.setHeader("Content-Type", "application/pdf");
      res.setHeader(
        "Content-Disposition",
        `attachment; filename="payroll_report_${safeMonth}.pdf"`,
      );
      res.setHeader("Content-Length", buf.length);
      return res.send(buf);
    }

    // default excel
    const buf = await generatePayrollExcel({
      employees,
      fieldKeys: fields,
      month,
      reportType,
    });
    res.setHeader(
      "Content-Type",
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    );
    res.setHeader(
      "Content-Disposition",
      `attachment; filename="payroll_report_${safeMonth}.xlsx"`,
    );
    res.setHeader("Content-Length", buf.length);
    return res.send(buf);
  } catch (err) {
    console.error("generatePayrollReport Error:", err);
    return res.status(500).json({ success: false, message: err.message });
  }
};

// ─── GET /api/payroll/activity?month=YYYY-MM&employeeId= ──────────────────────
// HR/Admin — full audit trail of payroll actions for a month, newest first.
// Each entry: { action, employeeId | employeeIds, changes: [{field, from, to}],
//               meta, by: {userId, name, email, role, phoneNumber}, at }
// Optional employeeId filter also matches bulk entries that include that id.
export const getPayrollActivityLog = async (req, res) => {
  try {
    const month = req.query.month || dayjs.utc().format("YYYY-MM");
    const { employeeId } = req.query;

    const release = await PayrollRelease.findOne({ month })
      .select("activityLog")
      .lean();
    let entries = release?.activityLog ?? [];

    if (employeeId) {
      entries = entries.filter(
        (e) =>
          e.employeeId === employeeId ||
          (Array.isArray(e.employeeIds) && e.employeeIds.includes(employeeId)),
      );
    }

    // Newest first
    entries = [...entries].sort((a, b) => new Date(b.at) - new Date(a.at));

    return res.status(200).json({
      success: true,
      month,
      total: entries.length,
      activities: entries,
    });
  } catch (err) {
    console.error("getPayrollActivityLog Error:", err);
    return res.status(500).json({ success: false, message: err.message });
  }
};

// ─── GET /api/payroll/history?month=&employeeId= ──────────────────────────────
// HR/Admin — per-employee version history (all snapshots, newest first).
export const getEmployeePayslipHistory = async (req, res) => {
  try {
    const { month, employeeId } = req.query;
    if (!employeeId)
      return res
        .status(400)
        .json({ success: false, message: "employeeId required" });
    const q = { employeeId };
    if (month) q.month = month;
    const history = await PayslipHistory.find(q)
      .sort({ month: -1, version: -1 })
      .lean();
    const versions = history.map((h) => ({
      id: String(h._id),
      month: h.month,
      version: h.version,
      isCurrent: h.isCurrent,
      releasedAt: h.releasedAt,
      releasedBy: h.releasedBy,
      releasedByDetails: h.releasedByDetails ?? null,
      revertedAt: h.revertedAt,
      revertedBy: h.revertedBy,
      revertedByDetails: h.revertedByDetails ?? null,
      cycleLabel: h.cycleLabel,
      netSalary: h.snapshot?.pay?.netSalary ?? null,
      workedDays: h.snapshot?.pay?.workedDays ?? null,
      violationDayCost: h.snapshot?.pay?.violationDayCost ?? null,
    }));
    return res.status(200).json({ success: true, employeeId, versions });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
};

// ─── GET /api/payroll/history/month?month=YYYY-MM ─────────────────────────────
// HR/Admin — overall month-level history: latest version per employee + counts.
export const getMonthPayslipHistory = async (req, res) => {
  try {
    const month = req.query.month;
    if (!month)
      return res
        .status(400)
        .json({ success: false, message: "month required" });
    const all = await PayslipHistory.find({ month })
      .sort({ employeeId: 1, version: -1 })
      .lean();

    // Group by employee
    const byEmp = {};
    for (const h of all) {
      if (!byEmp[h.employeeId]) byEmp[h.employeeId] = [];
      byEmp[h.employeeId].push(h);
    }
    const employees = Object.entries(byEmp).map(([employeeId, versions]) => {
      const current = versions.find((v) => v.isCurrent) ?? null;
      const latest = versions[0];
      return {
        employeeId,
        name: latest.snapshot?.name ?? employeeId,
        totalVersions: versions.length,
        currentVersion: current?.version ?? null,
        isReleased: !!current,
        latestNet: latest.snapshot?.pay?.netSalary ?? null,
        lastReleasedAt: latest.releasedAt,
        lastReleasedBy: latest.releasedBy ?? null,
        lastReleasedByDetails: latest.releasedByDetails ?? null,
        lastRevertedAt: latest.revertedAt,
        lastRevertedBy: latest.revertedBy ?? null,
        lastRevertedByDetails: latest.revertedByDetails ?? null,
      };
    });

    return res.status(200).json({
      success: true,
      month,
      totalEmployees: employees.length,
      totalSnapshots: all.length,
      employees,
    });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
};

// ─── GET /api/payroll/history/:historyId/slip ─────────────────────────────────
// HR/Admin — download the payslip PDF of a specific historical version.
export const downloadHistoricalPayslip = async (req, res) => {
  try {
    const { historyId } = req.params;
    const h = await PayslipHistory.findById(historyId).lean();
    if (!h)
      return res
        .status(404)
        .json({ success: false, message: "Version not found" });

    const pdfBuffer = await generatePayslip({
      employee: h.snapshot,
      month: h.month,
    });
    const safeName = (h.snapshot?.name ?? h.employeeId).replace(/\s+/g, "_");
    const fileName = `${safeName}_${h.employeeId}_${h.month}_v${h.version}_payslip.pdf`;
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `attachment; filename="${fileName}"`);
    res.setHeader("Content-Length", pdfBuffer.length);
    return res.send(pdfBuffer);
  } catch (err) {
    console.error("downloadHistoricalPayslip Error:", err);
    return res.status(500).json({ success: false, message: err.message });
  }
};

// ─── GET /api/payroll/history/:historyId/violation-report ─────────────────────
// HR/Admin — download the FROZEN violation report PDF for a specific version.
export const downloadHistoricalViolationReport = async (req, res) => {
  try {
    const { historyId } = req.params;
    const h = await PayslipHistory.findById(historyId).lean();
    if (!h)
      return res
        .status(404)
        .json({ success: false, message: "Version not found" });

    const vs = h.violationSnapshot;
    if (!vs || !vs.employee)
      return res.status(404).json({
        success: false,
        message: "No violation data for this version",
      });

    const pdfBuffer = await generateSalaryViolationReport({
      employee: vs.employee,
      manualViolations: vs.manualViolations ?? [],
      cycle: vs.cycle ?? { label: h.cycleLabel ?? h.month },
      officeTiming: vs.officeTiming ?? {},
      gracePolicy: vs.gracePolicy ?? {},
      meta: {},
    });

    const safeName = (h.snapshot?.name ?? h.employeeId).replace(/\s+/g, "_");
    const fileName = `${safeName}_${h.employeeId}_${h.month}_v${h.version}_violations.pdf`;
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `attachment; filename="${fileName}"`);
    res.setHeader("Content-Length", pdfBuffer.length);
    return res.send(pdfBuffer);
  } catch (err) {
    console.error("downloadHistoricalViolationReport Error:", err);
    return res.status(500).json({ success: false, message: err.message });
  }
};

// ─── POST /api/payslips/payroll/direct-slip ───────────────────────────────────
// HR/Admin — generate a payslip PDF straight from typed-in details (nothing is
// read from or saved to the employee / payroll records).
//   ?preview=1  → returns the computed figures as JSON instead of the PDF
const directSlipSchema = Joi.object({
  month: Joi.string()
    .pattern(/^\d{4}-(0[1-9]|1[0-2])$/)
    .required()
    .messages({ "string.pattern.base": "Month must be YYYY-MM" }),
  employeeId: Joi.string().trim().max(30).required(),
  name: Joi.string().trim().max(100).required(),
  designation: Joi.string().trim().max(100).allow("").default(""),
  department: Joi.string().trim().max(100).allow("").default(""),
  location: Joi.string().trim().max(100).allow("").default("Chennai"),
  joiningDate: Joi.string().trim().max(20).allow("").default(""),
  bankName: Joi.string().trim().max(100).allow("").default(""),
  accountNumber: Joi.string().trim().max(30).allow("").default(""),
  pan: Joi.string().trim().uppercase().max(15).allow("").default(""),
  uanNo: Joi.string().trim().max(20).allow("").default(""),
  annualCtc: Joi.number().positive().max(1e9).required(),
  // lopDays: Joi.number().min(0).max(STANDARD_DAYS).default(0),
  lopDays: Joi.number().min(0).max(31).default(0),
  noPf: Joi.boolean().default(false),
  deductions: Joi.array()
    .items(
      Joi.object({
        label: Joi.string().trim().max(30).required(),
        amount: Joi.number().positive().max(1e9).required(),
      }),
    )
    .max(8)
    .default([]),
}).options({ stripUnknown: true });

export const generateDirectPayslip = async (req, res) => {
  try {
    const { error, value } = directSlipSchema.validate(req.body || {}, {
      abortEarly: false,
    });
    if (error) {
      return res.status(400).json({
        success: false,
        message: error.details
          .map((d) => d.message.replace(/"/g, ""))
          .join(", "),
      });
    }
    const {
      month,
      annualCtc,
      lopDays,
      noPf,
      deductions: manual,
      ...meta
    } = value;
    const r2 = (n) => Math.round(n * 100) / 100;

    const ctcMonthly = annualCtc / 12;
    const breakdown = calculateSalaryFromCTC(ctcMonthly);
    if (noPf) {
      // No PF / gratuity carve-out: earnings add up to the full monthly CTC
      // (special allowance absorbs the amount that would have gone to PF + gratuity).
      const others =
        breakdown.basic +
        breakdown.hra +
        breakdown.conveyance +
        breakdown.medical +
        breakdown.lta +
        breakdown.performance;
      breakdown.special = r2(ctcMonthly - others);
      breakdown.totalEarnings = r2(ctcMonthly);
    }
    // const pay = computeWorkedDaysAndPay({ breakdown, lopDays, standardDays: STANDARD_DAYS });
    const cycleStartDay = await getSalaryCycleStartDay();
    const [wy, wm] = month.split("-").map(Number);
    const cycleWin = computeCycleWindow(
      cycleStartDay,
      0,
      new Date(wy, wm - 1, Math.max(1, cycleStartDay - 1)),
    );
    const stdDays = daysInWindow(cycleWin.startDate, cycleWin.endDate);
    const pay = computeWorkedDaysAndPay({
      breakdown,
      lopDays,
      standardDays: stdDays,
    });
    if (noPf) {
      pay.deductions = { pfEmployee: 0, pfEmployer: 0, gratuity: 0 };
      pay.totalDeduction = 0;
      pay.proratedTotalEarnings = pay.netSalary; // earnings sum, before manual deductions
    }
    const manualTotal = r2(manual.reduce((s, d) => s + d.amount, 0));
    if (manualTotal > pay.netSalary) {
      return res.status(400).json({
        success: false,
        message: `Manual deductions (${manualTotal}) exceed the net salary (${pay.netSalary})`,
      });
    }
    pay.noPf = noPf;
    pay.manualDeductions = manual;
    pay.manualDeductionTotal = manualTotal;
    pay.netSalary = r2(pay.netSalary - manualTotal);
    pay.totalDeduction = r2(pay.totalDeduction + manualTotal);

    const employee = {
      ...meta,
      ctcMonthly: Math.round(ctcMonthly * 100) / 100,
      breakdown,
      pay,
    };

    if (req.query.preview === "1" || req.query.preview === "true") {
      return res.status(200).json({ success: true, month, employee });
    }

    const pdfBuffer = await generatePayslip({ employee, month });
    const safeName = meta.name.replace(/[^A-Za-z0-9]+/g, "_");
    const fileName = `${safeName}_${meta.employeeId.replace(/[^A-Za-z0-9_-]/g, "")}_${month}_payslip.pdf`;
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `attachment; filename="${fileName}"`);
    res.setHeader("Content-Length", pdfBuffer.length);
    return res.send(pdfBuffer);
  } catch (err) {
    console.error("generateDirectPayslip Error:", err);
    return res.status(500).json({ success: false, message: err.message });
  }
};
