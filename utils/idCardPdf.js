// Official KIAQ ID card artwork for the print PDF (front + back, portrait 156 x 241 pt,
// the same page size as the approved design). Pure drawing code — the caller fetches
// the photo / QR buffers and owns the PDFKit document.
import fs from 'fs';
import path from 'path';
import dayjs from 'dayjs';
import { getDisplayName } from './displayName.js';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC = path.join(__dirname, '../public');

export const ID_CARD_W = 156;
export const ID_CARD_H = 241;

const BG_PATH = path.join(PUBLIC, 'idcard/card-bg.png');
const LOGO_PATH = path.join(PUBLIC, 'idcard/kiaq-logo.png'); // RGBA copy of companylogo.png (keeps transparency)

const INK = '#1B2A35';        // name / body text
const ORANGE = '#F15A24';     // brand orange (QR frame)

export const CARD_COMPANY = {
    email: 'info@kiaq.in',
    website: 'www.kiaq.in',
    emergency: '+91 89259 21401',
    name: 'KIAQ TECHNOLOGIES PVT LTD.,',
    address: [
        'M181, Cactus Corporate,',
        'G Floor, Block B , Tecci Park,',
        'OMR, Sholinganallur,',
        'Chennai 600 119.',
    ],
};

const FONT_FILES = {
    'Card-Regular': 'Poppins-Regular.ttf',
    'Card-Medium': 'Poppins-Medium.ttf',
    'Card-SemiBold': 'Poppins-SemiBold.ttf',
    'Card-Bold': 'Poppins-Bold.ttf',
    'Card-Name-Bold': 'NotoSans-Bold.ttf',      // front name / ID line use the Noto Sans cut of the approved card
    'Card-Name-Regular': 'NotoSans-Regular.ttf',
};

// Registers Poppins on the document; returns the font names to use (falls back to Helvetica)
export const registerCardFonts = (doc) => {
    const ok = Object.values(FONT_FILES).every((f) => fs.existsSync(path.join(PUBLIC, 'fonts', f)));
    if (!ok) {
        return { regular: 'Helvetica', medium: 'Helvetica', semi: 'Helvetica-Bold', bold: 'Helvetica-Bold', nameBold: 'Helvetica-Bold', nameRegular: 'Helvetica' };
    }
    for (const [name, file] of Object.entries(FONT_FILES)) doc.registerFont(name, path.join(PUBLIC, 'fonts', file));
    return { regular: 'Card-Regular', medium: 'Card-Medium', semi: 'Card-SemiBold', bold: 'Card-Bold', nameBold: 'Card-Name-Bold', nameRegular: 'Card-Name-Regular' };
};

// Largest size (<= maxSize) at which `text` fits in maxWidth
const fitSize = (doc, font, text, maxWidth, maxSize, minSize = 6) => {
    let size = maxSize;
    doc.font(font);
    while (size > minSize && doc.fontSize(size).widthOfString(text) > maxWidth) size -= 0.25;
    return size;
};

// Draws `text` centred horizontally with its vertical centre at centerY
const centeredLine = (doc, text, font, size, centerY, color) => {
    doc.font(font).fontSize(size).fillColor(color);
    const h = doc.currentLineHeight();
    doc.text(text, 0, centerY - h / 2, { width: ID_CARD_W, align: 'center', lineBreak: false });
};

// Left-aligned line with its vertical centre at centerY
const leftLine = (doc, text, font, size, x, centerY, color, width = ID_CARD_W - x - 6) => {
    doc.font(font).fontSize(size).fillColor(color);
    const h = doc.currentLineHeight();
    doc.text(text, x, centerY - h / 2, { width, lineBreak: false });
};

const bloodLabel = (bg) => {
    if (!bg) return '—';
    const m = /^(AB|A|B|O)([+-])$/.exec(String(bg).trim());
    return m ? `${m[1]} ${m[2] === '+' ? '+ve' : '-ve'}` : String(bg);
};

const drawBackground = (doc) => {
    if (fs.existsSync(BG_PATH)) {
        doc.image(BG_PATH, 0, 0, { width: ID_CARD_W, height: ID_CARD_H });
    } else {
        doc.rect(0, 0, ID_CARD_W, ID_CARD_H).fill('#EEF0F1');
    }
};

export const drawCardFront = (doc, f, { employee, photoBuffer }) => {
    doc.addPage({ size: [ID_CARD_W, ID_CARD_H], margin: 0 });
    drawBackground(doc);

    // Logo
    if (fs.existsSync(LOGO_PATH)) {
        const w = 62;
        doc.image(LOGO_PATH, (ID_CARD_W - w) / 2, 43, { width: w });
    }

    // Circular photo with dark ring
    const cx = ID_CARD_W / 2, cy = 117, r = 43;
    doc.save();
    doc.circle(cx, cy, r).clip();
    doc.rect(cx - r, cy - r, r * 2, r * 2).fill('#FFFFFF');
    if (photoBuffer) {
        try {
            doc.image(photoBuffer, cx - r, cy - r, {
                width: r * 2, height: r * 2, cover: [r * 2, r * 2], align: 'center', valign: 'center',
            });
        } catch (e) { /* unreadable photo — leave the white circle */ }
    }
    doc.restore();
    doc.circle(cx, cy, r).lineWidth(1.5).strokeColor('#0D2E3B').stroke();

    // Name + employee ID
    const fullName = getDisplayName(employee); // name as per Aadhaar, else first + last name
    const nameSize = fitSize(doc, f.nameBold, fullName, ID_CARD_W - 16, 10, 6.5);
    centeredLine(doc, fullName, f.nameBold, nameSize, 173, INK);
    centeredLine(doc, `Emp ID: ${employee.employeeId || ''}`, f.nameBold, 8.6, 188, INK);
};

export const drawCardBack = (doc, f, { employee, qrBuffer }) => {
    doc.addPage({ size: [ID_CARD_W, ID_CARD_H], margin: 0 });
    drawBackground(doc);

    // Details
    const rows = [
        ['Date Of Birth', employee.dateOfBirth ? dayjs(employee.dateOfBirth).format('DD-MM-YYYY') : '—', 37],
        ['Blood Group', bloodLabel(employee.bloodGroup), 52],
        ['E-Mail', CARD_COMPANY.email, 67.5],
    ];
    for (const [label, value, y] of rows) {
        leftLine(doc, label, f.medium, 7.2, 18.7, y, INK, 54);
        leftLine(doc, ':', f.medium, 7.2, 70.5, y, INK, 6);
        leftLine(doc, value, f.medium, label === 'E-Mail' ? 6.4 : 7.2, 76.8, y, INK, ID_CARD_W - 76.8 - 6);
    }

    // Emergency banner (slate -> orange)
    const by = 80, bh = 12.5;
    const grad = doc.linearGradient(0, 0, ID_CARD_W, 0);
    grad.stop(0, '#243C49').stop(0.5, '#33444F').stop(1, '#EE6A2C');
    doc.rect(0, by, ID_CARD_W, bh).fill(grad);
    centeredLine(doc, `EMERGENCY NO : ${CARD_COMPANY.emergency}`, f.semi, 7.4, by + bh / 2, '#FFFFFF');

    // QR in an orange frame
    const box = 42, bx = (ID_CARD_W - box) / 2, qy = 105;
    doc.rect(bx, qy, box, box).fill('#FFFFFF');
    if (qrBuffer) doc.image(qrBuffer, bx + 3, qy + 3, { width: box - 6, height: box - 6 });
    doc.rect(bx + 0.6, qy + 0.6, box - 1.2, box - 1.2).lineWidth(1.2).strokeColor(ORANGE).stroke();

    // Company block
    const lines = [
        [CARD_COMPANY.name, f.semi],
        ...CARD_COMPANY.address.map((l) => [l, f.medium]),
        [CARD_COMPANY.website, f.medium],
    ];
    let y = 163;
    for (const [text, font] of lines) {
        leftLine(doc, text, font, 7.05, 18.7, y, INK, ID_CARD_W - 24);
        y += 9.5;
    }
};
