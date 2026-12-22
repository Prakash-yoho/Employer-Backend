// Page-level access control for HR users (managed by the Admin).
// A page key is the portal route path of the sidebar tab, e.g. "/payrollmanagement".
// Keep in sync with kh/src/Constants/pageAccess.ts.

export const PAGE_CATALOG = [
  // People
  { key: "/employees", label: "Employees", group: "People" },
  { key: "/documents", label: "Documents", group: "People" },
  { key: "/data-update-access", label: "Data Update Access", group: "People" },
  { key: "/identitycard", label: "Identity Card", group: "People" },
  { key: "/seatallotments", label: "Seat Allotment", group: "People" },
  // Letters
  {
    key: "/appointment-letters",
    label: "Appointment Letters",
    group: "Letters",
  },
  {
    key: "/experiencelettermanagement",
    label: "Exp/Relieving Letters",
    group: "Letters",
  },
  { key: "/appraisals", label: "Appraisals", group: "Letters" },
  { key: "/annexure", label: "Annexure", group: "Letters" },
  // Attendance & Leave
  {
    key: "/attendancemanagement",
    label: "Attendance",
    group: "Attendance & Leave",
  },
  {
    key: "/leavemanagement",
    label: "Leave Management",
    group: "Attendance & Leave",
  },
  {
    key: "/permissions-management",
    label: "Permissions",
    group: "Attendance & Leave",
  },
  {
    key: "/holiday-management",
    label: "Holidays",
    group: "Attendance & Leave",
  },
  {
    key: "/officetimings",
    label: "Office Timings",
    group: "Attendance & Leave",
  },
  { key: "/leave-policy", label: "Leave Policy", group: "Attendance & Leave" },
  // Payroll
  { key: "/payrollmanagement", label: "Payroll Management", group: "Payroll" },
  { key: "/salary-policy", label: "Salary Policy", group: "Payroll" },
  // Operations
  { key: "/tickets", label: "Tickets", group: "Operations" },
  { key: "/assetsmanagement", label: "Assets", group: "Operations" },
  { key: "/announcements", label: "Announcements", group: "Operations" },
  // Projects
  { key: "/projects", label: "Projects", group: "Projects" },
  { key: "/teams", label: "Teams", group: "Projects" },
  { key: "/teamleads", label: "Team Leads", group: "Projects" },
  { key: "/tasks", label: "Tasks", group: "Projects" },
];

export const PAGE_KEYS = new Set(PAGE_CATALOG.map((p) => p.key));

// API mount path -> page key. Only modules that belong to exactly one page are
// listed, so shared endpoints (employee list, leave policy, office timing …)
// keep working for every page that needs them.
const API_PAGE_MAP = [
  ["/api/payslips", "/payrollmanagement"],
  ["/api/annexures", "/annexure"],
  ["/api/announcements", "/announcements"],
  ["/api/data-updates", "/data-update-access"],
];

export const pageForApi = (baseUrl = "") => {
  for (const [prefix, key] of API_PAGE_MAP) {
    if (baseUrl === prefix || baseUrl.startsWith(prefix + "/")) return key;
  }
  return null;
};

/** True when this user may call the API module mounted at `baseUrl`. */
export const canUseApi = (user, baseUrl) => {
  if (!user || user.role !== "EMPLOYER_HR") return true;
  const pa = user.pageAccess;
  if (!pa?.restricted) return true;
  const key = pageForApi(baseUrl);
  return !key || (pa.pages || []).includes(key);
};
