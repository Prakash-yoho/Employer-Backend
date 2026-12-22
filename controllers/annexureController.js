import Annexure from "../model/Annexure.js";
import Employee from "../model/Employee.js";
import { calculateSalaryFromCTC } from "../utils/salarypfcalculations.js";
import { generateAnnexurePdf } from "../services/annexureService.js";
import { SendMailJet } from "../utils/mailer.js";
import { annexureEmailTemplate } from "../utils/emailTemplates.js";
import { getDisplayName } from "../utils/displayName.js";

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const userName = (u) => (u ? `${u.firstName || ""} ${u.lastName || ""}`.trim() : "");

const pdfInput = (a) => ({
  fullName: a.employeeSnapshot?.name,
  employeeId: a.employeeSnapshot?.employeeId,
  designation: a.employeeSnapshot?.designation,
  department: a.employeeSnapshot?.department,
  doj: a.employeeSnapshot?.doj,
  annualCTC: a.annualCTC,
  letterDate: a.letterDate,
  effectiveDate: a.effectiveDate,
  refNo: a.refNo,
  breakdown: a.breakdown,
});

// GET /api/annexures/employees?search=
export const listEmployees = async (req, res) => {
  try {
    const q = String(req.query.search || "").trim();
    const filter = { isActive: true };
    if (q) {
      const rx = new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
      filter.$or = [{ firstName: rx }, { lastName: rx }, { employeeId: rx }, { officialEmail: rx }];
    }
    const employees = await Employee.find(filter)
      .select("employeeId firstName lastName nameAsPerAadhaar designation department officialEmail annualSalary doj")
      .sort({ firstName: 1 })
      .limit(500)
      .lean();

    const counts = await Annexure.aggregate([
      { $match: { "employeeSnapshot.employeeId": { $in: employees.map((e) => e.employeeId) } } },
      { $group: { _id: "$employeeSnapshot.employeeId", count: { $sum: 1 }, last: { $max: "$createdAt" } } },
    ]);
    const cMap = Object.fromEntries(counts.map((c) => [c._id, c]));

    res.json({
      success: true,
      data: employees.map((e) => ({
        _id: e._id,
        employeeId: e.employeeId,
        name: getDisplayName(e),
        designation: e.designation || "",
        department: e.department || "",
        officialEmail: e.officialEmail || "",
        annualSalary: e.annualSalary || 0,
        doj: e.doj || null,
        annexureCount: cMap[e.employeeId]?.count || 0,
        lastGeneratedAt: cMap[e.employeeId]?.last || null,
      })),
    });
  } catch (err) {
    console.error("annexure listEmployees:", err);
    res.status(500).json({ success: false, message: err.message });
  }
};

// GET /api/annexures/employee/:employeeId
export const getHistory = async (req, res) => {
  try {
    const items = await Annexure.find({ "employeeSnapshot.employeeId": req.params.employeeId })
      .select("-breakdown")
      .sort({ createdAt: -1 })
      .lean();
    res.json({ success: true, data: { total: items.length, items } });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

// POST /api/annexures  { employeeId, annualCTC?, letterDate?, effectiveDate?, remarks? }
export const generateAnnexure = async (req, res) => {
  try {
    const { employeeId, remarks } = req.body;
    if (!employeeId) return res.status(400).json({ success: false, message: "employeeId is required" });

    const emp = await Employee.findOne({ employeeId, isActive: true });
    if (!emp) return res.status(404).json({ success: false, message: "Employee not found" });

    const annualCTC = Number(req.body.annualCTC ?? emp.annualSalary);
    if (!Number.isFinite(annualCTC) || annualCTC <= 0) {
      return res.status(400).json({ success: false, message: "A valid annual CTC is required" });
    }
    const letterDate = req.body.letterDate ? new Date(req.body.letterDate) : new Date();
    if (isNaN(letterDate)) return res.status(400).json({ success: false, message: "Invalid letter date" });
    const effectiveDate = req.body.effectiveDate ? new Date(req.body.effectiveDate) : undefined;
    if (effectiveDate && isNaN(effectiveDate)) {
      return res.status(400).json({ success: false, message: "Invalid effective date" });
    }

    const breakdown = calculateSalaryFromCTC(annualCTC / 12);
    const sequence = (await Annexure.countDocuments({ employee: emp._id })) + 1;
    const refNo = `KIAQ/ANX/${emp.employeeId}/${String(sequence).padStart(2, "0")}`;

    const doc = await Annexure.create({
      employee: emp._id,
      employeeSnapshot: {
        employeeId: emp.employeeId,
        name: getDisplayName(emp),
        designation: emp.designation,
        department: emp.department,
        officialEmail: emp.officialEmail,
        doj: emp.doj,
      },
      sequence,
      refNo,
      annualCTC,
      letterDate,
      effectiveDate,
      remarks: String(remarks || "").slice(0, 500),
      breakdown: { monthly: breakdown.monthly, annual: breakdown.annual },
      generatedBy: req.user?._id,
      generatedByName: userName(req.user),
    });

    res.status(201).json({ success: true, message: "Annexure generated", data: doc });
  } catch (err) {
    console.error("generateAnnexure:", err);
    res.status(500).json({ success: false, message: err.message });
  }
};

// GET /api/annexures/:id/pdf?download=1
export const getAnnexurePdf = async (req, res) => {
  try {
    const a = await Annexure.findById(req.params.id).lean();
    if (!a) return res.status(404).json({ success: false, message: "Annexure not found" });
    const pdf = await generateAnnexurePdf(pdfInput(a));
    const safe = String(a.employeeSnapshot?.name || "employee").replace(/[^a-zA-Z0-9]+/g, "_");
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader(
      "Content-Disposition",
      `${req.query.download ? "attachment" : "inline"}; filename="Annexure_${safe}_${String(a.sequence).padStart(2, "0")}.pdf"`
    );
    res.send(pdf);
  } catch (err) {
    console.error("getAnnexurePdf:", err);
    res.status(500).json({ success: false, message: err.message });
  }
};

// POST /api/annexures/:id/send  { to?, cc?: string[] }
export const sendAnnexure = async (req, res) => {
  try {
    const a = await Annexure.findById(req.params.id);
    if (!a) return res.status(404).json({ success: false, message: "Annexure not found" });

    const emp = await Employee.findById(a.employee).select("officialEmail").lean();
    const to = String(req.body.to || emp?.officialEmail || a.employeeSnapshot?.officialEmail || "").trim().toLowerCase();
    if (!EMAIL_RE.test(to)) {
      return res.status(400).json({ success: false, message: "A valid recipient email is required" });
    }
    const cc = (Array.isArray(req.body.cc) ? req.body.cc : String(req.body.cc || "").split(/[,;\s]+/))
      .map((s) => String(s).trim().toLowerCase())
      .filter(Boolean);
    const badCc = cc.find((c) => !EMAIL_RE.test(c));
    if (badCc) return res.status(400).json({ success: false, message: `Invalid Cc address: ${badCc}` });

    const pdf = await generateAnnexurePdf(pdfInput(a.toObject()));
    const hrName = userName(req.user);
    const name = a.employeeSnapshot?.name || "Employee";

    let status = "SENT", error = "";
    try {
      const result = await SendMailJet({
        to,
        toName: name,
        cc,
        fromName: process.env.COMPANY_NAME || "Kiaq Technologies",
        replyTo: req.user?.email ? { Email: req.user.email, Name: hrName } : undefined,
        subject: `Compensation Annexure - ${name}`,
        html: annexureEmailTemplate({ employeeName: name, annualCTC: a.annualCTC, letterDate: a.letterDate, hrName }),
        attachments: [
          {
            ContentType: "application/pdf",
            Filename: `Annexure_${String(name).replace(/[^a-zA-Z0-9]+/g, "_")}.pdf`,
            Base64Content: pdf.toString("base64"),
          },
        ],
        throwOnError: true,
      });
      const msg = result?.Messages?.[0];
      if (msg && msg.Status !== "success") {
        status = "FAILED";
        error = msg?.Errors?.[0]?.ErrorMessage || "Mail provider did not accept the message";
      } else if (msg) {
        const queued = (msg.Cc || []).map((c) => String(c.Email).toLowerCase());
        const missed = cc.filter((c) => !queued.includes(c));
        if (missed.length) { status = "PARTIAL"; error = `Cc not delivered: ${missed.join(", ")}`; }
      }
    } catch (e) {
      status = "FAILED";
      error = e?.message || "Failed to send email";
    }

    a.emailLog.push({ sentBy: req.user?._id, sentByName: hrName, to, cc, status, error });
    if (status !== "FAILED") {
      a.emailStatus = status;
      a.emailSentCount += 1;
      a.lastEmailedAt = new Date();
    } else if (a.emailStatus === "NOT_SENT") {
      a.emailStatus = "FAILED";
    }
    await a.save();

    if (status === "FAILED") return res.status(502).json({ success: false, message: error, data: a });
    res.json({ success: true, message: status === "PARTIAL" ? error : `Annexure emailed to ${to}`, data: a });
  } catch (err) {
    console.error("sendAnnexure:", err);
    res.status(500).json({ success: false, message: err.message });
  }
};