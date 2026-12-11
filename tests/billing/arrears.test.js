const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'arr-'));
process.env.DB_PATH = path.join(dir, 'test.db');
// Database baru butuh dua kali start: sebagian ALTER baru berhasil setelah tabelnya ada.
const root = path.join(__dirname, '../..');
for (let i = 0; i < 2; i++) {
    require('child_process').execFileSync(process.execPath, ['-e', "require('./config/billing');setTimeout(() => process.exit(0), 2500)"],
        { cwd: root, env: process.env, stdio: 'ignore' });
}
const settings = require('../../config/settingsManager');
const realGet = settings.getSetting;
let note = 'true';
settings.getSetting = (key, fallback) => (key === 'show_arrears_note' ? note : realGet(key, fallback));

const express = require('express');
const billing = require('../../config/billing');
// Pencarian pelanggan memakai kolom dari modul lain; di sini cukup baris pelanggan uji.
billing.getCustomerByPhone = async () => ({ id: 1, name: 'Budi' });
const balance = require('../../services/invoiceBalance');
const { dbRun, dbGet, dbAll } = require('../../services/dbService');

// Tiga bulan @100rb; catatan tunggakan di invoice 2 dan 3 mengikuti saat dibuat.
async function seed() {
    for (const table of ['payments', 'transactions', 'invoices', 'customers']) await dbRun(`DELETE FROM ${table}`);
    await dbRun("INSERT OR IGNORE INTO packages (id, name, price, speed) VALUES (1, 'P', 100000, '10')");
    await dbRun("INSERT INTO customers (id, username, name, phone, package_id, status, wallet_balance) VALUES (1, 'u1', 'Budi', '628111', 1, 'active', 0)");
    for (const [id, due, arrears] of [[1, '2026-10-10', 0], [2, '2026-11-10', 100000], [3, '2026-12-10', 200000]]) {
        await dbRun("INSERT INTO invoices (id, customer_id, package_id, invoice_number, amount, arrears_amount, due_date, status) VALUES (?, 1, 1, ?, 100000, ?, ?, 'unpaid')",
            [id, `INV-${id}`, arrears, due]);
    }
}
const invoice = (id) => dbGet('SELECT * FROM invoices WHERE id = ?', [id]);
const states = async () => (await dbAll('SELECT status FROM invoices ORDER BY id')).map((r) => r.status);
const wallet = async () => (await dbGet('SELECT wallet_balance w FROM customers WHERE id = 1')).w;

let server;
let base;
test.before(async () => {
    await new Promise((r) => setTimeout(r, 1500));
    await dbRun(`CREATE TABLE IF NOT EXISTS transactions (id INTEGER PRIMARY KEY, invoice_id INTEGER, type TEXT, category TEXT, amount REAL,
        payment_method TEXT, status TEXT, collector_id INTEGER, admin_id INTEGER, timestamp TEXT, customer_id INTEGER, payment_id INTEGER)`);
    for (const column of ['reference_number TEXT', 'notes TEXT', 'proof_image TEXT']) {
        await dbRun(`ALTER TABLE payments ADD COLUMN ${column}`).catch(() => {});
    }
    await dbRun('CREATE TABLE IF NOT EXISTS collector_payment_requests (id INTEGER PRIMARY KEY, customer_id INTEGER, invoice_ids TEXT, status TEXT)');
    for (const column of ['unique_code INTEGER DEFAULT 0', 'payment_proof TEXT']) {
        await dbRun(`ALTER TABLE invoices ADD COLUMN ${column}`).catch(() => {});
    }
    const app = express();
    app.use(express.json());
    const session = {};
    app.use((req, _res, next) => { req.session = session; next(); });
    app.use('/pay', require('../../routes/quickPay'));
    server = app.listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    base = `http://127.0.0.1:${server.address().port}/pay`;
});
// Tutup dengan rapi: keluar paksa saat query masih berjalan membuat Node di Windows crash (libuv async.c).
test.after(async () => {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
    await new Promise((r) => setTimeout(r, 1500));
});
const post = (url, body) => fetch(base + url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).then((r) => r.json());

test('nominal: satu bulan, semua, dan tunggakan yang sudah dibayar tidak ditagih lagi', async () => {
    await seed();
    assert.strictEqual(await balance.payable(billing.db, await invoice(1), 'single'), 100000);
    assert.strictEqual(await balance.payable(billing.db, await invoice(3), 'all'), 300000);
    assert.strictEqual(await balance.payable(billing.db, await invoice(3)), 300000);
    await dbRun("UPDATE invoices SET status = 'paid' WHERE id IN (1, 2)");
    assert.strictEqual(await balance.payable(billing.db, await invoice(3)), 100000);
});

test('quick pay: daftar per bulan, total, dan satu bulan harus yang tertua', async () => {
    await seed();
    const bill = await post('/check-bill', { searchTerm: 'u1' });
    assert.ok(bill.success, bill.message);
    assert.deepStrictEqual(bill.invoices.map((i) => [i.id, i.amount]), [[1, 100000], [2, 100000], [3, 100000]]);
    assert.strictEqual(bill.total, 300000);
    assert.strictEqual((await post('/generate-unique-code', { invoice_id: 2, scope: 'single' })).success, false);
    const one = await post('/generate-unique-code', { invoice_id: 1, scope: 'single' });
    assert.ok(one.success, one.message);
    assert.strictEqual(one.total, 100000 + one.unique_code);
    const every = await post('/generate-unique-code', { invoice_id: 3, scope: 'all' });
    assert.strictEqual(every.total, 300000 + every.unique_code);
});

test('verifikasi manual membayar invoice yang diverifikasi, bukan masuk saldo', async () => {
    await seed();
    await dbRun("UPDATE invoices SET status = 'processing' WHERE id = 1");
    await billing.processWaterfallPayment({ customerId: 1, amount: 100000, paymentMethod: 'Manual Transfer', priorityInvoiceId: 1 });
    assert.deepStrictEqual(await states(), ['paid', 'unpaid', 'unpaid']);
    assert.strictEqual((await invoice(1)).amount_paid, 100000);
    assert.strictEqual(await wallet(), 0);
});

test('bayar semua lewat gateway melunasi tiap bulan', async () => {
    await seed();
    await billing.processWaterfallPayment({ customerId: 1, amount: 300000, paymentMethod: 'online' });
    assert.deepStrictEqual(await states(), ['paid', 'paid', 'paid']);
    assert.strictEqual(await wallet(), 0);
});

test('catatan tunggakan nonaktif: tidak ditampilkan dan tidak menghapus bulan lama', async () => {
    await seed();
    note = 'false';
    try {
        assert.strictEqual((await billing.getInvoiceById(3)).arrears_amount, 0);
        assert.strictEqual(await balance.payable(billing.db, await invoice(3)), 100000);
        await billing.updateInvoiceStatus(3, 'paid', 'cash');
        assert.deepStrictEqual(await states(), ['unpaid', 'unpaid', 'paid']);
    } finally {
        note = 'true';
    }
});
