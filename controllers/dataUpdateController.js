import crypto from 'crypto';
import ExcelJS from 'exceljs';
import DataUpdateAccess from '../model/DataUpdateAccess.js';
import Employee from '../model/Employee.js';
import Notification from '../model/Notification.js';
import {
    FIELD_MAP, publicCatalog, publicField, currentValueFor, displayValue, validateGrantValues, controllingKeys, getByPath,
} from '../utils/editableFields.js';

const fullName = (e) => `${e.firstName || ''} ${e.lastName || ''}`.trim();
const hrName = (u) => `${u.firstName || ''} ${u.lastName || ''}`.trim() || u.email;
const newBatchId = () => `DUA-${crypto.randomBytes(4).toString('hex').toUpperCase()}`;

/* ═══════════════════════ HR / ADMIN ═══════════════════════ */

// GET /api/data-updates/fields
export const getEditableFields = (_req, res) =>
    res.json({ success: true, data: publicCatalog() });

// GET /api/data-updates/employees  – compact list for the picker
export const getEmployeeOptions = async (_req, res) => {
    try {
        const list = await Employee.find({ isActive: true })
            .select('employeeId firstName lastName department designation')
            .sort({ firstName: 1 }).lean();
        return res.json({
            success: true,
            data: list.map((e) => ({
                _id: e._id, employeeId: e.employeeId, name: fullName(e),
                department: e.department, designation: e.designation,
            })),
        });
    } catch (err) {
        return res.status(500).json({ success: false, message: err.message });
    }
};

// POST /api/data-updates   { fields:[], scope:'ALL'|'SELECTED', employeeIds:[], note? }
export const createDataUpdateAccess = async (req, res) => {
    try {
        const { scope, note } = req.body || {};
        const fields = [...new Set(Array.isArray(req.body?.fields) ? req.body.fields : [])];
        const employeeIds = Array.isArray(req.body?.employeeIds) ? req.body.employeeIds : [];

        if (!fields.length) return res.status(400).json({ success: false, message: 'Select at least one field' });
        const bad = fields.filter((k) => !FIELD_MAP.has(k));
        if (bad.length) return res.status(400).json({ success: false, message: `Unknown field(s): ${bad.join(', ')}` });
        if (!['ALL', 'SELECTED'].includes(scope)) return res.status(400).json({ success: false, message: 'scope must be ALL or SELECTED' });
        if (scope === 'SELECTED' && !employeeIds.length) return res.status(400).json({ success: false, message: 'Select at least one employee' });

        const filter = scope === 'ALL' ? { isActive: true } : { _id: { $in: employeeIds }, isActive: true };
        const employees = await Employee.find(filter).select('employeeId firstName lastName').lean();
        if (!employees.length) return res.status(404).json({ success: false, message: 'No matching active employees' });

        // fields already open for an employee are not granted twice
        const open = await DataUpdateAccess.find({ employee: { $in: employees.map((e) => e._id) }, status: 'PENDING' })
            .select('employee fields').lean();
        const openMap = new Map();
        open.forEach((g) => {
            const s = openMap.get(String(g.employee)) || new Set();
            g.fields.forEach((k) => s.add(k));
            openMap.set(String(g.employee), s);
        });

        const batchId = newBatchId();
        const grantedBy = { userId: req.user._id, email: req.user.email, name: hrName(req.user) };
        const docs = [];
        const skipped = [];
        for (const e of employees) {
            const already = openMap.get(String(e._id)) || new Set();
            const give = fields.filter((k) => !already.has(k));
            if (!give.length) {
                skipped.push({ employeeId: e.employeeId, name: fullName(e), reason: 'All selected fields are already open for this employee' });
                continue;
            }
            docs.push({
                batchId, scope, note: note || '', employee: e._id, employeeId: e.employeeId,
                employeeName: fullName(e), fields: give, grantedBy,
            });
        }
        if (!docs.length) {
            return res.status(409).json({ success: false, message: 'Nothing to grant – the selected fields are already open for every selected employee', data: { skipped } });
        }
        const created = await DataUpdateAccess.insertMany(docs);

        // In-app notification (best-effort)
        try {
            await Notification.insertMany(created.map((g) => ({
                title: 'Please update your details',
                description: `HR has asked you to update ${g.fields.length} field${g.fields.length > 1 ? 's' : ''}. Open "Data Updates" to complete it.`,
                type: 'DATA_UPDATE_REQUEST',
                recipientType: 'EMPLOYEE',
                recipientId: g.employee,
                recipientModel: 'Employee',
                senderId: req.user._id,
                senderModel: 'EmployerUser',
                relatedEntityType: 'Employee',
                relatedEntityId: g.employee,
                priority: 'high',
                metadata: { batchId, fields: g.fields },
            })));
        } catch (nErr) {
            console.error('[data-updates] notification failed:', nErr.message);
        }

        return res.status(201).json({
            success: true,
            message: `Edit access given to ${created.length} employee${created.length > 1 ? 's' : ''}`,
            data: { batchId, granted: created.length, skipped },
        });
    } catch (err) {
        return res.status(500).json({ success: false, message: err.message });
    }
};

const escRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Filters shared by the History list and the Excel export: ?search&from&to
// Returns a grant-level filter ({batchId:{$in},createdAt}) or {} when nothing is filtered.
const batchFilterFromQuery = async (q) => {
    const filter = {};
    const search = String(q.search || '').trim();
    if (search) {
        const re = new RegExp(escRe(search), 'i');
        const keys = [...FIELD_MAP.entries()]
            .filter(([k, f]) => re.test(f.label || '') || re.test(k)).map(([k]) => k);
        const ids = await DataUpdateAccess.distinct('batchId', {
            $or: [
                { batchId: re }, { employeeName: re }, { employeeId: re }, { note: re },
                { 'grantedBy.name': re }, { 'grantedBy.email': re },
                ...(keys.length ? [{ fields: { $in: keys } }] : []),
            ],
        });
        filter.batchId = { $in: ids };
    }
    const from = q.from ? new Date(`${q.from}T00:00:00+05:30`) : null;
    const to = q.to ? new Date(`${q.to}T23:59:59.999+05:30`) : null;
    if (from && !isNaN(from)) filter.createdAt = { ...(filter.createdAt || {}), $gte: from };
    if (to && !isNaN(to)) filter.createdAt = { ...(filter.createdAt || {}), $lte: to };
    return filter;
};

// GET /api/data-updates/batches?page&limit
export const getBatches = async (req, res) => {
    try {
        const page = Math.max(1, parseInt(req.query.page) || 1);
        const limit = Math.min(50, Math.max(1, parseInt(req.query.limit) || 10));

        const status = String(req.query.status || '').toUpperCase();
        const base = await batchFilterFromQuery(req.query);
        const statusKey = { COMPLETED: 'completed', PENDING: 'pending', CANCELLED: 'cancelled' }[status];

        const [stage, totals] = await Promise.all([
            DataUpdateAccess.aggregate([
                { $match: base },
                { $sort: { createdAt: 1 } },
                {
                    $group: {
                        _id: '$batchId',
                        scope: { $first: '$scope' },
                        note: { $first: '$note' },
                        grantedBy: { $first: '$grantedBy' },
                        createdAt: { $first: '$createdAt' },
                        fields: { $first: '$fields' },
                        total: { $sum: 1 },
                        completed: { $sum: { $cond: [{ $eq: ['$status', 'COMPLETED'] }, 1, 0] } },
                        pending: { $sum: { $cond: [{ $eq: ['$status', 'PENDING'] }, 1, 0] } },
                        cancelled: { $sum: { $cond: [{ $eq: ['$status', 'CANCELLED'] }, 1, 0] } },
                    },
                },
                ...(statusKey ? [{ $match: { [statusKey]: { $gt: 0 } } }] : []),
                { $sort: { createdAt: -1 } },
                {
                    $facet: {
                        rows: [{ $skip: (page - 1) * limit }, { $limit: limit }],
                        count: [{ $count: 'n' }],
                    },
                },
            ]),
            DataUpdateAccess.aggregate([{ $match: base }, { $group: { _id: '$status', n: { $sum: 1 } } }]),
        ]);

        const rows = (stage[0]?.rows || []).map((b) => ({
            batchId: b._id, scope: b.scope, note: b.note, grantedBy: b.grantedBy, createdAt: b.createdAt,
            fields: b.fields, fieldLabels: b.fields.map((k) => FIELD_MAP.get(k)?.label || k),
            total: b.total, completed: b.completed, pending: b.pending, cancelled: b.cancelled,
        }));
        const totalCount = stage[0]?.count?.[0]?.n || 0;
        const sum = Object.fromEntries(totals.map((t) => [t._id, t.n]));

        return res.json({
            success: true,
            data: {
                batches: rows,
                summary: {
                    given: (sum.PENDING || 0) + (sum.COMPLETED || 0) + (sum.CANCELLED || 0),
                    completed: sum.COMPLETED || 0,
                    pending: sum.PENDING || 0,
                    cancelled: sum.CANCELLED || 0,
                },
                pagination: { page, limit, total: totalCount, totalPages: Math.max(1, Math.ceil(totalCount / limit)) },
            },
        });
    } catch (err) {
        return res.status(500).json({ success: false, message: err.message });
    }
};

// GET /api/data-updates/batches/:batchId  – per-employee status
export const getBatchDetail = async (req, res) => {
    try {
        const grants = await DataUpdateAccess.find({ batchId: req.params.batchId }).sort({ employeeName: 1 }).lean();
        if (!grants.length) return res.status(404).json({ success: false, message: 'Batch not found' });
        return res.json({
            success: true,
            data: {
                batchId: req.params.batchId, scope: grants[0].scope, note: grants[0].note,
                grantedBy: grants[0].grantedBy, createdAt: grants[0].createdAt,
                grants: grants.map((g) => ({
                    grantId: g._id, employeeId: g.employeeId, employeeName: g.employeeName, status: g.status,
                    fields: g.fields, fieldLabels: g.fields.map((k) => FIELD_MAP.get(k)?.label || k),
                    completedAt: g.completedAt, cancelledAt: g.cancelledAt,
                })),
            },
        });
    } catch (err) {
        return res.status(500).json({ success: false, message: err.message });
    }
};

// PATCH /api/data-updates/batches/:batchId/cancel   (optional body.grantId → cancel one employee)
export const cancelDataUpdateAccess = async (req, res) => {
    try {
        const filter = { batchId: req.params.batchId, status: 'PENDING' };
        if (req.body?.grantId) filter._id = req.body.grantId;
        const r = await DataUpdateAccess.updateMany(filter, {
            $set: { status: 'CANCELLED', cancelledAt: new Date(), cancelledBy: { userId: req.user._id, email: req.user.email } },
        });
        if (!r.modifiedCount) return res.status(404).json({ success: false, message: 'No pending access to cancel' });
        return res.json({ success: true, message: `Cancelled ${r.modifiedCount} pending request${r.modifiedCount > 1 ? 's' : ''}` });
    } catch (err) {
        return res.status(500).json({ success: false, message: err.message });
    }
};

/* ═══════════════════════ EMPLOYEE ═══════════════════════ */

const grantView = (g, employeeObj) => ({
    grantId: g._id, batchId: g.batchId, note: g.note, createdAt: g.createdAt,
    grantedBy: g.grantedBy?.name || g.grantedBy?.email || 'HR',
    fields: g.fields.map((k) => {
        const spec = publicField(k);
        return spec ? { ...spec, value: currentValueFor(FIELD_MAP.get(k), employeeObj) } : null;
    }).filter(Boolean),
    // stored values of the fields that decide whether a requested field applies (e.g. "Diploma completed")
    context: Object.fromEntries(
        controllingKeys(g.fields).filter((k) => !g.fields.includes(k))
            .map((k) => [k, currentValueFor(FIELD_MAP.get(k), employeeObj)]),
    ),
});

// GET /api/data-updates/me
export const getMyDataUpdates = async (req, res) => {
    try {
        const [emp, pending, done] = await Promise.all([
            Employee.findById(req.user._id).lean(),
            DataUpdateAccess.find({ employee: req.user._id, status: 'PENDING' }).sort({ createdAt: -1 }).lean(),
            DataUpdateAccess.find({ employee: req.user._id, status: 'COMPLETED' }).sort({ completedAt: -1 }).limit(20).lean(),
        ]);
        return res.json({
            success: true,
            data: {
                pending: pending.map((g) => grantView(g, emp)),
                history: done.map((g) => ({
                    grantId: g._id, completedAt: g.completedAt, grantedBy: g.grantedBy?.name || g.grantedBy?.email || 'HR',
                    fieldLabels: g.fields.map((k) => FIELD_MAP.get(k)?.label || k),
                })),
            },
        });
    } catch (err) {
        return res.status(500).json({ success: false, message: err.message });
    }
};

// POST /api/data-updates/me/:grantId/submit   { values: { "<field key>": value } }
export const submitMyDataUpdate = async (req, res) => {
    try {
        const grant = await DataUpdateAccess.findOne({ _id: req.params.grantId, employee: req.user._id });
        if (!grant) return res.status(404).json({ success: false, message: 'Request not found' });
        if (grant.status !== 'PENDING') {
            return res.status(409).json({ success: false, message: grant.status === 'CANCELLED' ? 'HR has cancelled this request' : 'Already completed' });
        }

        const emp = await Employee.findById(req.user._id);
        if (!emp) return res.status(404).json({ success: false, message: 'Employee not found' });
        const before = emp.toObject();

        const v = validateGrantValues(grant.fields, req.body?.values || {}, before);
        if (!v.ok) {
            return res.status(400).json({ success: false, message: 'Please correct the highlighted fields', errors: v.errors });
        }

        if (v.values.personalEmail && v.values.personalEmail !== emp.personalEmail) {
            const dup = await Employee.exists({ personalEmail: v.values.personalEmail, _id: { $ne: emp._id } });
            if (dup) return res.status(400).json({ success: false, message: 'Please correct the highlighted fields', errors: { personalEmail: 'This e-mail is already used by another employee' } });
        }

        const changes = [];
        for (const [key, value] of Object.entries(v.values)) {
            const spec = FIELD_MAP.get(key);
            emp.set(key, value);
            changes.push({ key, label: spec.label, from: currentValueFor(spec, before), to: displayValue(spec, value) });
        }
        // fields that no longer apply (e.g. diploma details after "Diploma completed = No") are reset, as the form does
        for (const key of v.clear) emp.set(key, FIELD_MAP.get(key).inactiveValue);

        // ── values the form derives itself ──
        const eff = (k) => (k in v.values ? v.values[k] : getByPath(before, k));
        const touched = (k) => grant.fields.includes(k);
        const A = 'address.';
        const SAME = `${A}permanentAddressSameAsCurrent`;
        const CUR = ['currentAddressLine1', 'currentAddressLine2', 'city', 'district', 'state', 'country', 'pincode'];
        const PERMK = ['permanentAddressLine1', 'permanentAddressLine2', 'permanentCity', 'permanentDistrict', 'permanentState', 'permanentCountry', 'permanentPincode'];
        if (eff(SAME) === true && (touched(SAME) || CUR.some((c) => touched(A + c)))) {
            CUR.forEach((c, i) => emp.set(A + PERMK[i], eff(A + c)));
        }
        if (['hasSiblings', 'numberOfBrothers', 'numberOfSisters'].some(touched)) {
            emp.set('totalSiblings', eff('hasSiblings') === true ? (Number(eff('numberOfBrothers')) || 0) + (Number(eff('numberOfSisters')) || 0) : 0);
        }
        const HE = 'education.higherEducation.';
        const UG = ['degree', 'college', 'university', 'graduationYear'];
        if (UG.some((u) => touched(HE + u))) {
            emp.set(`${HE}graduationCompleted`, UG.some((u) => { const x = eff(HE + u); return x !== undefined && x !== null && String(x).trim() !== ''; }));
        }
        emp.lastUpdatedAt = new Date();
        await emp.save({ validateModifiedOnly: true });

        grant.status = 'COMPLETED';
        grant.completedAt = new Date();
        grant.changes = changes;
        await grant.save();

        return res.json({ success: true, message: 'Details updated successfully', data: { grantId: grant._id } });
    } catch (err) {
        if (err.name === 'ValidationError') {
            const errors = {};
            Object.values(err.errors || {}).forEach((e) => { errors[e.path] = e.message; });
            return res.status(400).json({ success: false, message: 'Please correct the highlighted fields', errors });
        }
        return res.status(500).json({ success: false, message: err.message });
    }
};

/* ═══════════════════════ EXCEL EXPORT ═══════════════════════ */

const istFmt = (d) => (d ? new Date(d).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', dateStyle: 'medium', timeStyle: 'short' }) : '');
const STATUS_LABEL = { PENDING: 'Pending', COMPLETED: 'Completed', CANCELLED: 'Cancelled' };
const REPORT_TITLE = { ALL: 'Overall', COMPLETED: 'Completed', CANCELLED: 'Cancelled', PENDING: 'Pending' };
const EXPORT_LIMIT = 20000;
const cellVal = (v) => {
    if (v === null || v === undefined || v === '') return '—';
    if (typeof v === 'object') { try { return JSON.stringify(v); } catch { return String(v); } }
    return String(v);
};

const styleSheet = (ws) => {
    ws.getRow(1).font = { bold: true, color: { argb: 'FFFFFFFF' } };
    ws.getRow(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF002B38' } };
    ws.views = [{ state: 'frozen', ySplit: 1 }];
    ws.eachRow((row) => { row.alignment = { vertical: 'top', wrapText: true }; });
};

// GET /api/data-updates/export?status=ALL|COMPLETED|CANCELLED|PENDING[&batchId=DUA-XXXX]
export const exportDataUpdates = async (req, res) => {
    try {
        const status = String(req.query.status || 'ALL').toUpperCase();
        if (!['ALL', 'COMPLETED', 'CANCELLED', 'PENDING'].includes(status)) {
            return res.status(400).json({ success: false, message: 'status must be ALL, COMPLETED, CANCELLED or PENDING' });
        }
        const batchId = req.query.batchId ? String(req.query.batchId) : '';

        const filter = await batchFilterFromQuery(req.query);
        if (batchId) filter.batchId = batchId;
        if (status !== 'ALL') filter.status = status;

        const grants = await DataUpdateAccess.find(filter)
            .sort({ createdAt: -1, employeeName: 1 }).limit(EXPORT_LIMIT).lean();

        const labelsOf = (keys) => (keys || []).map((k) => FIELD_MAP.get(k)?.label || k);
        const baseRow = (g) => ({
            batchId: g.batchId,
            givenOn: istFmt(g.createdAt),
            givenBy: g.grantedBy?.name || g.grantedBy?.email || '',
            scope: g.scope === 'ALL' ? 'All employees' : 'Selected employees',
            fields: labelsOf(g.fields).join(', '),
            fieldCount: (g.fields || []).length,
            note: g.note || '',
            empId: g.employeeId,
            empName: g.employeeName,
            status: STATUS_LABEL[g.status] || g.status,
            completedOn: istFmt(g.completedAt),
            cancelledOn: istFmt(g.cancelledAt),
            cancelledBy: g.cancelledBy?.email || '',
            updated: g.status === 'COMPLETED' ? (g.changes || []).length : '',
        });

        const wb = new ExcelJS.Workbook();
        wb.creator = 'KIAQ HRMS';
        wb.created = new Date();

        // ── Summary (one row per batch) ──
        const batches = new Map();
        for (const g of grants) {
            let b = batches.get(g.batchId);
            if (!b) {
                b = { ...baseRow(g), total: 0, completed: 0, pending: 0, cancelled: 0, people: [] };
                batches.set(g.batchId, b);
            }
            b.total += 1;
            b.people.push(`${g.employeeId} – ${g.employeeName} (${STATUS_LABEL[g.status] || g.status})`);
            if (g.status === 'COMPLETED') b.completed += 1;
            else if (g.status === 'PENDING') b.pending += 1;
            else if (g.status === 'CANCELLED') b.cancelled += 1;
        }
        const wsSum = wb.addWorksheet('Summary');
        wsSum.columns = [
            { header: 'Batch ID', key: 'batchId', width: 16 },
            { header: 'Given On (IST)', key: 'givenOn', width: 22 },
            { header: 'Given By', key: 'givenBy', width: 24 },
            { header: 'Scope', key: 'scope', width: 20 },
            { header: 'Fields Opened (Selected Options)', key: 'fields', width: 70 },
            { header: 'No. of Fields', key: 'fieldCount', width: 12 },
            { header: 'Note', key: 'note', width: 36 },
            { header: 'Employees', key: 'total', width: 12 },
            { header: 'Employee List (ID – Name – Status)', key: 'peopleList', width: 60 },
            { header: 'Completed', key: 'completed', width: 12 },
            { header: 'Pending', key: 'pending', width: 12 },
            { header: 'Cancelled', key: 'cancelled', width: 12 },
        ];
        for (const b of batches.values()) wsSum.addRow({ ...b, peopleList: b.people.join('\n') });
        if (batches.size) {
            const t = { total: 0, completed: 0, pending: 0, cancelled: 0 };
            for (const b of batches.values()) for (const k of Object.keys(t)) t[k] += b[k];
            const tr = wsSum.addRow({ batchId: `TOTAL (${REPORT_TITLE[status]} report)`, ...t });
            tr.font = { bold: true };
        }
        styleSheet(wsSum);

        // ── Employee sheets ──
        const empCols = [
            { header: 'Batch ID', key: 'batchId', width: 16 },
            { header: 'Given On (IST)', key: 'givenOn', width: 22 },
            { header: 'Given By', key: 'givenBy', width: 24 },
            { header: 'Scope', key: 'scope', width: 20 },
            { header: 'Fields Opened (Selected Options)', key: 'fields', width: 60 },
            { header: 'Note', key: 'note', width: 30 },
            { header: 'Employee ID', key: 'empId', width: 14 },
            { header: 'Employee Name', key: 'empName', width: 26 },
            { header: 'Status', key: 'status', width: 12 },
            { header: 'Completed On (IST)', key: 'completedOn', width: 22 },
            { header: 'Fields Updated', key: 'updated', width: 14 },
            { header: 'Cancelled On (IST)', key: 'cancelledOn', width: 22 },
            { header: 'Cancelled By', key: 'cancelledBy', width: 28 },
        ];
        const addEmpSheet = (name, list) => {
            const ws = wb.addWorksheet(name);
            ws.columns = empCols;
            list.forEach((g) => ws.addRow(baseRow(g)));
            styleSheet(ws);
        };
        if (status === 'ALL') {
            addEmpSheet('All Employees', grants);
            addEmpSheet('Completed', grants.filter((g) => g.status === 'COMPLETED'));
            addEmpSheet('Pending', grants.filter((g) => g.status === 'PENDING'));
            addEmpSheet('Cancelled', grants.filter((g) => g.status === 'CANCELLED'));
        } else {
            addEmpSheet(`${REPORT_TITLE[status]} Employees`, grants);
        }

        // ── Changes (old → new) for completed grants ──
        if (status === 'ALL' || status === 'COMPLETED') {
            const wsCh = wb.addWorksheet('Changes (Old → New)');
            wsCh.columns = [
                { header: 'Batch ID', key: 'batchId', width: 16 },
                { header: 'Employee ID', key: 'empId', width: 14 },
                { header: 'Employee Name', key: 'empName', width: 26 },
                { header: 'Completed On (IST)', key: 'completedOn', width: 22 },
                { header: 'Field', key: 'field', width: 34 },
                { header: 'Old Value', key: 'from', width: 40 },
                { header: 'New Value', key: 'to', width: 40 },
            ];
            for (const g of grants) {
                if (g.status !== 'COMPLETED') continue;
                for (const c of g.changes || []) {
                    wsCh.addRow({
                        batchId: g.batchId, empId: g.employeeId, empName: g.employeeName,
                        completedOn: istFmt(g.completedAt),
                        field: c.label || FIELD_MAP.get(c.key)?.label || c.key,
                        from: cellVal(c.from), to: cellVal(c.to),
                    });
                }
            }
            styleSheet(wsCh);
        }

        const stamp = new Date().toISOString().slice(0, 10);
        const fname = `data-update-access-${REPORT_TITLE[status].toLowerCase()}${batchId ? `-${batchId}` : ''}-${stamp}.xlsx`;
        res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
        res.setHeader('Content-Disposition', `attachment; filename="${fname}"`);
        await wb.xlsx.write(res);
        res.end();
    } catch (err) {
        console.error('exportDataUpdates error:', err);
        if (!res.headersSent) return res.status(500).json({ success: false, message: 'Failed to export report' });
    }
};
