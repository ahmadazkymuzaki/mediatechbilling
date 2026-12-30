/**
 * ACS Lite di Billing: hapus modem lama (sudah diganti) dan status PPPoE untuk modem yang berhenti melapor.
 * ACS Lite dan MikroTik diganti tiruan; database sementara (data/billing.db tidak disentuh).
 */
const test = require('node:test');
const assert = require('node:assert');
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'acsl-rm-'));
process.env.DB_PATH = path.join(tmp, 'billing.db');
Object.assign(process.env, { ACSLITE_ENABLED: 'true', ACSLITE_URL: 'http://127.0.0.1:9', ACSLITE_TOKEN: 'token-uji-integrasi-0123456789-abcdefgh' });
// pengaturan tiruan: settings.json asli tidak tersentuh, notifikasi ACS mati
const uiSettings = {};
require('../../services/acslite/config').useStore({ getSetting: (k, d) => (k in uiSettings ? uiSettings[k] : d), setSetting: (k, v) => { uiSettings[k] = v; return true; } });

// MikroTik tiruan: daftar sesi PPPoE aktif
let sessions = { success: true, names: [] };
const mikrotikPath = require.resolve('../../config/mikrotik');
require.cache[mikrotikPath] = { id: mikrotikPath, filename: mikrotikPath, loaded: true, exports: {
    getActivePPPoEConnections: async () => ({ success: sessions.success, data: sessions.names.map((name) => ({ name })) })
} };

const client = require('../../services/acslite/client');
const sync = require('../../services/acslite/sync');
const summon = require('../../services/acslite/summon');
const db = require('../../services/dbService');

let report = [];
client.devices = async () => ({ data: report, pages: 1 });
client.action = async () => ({ answered: false });
client.device = async () => null;

const OLD = new Date(Date.now() - 3 * 86400e3).toISOString();
const dev = (sn, pppoe, lastInform, online) => ({ sn, pppoe, lastInform, online, seen: true, model: 'F670L', vendor: 'ZTE' });

let app, base;
const who = { admin: { isAdmin: true, adminRole: 'admin', adminUser: 'admin1' }, viewer: { isAdmin: true, adminRole: 'technician_manager', adminUser: 'tm' } };
async function call(p, { as = 'admin', method = 'GET', body } = {}) {
    const r = await fetch(base + '/admin/acslite/api' + p, { method, headers: { 'x-who': as, accept: 'application/json', ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
    const j = await r.json().catch(() => ({}));
    return { status: r.status, data: j.data, message: j.message };
}
const item = async (sn) => (await call('/devices')).data.items.find((i) => i.sn === sn);

test.before(async () => {
    await db.dbRun('CREATE TABLE customers (id INTEGER PRIMARY KEY, name TEXT, phone TEXT, username TEXT, pppoe_username TEXT, onu_sn TEXT, mac_address TEXT, status TEXT)');
    await db.dbRun('CREATE TABLE onu_devices (id INTEGER PRIMARY KEY, serial_number TEXT, mac_address TEXT, customer_id INTEGER)');
    await db.dbRun("INSERT INTO customers (id, name, phone, username, pppoe_username, status) VALUES (1, 'Budi', '081', 'u1', 'budi', 'active'), (2, 'Sari', '082', 'u2', 'sari', 'active')");
    const express = require('../../node_modules/express');
    const server = express();
    server.use(express.json());
    server.use((req, _res, next) => { req.session = { ...who[req.headers['x-who'] || 'admin'] }; next(); });
    server.use('/admin', require('../../routes/adminAcsLite'));
    await new Promise((r) => { app = server.listen(0, '127.0.0.1', r); });
    base = `http://127.0.0.1:${app.address().port}`;
});
test.after(async () => {
    app.closeAllConnections();
    await new Promise((r) => app.close(r));
    await new Promise((r) => setTimeout(r, 300));
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) { /* Windows: DB masih dibuka */ }
});

test('hapus modem lama: tautan dilepas, tidak kembali saat sinkron, kembali bila melapor lagi', async () => {
    report = [dev('OLD1', 'budi', OLD, false), dev('NEW1', 'budi', new Date().toISOString(), true)];
    await sync.sync();
    assert.strictEqual((await call('/devices/OLD1/link', { method: 'POST', body: { customerId: 1 } })).status, 200);
    assert.strictEqual((await item('OLD1')).newer_sn, 'NEW1', 'modem lama ditandai ada pengganti');

    assert.strictEqual((await call('/devices/NEW1', { method: 'DELETE' })).status, 409, 'modem yang masih melapor tidak bisa dihapus');
    assert.strictEqual((await call('/devices/OLD1', { method: 'DELETE', as: 'viewer' })).status, 403);
    const r = await call('/devices/OLD1', { method: 'DELETE' });
    assert.strictEqual(r.status, 200, r.message);
    assert.deepStrictEqual(r.data, { removed: true, unlinked: true });
    assert.strictEqual(await item('OLD1'), undefined);
    assert.strictEqual(await db.dbGet("SELECT 1 x FROM acsl_link WHERE sn = 'OLD1'"), undefined);
    assert.strictEqual((await db.dbGet("SELECT action FROM acsl_link_history WHERE sn = 'OLD1' ORDER BY id DESC LIMIT 1")).action, 'remove');
    assert.ok(await db.dbGet("SELECT 1 x FROM acs_audit_log WHERE action = 'ACSLITE_REMOVE' AND device_id = 'OLD1' AND customer_id = 1"));

    await sync.sync();
    assert.strictEqual(await item('OLD1'), undefined, 'sinkron tidak memasukkannya lagi');
    assert.strictEqual((await call('/devices/OLD1', { method: 'DELETE' })).status, 404);

    report = [dev('OLD1', 'budi', new Date().toISOString(), true), dev('NEW1', 'budi', new Date().toISOString(), true)];
    await sync.sync();
    assert.ok(await item('OLD1'), 'muncul lagi setelah benar-benar melapor ke ACS');
    assert.strictEqual(await db.dbGet("SELECT 1 x FROM acsl_removed WHERE sn = 'OLD1'"), undefined);
});

test('status: offline di ACS tetapi sesi PPPoE aktif ditandai; tanpa sesi tetap offline', async () => {
    report = [dev('A1', 'Sari', OLD, false), dev('B1', 'tono', OLD, false), dev('C1', 'citra', new Date().toISOString(), true)];
    await sync.sync();
    sessions = { success: true, names: ['SARI', 'citra'] };
    assert.strictEqual((await item('A1')).session, true);
    assert.strictEqual((await item('B1')).session, false);
    assert.strictEqual((await item('C1')).session, undefined, 'modem online tidak perlu dicek');
    sessions = { success: false, names: [] };
    assert.strictEqual((await item('A1')).session, null, 'MikroTik gagal: tidak bisa dipastikan');
});

test('summon: sesi PPPoE milik modem pengganti tidak membuat modem lama dianggap aktif', async () => {
    report = [dev('OLD2', 'dewi', OLD, false), dev('NEW2', 'dewi', new Date().toISOString(), true), dev('SOLO', 'eko', OLD, false)];
    await sync.sync();
    const old = await summon.summon('OLD2', { pppoe: async () => true });
    assert.deepStrictEqual([old.active, old.newerSn], [false, 'NEW2']);
    const solo = await summon.summon('SOLO', { pppoe: async () => true });
    assert.deepStrictEqual([solo.active, solo.newerSn], [true, null]);
});
