const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'isolir-views-'));
process.env.DB_PATH = path.join(dir, 'test.db');
const { dbRun, getDb } = require('../../services/dbService');
const views = require('../../services/isolirViews');

test.after(async () => {
    await new Promise((resolve) => getDb().close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
});

test('hitungan per pelanggan; buka ulang dalam 5 menit sekali saja', async () => {
    await dbRun('CREATE TABLE customers (id INTEGER PRIMARY KEY, name TEXT, status TEXT, pppoe_username TEXT)');
    await dbRun("INSERT INTO customers VALUES (1, 'A', 'suspended', 'a')");
    const start = Date.parse('2026-12-01T00:00:00Z');
    await views.record(1, start);
    await views.record(1, start + 60000);
    await views.record(1, start + 6 * 60000);
    await views.record(0, start); // tidak dikenali: tidak dicatat
    const [row, ...rest] = await views.list();
    assert.strictEqual(rest.length, 0);
    assert.deepStrictEqual([row.name, row.total], ['A', 2]);
});
