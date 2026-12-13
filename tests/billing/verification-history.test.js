const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

// Database sementara dengan skema asli; database produksi tidak disentuh.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vh-'));
process.env.DB_PATH = path.join(dir, 'test.db');
const root = path.join(__dirname, '../..');
for (let i = 0; i < 2; i++) {
    require('child_process').execFileSync(process.execPath, ['-e', "require('./config/billing');setTimeout(() => process.exit(0), 2500)"],
        { cwd: root, env: process.env, stdio: 'ignore' });
}
const billing = require('../../config/billing');
const { dbRun, dbGet } = require('../../services/dbService');
const { buildApprovedList, manualApprovals, verifiersByInvoice } = require('../../services/verificationHistory');
const sqlite3 = require('sqlite3');
const rawDb = new sqlite3.Database(process.env.DB_PATH);

async function seed() {
    for (const t of ['payments', 'transactions', 'payment_confirmations', 'invoices', 'customers', 'admins']) await dbRun(`DELETE FROM ${t}`).catch(() => {});
    await dbRun("INSERT OR IGNORE INTO packages (id, name, price, speed) VALUES (1, 'P', 100000, '10')");
    await dbRun("INSERT INTO customers (id, username, name, phone, package_id, status, wallet_balance) VALUES (1, 'u1', 'Budi', '628111', 1, 'active', 0), (2, 'u2', 'Sari', '628222', 1, 'active', 0)");
    await dbRun("INSERT INTO admins (id, username, password) VALUES (5, 'ngizatun', 'x'), (7, 'muzaki', 'x')");
    for (const [id, cust, proof] of [[1, 1, 'wa-1-abc.jpg'], [2, 2, 'proof-9.jpg'], [3, 1, null]]) {
        await dbRun("INSERT INTO invoices (id, customer_id, package_id, invoice_number, amount, due_date, status, payment_proof) VALUES (?, ?, 1, ?, 100000, '2026-12-10', 'unpaid', ?)", [id, cust, `INV-${id}`, proof]);
    }
}
const approveLikeRoute = (inv, adminId, adminName) => billing.processWaterfallPayment({
    customerId: inv.cust, amount: 100000, paymentMethod: 'Manual Transfer', notes: 'Verifikasi Manual - Code: 0',
    adminName, adminId, referenceNumber: `VERIFIED-${inv.no}`, priorityInvoiceId: inv.id
});

test.before(async () => {
    await new Promise((r) => setTimeout(r, 1500));
    // Kolom/tabel yang ditambahkan modul lain saat aplikasi berjalan penuh (sama seperti tes tunggakan).
    await dbRun(`CREATE TABLE IF NOT EXISTS transactions (id INTEGER PRIMARY KEY, invoice_id INTEGER, type TEXT, category TEXT, amount REAL,
        payment_method TEXT, status TEXT, collector_id INTEGER, admin_id INTEGER, timestamp TEXT, customer_id INTEGER, payment_id INTEGER)`);
    await dbRun('ALTER TABLE transactions ADD COLUMN income_id INTEGER').catch(() => {});
    for (const column of ['reference_number TEXT', 'notes TEXT', 'proof_image TEXT']) await dbRun(`ALTER TABLE payments ADD COLUMN ${column}`).catch(() => {});
    for (const column of ['unique_code INTEGER DEFAULT 0', 'payment_proof TEXT', 'confirmed_by INTEGER']) await dbRun(`ALTER TABLE invoices ADD COLUMN ${column}`).catch(() => {});
    await dbRun(`CREATE TABLE IF NOT EXISTS payment_confirmations (id INTEGER PRIMARY KEY AUTOINCREMENT, invoice_id INTEGER NOT NULL, customer_id INTEGER NOT NULL,
        payment_method TEXT NOT NULL, collector_id INTEGER, amount_paid DECIMAL(10,2) NOT NULL, payment_date DATE NOT NULL, bank_name TEXT, proof_image TEXT, notes TEXT,
        status TEXT DEFAULT 'pending', admin_notes TEXT, created_at DATETIME DEFAULT CURRENT_TIMESTAMP, updated_at DATETIME DEFAULT CURRENT_TIMESTAMP)`);
    await dbRun('CREATE TABLE IF NOT EXISTS collectors (id INTEGER PRIMARY KEY, name TEXT)');
    await dbRun('CREATE TABLE IF NOT EXISTS collector_payment_requests (id INTEGER PRIMARY KEY, customer_id INTEGER, invoice_ids TEXT, status TEXT)');
});

test('ACC WhatsApp (waterfall) mengisi confirmed_by & muncul di riwayat Approved dengan verifikator + sumber', async () => {
    await seed();
    await approveLikeRoute({ id: 1, cust: 1, no: 'INV-1' }, 7, 'muzaki');
    assert.equal((await dbGet('SELECT confirmed_by c FROM invoices WHERE id = 1')).c, 7);
    const list = await buildApprovedList(rawDb, []);
    assert.equal(list.length, 1);
    const r = list[0];
    assert.equal(r.invoice_number, 'INV-1'); assert.equal(r.verifier, 'muzaki'); assert.equal(r.status, 'approved');
    assert.equal(r.source.key, 'wa'); assert.equal(r.amount_paid, 100000); assert.equal(r.customer_name, 'Budi');
    assert.equal(r.proof_image, 'wa-1-abc.jpg'); assert.equal(r.proof_base, '/uploads/payments/');
});

test('tanpa id admin valid: confirmed_by tidak diubah/ditimpa', async () => {
    await seed();
    await dbRun('UPDATE invoices SET confirmed_by = 5 WHERE id = 2');
    await approveLikeRoute({ id: 2, cust: 2, no: 'INV-2' }, undefined, 'System');
    assert.equal((await dbGet('SELECT confirmed_by c FROM invoices WHERE id = 2')).c, 5, 'nilai lama dipertahankan');
    await dbRun('UPDATE invoices SET status = ?, confirmed_by = NULL WHERE id = 3', ['unpaid']);
    await billing.processWaterfallPayment({ customerId: 1, amount: 100000, paymentMethod: 'Manual Transfer', adminId: 'abc', referenceNumber: 'X', priorityInvoiceId: 3 });
    assert.equal((await dbGet('SELECT confirmed_by c FROM invoices WHERE id = 3')).c, null, 'id tidak valid diabaikan');
});

test('data lama (confirmed_by kosong): verifikator dibaca dari transaksi; tanpa admin tampil null', async () => {
    await seed();
    await approveLikeRoute({ id: 1, cust: 1, no: 'INV-1' }, 7, 'muzaki');
    await dbRun('UPDATE invoices SET confirmed_by = NULL WHERE id = 1');
    assert.equal((await manualApprovals(rawDb))[0].verifier, 'muzaki', 'jatuh ke transactions.admin_id');
    await dbRun('UPDATE transactions SET admin_id = NULL');
    assert.equal((await manualApprovals(rawDb))[0].verifier, null);
});

test('tidak ganda: invoice yang punya konfirmasi portal approved tidak diulang dari pembayaran', async () => {
    await seed();
    await approveLikeRoute({ id: 1, cust: 1, no: 'INV-1' }, 7, 'muzaki');
    await dbRun("INSERT INTO payment_confirmations (id, invoice_id, customer_id, payment_method, amount_paid, payment_date, status, created_at, updated_at) VALUES (1, 1, 1, 'transfer', 100000, '2026-12-10', 'approved', '2026-12-10 08:00:00', '2026-12-10 09:00:00')");
    const portal = await billing.getPaymentConfirmations({ status: 'approved' });
    const list = await buildApprovedList(rawDb, portal);
    assert.equal(list.length, 1);
    assert.equal(list[0].verifier, 'muzaki'); assert.equal(list[0].verified_at, '2026-12-10 09:00:00');
});

test('konfirmasi portal approved + ACC WhatsApp digabung, terbaru dulu; pembayaran biasa tidak ikut', async () => {
    await seed();
    await dbRun("INSERT INTO payment_confirmations (id, invoice_id, customer_id, payment_method, amount_paid, payment_date, status, created_at, updated_at) VALUES (1, 3, 1, 'transfer', 100000, '2026-01-01', 'approved', '2026-01-01 08:00:00', '2026-01-01 09:00:00')");
    await dbRun("UPDATE invoices SET confirmed_by = 5 WHERE id = 3");
    await approveLikeRoute({ id: 2, cust: 2, no: 'INV-2' }, 7, 'muzaki'); // ACC WA (waktu: sekarang)
    await dbRun("INSERT INTO payments (invoice_id, amount, payment_method, reference_number) VALUES (1, 5000, 'Cash', 'CASH-1')"); // bukan hasil ACC
    const portal = await billing.getPaymentConfirmations({ status: 'approved' });
    const list = await buildApprovedList(rawDb, portal);
    assert.deepEqual(list.map((r) => r.invoice_number), ['INV-2', 'INV-3']);
    assert.deepEqual(list.map((r) => r.verifier), ['muzaki', 'ngizatun']);
});

test('waktu ACC WhatsApp memakai WIB dari transaksi, bukan payment_date yang bisa berupa UTC', async () => {
    await seed();
    await approveLikeRoute({ id: 1, cust: 1, no: 'INV-1' }, 7, 'muzaki');
    const trx = await dbGet('SELECT timestamp t FROM transactions WHERE invoice_id = 1');
    await dbRun("UPDATE payments SET payment_date = datetime(payment_date, '-7 hours') WHERE invoice_id = 1"); // meniru default UTC di database produksi
    const r = (await manualApprovals(rawDb))[0];
    assert.equal(r.verified_at, trx.t); assert.equal(r.payment_date, trx.t); assert.equal(r.created_at, trx.t);
    await dbRun('DELETE FROM transactions');
    const fb = (await manualApprovals(rawDb))[0];
    assert.notEqual(fb.verified_at, trx.t, 'tanpa transaksi jatuh ke payment_date, tidak error');
    assert.ok(fb.verified_at);
});

test('endpoint riwayat pembayaran: ACC lama tanpa proof_image diarahkan ke berkas asli; yang tidak aman/biasa tidak', async () => {
    const express = require('express');
    const http = require('http');
    await seed();
    await approveLikeRoute({ id: 1, cust: 1, no: 'INV-1' }, 7, 'muzaki'); // proof_image kosong (ACC sebelum perbaikan)
    await approveLikeRoute({ id: 2, cust: 2, no: 'INV-2' }, 7, 'muzaki');
    await dbRun("UPDATE payments SET proof_image = 'proof-adopted.jpg' WHERE invoice_id = 2"); // sudah punya bukti hasil salinan
    await dbRun("UPDATE invoices SET payment_proof = '../../etc/passwd' WHERE id = 3");
    await dbRun("INSERT INTO payments (invoice_id, amount, payment_method, reference_number) VALUES (3, 5000, 'Cash', 'CASH-1')");
    const app = express();
    app.use((req, _res, next) => { req.session = { isAdmin: true, adminUser: 'muzaki' }; next(); });
    app.use('/admin/billing', require('../../routes/adminBilling'));
    const server = await new Promise((r) => { const sv = app.listen(0, '127.0.0.1', () => r(sv)); });
    const get = (p) => new Promise((resolve, reject) => http.get({ host: '127.0.0.1', port: server.address().port, path: p, agent: false, headers: { accept: 'application/json' } }, (res) => {
        const c = []; res.on('data', (d) => c.push(d)); res.on('end', () => resolve(JSON.parse(Buffer.concat(c).toString())));
    }).on('error', reject));
    try {
        const one = (await get('/admin/billing/invoices/1/payment-history')).data;
        assert.equal(one.length, 1);
        assert.equal(one[0].proof_url, '/uploads/payments/wa-1-abc.jpg');
        assert.equal(one[0].admin_name, 'muzaki');
        assert.ok(!('invoice_proof' in one[0]) && !('invoice_number' in one[0]), 'kolom bantu tidak bocor');
        const two = (await get('/admin/billing/invoices/2/payment-history')).data;
        assert.equal(two[0].proof_image, 'proof-adopted.jpg'); assert.ok(!two[0].proof_url, 'yang sudah punya bukti tidak diubah');
        const three = (await get('/admin/billing/invoices/3/payment-history')).data;
        assert.ok(!three[0].proof_url, 'pembayaran biasa & nama berkas tidak aman tidak diberi proof_url');
    } finally { server.close(); }
});

test('withFallbackProof: hanya rujukan VERIFIED-<no invoice> dan nama berkas aman', () => {
    const { withFallbackProof } = require('../../services/verificationHistory');
    const base = { id: 1, proof_image: null, invoice_number: 'INV-9', invoice_proof: 'wa-1-x.jpg', reference_number: 'VERIFIED-INV-9' };
    assert.equal(withFallbackProof([base])[0].proof_url, '/uploads/payments/wa-1-x.jpg');
    for (const bad of [{ reference_number: 'VERIFIED-INV-8' }, { reference_number: 'CASH' }, { proof_image: 'a.jpg' }, { invoice_proof: '../x.jpg' }, { invoice_proof: 'a/b.jpg' }, { invoice_proof: 'a..b/../c' }, { invoice_proof: null }, { invoice_proof: '' }]) {
        assert.ok(!withFallbackProof([{ ...base, ...bad }])[0].proof_url, JSON.stringify(bad));
    }
    assert.deepEqual(withFallbackProof(null), []);
});

test('verifiersByInvoice: masukan tidak valid aman, tanpa injeksi', async () => {
    await seed();
    assert.equal((await verifiersByInvoice(rawDb, ["1; DROP TABLE invoices", null, -1, 'x'])).size, 0);
    assert.ok(await dbGet('SELECT COUNT(*) n FROM invoices'));
});

test('tampilan Approved: verifikator & waktu tampil, nama berbahaya di-escape, folder bukti WA dipakai', async () => {
    const ejs = require('ejs');
    const file = path.join(root, 'views/admin/billing/confirmations.ejs');
    const src = fs.readFileSync(file, 'utf8');
    assert.doesNotThrow(() => ejs.compile(src, { filename: file }));
    const { PORTAL } = require('../../services/paymentSource');
    const row = { id: 'vm-1', status: 'approved', invoice_number: 'INV-1', customer_name: 'Budi', customer_username: 'u1', payment_method: 'transfer',
        amount_paid: 100000, payment_date: '2026-12-10 07:00:00', created_at: '2026-12-10 07:00:00', notes: '', proof_image: 'wa-1-abc.jpg', proof_base: '/uploads/payments/',
        source: { key: 'wa', label: 'WhatsApp', icon: 'whatsapp', cls: 'x' }, verifier: '<img src=x onerror=alert(1)>', verified_at: '2026-12-10 07:00:00' };
    // Sidebar/header butuh sesi admin penuh; untuk uji dikosongkan agar isi tabel benar-benar dirender.
    const stripped = src.replace(/<%-\s*include\([^)]*\)\s*%>/g, '');
    const html = ejs.render(stripped, { title: 't', confirmations: [row, { ...row, id: 2, source: PORTAL, verifier: null, proof_base: undefined }], waiting: [],
        filters: { status: 'approved' }, appSettings: {}, versionInfo: {}, versionBadge: '', t: (k) => k, lang: 'id' }, { filename: file });
    assert.ok(html.includes('data-proofbase="/uploads/payments/"'), 'folder bukti WhatsApp dipakai');
    assert.ok(html.includes('&lt;img src=x onerror=alert(1)&gt;') && !html.includes('<img src=x onerror=alert(1)>'), 'verifikator di-escape');
    assert.ok(html.includes('Tidak tercatat'), 'tanpa verifikator tampil jelas');
    assert.ok(html.includes('Diverifikasi oleh'));
    assert.ok(html.includes('WhatsApp') && html.includes('Portal Pelanggan'));
});

test('skrip pemulihan confirmed_by: simulasi tidak menulis; --apply hanya mengisi yang kosong', async () => {
    await seed();
    await approveLikeRoute({ id: 1, cust: 1, no: 'INV-1' }, 7, 'muzaki');
    await dbRun('UPDATE invoices SET confirmed_by = NULL WHERE id = 1');
    await approveLikeRoute({ id: 2, cust: 2, no: 'INV-2' }, 5, 'ngizatun');
    await dbRun('UPDATE invoices SET confirmed_by = 7 WHERE id = 2'); // sudah terisi: jangan ditimpa
    const { run } = require('../../scripts/backfill-confirmed-by');
    const sim = await run({ dbPath: process.env.DB_PATH, apply: false, log: () => {} });
    assert.equal(sim.candidates, 1); assert.equal(sim.filled, 1);
    assert.equal((await dbGet('SELECT confirmed_by c FROM invoices WHERE id = 1')).c, null, 'simulasi tidak menulis');
    const done = await run({ dbPath: process.env.DB_PATH, apply: true, log: () => {} });
    assert.equal(done.filled, 1);
    assert.equal((await dbGet('SELECT confirmed_by c FROM invoices WHERE id = 1')).c, 7);
    assert.equal((await dbGet('SELECT confirmed_by c FROM invoices WHERE id = 2')).c, 7, 'nilai yang sudah ada tidak ditimpa');
    assert.equal((await run({ dbPath: process.env.DB_PATH, apply: true, log: () => {} })).candidates, 0, 'idempoten');
});

test.after(() => { try { rawDb.close(); fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {} });
