// services/annexureService.js
// Stand-alone Compensation Annexure — same table as the appraisal letter's annexure page (KIAQ).
import PDFDocument from "pdfkit";
import fs from "fs";
import path from "path";

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const fmtDate = (d) => {
  const x = new Date(d);
  return `${String(x.getDate()).padStart(2, "0")}-${MONTHS[x.getMonth()]}-${x.getFullYear()}`;
};

export const generateAnnexurePdf = (data) =>
  new Promise((resolve, reject) => {
    try {
      const letterheadPath = path.join(process.cwd(), "public", "letterhead.png");
      const signaturePath = path.join(process.cwd(), "public", "HazeenaSignature.png");
      const company = process.env.COMPANY_NAME || "Kiaq Technologies Pvt Ltd";

      const doc = new PDFDocument({
        margin: 50,
        size: "A4",
        info: { Title: `Annexure - ${data.fullName}`, Author: company, Subject: `Compensation Annexure for ${data.fullName}` },
      });
      const buffers = [];
      doc.on("data", buffers.push.bind(buffers));
      doc.on("end", () => resolve(Buffer.concat(buffers)));

      if (fs.existsSync(letterheadPath)) doc.image(letterheadPath, 0, 0, { width: 595.28, height: 841.89 });

      const L = 70, R = 525, W = R - L;
      let y = 130;

      doc.fontSize(9).font("Helvetica-Bold").text(`Ref : ${data.refNo}`, L, y);
      doc.text(`Date : ${fmtDate(data.letterDate)}`, L, y, { width: W, align: "right" });
      y += 26;

      doc.font("Helvetica-Bold").fontSize(11)
        .text("ANNEXURE - COMPENSATION DETAILS", L, y, { width: W, align: "center" });
      y = doc.y + 14;

      // Employee info box (2 x 2)
      const boxH = 44, half = W / 2;
      doc.lineWidth(0.8).rect(L, y, W, boxH).stroke();
      doc.moveTo(L + half, y).lineTo(L + half, y + boxH).stroke();
      doc.moveTo(L, y + boxH / 2).lineTo(R, y + boxH / 2).stroke();
      const cell = (label, val, cx, cy) => {
        doc.font("Helvetica-Bold").fontSize(8.5).text(`${label}: `, cx + 6, cy + 6.5, { continued: true, width: half - 12 })
          .font("Helvetica").text(String(val || "-"), { width: half - 12, lineBreak: false, ellipsis: true });
      };
      cell("Employee Name", data.fullName, L, y);
      cell("Employee ID", data.employeeId, L + half, y);
      cell("Designation", data.designation, L, y + boxH / 2);
      cell("Date of Joining", data.doj ? fmtDate(data.doj) : "-", L + half, y + boxH / 2);
      y += boxH + 14;

      if (data.effectiveDate) {
        doc.font("Helvetica").fontSize(9).text(`Effective from ${fmtDate(data.effectiveDate)}`, L, y, { width: W });
        y = doc.y + 8;
      }

      // ── Table (same layout as appraisal letter annexure) ──
      const m = data.breakdown.monthly, a = data.breakdown.annual;
      const n = (v) => Number(v || 0);
      const f2 = (v) => n(v).toFixed(2);
      const col1X = L, col2X = L + 250, col3X = L + 360, rowH = 20;
      const tableW = col3X + 95 - col1X;
      const cols = (ry) => {
        [col1X + 25, col2X, col3X, col1X + tableW].forEach((x) => doc.moveTo(x, ry).lineTo(x, ry + rowH).stroke());
      };

      doc.lineWidth(1.2).rect(col1X, y, tableW, rowH).stroke();
      doc.font("Helvetica-Bold").fontSize(9);
      doc.text("Sr.", col1X + 8, y + 5);
      doc.text("Particulars", col1X + 35, y + 5);
      doc.text("Monthly (Rs.)", col2X - 30, y + 5, { width: 110, align: "right" });
      doc.text("Annual (Rs.)", col3X - 25, y + 5, { width: 95, align: "right" });
      cols(y);
      y += rowH;
      doc.lineWidth(1);

      const row = (sr, label, mv, av, bold = false) => {
        doc.font(bold ? "Helvetica-Bold" : "Helvetica").fontSize(9);
        doc.rect(col1X, y, tableW, rowH).stroke();
        if (sr) doc.text(sr, col1X + 8, y + 5);
        doc.text(label, col1X + 35, y + 5);
        doc.text(f2(mv), col2X + 8, y + 5, { width: 110, align: "left" });
        doc.text(f2(av), col3X + 8, y + 5, { width: 95, align: "left" });
        cols(y);
        y += rowH;
      };

      const sumKeys = ["basic", "hra", "conveyance", "medical", "lta", "performance", "special"];
      const netM = sumKeys.reduce((s, k) => s + n(m[k]), 0);
      const netA = netM * 12;
      const grossM = netM + n(m.pfEmployee);
      const statM = n(m.pfEmployer) + n(m.gratuity);

      row("1", "Basic", m.basic, a.basic);
      row("2", "HRA", m.hra, a.hra);
      row("3", "Conveyance Allowance", m.conveyance, a.conveyance);
      row("4", "Medical Reimbursement", m.medical, a.medical);
      row("5", "Leave Travel Allowance", m.lta, a.lta);
      row("6", "Performance Bonus", m.performance, a.performance);
      row("7", "Special Allowance", m.special, a.special);
      row(null, "Net Salary", netM, netA, true);
      row("8", "PF Contribution by Employee", m.pfEmployee, a.pfEmployee);
      row(null, "Gross Salary", grossM, grossM * 12, true);
      row("9", "PF Contribution by Employer", m.pfEmployer, a.pfEmployer);
      row("10", "Gratuity", m.gratuity, a.gratuity);
      row(null, "Total Statutory Contributions", statM, statM * 12, true);
      row(null, "Cost To Company (CTC)", m.ctc, a.ctc);

      y += 15;
      doc.fontSize(9).font("Helvetica").text(
        "Note: This salary structure is subject to applicable statutory deductions and company policy, and forms part of your employment documentation with the Company.",
        L, y, { width: W, align: "justify" }
      );
      y = doc.y + 22;

      doc.font("Helvetica-Bold").fontSize(9).text(`For ${company}`, L, y);
      y = doc.y + 4;
      if (fs.existsSync(signaturePath)) doc.image(signaturePath, L, y, { width: 120, height: 50 });
      y += 58;
      doc.font("Helvetica-Bold").text(data.hrName || process.env.HR_NAME || "Hazeena Begum A", L, y);
      doc.text(data.hrTitle || process.env.HR_TITLE || "SR Executive - Human Resource", L, doc.y + 3);

      doc.end();
    } catch (e) {
      reject(e);
    }
  });