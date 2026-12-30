const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'settle-'));
process.env.DB_PATH = path.join(dir, 'test.db');
// Database baru butuh dua kali start: sebagian ALTER baru berhasil setelah tabelnya ada.
const root = path.join(__dirname, '../..');
for (let i = 0; i < 2; i++) {
    require('child_process').execFileSync(process.execPath, ['-e', "require('./config/billing');setTimeout(() => process.exit(0), 2500)"],
        { cwd: root, env: process.env, stdio: 'ignore' });
}
const settings = require('../../config/settingsManager');
const realGet = settings.getSetting;
settings.getSetting = (key, fallback) => (key === 'show_arrears_note' ? 'true' : realGet(key, fallback));

const billing = require('../../config/billing');
const { dbRun, dbGet, dbAll } = require('../../services/dbService');

// Gateway tiruan: hasil webhook ditentukan pengujian; tidak ada notifikasi keluar.
let webhook = null;
billing.paymentGateway = { handleWebhook: async () => webhook };
billing.sendPaymentSuccessNotification = async () => {};

// November 100rb dan Desember 100rb; Desember mencatat tunggakan November.
async function seed({ decArrears = 100000 } = {}) {
    // Anak dulu, induk belakangan (foreign key)
    for (const table of ['payment_gateway_transactions', 'collector_payments', 'wallet_ledger', 'payments', 'transactions', 'invoices', 'customers']) {
        await dbRun(`DELETE FROM ${table}`);
    }
    await dbRun("INSERT OR IGNORE INTO packages (id, name, price, speed) VALUES (1, 'P', 100000, '10')");
    await dbRun("INSERT INTO customers (id, username, name, phone, package_id, status, wallet_balance) VALUES (1, 'u1', 'Budi', '628111', 1, 'active', 0)");
    await dbRun("INSERT INTO invoices (id, customer_id, package_id, invoice_number, amount, arrears_amount, due_date, status) VALUES (1, 1, 1, 'INV-NOV', 100000, 0, '2026-11-20', 'unpaid')");
    await dbRun("INSERT INTO invoices (id, customer_id, package_id, invoice_number, amount, arrears_amount, due_date, status) VALUES (2, 1, 1, 'INV-DES', 100000, ?, '2026-12-20', 'unpaid')", [decArrears]);
}
const rows = () => dbAll('SELECT id, status, amount_paid, COALESCE(discount, 0) AS discount FROM invoices ORDER BY id');
const states = async () => (await rows()).map((r) => `${r.status}:${r.amount_paid || 0}:${r.discount}`);
const wallet = async () => (await dbGet('SELECT wallet_balance w FROM customers WHERE id = 1')).w || 0;
const paymentsTotal = async () => (await dbGet('SELECT COALESCE(SUM(amount), 0) s FROM payments')).s;

async function gatewayTx(orderId, invoiceId, amount) {
    await dbRun("INSERT INTO payment_gateway_transactions (invoice_id, gateway, order_id, amount, status) VALUES (?, 'tripay', ?, ?, 'pending')", [invoiceId, orderId, amount]);
}
function pay(orderId, amount) {
    webhook = { order_id: orderId, status: 'success', amount };
    return billing.handlePaymentWebhook({ body: {} }, 'tripay');
}

test.before(async () => {
    await new Promise((r) => setTimeout(r, 1500));
    await dbRun(`CREATE TABLE IF NOT EXISTS transactions (id INTEGER PRIMARY KEY, invoice_id INTEGER, type TEXT, category TEXT, amount REAL,
        payment_method TEXT, status TEXT, collector_id INTEGER, admin_id INTEGER, timestamp TEXT, customer_id INTEGER, payment_id INTEGER, income_id INTEGER)`);
    for (const column of ['reference_number TEXT', 'notes TEXT', 'proof_image TEXT', 'collector_id INTEGER', 'commission_amount REAL',
        "payment_type TEXT DEFAULT 'direct'", 'remittance_status TEXT', 'updated_at TEXT']) {
        await dbRun(`ALTER TABLE payments ADD COLUMN ${column}`).catch(() => {});
    }
    await dbRun(`CREATE TABLE IF NOT EXISTS collector_payments (id INTEGER PRIMARY KEY, collector_id INTEGER, customer_id INTEGER, invoice_id INTEGER,
        payment_amount REAL, commission_amount REAL, payment_method TEXT, notes TEXT, status TEXT, payment_date TEXT, collected_at TEXT, admin_id TEXT, updated_at TEXT)`);
    await dbRun('CREATE TABLE IF NOT EXISTS collector_payment_requests (id INTEGER PRIMARY KEY, customer_id INTEGER, invoice_ids TEXT, status TEXT)');
    await dbRun('CREATE TABLE IF NOT EXISTS collectors (id INTEGER PRIMARY KEY, name TEXT, phone TEXT, commission_rate REAL)');
    await dbRun('CREATE TABLE IF NOT EXISTS routers (id INTEGER PRIMARY KEY, name TEXT, nas_ip TEXT)');
    await dbRun('ALTER TABLE customers ADD COLUMN router_id INTEGER').catch(() => {});
    for (const column of ['confirmed_by INTEGER', 'collector_id INTEGER', 'proof_of_payment TEXT', 'discount_note TEXT']) {
        await dbRun(`ALTER TABLE invoices ADD COLUMN ${column}`).catch(() => {});
    }
});
test.after(async () => {
    await new Promise((r) => setTimeout(r, 1000));
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) { /* Windows: berkas DB masih dibuka */ }
});

// Memuat router admin ikut menjadwalkan cron InvoiceScheduler dan memantau settings.json (config/mikrotik);
// keduanya dihentikan agar proses uji bisa selesai.
function stopRouterBackground() {
    fs.unwatchFile(path.join(process.cwd(), 'settings.json'));
    const tasks = require('node-cron').getTasks();
    for (const task of (tasks && tasks.values ? tasks.values() : [])) task.stop();
}

test('tandai Desember lunas (bayar satu bulan): November TIDAK ikut lunas dan tidak diberi diskon', async () => {
    await seed();
    await billing.updateInvoiceStatus(2, 'paid', 'cash', 1);
    assert.deepStrictEqual(await states(), ['unpaid:0:0', 'paid:100000:0']);
    const nov = await dbGet('SELECT discount_note FROM invoices WHERE id = 1');
    assert.ok(!String(nov.discount_note || '').includes('Carry-over'));
});

test('uang dua bulan dicatat di Desember: kelebihannya melunasi November, sekali saja', async () => {
    await seed();
    await dbRun("INSERT INTO payments (invoice_id, amount, payment_method) VALUES (2, 200000, 'cash')");
    await dbRun("UPDATE invoices SET status = 'paid', amount_paid = 200000 WHERE id = 2");
    const r = await billing.settlePreviousInvoices(2);
    assert.strictEqual(r.moved, 100000);
    assert.deepStrictEqual(await states(), ['paid:100000:0', 'paid:100000:0']);
    assert.strictEqual((await billing.settlePreviousInvoices(2)).moved, 0, 'dipanggil ulang tidak memindah lagi');
});

test('kelebihan kurang dari satu bulan: November menjadi cicilan', async () => {
    await seed();
    await dbRun("INSERT INTO payments (invoice_id, amount, payment_method) VALUES (2, 150000, 'cash')");
    await dbRun("UPDATE invoices SET status = 'paid', amount_paid = 150000 WHERE id = 2");
    await billing.settlePreviousInvoices(2);
    assert.deepStrictEqual(await states(), ['partial:50000:0', 'paid:100000:0']);
});

test('amount_paid tercatat ganda tanpa uang di payments: tidak dianggap kelebihan', async () => {
    await seed();
    await dbRun("INSERT INTO payments (invoice_id, amount, payment_method) VALUES (2, 100000, 'cash')");
    await dbRun("UPDATE invoices SET status = 'paid', amount_paid = 200000 WHERE id = 2");
    assert.strictEqual((await billing.settlePreviousInvoices(2)).moved, 0);
    assert.strictEqual((await rows())[0].status, 'unpaid');
});

test('gateway: bayar Desember + tunggakan melunasi keduanya', async () => {
    await seed();
    await gatewayTx('A', 2, 200000);
    const r = await pay('A', 200000);
    assert.strictEqual(r.message, 'Payment processed successfully');
    assert.deepStrictEqual(await states(), ['paid:100000:0', 'paid:100000:0']);
    assert.strictEqual(await wallet(), 0);
});

test('gateway: bayar Desember saja (tanpa catatan tunggakan) melunasi DESEMBER, bukan November', async () => {
    await seed({ decArrears: 0 });
    await gatewayTx('B', 2, 100000);
    await pay('B', 100000);
    assert.deepStrictEqual(await states(), ['unpaid:0:0', 'paid:100000:0']);
});

test('gateway: webhook yang sama dua kali tidak dicatat dua kali', async () => {
    await seed();
    await gatewayTx('C', 1, 100000);
    await pay('C', 100000);
    const again = await pay('C', 100000);
    assert.strictEqual(again.duplicate, true);
    assert.strictEqual(await paymentsTotal(), 100000);
});

test('gateway: link kedua dibayar setelah tagihannya lunas, uangnya masuk saldo (tidak hilang)', async () => {
    await seed();
    await gatewayTx('D1', 2, 200000);
    await gatewayTx('D2', 1, 100000);
    await pay('D1', 200000);
    const second = await pay('D2', 100000);
    assert.strictEqual(second.credited, true);
    assert.strictEqual(second.wallet_added, 100000);
    assert.deepStrictEqual(await states(), ['paid:100000:0', 'paid:100000:0']);
    assert.strictEqual(await wallet(), 100000);
    const ledger = await dbGet("SELECT COUNT(*) n, SUM(amount) s FROM wallet_ledger WHERE customer_id = 1 AND source = 'overpayment'");
    assert.deepStrictEqual([ledger.n, ledger.s], [1, 100000]);
});

test('gateway: kurang bayar ditolak', async () => {
    await seed();
    await gatewayTx('E', 2, 200000);
    await assert.rejects(() => pay('E', 100000), /Underpayment/);
    assert.deepStrictEqual(await states(), ['unpaid:0:0', 'unpaid:0:0']);
});

test('setoran kolektor cicilan: verifikasi tidak membuat tagihan lunas', async () => {
    await seed();
    const p = await billing.recordCollectorPayment({ invoice_id: 2, amount: 40000, payment_method: 'cash', notes: 'x', collector_id: 7, commission_amount: 0, admin_id: 1 });
    assert.strictEqual((await dbGet('SELECT status FROM invoices WHERE id = 2')).status, 'partially_paid');
    const pid = (await dbGet('SELECT id FROM payments WHERE invoice_id = 2')).id;
    await billing.verifyCollectorPayment(pid, 1);
    assert.deepStrictEqual(await states(), ['unpaid:0:0', 'partially_paid:40000:0']);
    assert.ok(p);
});

test('setoran kolektor penuh: verifikasi tetap lunas dan tunggakan tidak ikut lunas', async () => {
    await seed();
    await billing.recordCollectorPayment({ invoice_id: 2, amount: 100000, payment_method: 'cash', notes: 'x', collector_id: 7, commission_amount: 0, admin_id: 1 });
    const pid = (await dbGet('SELECT id FROM payments WHERE invoice_id = 2')).id;
    await billing.verifyCollectorPayment(pid, 1);
    assert.deepStrictEqual(await states(), ['unpaid:0:0', 'paid:100000:0']);
});

test('laporan keuangan lama: pembayaran gateway dihitung sekali', async () => {
    await seed();
    await gatewayTx('F', 2, 200000);
    await pay('F', 200000);
    await dbRun("UPDATE payment_gateway_transactions SET status = 'success' WHERE order_id = 'F'");
    const today = new Date(Date.now() + 7 * 3600e3).toISOString().slice(0, 10);
    const wide = ['2000-01-01', '2999-12-31'];
    const report = await billing.getFinancialReport(wide[0], wide[1], 'income');
    const list = Array.isArray(report) ? report : (report.transactions || report.data || []);
    const total = list.reduce((s, r) => s + Number(r.amount || 0), 0);
    assert.strictEqual(total, 200000, `laporan ${today}: ${JSON.stringify(list.map((r) => [r.gateway_name, r.amount]))}`);
});

// Perintah WhatsApp admin dan buka isolir otomatis: notifikasi & MikroTik diganti tiruan.
const commands = require('../../config/billing-commands');
const suspension = require('../../config/serviceSuspension');
const sent = [];
const restored = [];
commands.sendFormattedMessage = async (_jid, msg) => { sent.push(msg); };
suspension.restoreCustomerService = async (customer) => { restored.push(customer.id); return { success: true }; };
const lastMsg = () => sent[sent.length - 1] || '';

test('WA payinvoice: nominal kurang jadi cicilan, lebih ditolak, sisa pas jadi lunas', async () => {
    await seed();
    await commands.handlePayInvoice('x', ['2', '60000', 'cash']);
    assert.match(lastMsg(), /Cicilan \(sisa Rp40\.000\)/);
    assert.deepStrictEqual(await states(), ['unpaid:0:0', 'partial:60000:0']);

    await commands.handlePayInvoice('x', ['2', '50000', 'cash']);
    assert.match(lastMsg(), /MELEBIHI SISA TAGIHAN/);
    assert.strictEqual(await paymentsTotal(), 60000, 'nominal lebih tidak dicatat');

    await commands.handlePayInvoice('x', ['2', '40000', 'cash']);
    assert.deepStrictEqual(await states(), ['unpaid:0:0', 'paid:100000:0']);
    assert.strictEqual(await paymentsTotal(), 100000);

    await commands.handlePayInvoice('x', ['2', '10000', 'cash']);
    assert.match(lastMsg(), /SUDAH LUNAS/);
    await commands.handlePayInvoice('x', ['1', 'abc', 'cash']);
    assert.match(lastMsg(), /NOMINAL TIDAK VALID/);
    assert.strictEqual(await paymentsTotal(), 100000);
});

test('WA bayar: membayar sisa tagihan terlama (termasuk cicilan), bukan nilai penuh', async () => {
    await seed();
    await dbRun("UPDATE invoices SET status = 'partial', amount_paid = 60000 WHERE id = 1");
    billing.getCustomerByNameOrPhone = async () => dbGet('SELECT * FROM customers WHERE id = 1');
    await commands.handleBayar('x', ['u1']);
    assert.deepStrictEqual(await states(), ['paid:100000:0', 'unpaid:0:0']);
    assert.strictEqual(await paymentsTotal(), 40000);
});

test('buka isolir setelah bayar: cicilan masih dihitung belum lunas', async () => {
    await seed();
    await dbRun("UPDATE customers SET status = 'suspended' WHERE id = 1");
    await dbRun("UPDATE invoices SET status = 'partially_paid', amount_paid = 60000 WHERE id = 1");
    restored.length = 0;
    await commands.handlePayInvoice('x', ['2', '100000', 'cash']);
    assert.deepStrictEqual(restored, [], 'November masih cicilan: jangan dibuka');
    await commands.handlePayInvoice('x', ['1', '40000', 'cash']);
    assert.deepStrictEqual(restored, [1]);
});

test('cron buka isolir: pelanggan dengan cicilan tetap terisolir', async () => {
    await seed();
    await dbRun("UPDATE customers SET status = 'suspended' WHERE id = 1");
    await dbRun("UPDATE invoices SET status = 'paid', amount_paid = 100000 WHERE id = 2");
    await dbRun("UPDATE invoices SET status = 'partial', amount_paid = 60000 WHERE id = 1");
    restored.length = 0;
    await suspension.checkAndRestorePaidCustomers();
    assert.deepStrictEqual(restored, []);
    await dbRun("UPDATE invoices SET status = 'paid', amount_paid = 100000 WHERE id = 1");
    await suspension.checkAndRestorePaidCustomers();
    assert.deepStrictEqual(restored, [1]);
});

test('API setoran kolektor admin: bayar sesuai uang, tanpa amount_paid ganda, sisa uang tidak hilang', async () => {
    const express = require('express');
    await seed();
    await dbRun('INSERT OR REPLACE INTO collectors (id, name, commission_rate) VALUES (7, \'Kol\', 0)');
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => { req.session = { isAdmin: true, adminUser: 'uji', adminId: 1 }; next(); });
    app.use('/admin/billing', require('../../routes/adminBilling'));
    const server = await new Promise((r) => { const sv = app.listen(0, '127.0.0.1', () => r(sv)); });
    const post = (body) => fetch(`http://127.0.0.1:${server.address().port}/admin/billing/api/collector-payment`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ collector_id: 7, customer_id: 1, payment_method: 'cash', ...body })
    }).then(async (r) => ({ status: r.status, ...(await r.json()) }));
    try {
        // Pilih dua tagihan, uang hanya satu bulan: yang pertama lunas, yang kedua tetap belum
        const one = await post({ payment_amount: 100000, invoice_ids: [2, 1] });
        assert.ok(one.success, one.message);
        assert.deepStrictEqual(await states(), ['unpaid:0:0', 'paid:100000:0']);
        assert.strictEqual(await paymentsTotal(), 100000);

        // Uang lebih dari sisa tagihan: ditolak utuh, tidak ada yang tercatat
        const over = await post({ payment_amount: 150000 });
        assert.strictEqual(over.status, 400);
        assert.match(over.message, /melebihi sisa tagihan/);
        assert.deepStrictEqual(await states(), ['unpaid:0:0', 'paid:100000:0']);
        assert.strictEqual(await paymentsTotal(), 100000);

        // Tanpa memilih: cicilan ke tagihan terlama
        const part = await post({ payment_amount: 60000 });
        assert.ok(part.success, part.message);
        assert.deepStrictEqual(await states(), ['partially_paid:60000:0', 'paid:100000:0']);
    } finally {
        server.closeAllConnections();
        await new Promise((r) => server.close(r));
        stopRouterBackground();
    }
});
