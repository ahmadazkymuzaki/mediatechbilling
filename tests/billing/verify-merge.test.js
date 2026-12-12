const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const ejs = require('ejs');
const { sourceOf, PORTAL } = require('../../services/paymentSource');

test('asal bukti dibaca dari nama file', () => {
    assert.equal(sourceOf('wa-12-abc.jpg').key, 'wa');
    assert.equal(sourceOf('wa-x-abc.jpg').key, 'wa_unknown');
    assert.match(sourceOf('wa-x-abc.jpg').label, /tidak terdaftar/);
    assert.equal(sourceOf('proof-1752-ab12.png').key, 'quickpay');
    assert.equal(sourceOf('lain.png').key, 'web');
    assert.equal(sourceOf(null).key, 'web');
    assert.equal(PORTAL.label, 'Portal Pelanggan');
});

test('satu halaman memuat konfirmasi portal dan bukti QuickPay/WhatsApp dengan label sumber dan peringatan ganda', async () => {
    const file = path.join(__dirname, '../../views/admin/billing/confirmations.ejs');
    // sidebar dan header butuh data aplikasi penuh; yang diuji hanya isi halaman
    const src = fs.readFileSync(file, 'utf8').replace(/<%- include\([^%]*%>/g, '');
    const html = ejs.render(src, {
        filters: { status: 'pending' },
        confirmations: [{ id: 1, invoice_id: 10, invoice_number: 'INV-1', customer_name: 'Melis', customer_username: 'melis', payment_method: 'transfer', amount_paid: 165000, bank_name: 'BCA - Rania', payment_date: '2026-07-10', created_at: '2026-07-10 07:26:36', status: 'pending', source: sourceOf('x') && require('../../services/paymentSource').PORTAL, alsoWaiting: true }],
        waiting: [
            { id: 10, invoice_number: 'INV-1', customer_name: 'Melis', customer_username: 'melis', total: 165258, unique_code: 258, payment_proof: 'wa-5-abc.jpg', created_at: '2026-07-10', source: sourceOf('wa-5-abc.jpg'), alsoPortal: true },
            { id: 11, invoice_number: 'INV-2', customer_name: 'Budi', customer_username: 'budi', total: 100000, unique_code: 0, payment_proof: 'proof-1-a.png', created_at: '2026-07-10', source: sourceOf('proof-1-a.png'), alsoPortal: false }
        ]
    });
    assert.match(html, /Portal Pelanggan/);
    assert.match(html, />WhatsApp</);
    assert.match(html, /QuickPay \(web\)/);
    assert.match(html, /Ada juga konfirmasi portal/);
    assert.match(html, /Ada juga bukti QuickPay\/WhatsApp/);
    assert.match(html, /approveInvoice\(10, 'INV-1'\)/);
    assert.match(html, /approveConfirmation\(1, 'INV-1'\)/);
    assert.match(html, /data-proofbase="\/uploads\/payments\/"/);
    assert.ok(!/Tidak ada data konfirmasi/.test(html));
    // kosong total
    const empty = ejs.render(src, { filters: { status: 'pending' }, confirmations: [], waiting: [] });
    assert.match(empty, /Tidak ada data konfirmasi/);
    // tab riwayat: tanpa baris QuickPay/WhatsApp
    const history = ejs.render(src, { filters: { status: 'approved' }, confirmations: [], waiting: undefined });
    assert.match(history, /Tidak ada data konfirmasi/);
});
