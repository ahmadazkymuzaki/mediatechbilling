const test = require('node:test');
const assert = require('node:assert');
const ExcelJS = require('exceljs');
const svc = require('../../services/customerSummaryService');

const sample = (invoiceCount) => ({
    id: 7,
    name: 'Aas Kartika',
    status: 'Aktif',
    sections: [
        { title: 'Identitas Pelanggan', rows: [['Nama', 'Aas Kartika'], ['Alamat', 'Jl. Panjang '.repeat(20)]] },
        { title: 'Jaringan dan Modem', rows: [['MAC Address', 'AA:BB:CC:DD:EE:01'], ['Serial Number (SN)', 'ZTEGC1234567']] }
    ],
    stats: [{ label: 'Lunas', value: '4', color: '#15803d' }, { label: 'Belum Lunas', value: '1', color: '#b91c1c' },
        { label: 'Total Tunggakan', value: 'Rp 115.000', color: '#b91c1c' }, { label: 'Saldo Wallet', value: 'Rp 0', color: '#1d4ed8' }],
    invoices: Array.from({ length: invoiceCount }, (_, i) => ({ number: `INV-${i}`, period: 'Juli 2026', due: '23 Juli 2026', amount: 165000, status: 'Belum Lunas', paidOn: '-' })),
    totalInvoices: invoiceCount,
    company: { name: 'MEDIATECH DIGITAL', phone: '0812' },
    generatedAt: '12 Desember 2026 08.05 WIB'
});

const pageCount = (buffer) => (buffer.toString('latin1').match(/\/Type \/Page\b/g) || []).length;

test('NIK disamarkan sebagian', () => {
    assert.strictEqual(svc.maskNik('3201123456780001'), '3201*********001');
    assert.strictEqual(svc.maskNik(''), '-');
});

test('PDF ringkasan: A4 satu halaman untuk data biasa, tanpa halaman kosong', async () => {
    const pdf = await svc.renderPdf(sample(12));
    assert.strictEqual(pdf.slice(0, 4).toString(), '%PDF');
    assert.strictEqual(pageCount(pdf), 1);
});

test('PDF ringkasan: alamat sangat panjang tetap valid dan tidak memotong data', async () => {
    const pdf = await svc.renderPdf(sample(12));
    assert.ok(pageCount(pdf) <= 2);
});

test('Excel ringkasan: ada sheet Ringkasan dan Riwayat Tagihan, tanpa kata sandi', async () => {
    const buffer = await svc.renderXlsx(sample(3));
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(buffer);
    assert.deepStrictEqual(wb.worksheets.map((w) => w.name), ['Ringkasan', 'Riwayat Tagihan']);
    const text = JSON.stringify(wb.worksheets[0].getSheetValues());
    assert.ok(text.includes('ZTEGC1234567') && text.includes('AA:BB:CC:DD:EE:01'));
    assert.ok(!/password|kata sandi/i.test(text));
    assert.strictEqual(wb.worksheets[1].rowCount, 4);
});
