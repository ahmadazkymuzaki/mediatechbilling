/**
 * Unified Official Indonesian TTE Visual Stamp Renderer
 *
 * Renders the clean, borderless official e-signature block (Vector QR on left + 5-line
 * official Indonesian TTE statement on right) consistently across:
 *  1. Uploaded PDFs signed via `/admin/digital-signature` (pure PDF vector Form XObject)
 *  2. Formulir Pendaftaran Pelanggan PDF (`registrationFormService.js`)
 *  3. Invoice Tagihan PDF (`invoicePdfService.js` — both `gelombang` and `resmi` templates)
 */
const QRCode = require('qrcode');

const DEFAULT_VERIFY_URL = 'https://tte.komdigi.go.id/verifyPDF';
const COLOR_DARK_HEX = '#1E293B';
const COLOR_BLUE_HEX = '#1D4ED8';

function escapePdfStr(str) {
    return String(str || '')
        .replace(/[^\x20-\x7E]/g, ' ')
        .replace(/\\/g, '\\\\')
        .replace(/\(/g, '\\(')
        .replace(/\)/g, '\\)')
        .replace(/\s+/g, ' ')
        .trim();
}

function truncateClean(str, maxLen) {
    const s = String(str || '').replace(/[^\x20-\x7E]/g, ' ').replace(/\s+/g, ' ').trim();
    if (s.length <= maxLen) return s;
    return s.slice(0, Math.max(1, maxLen - 3)).trim() + '...';
}

/**
 * Generates pure PDF vector drawing commands for a crisp QR code + official 5-line TTE text
 * inside a PDF Form XObject (`/BBox [0 0 w h]`).
 * Fonts expected in Form XObject `/Resources /Font`:
 *   /F1 = Helvetica-Bold
 *   /F2 = Helvetica
 *   /F3 = Helvetica-Oblique
 */
function buildOfficialVectorStampStream({
    width = 250,
    height = 74,
    qrUrl = DEFAULT_VERIFY_URL,
    signerName = 'MEDIATECH DIGITAL',
    issuerOrg = 'MediaTech Digital',
    verifyUrlLabel = DEFAULT_VERIFY_URL
}) {
    const w = Math.max(160, Number(width) || 250);
    const h = Math.max(54, Number(height) || 74);

    // Pure vector QR matrix using `qrcode.create`
    const qrData = QRCode.create(String(qrUrl || DEFAULT_VERIFY_URL), { errorCorrectionLevel: 'M' });
    const count = qrData.modules.size;
    const data = qrData.modules.data;

    const pad = 3;
    const qrSize = Math.min(h - pad * 2, Math.max(44, Math.min(68, w * 0.28)));
    const qrX = pad;
    const qrY = (h - qrSize) / 2;
    const cell = qrSize / count;

    const cmds = ['q'];

    // White quiet background behind QR only (so QR stays scannable on any colored PDF background)
    cmds.push(`1 1 1 rg ${(qrX - 1.5).toFixed(2)} ${(qrY - 1.5).toFixed(2)} ${(qrSize + 3).toFixed(2)} ${(qrSize + 3).toFixed(2)} re f`);

    // Draw dark QR modules (pure crisp vector rectangles, flipped vertically for PDF bottom-left origin)
    cmds.push('0.06 0.09 0.16 rg');
    for (let r = 0; r < count; r++) {
        for (let c = 0; c < count; c++) {
            if (data[r * count + c]) {
                const mx = qrX + c * cell;
                const my = qrY + (count - 1 - r) * cell;
                cmds.push(`${mx.toFixed(2)} ${my.toFixed(2)} ${(cell + 0.08).toFixed(2)} ${(cell + 0.08).toFixed(2)} re f`);
            }
        }
    }

    // Text block on the right of QR (5 official lines, vertically centered with QR)
    const textX = qrX + qrSize + 8;
    const availW = Math.max(80, w - textX - 2);
    const baseFs = Math.min(7.8, Math.max(5.6, Math.min(h / 9.2, availW / 24.5)));
    const nameFs = baseFs * 1.1;
    const lineStep = baseFs * 1.38;
    const totalTextH = lineStep * 4 + nameFs;
    let cursorY = (h + totalTextH) / 2 - baseFs * 0.85;

    const maxChars = Math.max(24, Math.floor(availW / (baseFs * 0.49)));
    const line1 = escapePdfStr('Telah ditandatangani secara elektronik oleh :');
    const line2 = escapePdfStr(truncateClean(signerName || 'MEDIATECH DIGITAL', Math.floor(maxChars * 0.92)));
    const line3 = escapePdfStr(truncateClean(`Menggunakan Sertifikat Elektronik ${issuerOrg || 'MediaTech Digital'}.`, maxChars));
    const line4 = escapePdfStr('Verifikasi dokumen bisa dilakukan melalui :');
    const line5 = escapePdfStr(truncateClean(verifyUrlLabel || DEFAULT_VERIFY_URL, maxChars));

    // Line 1: Italic dark slate
    cmds.push(`BT /F3 ${baseFs.toFixed(2)} Tf 0.12 0.16 0.23 rg ${textX.toFixed(2)} ${cursorY.toFixed(2)} Td (${line1}) Tj ET`);
    cursorY -= lineStep * 1.05;

    // Line 2: Bold royal blue (#1D4ED8 -> 0.114 0.306 0.847)
    cmds.push(`BT /F1 ${nameFs.toFixed(2)} Tf 0.11 0.31 0.85 rg ${textX.toFixed(2)} ${cursorY.toFixed(2)} Td (${line2}) Tj ET`);
    cursorY -= lineStep * 1.05;

    // Line 3: Regular dark slate
    cmds.push(`BT /F2 ${baseFs.toFixed(2)} Tf 0.12 0.16 0.23 rg ${textX.toFixed(2)} ${cursorY.toFixed(2)} Td (${line3}) Tj ET`);
    cursorY -= lineStep;

    // Line 4: Regular dark slate
    cmds.push(`BT /F2 ${baseFs.toFixed(2)} Tf 0.12 0.16 0.23 rg ${textX.toFixed(2)} ${cursorY.toFixed(2)} Td (${line4}) Tj ET`);
    cursorY -= lineStep;

    // Line 5: Italic royal blue
    cmds.push(`BT /F3 ${baseFs.toFixed(2)} Tf 0.11 0.31 0.85 rg ${textX.toFixed(2)} ${cursorY.toFixed(2)} Td (${line5}) Tj ET`);

    cmds.push('Q');
    return cmds.join('\n');
}

/**
 * Draws the exact same official Indonesian TTE visual stamp onto a `PDFKit` document
 * (used by Registration Form PDF and Invoice PDF).
 */
function drawOfficialStampOnPdfKit(doc, {
    x,
    y,
    width = 215,
    qrSize = 52,
    qrPng = null,
    qrUrl = DEFAULT_VERIFY_URL,
    signerName = 'MEDIATECH DIGITAL',
    issuerOrg = 'MediaTech Digital',
    verifyUrlLabel = DEFAULT_VERIFY_URL
}) {
    const gap = 7;
    const textX = x + qrSize + gap;
    const textW = Math.max(90, width - qrSize - gap);

    // Draw crisp QR image (or pure vector QR fallback if qrPng not passed)
    if (qrPng) {
        doc.image(qrPng, x, y, { width: qrSize, height: qrSize });
    } else {
        const qrData = QRCode.create(String(qrUrl || DEFAULT_VERIFY_URL), { errorCorrectionLevel: 'M' });
        const count = qrData.modules.size;
        const cell = qrSize / count;
        doc.save().fillColor('#0F172A');
        for (let r = 0; r < count; r++) {
            for (let c = 0; c < count; c++) {
                if (qrData.modules.data[r * count + c]) {
                    doc.rect(x + c * cell, y + r * cell, cell + 0.05, cell + 0.05).fill();
                }
            }
        }
        doc.restore();
    }

    if (qrUrl) {
        doc.link(x, y, qrSize, qrSize, qrUrl);
    }

    // Scale font cleanly to fit beside QR height
    const baseFs = Math.min(7.1, Math.max(5.5, textW / 23.5));
    const nameFs = baseFs * 1.12;
    const step = baseFs * 1.42;
    const blockH = step * 4 + nameFs;
    let ty = y + Math.max(0, (qrSize - blockH) / 2);

    doc.font('Helvetica-Oblique').fontSize(baseFs).fillColor(COLOR_DARK_HEX)
        .text('Telah ditandatangani secara elektronik oleh :', textX, ty, { width: textW, lineBreak: false, ellipsis: true });
    ty += step * 1.02;

    doc.font('Helvetica-Bold').fontSize(nameFs).fillColor(COLOR_BLUE_HEX)
        .text(String(signerName || 'MEDIATECH DIGITAL'), textX, ty, { width: textW, lineBreak: false, ellipsis: true });
    ty += step * 1.08;

    doc.font('Helvetica').fontSize(baseFs).fillColor(COLOR_DARK_HEX)
        .text(`Menggunakan Sertifikat Elektronik ${issuerOrg || 'MediaTech Digital'}.`, textX, ty, { width: textW, lineBreak: false, ellipsis: true });
    ty += step;

    doc.font('Helvetica').fontSize(baseFs).fillColor(COLOR_DARK_HEX)
        .text('Verifikasi dokumen bisa dilakukan melalui :', textX, ty, { width: textW, lineBreak: false, ellipsis: true });
    ty += step;

    const urlStr = String(verifyUrlLabel || DEFAULT_VERIFY_URL);
    doc.font('Helvetica-Oblique').fontSize(baseFs).fillColor(COLOR_BLUE_HEX)
        .text(urlStr, textX, ty, { width: textW, lineBreak: false, ellipsis: true });
    doc.link(textX, ty - 1, textW, baseFs + 3, urlStr);

    return y + Math.max(qrSize, blockH);
}

module.exports = {
    DEFAULT_VERIFY_URL,
    buildOfficialVectorStampStream,
    drawOfficialStampOnPdfKit
};
