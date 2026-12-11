const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tek-'));
process.env.DB_PATH = path.join(dir, 'test.db');

const technician = { id: 7, name: 'Uji', role: 'technician', area_ids: [1] };
const authModule = require('../../routes/technicianAuth');
authModule.technicianAuth = (req, _res, next) => { req.technician = technician; next(); };
const billing = require('../../config/billing');
billing.getCustomers = async () => [
    { id: 1, name: 'Ani', coverage_area_id: 1, pppoe_username: 'ani' },
    { id: 2, name: 'Budi', coverage_area_id: 1, pppoe_username: 'budi' },
    { id: 3, name: 'Cici', coverage_area_id: 2, pppoe_username: 'cici' },
    { id: 4, name: 'Dodi', coverage_area_id: 1, pppoe_username: 'dodi', status: 'suspended' },
    { id: 5, name: 'Eka', coverage_area_id: 1, pppoe_username: 'eka', status: 'inactive' }
];
const mikrotik = require('../../config/mikrotik');
mikrotik.getActivePPPoEConnections = async () => ({ success: true, data: [{ name: 'Budi', address: '10.0.0.2', uptime: '1h' }], unreachable: ['R2'] });

const express = require('express');
const { dbRun } = require('../../services/dbService');
const { ensureSchema } = require('../../services/acslite/schema');

let server;
let base;
const get = (url) => fetch(base + url, { headers: { accept: 'application/json' } }).then((r) => r.json());

test.before(async () => {
    await dbRun('CREATE TABLE IF NOT EXISTS customers (id INTEGER PRIMARY KEY, name TEXT, address TEXT, coverage_area_id INTEGER, pppoe_username TEXT, status TEXT)').catch(() => {});
    await ensureSchema();
    const app = express();
    app.use('/technician', require('../../routes/technicianDashboard'));
    server = app.listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    base = `http://127.0.0.1:${server.address().port}/technician`;
});
test.after(() => server.close());

test('PPPoE: hanya pelanggan aktif di area teknisi, yang online di atas, router bermasalah disebut', async () => {
    const result = await get('/api/monitoring/pppoe-active');
    assert.deepStrictEqual(result.data.map((r) => [r.customer_name, r.status]), [['Budi', 'online'], ['Ani', 'offline']]);
    assert.strictEqual(result.noArea, false);
    assert.deepStrictEqual(result.unreachable, ['R2']);
});

test('PPPoE: teknisi tanpa area diberi tahu, tidak melihat pelanggan siapa pun', async () => {
    technician.area_ids = [];
    try {
        const result = await get('/api/monitoring/pppoe-active');
        assert.strictEqual(result.noArea, true);
        assert.strictEqual(result.count, 0);
    } finally {
        technician.area_ids = [1];
    }
});

test('monitoring ACS Lite: pelanggan terhubung di area teknisi, tanpa password', async () => {
    await dbRun("INSERT INTO customers (id, name, address, coverage_area_id, pppoe_username, status) VALUES (1,'Ani','Jl A',1,'ani','active'), (3,'Cici','Jl C',2,'cici','active'), (4,'Dodi','Jl D',1,'dodi','suspended')");
    for (const [sn, online, customer] of [['SN1', 1, 1], ['SN3', 1, 3], ['SN4', 0, 4], ['SN9', 0, null]]) {
        await dbRun("INSERT INTO acsl_device (sn, model, online, rx, synced_at) VALUES (?, 'F609', ?, -21.5, '2026-12-11 10:00:00')", [sn, online]);
        if (customer) await dbRun("INSERT INTO acsl_link (sn, customer_id, source) VALUES (?, ?, 'manual')", [sn, customer]);
    }
    const result = await get('/api/monitoring-data');
    assert.strictEqual(result.source, 'acslite');
    assert.deepStrictEqual(result.devices.map((d) => [d.serialNumber, d.customerName, d.status]), [['SN1', 'Ani', 'Online']]);
    assert.ok(!('password' in result.devices[0]));
    assert.deepStrictEqual(result.statistics, { total: 1, online: 1, offline: 0 });
});
