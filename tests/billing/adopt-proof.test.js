const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { adoptProof } = require('../../services/paymentSource');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'adopt-'));

test('adoptProof menyalin bukti WhatsApp ke folder riwayat dengan nama baru', () => {
    const src = tmp(), dest = tmp();
    fs.writeFileSync(path.join(src, 'wa-12-abc123.jpg'), 'img');
    const out = adoptProof('wa-12-abc123.jpg', { srcDir: src, destDir: dest });
    assert.match(out, /^proof-\d+-[0-9a-f]{12}\.jpg$/);
    assert.strictEqual(fs.readFileSync(path.join(dest, out), 'utf8'), 'img');
    assert.ok(fs.existsSync(path.join(src, 'wa-12-abc123.jpg')), 'berkas asli tetap ada');
});

test('adoptProof menolak nama berbahaya dan berkas yang tidak ada, tanpa melempar galat', () => {
    const src = tmp(), dest = tmp();
    for (const bad of [null, '', '../secret.jpg', 'a/b.jpg', 'a\\b.jpg', '.hidden', 'x..y.jpg', 'tidak-ada.jpg']) {
        assert.strictEqual(adoptProof(bad, { srcDir: src, destDir: dest }), null, String(bad));
    }
    assert.deepStrictEqual(fs.readdirSync(dest), []);
});

test('rute persetujuan meneruskan bukti ke pembayaran', () => {
    const code = fs.readFileSync(path.join(__dirname, '../../routes/adminBilling.js'), 'utf8');
    assert.match(code, /referenceNumber: `VERIFIED-\$\{invoice\.invoice_number\}`,\s*proofImage: require\('\.\.\/services\/paymentSource'\)\.adoptProof\(invoice\.payment_proof\)/);
});

test('riwayat pembayaran mencocokkan admin lewat payment_id maupun income_id', () => {
    const code = fs.readFileSync(path.join(__dirname, '../../routes/adminBilling.js'), 'utf8');
    assert.match(code, /JOIN transactions t ON \(t\.payment_id = p\.id OR t\.income_id = p\.id\) AND t\.invoice_id = p\.invoice_id/);
});
