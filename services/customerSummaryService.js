// Ringkasan 1 pelanggan (PDF dan Excel) dibuat di server dari data database, bukan tangkapan layar.
// Sengaja tidak memuat kata sandi apa pun (portal, PPPoE) dan NIK disamarkan sebagian.
const PDFDocument = require('pdfkit');
const ExcelJS = require('exceljs');
const { dbGet, dbAll } = require('./dbService');
const registrationForm = require('./registrationFormService');
const { loadModemInfo } = require('./customerModemInfo');

const BLUE = '#1d4ed8';
const INK = '#0f172a';
const MUTED = '#64748b';
const LINE = '#e2e8f0';
const SOFT = '#f1f5f9';
const GREEN = '#15803d';
const RED = '#b91c1c';
const AMBER = '#b45309';

const MONTHS = ['Januari', 'Februari', 'Maret', 'April', 'Mei', 'Juni', 'Juli', 'Agustus', 'September', 'Oktober', 'November', 'Desember'];
const STATUS = { active: 'Aktif', suspended: 'Isolir', inactive: 'Nonaktif', pending: 'Menunggu' };
const INVOICE_STATUS = { paid: 'Lunas', unpaid: 'Belum Lunas', partial: 'Cicilan', partially_paid: 'Cicilan', overdue: 'Terlambat', void: 'Void', cancelled: 'Dibatalkan', carried_over: 'Dipindahkan' };

// Teks aman untuk font bawaan PDF (Latin-1).
const clean = (value, fallback = '-') => {
    if (value === null || value === undefined) return fallback;
    const text = String(value)
        .replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/[–—]/g, '-')
        .replace(/[\r\t]+/g, ' ').replace(/[^\n\x20-\x7E -ÿ]/g, '?').replace(/ {2,}/g, ' ').trim();
    return text || fallback;
};
const rupiah = (n) => (Number.isFinite(Number(n)) ? 'Rp ' + Math.round(Number(n)).toLocaleString('id-ID') : '-');
const date = (value) => {
    if (!value) return '-';
    const m = String(value).match(/^(\d{4})-(\d{2})-(\d{2})/);
    if (m) return `${parseInt(m[3], 10)} ${MONTHS[parseInt(m[2], 10) - 1]} ${m[1]}`;
    const d = new Date(value);
    return Number.isNaN(d.getTime()) ? '-' : `${d.getDate()} ${MONTHS[d.getMonth()]} ${d.getFullYear()}`;
};
const period = (value) => {
    const m = String(value || '').match(/^(\d{4})-(\d{2})/);
    return m ? `${MONTHS[parseInt(m[2], 10) - 1]} ${m[1]}` : '-';
};
const maskNik = (nik) => {
    const v = String(nik || '').replace(/\s+/g, '');
    return v.length > 8 ? `${v.slice(0, 4)}${'*'.repeat(v.length - 7)}${v.slice(-3)}` : (v || '-');
};
const wibNow = () => new Intl.DateTimeFormat('id-ID', {
    timeZone: 'Asia/Jakarta', day: 'numeric', month: 'long', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false
}).format(new Date()).replace(/\./g, '.') + ' WIB';

async function optional(sql, params) {
    try { return await dbGet(sql, params); } catch (_) { return null; }
}

async function loadSummary(customerId) {
    const c = await dbGet(`
        SELECT c.*, p.name AS pkg_name, p.speed AS pkg_speed, p.price AS pkg_price, p.tax_rate AS pkg_tax_rate
        FROM customers c LEFT JOIN packages p ON p.id = c.package_id WHERE c.id = ?`, [customerId]);
    if (!c) return null;

    const [area, router, odp, olt] = await Promise.all([
        c.coverage_area_id ? optional('SELECT name FROM coverage_areas WHERE id = ?', [c.coverage_area_id]) : null,
        c.router_id ? optional('SELECT name FROM routers WHERE id = ?', [c.router_id]) : null,
        c.odp_id ? optional('SELECT name FROM odps WHERE id = ?', [c.odp_id]) : null,
        c.olt_id ? optional('SELECT name FROM olt_devices WHERE id = ?', [c.olt_id]) : null
    ]);
    const modem = (await loadModemInfo([c])).get(c.id) || {};

    const invoices = await dbAll(`
        SELECT invoice_number, created_at, due_date, amount, arrears_amount, discount, amount_paid, status, payment_date, payment_method
        FROM invoices WHERE customer_id = ? AND COALESCE(invoice_type, 'monthly') != 'voucher'
        ORDER BY created_at DESC, id DESC`, [c.id]).catch(() => []);
    const open = invoices.filter((i) => ['unpaid', 'partial', 'partially_paid', 'overdue'].includes(String(i.status || '').toLowerCase()));
    const owed = open.reduce((sum, i) => sum + Math.max(0, Number(i.amount || 0) + Number(i.arrears_amount || 0) - Number(i.discount || 0) - Number(i.amount_paid || 0)), 0);
    const price = Number(c.pkg_price);

    const olt_if = [c.olt_rack, c.olt_shelf, c.olt_slot, c.olt_pon].every((v) => v !== null && v !== undefined && v !== '')
        ? `${c.olt_rack}/${c.olt_shelf}/${c.olt_slot}:${c.olt_pon}` : '';

    return {
        id: c.id,
        name: clean(c.name),
        status: STATUS[String(c.status || '').toLowerCase()] || clean(c.status),
        isFree: !!c.is_free,
        sections: [
            { title: 'Identitas Pelanggan', rows: [
                ['Nama', clean(c.name)], ['Username', clean(c.username)], ['No. Telepon', clean(c.phone)],
                ['Email', clean(c.email)], ['NIK', maskNik(c.nik)], ['Bergabung', date(c.join_date || c.created_at)],
                ['Alamat', clean(c.address)], ['Koordinat', c.latitude && c.longitude ? `${Number(c.latitude).toFixed(6)}, ${Number(c.longitude).toFixed(6)}` : '-']
            ] },
            { title: 'Layanan Internet', rows: [
                ['Paket', clean(c.pkg_name)], ['Kecepatan', clean(c.pkg_speed)],
                ['Harga Paket', c.is_free ? 'Gratis (FREE)' : (Number.isFinite(price) ? rupiah(price) + ' / bulan' : '-')],
                ['Siklus Tagihan', c.billing_day ? `Tanggal ${c.billing_day}` : '-'], ['Area', clean(area && area.name)],
                ['Auto Suspend', Number(c.auto_suspension) === 0 ? 'Tidak' : 'Ya'], ['Saldo Wallet', rupiah(c.wallet_balance || 0)],
                ['Sumber Pendaftaran', clean(c.registration_source)]
            ] },
            { title: 'Jaringan dan Modem', rows: [
                ['PPPoE Username', clean(c.pppoe_username)], ['PPPoE Profile', clean(c.pppoe_profile)],
                ['Router', clean(router && router.name)], ['IP Statis', clean(c.static_ip)], ['IP Terpasang', clean(c.assigned_ip)],
                ['MAC Address', clean(c.mac_address || modem.mac)], ['Serial Number (SN)', clean(c.onu_sn || modem.sn)],
                ['Tipe ONU', clean(c.onu_type)], ['Merk / Model', clean([modem.merk, modem.model].filter(Boolean).join(' '))],
                ['Firmware', clean(modem.firmware)], ['SSID WiFi', clean(modem.ssid)],
                ['Redaman', modem.rx !== undefined && modem.rx !== '' ? `${modem.rx} dBm` : '-'],
                ['OLT', clean(olt && olt.name)], ['Interface OLT', clean(olt_if)], ['ONU Index', clean(c.onu_index)], ['ODP', clean(odp && odp.name)]
            ] }
        ],
        stats: [
            { label: 'Lunas', value: String(invoices.filter((i) => String(i.status).toLowerCase() === 'paid').length), color: GREEN },
            { label: 'Belum Lunas', value: String(open.length), color: open.length ? RED : MUTED },
            { label: 'Total Tunggakan', value: rupiah(owed), color: owed ? RED : MUTED },
            { label: 'Saldo Wallet', value: rupiah(c.wallet_balance || 0), color: BLUE }
        ],
        invoices: invoices.slice(0, 12).map((i) => ({
            number: clean(i.invoice_number), period: period(i.created_at), due: date(i.due_date),
            amount: Math.max(0, Number(i.amount || 0) + Number(i.arrears_amount || 0) - Number(i.discount || 0)),
            status: INVOICE_STATUS[String(i.status || '').toLowerCase()] || clean(i.status), paidOn: i.payment_date ? date(i.payment_date) : '-'
        })),
        totalInvoices: invoices.length,
        company: registrationForm.getCompanyProfile(),
        generatedAt: wibNow()
    };
}

/* ------------------------------ PDF ------------------------------ */
function renderPdf(summary) {
    return new Promise((resolve, reject) => {
        const doc = new PDFDocument({ size: 'A4', margins: { top: 40, bottom: 50, left: 40, right: 40 }, bufferPages: true,
            info: { Title: `Ringkasan Pelanggan - ${summary.name}`, Author: summary.company.name } });
        const chunks = [];
        doc.on('data', (d) => chunks.push(d));
        doc.on('end', () => resolve(Buffer.concat(chunks)));
        doc.on('error', reject);

        const left = doc.page.margins.left;
        const width = doc.page.width - left - doc.page.margins.right;
        const bottomLimit = () => doc.page.height - doc.page.margins.bottom - 8;

        // Kepala
        doc.rect(0, 0, doc.page.width, 78).fill(BLUE);
        doc.fillColor('#ffffff').font('Helvetica-Bold').fontSize(17).text(summary.company.name, left, 22, { width: width * 0.6 });
        doc.font('Helvetica').fontSize(9).fillColor('#dbeafe').text('Ringkasan Data Pelanggan', left, 45);
        doc.font('Helvetica').fontSize(8.5).fillColor('#dbeafe').text(`Dicetak ${summary.generatedAt}`, left, 24, { width, align: 'right' });
        doc.font('Helvetica-Bold').fontSize(9.5).fillColor('#ffffff').text(`ID ${summary.id}`, left, 40, { width, align: 'right' });
        doc.y = 96;

        // Nama + status
        doc.fillColor(INK).font('Helvetica-Bold').fontSize(18).text(summary.name, left, doc.y, { width: width - 110 });
        const nameBottom = doc.y;
        const badgeColor = summary.status === 'Aktif' ? GREEN : (summary.status === 'Isolir' ? RED : AMBER);
        doc.roundedRect(left + width - 90, 94, 90, 22, 11).fill(badgeColor);
        doc.fillColor('#ffffff').font('Helvetica-Bold').fontSize(10).text(summary.status.toUpperCase(), left + width - 90, 100, { width: 90, align: 'center' });
        doc.y = nameBottom + 10;

        // Kotak statistik
        const boxW = (width - 24) / 4;
        const boxTop = doc.y;
        summary.stats.forEach((stat, i) => {
            const x = left + i * (boxW + 8);
            doc.roundedRect(x, boxTop, boxW, 46, 6).fillAndStroke(SOFT, LINE);
            doc.fillColor(MUTED).font('Helvetica-Bold').fontSize(7.5).text(stat.label.toUpperCase(), x + 10, boxTop + 9, { width: boxW - 20 });
            doc.fillColor(stat.color).font('Helvetica-Bold').fontSize(stat.value.length > 11 ? 11 : 14).text(stat.value, x + 10, boxTop + 23, { width: boxW - 20 });
        });
        doc.y = boxTop + 60;

        const sectionTitle = (title) => {
            if (doc.y + 60 > bottomLimit()) doc.addPage();
            doc.fillColor(BLUE).font('Helvetica-Bold').fontSize(10.5).text(title.toUpperCase(), left, doc.y, { width, characterSpacing: 0.4 });
            const y = doc.y + 3;
            doc.moveTo(left, y).lineTo(left + width, y).lineWidth(1).strokeColor(BLUE).stroke();
            doc.y = y + 8;
        };

        // Bagian data: dua kolom label/nilai
        const colW = (width - 20) / 2;
        const labelW = 88;
        summary.sections.forEach((section) => {
            sectionTitle(section.title);
            const rows = section.rows;
            for (let i = 0; i < rows.length; i += 2) {
                const pair = [rows[i], rows[i + 1]].filter(Boolean);
                // Alamat panjang memakai satu baris penuh
                const full = pair.length === 2 && (pair[0][0] === 'Alamat' || pair[1][0] === 'Alamat');
                const lines = full ? [[pair[0]], [pair[1]]] : [pair];
                lines.forEach((line) => {
                    const heights = line.map(([, value], idx) => {
                        const w = (line.length === 1 && (line[0][0] === 'Alamat') ? width : colW) - labelW;
                        return doc.font('Helvetica-Bold').fontSize(9).heightOfString(value, { width: w }) + 7;
                    });
                    const h = Math.max(...heights, 16);
                    if (doc.y + h > bottomLimit()) doc.addPage();
                    const y = doc.y;
                    line.forEach(([label, value], idx) => {
                        const x = left + idx * (colW + 20);
                        const w = (line.length === 1 && label === 'Alamat' ? width : colW) - labelW;
                        doc.fillColor(MUTED).font('Helvetica').fontSize(8.5).text(label, x, y + 1, { width: labelW - 6 });
                        doc.fillColor(INK).font('Helvetica-Bold').fontSize(9).text(value, x + labelW, y, { width: w });
                    });
                    doc.moveTo(left, y + h - 2).lineTo(left + width, y + h - 2).lineWidth(0.4).strokeColor(LINE).stroke();
                    doc.y = y + h;
                });
            }
            doc.y += 10;
        });

        // Riwayat tagihan
        sectionTitle(`Riwayat Tagihan (${Math.min(12, summary.totalInvoices)} dari ${summary.totalInvoices})`);
        const cols = [
            { label: 'No. Invoice', w: 116 }, { label: 'Periode', w: 80 }, { label: 'Jatuh Tempo', w: 88 },
            { label: 'Jumlah', w: 82, right: true }, { label: 'Status', w: 84 }, { label: 'Dibayar', w: width - 116 - 80 - 88 - 82 - 84 }
        ];
        const drawHead = () => {
            const y = doc.y;
            doc.rect(left, y, width, 20).fill(SOFT);
            let x = left;
            cols.forEach((col) => {
                doc.fillColor(MUTED).font('Helvetica-Bold').fontSize(8).text(col.label.toUpperCase(), x + 6, y + 6, { width: col.w - 12, align: col.right ? 'right' : 'left' });
                x += col.w;
            });
            doc.y = y + 20;
        };
        if (!summary.invoices.length) {
            doc.fillColor(MUTED).font('Helvetica').fontSize(9).text('Belum ada tagihan bulanan.', left, doc.y);
        } else {
            drawHead();
            summary.invoices.forEach((inv) => {
                if (doc.y + 22 > bottomLimit()) { doc.addPage(); drawHead(); }
                const y = doc.y;
                const statusColor = inv.status === 'Lunas' ? GREEN : (inv.status === 'Dibatalkan' || inv.status === 'Void' ? MUTED : RED);
                const cells = [inv.number, inv.period, inv.due, rupiah(inv.amount), inv.status, inv.paidOn];
                let x = left;
                cols.forEach((col, i) => {
                    doc.fillColor(i === 4 ? statusColor : INK).font(i === 4 ? 'Helvetica-Bold' : 'Helvetica').fontSize(8.5)
                        .text(cells[i], x + 6, y + 6, { width: col.w - 12, align: col.right ? 'right' : 'left', lineBreak: false });
                    x += col.w;
                });
                doc.moveTo(left, y + 20).lineTo(left + width, y + 20).lineWidth(0.4).strokeColor(LINE).stroke();
                doc.y = y + 20;
            });
        }

        // Footer di setiap halaman
        const range = doc.bufferedPageRange();
        for (let i = range.start; i < range.start + range.count; i++) {
            doc.switchToPage(i);
            doc.page.margins.bottom = 0; // footer ada di area margin: cegah pdfkit menambah halaman kosong
            const y = doc.page.height - 34;
            doc.moveTo(left, y - 6).lineTo(left + width, y - 6).lineWidth(0.5).strokeColor(LINE).stroke();
            doc.fillColor(MUTED).font('Helvetica').fontSize(7.5)
                .text([summary.company.name, summary.company.phone].filter(Boolean).join('  |  ') + '  |  Dokumen internal, bersifat rahasia', left, y, { width: width - 60, lineBreak: false })
                .text(`Halaman ${i + 1} / ${range.count}`, left + width - 60, y, { width: 60, align: 'right', lineBreak: false });
        }
        doc.end();
    });
}

/* ----------------------------- Excel ----------------------------- */
async function renderXlsx(summary) {
    const wb = new ExcelJS.Workbook();
    wb.creator = summary.company.name;
    const head = (row) => {
        row.font = { bold: true, color: { argb: 'FFFFFFFF' } };
        row.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1D4ED8' } };
        row.alignment = { vertical: 'middle' };
    };

    const ws = wb.addWorksheet('Ringkasan');
    ws.columns = [{ width: 26 }, { width: 58 }];
    const title = ws.addRow([`Ringkasan Pelanggan - ${summary.name}`]);
    title.font = { bold: true, size: 14 };
    ws.addRow([`Status: ${summary.status}   |   Dicetak ${summary.generatedAt}`]).font = { color: { argb: 'FF64748B' } };
    ws.addRow([]);
    summary.stats.forEach((s) => { const r = ws.addRow([s.label, s.value]); r.getCell(1).font = { bold: true }; });
    summary.sections.forEach((section) => {
        ws.addRow([]);
        const r = ws.addRow([section.title.toUpperCase(), '']);
        head(r);
        section.rows.forEach(([label, value]) => {
            const row = ws.addRow([label, value]);
            row.getCell(1).font = { color: { argb: 'FF64748B' } };
            row.getCell(2).alignment = { wrapText: true, vertical: 'top' };
        });
    });

    const wi = wb.addWorksheet('Riwayat Tagihan');
    wi.columns = [{ width: 24 }, { width: 18 }, { width: 18 }, { width: 18 }, { width: 14 }, { width: 18 }];
    head(wi.addRow(['No. Invoice', 'Periode', 'Jatuh Tempo', 'Jumlah (Rp)', 'Status', 'Tanggal Bayar']));
    summary.invoices.forEach((i) => {
        const r = wi.addRow([i.number, i.period, i.due, i.amount, i.status, i.paidOn]);
        r.getCell(4).numFmt = '#,##0';
    });
    if (!summary.invoices.length) wi.addRow(['Belum ada tagihan bulanan.']);
    return Buffer.from(await wb.xlsx.writeBuffer());
}

const fileBase = (summary) => `Ringkasan_Pelanggan_${String(summary.name).normalize('NFKD').replace(/[^A-Za-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 40) || summary.id}`;

module.exports = { loadSummary, renderPdf, renderXlsx, fileBase, maskNik };
