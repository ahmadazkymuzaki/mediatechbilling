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
Object.assign(process.env, { ACSLITE_SUMMON_WAIT_MS: '0', ACSLITE_ENABLED: 'true', ACSLITE_URL: 'http://127.0.0.1:1', ACSLITE_TOKEN: 'token-uji-integrasi-0123456789-abcdefgh' });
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

test('notifikasi: hanya perubahan, tanpa banjir di awal, dicoba lagi bila gagal, token tidak bocor', async () => {
    const axios = require(path.join(ROOT, 'node_modules/axios'));
    const alerts = require('../../services/acslite/alerts');
    const config = require('../../services/acslite/config');
    const schema = require('../../services/acslite/schema');
    const saved = { 'telegram_bot.bot_token': '123:RAHASIA' };
    config.useStore({ getSetting: (k, d) => (k in saved ? saved[k] : d), setSetting: (k, v) => { saved[k] = v; return true; } });
    const original = axios.post, sent = [];
    let broken = false;
    axios.post = async (url, body) => { if (broken) throw Object.assign(new Error('gagal ' + url), { code: 'ETIMEDOUT' }); sent.push(body); return { data: {} }; };
    try {
        await schema.ensureSchema();
        await db.dbRun("INSERT INTO customers (id, name, status) VALUES (99, 'Uji_Nama', 'active')");
        const modemAt = (sn, minutesAgo) => db.dbRun('INSERT INTO acsl_device (sn, pppoe, seen, online, last_inform, missing, synced_at) VALUES (?,?,1,1,?,0,?) ON CONFLICT(sn) DO UPDATE SET last_inform=excluded.last_inform',
            [sn, sn.toLowerCase(), new Date(Date.now() - minutesAgo * 60000).toISOString(), new Date().toISOString()]);
        await modemAt('A1', 1);
        await modemAt('A2', 500);
        await db.dbRun("INSERT INTO acsl_link (sn, customer_id, source) VALUES ('A1', 99, 'manual')");
        assert.throws(() => alerts.save({ enabled: true, chatId: 'bukan id' }), /Chat ID/);
        alerts.save({ enabled: true, chatId: '-100123456', minutes: 30 });
        assert.deepStrictEqual(await alerts.check(), { down: 0, up: 0 });
        assert.strictEqual(sent.length, 0);
        await modemAt('A1', 90);
        broken = true;
        await assert.rejects(alerts.check(), (e) => /Telegram/.test(e.message) && !e.message.includes('RAHASIA'));
        broken = false;
        assert.deepStrictEqual(await alerts.check(), { down: 1, up: 0 });
        assert.ok(sent[0].chat_id === '-100123456' && sent[0].text.includes('MODEM DOWN: 1') && sent[0].text.includes('Uji_Nama (a1)') && !sent[0].parse_mode);
        await alerts.check();
        assert.strictEqual(sent.length, 1);
        await modemAt('A1', 0);
        await modemAt('A2', 0);
        assert.deepStrictEqual(await alerts.check(), { down: 0, up: 2 });
        assert.ok(sent[1].text.includes('HIDUP LAGI: 2'));
        alerts.save({ enabled: false, chatId: '-100123456' });
        await modemAt('A1', 90);
        await alerts.check();
        assert.strictEqual(sent.length, 2);
    } finally {
        axios.post = original;
        config.useStore({ getSetting: (k, d) => d, setSetting: () => true });
        for (const t of ['acsl_device', 'acsl_link', 'acsl_alert']) await db.dbRun(`DELETE FROM ${t}`);
        await db.dbRun('DELETE FROM customers WHERE id = 99');
    }
});

test('pindah URL ACS: satu uji dulu, berhasil setelah dua laporan, berhenti bila hilang', async () => {
    const urls = require('../../services/acslite/acsUrl');
    const original = { acsTarget: client.acsTarget, acsMove: client.acsMove };
    const target = 'http://192.168.50.11:7547/', sent = [];
    client.acsTarget = async () => ({ url: target });
    client.acsMove = async (serials) => { sent.push(serials); return { results: serials.map((sn) => ({ sn, status: 'queued' })) }; };
    const at = (min) => new Date(Date.now() + min * 60000).toISOString();
    try {
        await require('../../services/acslite/schema').ensureSchema();
        for (const sn of ['U1', 'U2', 'U3', 'LOKAL', 'LAMBAT']) {
            await db.dbRun('INSERT INTO acsl_device (sn, seen, online, last_inform, missing, synced_at) VALUES (?,1,1,?,0,?)', [sn, at(-3), 'x']);
            await db.dbRun('INSERT INTO acsl_url (sn, url) VALUES (?,?)', [sn, sn === 'LOKAL' ? target : 'http://203.0.113.9:7547/']);
            await db.dbRun('INSERT INTO acsl_interval (sn, seconds) VALUES (?,?)', [sn, sn === 'LAMBAT' ? 43200 : 300]);
        }
        let o = await urls.overview();
        assert.deepStrictEqual([o.local, o.other, o.readyCount, o.slow, o.batch], [1, 4, 3, 1, 1]);
        assert.deepStrictEqual(await urls.move('admin1'), { queued: 1, skipped: 0 });
        assert.deepStrictEqual(sent[0], ['U1']);
        await assert.rejects(urls.move('admin1'), /Menunggu/);
        const state = async (sn) => (await db.dbGet('SELECT state FROM acsl_move WHERE sn = ?', [sn])).state;
        const inform = async (sn, min) => { await db.dbRun('UPDATE acsl_device SET last_inform = ? WHERE sn = ?', [at(min), sn]); await urls.track(); };
        await inform('U1', 1); // laporan yang menerima perintah: belum membuktikan apa pun
        assert.strictEqual(await state('U1'), 'waiting');
        await db.dbRun("UPDATE acsl_url SET url = ? WHERE sn = 'U1'", [target]);
        await inform('U1', 6);
        assert.strictEqual(await state('U1'), 'ok');
        o = await urls.overview();
        assert.deepStrictEqual([o.moved, o.batch, o.blocked], [1, 10, '']);
        assert.deepStrictEqual(await urls.move('admin1'), { queued: 2, skipped: 0 });
        await urls.track(new Date(Date.now() + 3 * 3600000)); // tidak ada yang melapor lagi
        assert.deepStrictEqual([await state('U2'), await state('U3')], ['lost', 'lost']);
        await assert.rejects(urls.move('admin1'), /tidak kembali/);
        await assert.rejects(urls.dismiss('U1'), /tidak sedang bermasalah/);
        // modem yang ternyata kembali dipulihkan sendiri; yang melapor dengan URL lama = ditolak
        await db.dbRun("UPDATE acsl_url SET url = ? WHERE sn = 'U2'", [target]);
        await inform('U2', 1); await inform('U2', 6);
        await inform('U3', 1); await inform('U3', 6);
        assert.deepStrictEqual([await state('U2'), await state('U3')], ['ok', 'rejected']);
        await urls.dismiss('U3');
        assert.strictEqual((await urls.overview()).blocked, '');
    } finally {
        Object.assign(client, original);
        for (const t of ['acsl_device', 'acsl_url', 'acsl_interval', 'acsl_move']) await db.dbRun(`DELETE FROM ${t}`);
    }
});

test('batas down mengikuti jeda lapor modem', async () => {
    const alerts = require('../../services/acslite/alerts');
    const config = require('../../services/acslite/config');
    config.useStore({ getSetting: (k, d) => d, setSetting: () => true });
    const hoursAgo = (h) => new Date(Date.now() - h * 3600000).toISOString();
    await db.dbRun("INSERT INTO acsl_device (sn, seen, online, last_inform, missing, synced_at) VALUES ('J1',1,1,?,0,'x')", [hoursAgo(1)]);
    await db.dbRun("INSERT INTO acsl_interval (sn, seconds) VALUES ('J1', 43200)");
    try {
        await alerts.check();
        assert.strictEqual((await db.dbGet("SELECT down FROM acsl_alert WHERE sn = 'J1'")).down, 0);
        await db.dbRun("UPDATE acsl_device SET last_inform = ? WHERE sn = 'J1'", [hoursAgo(25)]);
        assert.deepStrictEqual(await alerts.check(), { down: 1, up: 0 });
    } finally {
        for (const t of ['acsl_device', 'acsl_alert', 'acsl_interval']) await db.dbRun(`DELETE FROM ${t}`);
    }
});

test('summon: aktif bila menjawab atau PPPoE hidup; 401 tidak mengalahkan PPPoE mati', async () => {
    const summon = require('../../services/acslite/summon').summon;
    const original = { action: client.action, device: client.device };
    await db.dbRun("INSERT INTO acsl_device (sn, pppoe, seen, online, last_inform, missing, synced_at) VALUES ('S1','s1',1,0,'2020-01-01T00:00:00Z',0,'2020-01-01')");
    let reply;
    client.action = async (sn, name) => { assert.deepStrictEqual([sn, name], ['S1', 'summon']); return reply; };
    client.device = async () => ({ online: true, lastInform: '2026-12-11T01:00:00Z' });
    const ask = async (call, session) => { reply = call; const r = await summon('S1', { pppoe: async () => session }); return r.active; };
    try {
        assert.strictEqual(await ask({ answered: false, rejected: false }, false), false);
        assert.strictEqual(await ask({ answered: false, rejected: false }, null), null);
        assert.strictEqual(await ask({ answered: false, rejected: true }, false), false);
        assert.strictEqual(await ask({ answered: false, rejected: true }, null), true);
        assert.strictEqual(await ask({ answered: false, rejected: false }, true), true);
        assert.strictEqual(await ask({ answered: true, rejected: false }, false), true);
        assert.strictEqual((await db.dbGet("SELECT online FROM acsl_device WHERE sn = 'S1'")).online, 1);
        await assert.rejects(summon('TIDAK-ADA'), /tidak dikenal/);
    } finally {
        Object.assign(client, original);
        await db.dbRun('DELETE FROM acsl_device');
    }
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
