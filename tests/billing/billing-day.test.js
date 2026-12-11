const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bd-'));
process.env.DB_PATH = path.join(dir, 'test.db');
const stub = (rel, exports) => { const file = require.resolve(rel); require.cache[file] = { id: file, filename: file, loaded: true, exports }; };
let setting = 'true';
stub('../../config/settingsManager', { getSetting: (key, fallback) => (key === 'shift_billing_day_after_isolir' ? setting : fallback) });

const { dbRun, dbGet } = require('../../services/dbService');
const { afterRestore } = require('../../services/billingDayShift');
const NOW = new Date(2026, 10, 22, 10, 0); // 22 November 2026

async function seed({ status = 'suspended', invoices }) {
    await dbRun('DELETE FROM customers');
    await dbRun('DELETE FROM invoices');
    await dbRun('INSERT INTO customers (id, status, billing_day) VALUES (1, ?, 10)', [status]);
    for (const [state, due, paid] of invoices) {
        await dbRun('INSERT INTO invoices (customer_id, status, due_date, payment_date) VALUES (1, ?, ?, ?)', [state, due, paid || null]);
    }
}
const day = async () => (await dbGet('SELECT billing_day d FROM customers WHERE id = 1')).d;
const dues = async () => (await dbGet("SELECT group_concat(due_date) d FROM (SELECT due_date FROM invoices ORDER BY id)")).d;
const settled = ['paid', '2026-11-10', '2026-11-22 09:00:00'];

test.before(async () => {
    await dbRun('CREATE TABLE IF NOT EXISTS customers (id INTEGER PRIMARY KEY, status TEXT, billing_day INTEGER)');
    await dbRun('CREATE TABLE IF NOT EXISTS invoices (id INTEGER PRIMARY KEY AUTOINCREMENT, customer_id INTEGER, status TEXT, due_date TEXT, payment_date TEXT)');
});

test('isolir lalu lunas: tanggal pindah ke tanggal bayar, tagihan terbit ikut mundur', async () => {
    await seed({ invoices: [settled, ['unpaid', '2026-12-10'], ['unpaid', '2026-11-25']] });
    assert.deepStrictEqual(await afterRestore(1, NOW), { from: 10, to: 22, invoices: 1 });
    assert.strictEqual(await day(), 22);
    assert.strictEqual(await dues(), '2026-11-10,2026-12-22,2026-11-25'); // yang 25 tidak dimajukan
});

test('tidak berubah bila opsi mati, tidak diisolir, masih menunggak, atau tanpa pembayaran', async () => {
    setting = 'false';
    await seed({ invoices: [settled] });
    assert.strictEqual(await afterRestore(1, NOW), null);
    setting = 'true';
    for (const data of [
        { status: 'active', invoices: [settled] },
        { invoices: [settled, ['unpaid', '2026-10-10']] },
        { invoices: [['paid', '2026-10-10', '2026-10-09 09:00:00']] },
    ]) {
        await seed(data);
        assert.strictEqual(await afterRestore(1, NOW), null);
        assert.strictEqual(await day(), 10);
    }
});

test('tanggal 29-31 dibulatkan ke 28', async () => {
    await seed({ invoices: [['paid', '2026-12-10', '2026-12-31 08:00:00']] });
    assert.strictEqual((await afterRestore(1, new Date(2026, 11, 31, 9))).to, 28);
});
