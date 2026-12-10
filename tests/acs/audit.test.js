/**
 * Audit pelanggan terhadap ACS Lite: database sementara, daftar perangkat tiruan (client.devices diganti).
 * Jalankan: node --test --test-force-exit tests/acs/audit.test.js
 */
const test = require('node:test');
const assert = require('node:assert');
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');

const ROOT = path.join(__dirname, '../..');
process.env.DB_PATH = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'acsl-audit-')), 'billing.db');
Object.assign(process.env, { ACSLITE_ENABLED: 'true', ACSLITE_URL: 'http://127.0.0.1:1', ACSLITE_TOKEN: 'token-uji-integrasi-0123456789-abcdefgh' });
require('../../services/acslite/config').useStore({ getSetting: (k, d) => d, setSetting: () => true });

const db = require('../../services/dbService');
const client = require('../../services/acslite/client');
const sync = require('../../services/acslite/sync');
const audit = require('../../services/acslite/customerAudit');

let devices = [], down = false;
client.devices = async () => {
    if (down) throw Object.assign(new Error('ACS Lite tidak bisa dihubungi.'), { status: 503 });
    return { data: devices, pages: 1 };
};
const modem = (sn, extra = {}) => ({ sn, model: 'F670L', online: true, seen: true, lastInform: new Date().toISOString(), ...extra });
const req = { session: { isAdmin: true, adminRole: 'admin', adminUser: 'admin1' }, ip: '127.0.0.1' };
const status = async () => Object.fromEntries((await audit.list({ size: 100 })).items.map((r) => [r.customer_id || r.sn, r.status]));

test.before(async () => {
    await db.dbRun('CREATE TABLE customers (id INTEGER PRIMARY KEY, name TEXT, phone TEXT, username TEXT, status TEXT, onu_sn TEXT, mac_address TEXT, pppoe_username TEXT, odp_id INTEGER, coverage_area_id INTEGER)');
    await db.dbRun('CREATE TABLE odps (id INTEGER PRIMARY KEY, name TEXT)');
    await db.dbRun('CREATE TABLE coverage_areas (id INTEGER PRIMARY KEY, name TEXT)');
    await db.dbRun('CREATE TABLE onu_devices (id INTEGER PRIMARY KEY, serial_number TEXT, mac_address TEXT, customer_id INTEGER)');
    await db.dbRun("INSERT INTO odps VALUES (7, 'ODP-A')");
    const add = (id, name, state, sn, pppoe, extra = {}) => db.dbRun('INSERT INTO customers (id, name, phone, username, status, onu_sn, mac_address, pppoe_username, odp_id) VALUES (?,?,?,?,?,?,?,?,?)',
        [id, name, '+628' + id, 'u' + id, state, sn, extra.mac || '', pppoe, extra.odp || null]);
    await add(1, 'Terhubung', 'active', 'SN-1', 'a', { odp: 7 });
    await add(2, 'Belum Ada', 'active', 'SN-HILANG', 'b');
    await add(3, 'Beda Serial', 'suspended', 'SN-LAMA', 'c');
    await add(4, 'Kembar A', 'active', 'SN-4', 'd');
    await add(5, 'Kembar B', 'active', 'sn-4', 'e');
    await add(6, 'Berhenti', 'inactive', 'SN-6', 'f');
    await add(7, 'Kosong', 'active', '', '');
    await add(8, 'Lewat MAC', 'active', '', 'g', { mac: 'aa-bb-cc-00-00-08' });
    await add(9, 'PPPoE Ganda', 'active', '', 'h');
    await add(10, '=Rumus', 'pending_approval', '', 'z');
    devices = [modem('SN-1'), modem('SN-BARU', { pppoe: 'c' }), modem('SN-4'), modem('SN-6'), modem('SN-MAC', { mac: 'AA:BB:CC:00:00:08' }),
        modem('SN-H1', { pppoe: 'h' }), modem('SN-H2', { pppoe: 'h' }), modem('SN-LIAR', { pppoe: 'tak-dikenal' })];
});

test('sebelum sinkron pertama: AUDIT_PENDING, tidak ada yang divonis', async () => {
    assert.strictEqual((await audit.run()).state, 'AUDIT_PENDING');
    const s = await audit.summary();
    assert.deepStrictEqual([s.state, s.active, s.notConnected, s.pending, s.coverage], ['AUDIT_PENDING', 8, 0, 8, 0]);
});

test('kategori hasil audit setelah sinkron; audit tidak membuat relasi apa pun', async () => {
    const mapping = require('../../services/acslite/mapping');
    await sync.sync();
    await mapping.link(req, 'SN-1', 1);
    await audit.run();
    assert.deepStrictEqual(await status(), {
        1: 'CONNECTED', 2: 'NOT_REGISTERED', 3: 'SERIAL_MISMATCH', 4: 'DUPLICATE_DEVICE', 5: 'DUPLICATE_DEVICE', 6: 'INACTIVE_CUSTOMER',
        7: 'UNKNOWN', 8: 'UNKNOWN', 9: 'UNKNOWN', 'SN-LIAR': 'DEVICE_UNMATCHED'
    });
    assert.strictEqual((await db.dbAll('SELECT * FROM acsl_link')).length, 1);
    const ambiguous = await audit.detail('c:9');
    assert.deepStrictEqual([ambiguous.row.sn, ambiguous.devices.length], ['', 2]);
    const s = await audit.summary();
    assert.deepStrictEqual([s.state, s.active, s.connected, s.notConnected, s.mismatch, s.duplicate, s.unmatchedDevices, s.inactive, s.pending, s.coverage],
        ['ok', 8, 1, 4, 1, 2, 1, 1, 0, 12.5]);
    const before = (await db.dbAll('SELECT * FROM acsl_audit_history')).length;
    await audit.run();
    assert.strictEqual((await db.dbAll('SELECT * FROM acsl_audit_history')).length, before, 'tanpa perubahan, riwayat tidak bertambah');
});

test('ACS Lite down: status dipertahankan, SOURCE_UNAVAILABLE', async () => {
    const before = await status(), ok = (await audit.summary()).lastOk;
    down = true;
    devices = [];
    await assert.rejects(sync.sync(), /tidak bisa dihubungi/);
    const s = await audit.summary();
    assert.deepStrictEqual([s.state, s.connected, s.lastOk], ['SOURCE_UNAVAILABLE', 1, ok]);
    assert.strictEqual((await audit.run()).changed, 0);
    assert.deepStrictEqual(await status(), before);
    // menjawab tetapi kosong juga tidak boleh mengubah CONNECTED
    down = false;
    await sync.sync();
    assert.strictEqual((await audit.summary()).state, 'SOURCE_UNAVAILABLE');
    assert.deepStrictEqual(await status(), before);
});

test('hubungkan, pindahkan, dan lepas manual: tervalidasi dan tercatat', async () => {
    devices = [modem('SN-1'), modem('SN-BARU', { pppoe: 'c' }), modem('SN-4'), modem('SN-6'), modem('SN-MAC', { mac: 'AA:BB:CC:00:00:08' }), modem('SN-LIAR')];
    await sync.sync();
    await assert.rejects(audit.connect(req, 2, 'SN-LIAR'), /berbeda/);
    await assert.rejects(audit.connect(req, 999, 'SN-LIAR'), /tidak ditemukan/);
    await assert.rejects(audit.connect(req, 8, 'TIDAK-ADA'), /tidak ada di data/);
    await assert.rejects(audit.connect(req, 8, 'SN-1'), /pelanggan lain/);
    await audit.connect(req, 8, 'SN-MAC');
    assert.strictEqual((await status())[8], 'CONNECTED');
    await audit.connect(req, 2, 'SN-LIAR', { confirmMismatch: true });
    assert.strictEqual((await status())[2], 'SERIAL_MISMATCH');
    // status sama sebelum dan sesudah dihubungkan: tindakan admin tetap tercatat
    const entries = async () => (await audit.detail('c:3')).history.filter((h) => h.source === 'manual').length;
    assert.strictEqual(await entries(), 0);
    await audit.connect(req, 3, 'SN-BARU', { confirmMismatch: true });
    assert.deepStrictEqual([(await status())[3], await entries()], ['SERIAL_MISMATCH', 1]);
    assert.strictEqual((await status())['SN-LIAR'], undefined);
    await audit.connect(req, 7, 'SN-LIAR', { move: true });
    assert.deepStrictEqual([(await status())[7], (await status())[2]], ['CONNECTED', 'NOT_REGISTERED']);
    await assert.rejects(audit.disconnect(req, 2, 'SN-LIAR'), /tidak terhubung/);
    await audit.disconnect(req, 7, 'SN-LIAR');
    assert.deepStrictEqual([(await status())[7], (await status())['SN-LIAR']], ['UNKNOWN', 'DEVICE_UNMATCHED']);
    const { history } = await audit.detail('c:7');
    assert.deepStrictEqual(history.slice(0, 2).map((h) => [h.status_before, h.status_after, h.sn_before, h.source, h.actor]),
        [['CONNECTED', 'UNKNOWN', 'SN-LIAR', 'manual', 'admin1'], ['UNKNOWN', 'CONNECTED', '', 'manual', 'admin1']]);
});

test('filter, urutan, halaman', async () => {
    assert.deepStrictEqual((await audit.list({ q: 'sn-baru' })).items.map((r) => r.customer_id), [3]);
    assert.deepStrictEqual((await audit.list({ q: '#4' })).items.map((r) => r.customer_id), [4]);
    assert.deepStrictEqual((await audit.list({ odp: 7 })).items.map((r) => r.odp), ['ODP-A']);
    assert.ok((await audit.list({ status: 'NOT_CONNECTED' })).items.every((r) => ['NOT_REGISTERED', 'UNKNOWN'].includes(r.status)));
    const sorted = (await audit.list({ sort: 'customer', dir: 'desc', size: 100 })).items.map((r) => r.customer_id);
    assert.deepStrictEqual(sorted.slice(0, 2), [9, 8]);
    assert.strictEqual((await audit.list({ sort: 'x; DROP TABLE customers', page: 99 })).page, 1);
});

test('API dan export: izin dijaga, CSV aman dari rumus, tanpa rahasia', async () => {
    const express = require(path.join(ROOT, 'node_modules/express'));
    const app = express();
    app.use(express.json());
    const who = { admin: req.session, viewer: { isAdmin: true, adminRole: 'technician_manager', adminUser: 'tm' }, none: {} };
    app.use((r, res, next) => { r.session = { ...who[r.headers['x-who'] || 'admin'] }; next(); });
    app.use('/admin', require('../../routes/adminAcsLite'));
    const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
    const call = (p, as = 'admin', method = 'GET') => fetch(`http://127.0.0.1:${server.address().port}/admin/acslite${p}`,
        { method, redirect: 'manual', headers: { 'x-who': as, accept: 'application/json', 'content-type': 'application/json' }, body: method === 'POST' ? '{}' : undefined });
    try {
        assert.strictEqual((await call('/api/audit/summary', 'viewer')).status, 200);
        assert.notStrictEqual((await call('/api/audit/summary', 'none')).status, 200);
        for (const p of ['/api/audit/run', '/api/audit/link', '/api/audit/unlink']) assert.strictEqual((await call(p, 'viewer', 'POST')).status, 403);
        assert.strictEqual((await call('/audit/export?format=csv', 'viewer')).status, 403);
        assert.strictEqual((await (await call('/api/audit/run', 'admin', 'POST')).json()).data.state, 'ok');
        await db.dbRun("UPDATE customers SET status = 'active' WHERE id = 10");
        await audit.run();
        const csv = await (await call('/audit/export?format=csv')).text();
        assert.ok(csv.includes("'=Rumus") && csv.includes("'+6281") && csv.includes('SERIAL_MISMATCH'));
        assert.ok(!/password|token/i.test(csv));
        const xlsx = await call('/audit/export?status=CONNECTED');
        assert.match(xlsx.headers.get('content-disposition'), /\.xlsx/);
        assert.strictEqual(Buffer.from(await xlsx.arrayBuffer()).subarray(0, 2).toString(), 'PK');
    } finally { server.close(); }
});
