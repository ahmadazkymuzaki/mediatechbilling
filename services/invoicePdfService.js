/**
 * Invoice A4 (PDF) dengan tanda tangan digital: QR verifikasi + tanda tangan sertifikat PDF.
 * Hanya membaca data tagihan; perhitungan tagihan tidak diubah. Satu-satunya tulisan ke database
 * adalah kode verifikasi di tabel baru invoice_signatures.
 */
const { arrearsNoteEnabled } = require('./invoiceBalance');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const PDFDocument = require('pdfkit');
const QRCode = require('qrcode');
const billingManager = require('../config/billing');
const { signPdfBufferAsync } = require('./pdfSignService');
const { drawOfficialStampOnPdfKit, DEFAULT_VERIFY_URL } = require('./digitalSignature/visualStampRenderer');
const reg = require('./registrationFormService');

const IMG_DIR = path.join(__dirname, '..', 'public', 'img');
const MONTHS = ['Januari', 'Februari', 'Maret', 'April', 'Mei', 'Juni', 'Juli', 'Agustus', 'September', 'Oktober', 'November', 'Desember'];
const C = { blue: '#4BA8D3', dark: '#0E5A7C', light: '#48A1CC', pale: '#D3E9F7', ink: '#0B1220', muted: '#5B677A', line: '#1F2937', ok: '#047857', warn: '#B45309', bad: '#B91C1C' };
const W = 595.28, H = 841.89, LEFT = 22, RIGHT = 573;

const dbRun = (sql, p = []) => new Promise((resolve, reject) => billingManager.db.run(sql, p, function (e) { return e ? reject(e) : resolve(this); }));
const dbGet = (sql, p = []) => new Promise((resolve, reject) => billingManager.db.get(sql, p, (e, r) => (e ? reject(e) : resolve(r || null))));

let tableReady = null;
function ensureTable() {
    if (!tableReady) {
        // invoice_key memuat id, nomor, dan fingerprint konten sehingga perubahan isi invoice
        // menghasilkan revisi dokumen & kode verifikasi baru (tidak diam-diam menimpa dokumen lama).
        tableReady = dbRun(`CREATE TABLE IF NOT EXISTS invoice_signatures (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            invoice_key TEXT NOT NULL UNIQUE,
            verify_code TEXT NOT NULL UNIQUE,
            created_at TEXT DEFAULT (datetime('now','+7 hours')),
            revoked INTEGER NOT NULL DEFAULT 0
        )`)
            .then(() => dbRun('ALTER TABLE invoice_signatures ADD COLUMN content_hash TEXT').catch(() => {}))
            .then(() => dbRun('ALTER TABLE invoice_signatures ADD COLUMN revision INTEGER DEFAULT 1').catch(() => {}))
            .catch((e) => { tableReady = null; throw e; });
    }
    return tableReady;
}

const num = (v) => { const n = parseFloat(v); return Number.isFinite(n) ? n : 0; };
const money = (v) => Math.round(num(v)).toLocaleString('id-ID');
const rupiah = (v) => 'Rp ' + money(v);

// tanggal dibaca sebagai teks agar tidak bergeser karena zona waktu server
function dateParts(value) {
    const m = String(value || '').match(/^(\d{4})-(\d{2})-(\d{2})/);
    return m ? { y: +m[1], m: +m[2], d: +m[3], iso: m[0] } : null;
}
const longDate = (value) => { const p = dateParts(value); return p ? `${p.d} ${MONTHS[p.m - 1]} ${p.y}` : '-'; };
const period = (inv) => { const p = dateParts(inv.due_date) || dateParts(inv.created_at); return p ? `${MONTHS[p.m - 1]} ${p.y}` : '-'; };
const todayJakarta = () => new Date(Date.now() + 7 * 3600 * 1000).toISOString().slice(0, 10);

function statusOf(inv) {
    const s = String(inv.status || '').toLowerCase();
    if (s === 'paid') return { code: 'paid', label: 'LUNAS', color: C.ok };
    if (s === 'carried_over') return { code: s, label: 'DIPINDAHKAN', color: C.muted };
    if (s === 'partial' || s === 'partially_paid') return { code: 'partial', label: 'DIBAYAR SEBAGIAN', color: C.dark };
    const due = dateParts(inv.due_date);
    if (s === 'overdue' || (due && due.iso < todayJakarta())) return { code: 'overdue', label: 'TERLAMBAT', color: C.bad };
    return { code: 'unpaid', label: 'BELUM LUNAS', color: C.warn };
}

/** Sama dengan tampilan lama: cetak gabungan tidak menambahkan tunggakan agar tidak terhitung dua kali. */
function totals(invoices) {
    const single = invoices.length === 1;
    const t = { amount: 0, arrears: 0, discount: 0, paid: 0, total: 0, due: 0 };
    for (const inv of invoices) {
        const arrears = single && arrearsNoteEnabled() ? num(inv.arrears_amount) : 0;
        const total = Math.max(0, num(inv.amount) + arrears - num(inv.discount));
        t.amount += num(inv.amount);
        t.arrears += arrears;
        t.discount += num(inv.discount);
        t.total += total;
        t.paid += num(inv.amount_paid);
        t.due += statusOf(inv).code === 'paid' ? 0 : Math.max(0, total - num(inv.amount_paid));
    }
    return t;
}

const customerName = (inv) => inv.customer_name || inv.non_customer_name || '-';
const invoiceContentHash = (invoices) => crypto.createHash('sha256').update(
    JSON.stringify(invoices.map((i) => ({
        id: i.id,
        num: i.invoice_number,
        amt: i.amount,
        disc: i.discount,
        paid: i.amount_paid,
        arr: i.arrears_amount,
        st: i.status,
        due: i.due_date,
        items: i.items
    })))
).digest('hex').slice(0, 12).toUpperCase();
const baseKeyOf = (invoices) => invoices.map((i) => `${i.id}:${i.invoice_number}`).sort().join(',');
const keyOf = (invoices) => `${baseKeyOf(invoices)}#${invoiceContentHash(invoices)}`;

async function signatureFor(invoices) {
    await ensureTable();
    const cHash = invoiceContentHash(invoices);
    const key = keyOf(invoices);
    await dbRun(
        'INSERT OR IGNORE INTO invoice_signatures (invoice_key, verify_code, content_hash) VALUES (?, ?, ?)',
        [key, reg.generateVerifyCode(), cHash]
    );
    return dbGet('SELECT * FROM invoice_signatures WHERE invoice_key = ?', [key]);
}

function logoPath(settings) {
    const named = path.join(IMG_DIR, path.basename(String(settings.logo_filename || settings.logoFilename || 'logo.png')));
    const file = /\.(png|jpe?g)$/i.test(named) && fs.existsSync(named) ? named : path.join(IMG_DIR, 'logo.png');
    return fs.existsSync(file) ? file : null;
}

function itemRows(invoices) {
    const rows = [];
    for (const inv of invoices) {
        let items = inv.items;
        if (typeof items === 'string') { try { items = JSON.parse(items); } catch (_) { items = null; } }
        const multi = invoices.length > 1;
        if (!multi && Array.isArray(items) && items.length) {
            for (const it of items) {
                const qty = num(it.quantity) || 1;
                rows.push({ title: String(it.description || it.name || 'Item'), period: period(inv), speed: '', note: qty > 1 ? `${qty} x ${rupiah(it.price)}` : '', value: it.total !== undefined ? num(it.total) : qty * num(it.price) });
            }
            continue;
        }
        const name = String(inv.package_name || inv.description || 'Internet');
        const speed = inv.package_speed ? String(inv.package_speed) : '';
        const notes = [num(inv.tax_rate) > 0 ? `termasuk PPN ${num(inv.tax_rate)}%` : '',
            multi ? `${inv.invoice_number}, jatuh tempo ${longDate(inv.due_date)}, ${statusOf(inv).label.toLowerCase()}` : ''];
        rows.push({ title: `Layanan ${name}`, period: period(inv), speed, multi, note: notes.filter(Boolean).join('  |  '), value: num(inv.amount) });
    }
    return rows;
}

function polygon(doc, color, ...points) {
    doc.save().polygon(...points).fill(color).restore();
}

function drawHeader(doc, settings, company) {
    polygon(doc, C.pale, [452, 0], [492, 0], [W, 150], [W, 205]);
    polygon(doc, C.dark, [512, 0], [558, 0], [W, 62], [W, 138]);
    polygon(doc, C.light, [498, 38], [540, 38], [W, 118], [W, 182]);
    doc.moveTo(450, 0).lineTo(515, 95).lineTo(576, 95).lineWidth(1.4).stroke(C.dark);
    polygon(doc, C.dark, [0, 40], [270, 40], [306, 86], [270, 132], [0, 132]);
    doc.font('Helvetica-Bold').fontSize(36).fillColor('#ffffff').text('INVOICE', 0, 69, { width: 280, align: 'center', lineBreak: false });
    const logo = logoPath(settings);
    if (logo) doc.image(logo, 326, 62, { fit: [165, 50], align: 'center', valign: 'center' });
    else doc.font('Helvetica-Bold').fontSize(17).fillColor(C.dark).text(company.name, 320, 76, { width: 180, align: 'center' });
}

function drawMeta(doc, invoices) {
    const first = invoices[0];
    const pair = (x, y, label, labelW, value, valueW, align) => {
        doc.font('Helvetica').fontSize(9.5).fillColor(C.ink).text(label, x, y, { width: labelW, lineBreak: false });
        doc.text(':', x + labelW, y, { lineBreak: false });
        doc.font('Helvetica-Bold').text(value, x + labelW + 12, y, { width: valueW, align: align || 'left' });
        return doc.y;
    };
    polygon(doc, '#E6F3FB', [0, 160], [96, 160], [128, 204], [96, 248], [0, 248]);
    polygon(doc, C.pale, [0, 204], [66, 204], [44, 232], [0, 232]);
    const many = invoices.length > 1;
    pair(LEFT, 168, many ? 'Jumlah Invoice' : 'No. Invoice', 82, many ? `${invoices.length} tagihan` : String(first.invoice_number), 150, 'right');
    pair(LEFT, 188, 'Tgl. Invoice', 82, longDate(many ? todayJakarta() : first.created_at), 150, 'right');
    const dues = invoices.map((i) => dateParts(i.due_date)).filter(Boolean).map((p) => p.iso).sort();
    pair(LEFT, 216, 'JATUH TEMPO', 82, longDate(dues[0]).toUpperCase(), 150, 'right');
    doc.rect(LEFT - 5, 210, 256, 21).lineWidth(1.6).stroke(C.line);

    let y = 168;
    const rows = [['Nama Pelanggan', customerName(first)], ['ID Pelanggan', first.customer_username || '-'], ['No. Telepon', first.customer_phone || '-'], ['Alamat', first.customer_address || '-']];
    for (const [label, value] of rows) y = pair(300, y, label, 80, String(value).slice(0, 220), RIGHT - 392, 'left') + 4;
    return Math.max(y, 240);
}

function drawPaymentAndFooter(doc, settings, company, invoices) {
    polygon(doc, C.light, [0, 690], [24, 690], [116, H], [74, H]);
    polygon(doc, C.dark, [0, 742], [62, H], [20, H], [0, 808]);
    doc.moveTo(18, 749).lineTo(72, 749).lineTo(125, H).lineWidth(1.4).stroke(C.dark);

    doc.font('Helvetica').fontSize(8.5).fillColor(C.ink).text('CARA PEMBAYARAN', 44, 652, { characterSpacing: 1, lineBreak: false });
    let y = 666;
    if (settings.payment_account_number) {
        doc.font('Helvetica-Bold').fontSize(10).text(`a.n. ${settings.payment_account_holder || company.name}`, 44, y, { width: 220 });
        y = doc.y + 3;
        doc.font('Helvetica').fontSize(9).text(`${settings.payment_bank_name || 'Bank'} : `, 58, y, { continued: true })
            .font('Helvetica-Bold').text(String(settings.payment_account_number));
        y = doc.y + 4;
    }
    if (settings.payment_cash_address) {
        doc.font('Helvetica').fontSize(8).fillColor(C.muted)
            .text(`Tunai: ${settings.payment_cash_address}${settings.payment_cash_hours ? ' (' + settings.payment_cash_hours + ')' : ''}`, 58, y, { width: 200, height: 50, ellipsis: true });
    }

    polygon(doc, '#E8F3FA', [278, 701], [312, 672], [RIGHT, 672], [RIGHT, 732], [312, 732]);
    const wa = company.phone ? ` Konfirmasi bisa ke WhatsApp ${company.phone}.` : '';
    const note = String(settings.invoice_notes || '').trim();
    doc.font('Helvetica').fontSize(7.5).fillColor(C.ink)
        .text(`${note || 'Mohon simpan bukti pembayaran Anda.'} Cantumkan nomor invoice saat konfirmasi pembayaran.${wa}`, 316, 679, { width: 248, height: 48, ellipsis: true, align: 'justify' });

    drawFooter(doc, company);
}

function drawFooter(doc, company) {
    const edge = 580, white = '#ffffff';
    polygon(doc, C.blue, [166, 803], [200, 761], [W, 761], [W, H], [198, H]);
    doc.moveTo(296, 770).lineTo(296, 830).lineWidth(1.4).stroke(white);

    const brand = company.name.split(' ')[0];
    doc.font('Helvetica-BoldOblique');
    const brandSize = Math.min(15, (88 / doc.fontSize(15).widthOfString(brand)) * 15);
    doc.fontSize(brandSize).fillColor(white).text(brand, 192, 789, { width: 98, align: 'center', lineBreak: false });
    const site = String(company.website || '').replace(/^https?:\/\//, '').replace(/\/$/, '');
    if (site) doc.font('Helvetica').fontSize(6.4).text(site, 192, 806, { width: 98, align: 'center', lineBreak: false });

    doc.font('Helvetica-Bold').fontSize(15).fillColor(white).text(company.name, 306, 769, { width: edge - 306, align: 'right', height: 18, ellipsis: true });
    // alamat panjang dipenggal di koma yang membuat dua baris paling seimbang
    let address = String(company.address || '').toUpperCase();
    const parts = address.split(', ');
    doc.font('Helvetica').fontSize(6.6);
    if (parts.length > 1 && doc.widthOfString(address, { characterSpacing: 0.3 }) > 236) {
        const lines = parts.slice(1).map((_, i) => [parts.slice(0, i + 1).join(', ') + ',', parts.slice(i + 1).join(', ')]);
        address = lines.sort((p, q) => Math.max(p[0].length, p[1].length) - Math.max(q[0].length, q[1].length))[0].join('\n');
    }
    doc.font('Helvetica').fontSize(6.6)
        .text(address, edge - 236, 790, { width: 236, align: 'right', characterSpacing: 0.3, lineGap: 1.6, height: 20, ellipsis: true });

    // baris kontak disusun dari kanan agar tetap rata dengan nama dan alamat
    let x = edge;
    const contact = (value, icon) => {
        if (!value) return;
        doc.font('Helvetica').fontSize(6.8);
        x -= doc.widthOfString(String(value));
        doc.fillColor(white).text(String(value), x, 820, { lineBreak: false });
        x -= 13;
        icon(x + 5, 822.6);
        x -= 9;
    };
    contact(company.email, (cx, cy) => {
        doc.rect(cx - 4.5, cy - 3.2, 9, 6.4).fill(white);
        doc.moveTo(cx - 4.5, cy - 3.2).lineTo(cx, cy + 0.6).lineTo(cx + 4.5, cy - 3.2).lineWidth(0.8).stroke(C.blue);
    });
    contact(company.phone, (cx, cy) => {
        doc.circle(cx, cy, 4.6).fill(white);
        doc.save().translate(cx - 3, cy - 3).scale(0.25)
            .path('M6.6 10.8c1.4 2.8 3.8 5.1 6.6 6.6l2.2-2.2c.3-.3.7-.4 1-.2 1.1.4 2.300.6 3.600.6.6 0 1 .4 1 1V20c0 .6-.4 1-1 1C10.600 21 3 13.400 3 4c0-.6.4-1 1-1h3.500c.6 0 1 .4 1 1 0 1.300.2 2.500.6 3.600.1.3 0 .7-.2 1z')
            .fill(C.blue).restore();
    });
}

function render(invoices, settings, company, signature) {
    return new Promise((resolve, reject) => {
        const doc = new PDFDocument({ size: 'A4', margin: 0, info: { Title: `Invoice ${invoices.map((i) => i.invoice_number).join(', ')}`, Author: company.name } });
        const chunks = [];
        doc.on('data', (c) => chunks.push(c));
        doc.on('end', () => resolve(Buffer.concat(chunks)));
        doc.on('error', reject);
        try {
            drawHeader(doc, settings, company);
            let y = drawMeta(doc, invoices) + 24;

            doc.rect(LEFT, y, RIGHT - LEFT, 28).lineWidth(1.6).stroke(C.line);
            const periods = [...new Set(invoices.map(period))];
            doc.font('Helvetica-Bold').fontSize(10).fillColor(C.ink)
                .text('Ringkasan Tagihan Bulanan', LEFT + 8, y + 9.5, { lineBreak: false })
                .text((periods.length > 1 ? `${periods.length} BULAN` : periods[0]).toUpperCase(), 300, y + 9.5, { width: RIGHT - 308, align: 'right', lineBreak: false });
            y += 42;

            const value = (v, yy, bold, color) => {
                doc.font(bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(9.5).fillColor(color || C.ink)
                    .text('Rp.', 436, yy, { lineBreak: false })
                    .text(v, 466, yy, { width: RIGHT - 472, align: 'right', lineBreak: false });
            };
            const ensure = (height, limit) => {
                if (y + height <= limit) return;
                doc.addPage();
                doc.font('Helvetica').fontSize(8).fillColor(C.muted)
                    .text(`Lanjutan invoice ${customerName(invoices[0])} (${invoices[0].customer_username || '-'})`, LEFT + 8, 26, { lineBreak: false });
                y = 50;
            };

            for (const item of itemRows(invoices)) {
                const row = { ...item, title: item.multi ? `${item.title} - ${item.period}` : item.title, note: [item.speed, item.note].filter(Boolean).join('  |  ') };
                doc.font('Helvetica').fontSize(9.5);
                const titleH = doc.heightOfString(row.title, { width: 380 });
                const height = titleH + (row.note ? 11 : 0) + 8;
                ensure(height, 740);
                doc.font('Helvetica').fontSize(9.5).fillColor(C.ink).text(row.title, LEFT + 8, y, { width: 380 });
                value(money(row.value), y);
                if (row.note) doc.font('Helvetica').fontSize(7.5).fillColor(C.muted).text(row.note, LEFT + 8, y + titleH + 1, { width: 400, height: 9, ellipsis: true });
                y += height;
            }

            const t = totals(invoices);
            const extra = [];
            if (t.arrears > 0) extra.push(['Kekurangan bulan lalu', money(t.arrears)]);
            if (t.discount > 0) extra.push(['Kompensasi', '-' + money(t.discount)]);
            // tagihan berstatus lunas bisa tidak punya amount_paid; angka dibayar harus cocok dengan sisa
            const paid = t.total - t.due;
            const settled = paid > 0;
            // totals (+ stempel) dan blok tanda tangan harus berada di atas area pembayaran
            ensure(extra.length * 16 + (settled ? 50 : 20) + 150, 646);
            for (const [label, v] of extra) {
                doc.font('Helvetica').fontSize(9.5).fillColor(C.ink).text(label, LEFT + 8, y, { lineBreak: false });
                value(v, y);
                y += 16;
            }
            doc.moveTo(LEFT, y + 4).lineTo(RIGHT, y + 4).lineWidth(0.8).stroke(C.line);
            y += 18;
            const totalTop = y;
            const totalLine = (label, v, color) => {
                doc.font('Helvetica-Bold').fontSize(9.5).fillColor(color || C.ink).text(label, 270, y, { width: 150, align: 'right', lineBreak: false }).text(':', 424, y, { lineBreak: false });
                value(v, y, true, color);
                y += 16;
            };
            totalLine('TOTAL TAGIHAN', money(t.total));
            if (settled) {
                totalLine('SUDAH DIBAYAR', money(paid), C.ok);
                totalLine('SISA TAGIHAN', money(t.due));
            }

            if (invoices.length === 1) {
                const st = statusOf(invoices[0]);
                doc.save().rotate(-6, { origin: [100, totalTop + 18] });
                doc.roundedRect(34, totalTop + 4, 140, 28, 4).lineWidth(2).stroke(st.color);
                doc.font('Helvetica-Bold').fontSize(st.label.length > 11 ? 11 : 14).fillColor(st.color).text(st.label, 34, totalTop + (st.label.length > 11 ? 13 : 12), { width: 140, align: 'center', lineBreak: false });
                doc.restore();
                if (st.code === 'paid' && dateParts(invoices[0].payment_date)) {
                    doc.font('Helvetica').fontSize(8).fillColor(C.muted).text(`Dibayar ${longDate(invoices[0].payment_date)}`, 34, totalTop + 40, { width: 140, align: 'center', lineBreak: false });
                }
                const noteText = String(invoices[0].notes || '').trim();
                if (noteText) doc.font('Helvetica').fontSize(8).fillColor(C.muted).text('Catatan: ' + noteText, LEFT + 8, totalTop + 60, { width: 300, height: 40, ellipsis: true });
            }

            const sx = 326, sw = 240;
            let sy = Math.min(Math.max(y + 14, 488), 516);
            const invDateLabel = longDate(invoices.length > 1 ? todayJakarta() : invoices[0].created_at);
            doc.font('Helvetica').fontSize(8.5).fillColor(C.ink).text(invDateLabel, sx, sy, { width: sw, lineBreak: false });
            doc.font('Helvetica-Bold').fontSize(9.2).fillColor(C.ink).text('Finance & Billing', sx, sy + 12, { width: sw, lineBreak: false });
            drawOfficialStampOnPdfKit(doc, {
                x: sx,
                y: sy + 28,
                width: sw,
                qrSize: 54,
                qrPng: signature.qr,
                qrUrl: signature.url,
                signerName: company.name,
                issuerOrg: company.name,
                verifyUrlLabel: DEFAULT_VERIFY_URL
            });
            const finY = sy + 90;
            doc.font('Helvetica-Bold').fontSize(9.2).fillColor(C.ink).text(company.name, sx, finY, { width: sw, ellipsis: true, lineBreak: false });
            const finW = Math.min(sw, doc.widthOfString(company.name));
            doc.moveTo(sx, finY + 11).lineTo(sx + finW, finY + 11).lineWidth(0.9).strokeColor(C.ink).stroke();
            doc.font('Helvetica').fontSize(7.8).fillColor(C.muted).text('Divisi Finance', sx, finY + 14, { width: sw, lineBreak: false });

            drawPaymentAndFooter(doc, settings, company, invoices);
            doc.end();
        } catch (e) {
            reject(e);
        }
    });
}

/* ---------- template "resmi": kop teks, tabel biru tua, kotak verifikasi ---------- */
const NAVY = '#102A43', RULE = '#C7D0DD', GRAY = '#5B677A';

function renderFormal(invoices, settings, company, signature) {
    return new Promise((resolve, reject) => {
        const doc = new PDFDocument({ size: 'A4', margin: 0, bufferPages: true, info: { Title: `Invoice ${invoices.map((i) => i.invoice_number).join(', ')}`, Author: company.name } });
        const chunks = [];
        doc.on('data', (c) => chunks.push(c));
        doc.on('end', () => resolve(Buffer.concat(chunks)));
        doc.on('error', reject);
        try {
            const L = 51, R = 545;
            const many = invoices.length > 1;
            const first = invoices[0];
            const text = (value, x, y, o = {}) => {
                doc.font(o.font || (o.bold ? 'Helvetica-Bold' : 'Helvetica')).fontSize(o.size || 9.5).fillColor(o.color || NAVY)
                    .text(String(value), x, y, { width: o.width, align: o.align, lineBreak: o.wrap === true, characterSpacing: o.spacing || 0, height: o.height, ellipsis: o.height ? true : undefined });
            };
            const rule = (y, x1 = L, x2 = R, color = RULE, width = 1) => doc.moveTo(x1, y).lineTo(x2, y).lineWidth(width).stroke(color);
            const heading = (label, x1, x2, y) => { text(label, x1, y, { bold: true, size: 9, spacing: 0.4 }); rule(y + 16, x1, x2); };

            text(company.name, L, 52, { bold: true, size: 20, width: 330, height: 24 });
            text(company.address, L, 78, { color: GRAY, size: 9, width: 330, height: 11 });
            text([company.phone && 'WhatsApp: ' + company.phone, company.email].filter(Boolean).join('  ·  '), L, 91, { color: GRAY, size: 9, width: 330, height: 11 });
            text('INVOICE', 345, 53, { bold: true, size: 23, spacing: 2, width: R - 345, align: 'right' });
            if (!many) {
                const st = statusOf(first);
                doc.font('Helvetica-Bold').fontSize(9.5);
                const w = Math.max(58, doc.widthOfString(st.label) + 22);
                doc.rect(R - w, 81, w, 20).lineWidth(1).stroke(st.color);
                text(st.label, R - w, 87, { bold: true, color: st.color, width: w, align: 'center' });
                if (st.code === 'paid' && dateParts(first.payment_date)) text('Dibayar ' + longDate(first.payment_date), 345, 106, { bold: true, color: st.color, size: 9, width: R - 345, align: 'right' });
            }
            rule(129, L, R, NAVY, 2);

            heading('TAGIHAN KEPADA', L, 286, 147);
            heading('DETAIL INVOICE', 310, R, 147);
            // nilai panjang (alamat) boleh turun baris
            const column = (rows, x, valueX, width) => {
                let y = 173;
                for (const [label, value, mono] of rows) {
                    text(label, x, y, { color: GRAY });
                    doc.font(mono ? 'Courier-Bold' : 'Helvetica-Bold').fontSize(9.5).fillColor(NAVY).text(String(value).slice(0, 200), valueX, y, { width });
                    y = Math.max(y + 19.5, doc.y + 8);
                }
                return y;
            };
            const periods = [...new Set(invoices.map(period))];
            const dues = invoices.map((i) => dateParts(i.due_date)).filter(Boolean).map((p) => p.iso).sort();
            const left = column([['Nama Pelanggan', customerName(first)], ['ID Pelanggan', first.customer_username || '-', true], ['No. Telepon', first.customer_phone || '-'], ['Alamat', first.customer_address || '-']], L, 140, 146);
            const right = column([['No. Invoice', many ? `${invoices.length} tagihan` : first.invoice_number, !many], ['Tgl. Invoice', longDate(many ? todayJakarta() : first.created_at)],
                ['Jatuh Tempo', longDate(dues[0])], ['Periode Tagihan', periods.length > 1 ? `${periods.length} bulan` : periods[0]]], 310, 399, R - 399);

            let y = Math.max(left, right) + 4;
            const tableHead = () => {
                doc.rect(L, y, R - L, 28).fill(NAVY);
                text('DESKRIPSI LAYANAN', 60, y + 10, { bold: true, size: 9, color: '#ffffff' });
                text('PERIODE', 337, y + 10, { bold: true, size: 9, color: '#ffffff' });
                text('JUMLAH', 440, y + 10, { bold: true, size: 9, color: '#ffffff', width: 95, align: 'right' });
                y += 28;
            };
            const newPage = () => { doc.addPage(); y = 51; };
            text('Ringkasan Tagihan Bulanan', L, y, { bold: true, size: 12 });
            y += 22;
            tableHead();
            for (const row of itemRows(invoices)) {
                const note = [row.speed && 'Kecepatan: ' + row.speed, row.note].filter(Boolean).join('  |  ');
                doc.font('Helvetica-Bold').fontSize(10);
                const titleH = doc.heightOfString(row.title, { width: 265 });
                const noteH = note ? doc.font('Helvetica').fontSize(8.5).heightOfString(note, { width: 265 }) + 4 : 0;
                if (y + titleH + noteH + 22 > 760) { newPage(); tableHead(); }
                doc.font('Helvetica-Bold').fontSize(10).fillColor(NAVY).text(row.title, 60, y + 11, { width: 265 });
                if (note) doc.font('Helvetica').fontSize(8.5).fillColor(GRAY).text(note, 60, y + 15 + titleH, { width: 265 });
                text(row.period.toUpperCase(), 337, y + 11, { size: 10 });
                text('Rp ' + money(row.value), 440, y + 11, { bold: true, size: 10, width: 95, align: 'right' });
                y += titleH + noteH + 22;
                rule(y);
            }

            const t = totals(invoices);
            const paid = t.total - t.due;
            const lines = [];
            if (t.arrears > 0) lines.push(['Kekurangan Bulan Lalu', money(t.arrears)]);
            if (t.discount > 0) lines.push(['Kompensasi', '-' + money(t.discount)]);
            lines.push(['Total Tagihan', money(t.total)]);
            if (paid > 0) lines.push(['Sudah Dibayar', money(paid), C.ok]);
            if (y + 14 + lines.length * 25 + 40 > 760) newPage();
            y += 22;
            const line = (label, value, color, size) => {
                text(label, 270, y, { bold: true, size, color: color || NAVY, width: 167, align: 'right' });
                text('Rp ' + value, 440, y, { bold: true, size, color: color || NAVY, width: 95, align: 'right' });
            };
            for (const [label, value, color] of lines) { line(label, value, color, 10); y += 25; }
            rule(y - 6, 288, R, NAVY, 2);
            y += 5;
            line('Sisa Tagihan', money(t.due), null, 11);
            y += 22;
            rule(y, 288, R, NAVY, 2);
            const note = String(first.notes || '').trim();
            if (!many && note) text('Catatan: ' + note, L, y - 40, { color: GRAY, size: 8.5, width: 220, wrap: true, height: 40 });

            if (y > 566) newPage();
            heading('CARA PEMBAYARAN', L, 325, 580);
            heading('VERIFIKASI ELEKTRONIK', 345, R, 580);
            let py = 605;
            const flow = (parts, options = {}) => {
                parts.forEach(([value, bold], i) => {
                    doc.font(bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(9).fillColor(NAVY)
                        .text(value, i ? undefined : 62, i ? undefined : py, { width: 258, continued: i < parts.length - 1, ...options });
                });
                py = doc.y + 4;
            };
            if (settings.payment_account_number) {
                flow([[`Transfer Bank ${settings.payment_bank_name || ''}: `, true], [String(settings.payment_account_number), false]]);
                flow([['a.n. ', true], [String(settings.payment_account_holder || company.name), false]]);
            }
            if (settings.payment_cash_address) flow([['Tunai: ', true], [`${settings.payment_cash_address}${settings.payment_cash_hours ? ' (' + settings.payment_cash_hours + ')' : ''}`, false]]);
            const info = String(settings.invoice_notes || '').trim() || 'Mohon simpan bukti pembayaran Anda.';
            doc.font('Helvetica').fontSize(9).fillColor(GRAY).text(`${info} Cantumkan nomor invoice saat konfirmasi pembayaran.${company.phone ? ' Konfirmasi bisa ke WhatsApp ' + company.phone + '.' : ''}`, 62, py + 3, { width: 258, lineGap: 2.5, height: 62, ellipsis: true });
            doc.rect(L, 601, 2.5, Math.min(Math.max(doc.y, 680), 736) - 601).fill(NAVY);

            const fSx = 345, fSw = R - 345;
            text(longDate(many ? todayJakarta() : first.created_at), fSx, 604, { size: 8.2, color: NAVY, width: fSw });
            text('Finance & Billing', fSx, 616, { bold: true, size: 8.8, color: NAVY, width: fSw });
            drawOfficialStampOnPdfKit(doc, {
                x: fSx,
                y: 632,
                width: fSw,
                qrSize: 52,
                qrPng: signature.qr,
                qrUrl: signature.url,
                signerName: company.name,
                issuerOrg: company.name,
                verifyUrlLabel: DEFAULT_VERIFY_URL
            });
            const fNameY = 694;
            text(company.name, fSx, fNameY, { bold: true, size: 9, color: NAVY, width: fSw, height: 11 });
            doc.font('Helvetica-Bold').fontSize(9);
            const fNameW = Math.min(fSw, doc.widthOfString(company.name));
            doc.moveTo(fSx, fNameY + 11).lineTo(fSx + fNameW, fNameY + 11).lineWidth(0.9).strokeColor(NAVY).stroke();
            text('Divisi Finance', fSx, fNameY + 15, { size: 7.8, color: GRAY, width: fSw });

            rule(747);
            doc.font('Helvetica-Bold').fontSize(9);
            const nameW = doc.widthOfString(company.name);
            doc.font('Helvetica').fontSize(9);
            const tail = company.address ? '  —  ' + company.address : '';
            const start = Math.max(L, (595.28 - nameW - doc.widthOfString(tail)) / 2);
            text(company.name, start, 756, { bold: true, size: 9 });
            text(tail, start + nameW, 756, { size: 9, color: GRAY, width: R - start - nameW, height: 11 });
            text([company.phone, company.email, company.website].filter(Boolean).join('  |  '), L, 770, { size: 9, color: GRAY, width: R - L, align: 'center', height: 11 });
            rule(784);

            const range = doc.bufferedPageRange();
            for (let i = 0; i < range.count; i++) {
                doc.switchToPage(range.start + i);
                text(`Invoice ${many ? 'gabungan' : first.invoice_number}  ·  ${company.name}`, L, 797, { size: 7.5, color: GRAY });
                text(`Page ${i + 1} of ${range.count}`, 400, 797, { size: 7.5, color: GRAY, width: R - 400, align: 'right' });
            }
            doc.end();
        } catch (e) {
            reject(e);
        }
    });
}

const TEMPLATES = { gelombang: render, resmi: renderFormal };

/** Satu invoice, atau beberapa invoice milik pelanggan yang sama. */
async function build(invoices, baseUrl = '', template = '') {
    const settings = require('../config/settingsManager').getSettingsWithCache() || {};
    const company = reg.getCompanyProfile();
    company.name = String(company.name).toUpperCase();
    const row = await signatureFor(invoices);
    const base = String(reg.getVerifyBaseUrl() || baseUrl).replace(/\/$/, '');
    const url = `${base}/verify/invoice/${row.verify_code}`;
    const qr = await QRCode.toBuffer(url, { margin: 1, width: 320, errorCorrectionLevel: 'M', color: { dark: '#0B1220', light: '#FFFFFF' } });
    // pilihan per cetak, lalu pilihan di Pengaturan, lalu gelombang
    const draw = [template, settings.invoice_template].map((k) => Object.prototype.hasOwnProperty.call(TEMPLATES, k) && TEMPLATES[k]).find(Boolean) || render;
    const pdf = await draw(invoices, settings, company, { qr, url });
    const invNumbers = invoices.map((i) => i.invoice_number).join(', ');
    const name = invoices.length === 1 ? invoices[0].invoice_number : `gabungan-${invoices.length}`;
    const outFilename = `Invoice-${String(name).replace(/[^A-Za-z0-9-]/g, '-')}.pdf`;
    const signed = await signPdfBufferAsync(pdf, {
        docType: 'invoice',
        docNumber: invNumbers.slice(0, 120),
        docTitle: `Invoice Tagihan ${invNumbers}`.slice(0, 180),
        filename: outFilename,
        invoiceId: invoices.length === 1 ? invoices[0].id : null,
        customerId: invoices[0] && invoices[0].customer_id ? invoices[0].customer_id : null,
        reason: `Invoice ${invNumbers}`.slice(0, 200),
        name: company.name,
        commonName: company.name,
        contactInfo: company.email || '-',
        persistFiles: false
    });
    return { buffer: signed, filename: outFilename };
}

/** Kirim PDF ke browser. false bila gagal, agar pemanggil memakai tampilan cetak lama. */
async function send(req, res, invoices) {
    try {
        const { buffer, filename } = await build(invoices, `${req.protocol}://${req.get('host')}`, String((req.query && req.query.template) || ''));
        res.set({ 'Content-Type': 'application/pdf', 'Content-Disposition': `inline; filename="${filename}"`, 'Cache-Control': 'private, no-store' });
        res.send(buffer);
        return true;
    } catch (e) {
        require('../config/logger').error('[INVOICE-PDF] ' + e.message);
        return false;
    }
}

/** Halaman publik /verify/invoice/:code: nilai dan status terkini. */
async function verify(rawCode) {
    const code = String(rawCode || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
    if (code.length !== 16) return { valid: false, reason: 'format' };
    await ensureTable();
    const sig = await dbGet('SELECT * FROM invoice_signatures WHERE verify_code = ?', [code]);
    if (!sig) return { valid: false, reason: 'not_found' };
    if (sig.revoked) return { valid: false, reason: 'revoked' };
    const invoices = [];
    const rawKeyPart = String(sig.invoice_key || '').split('#')[0];
    for (const part of rawKeyPart.split(',')) {
        const [id, number] = [part.slice(0, part.indexOf(':')), part.slice(part.indexOf(':') + 1)];
        const inv = await billingManager.getInvoiceById(id);
        if (!inv || inv.invoice_number !== number) return { valid: false, reason: 'invoice_missing' };
        invoices.push(inv);
    }
    const t = totals(invoices);
    return {
        valid: true,
        codeLabel: reg.formatVerifyCode(code),
        customer: reg.maskName(customerName(invoices[0])),
        signer: reg.getCompanyProfile().name,
        total: rupiah(t.total),
        due: rupiah(t.due),
        invoices: invoices.map((i) => ({ number: i.invoice_number, period: period(i), status: statusOf(i).label, amount: rupiah(totals([i]).total) }))
    };
}

module.exports = { build, send, verify, totals, statusOf };
