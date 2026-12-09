/**
 * Tes ACS dengan MOCK NBI (tanpa perangkat nyata). Ini BUKAN uji hardware/ONU.
 * Jalankan: node --test --test-force-exit tests/acs/
 */
const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'acs-test-'));
process.env.DB_PATH = path.join(tmp, 'test.db');
process.env.ACS_SYNC_PAGE_SIZE = '200';
process.env.ACS_TASK_TIMEOUT_MS = '1000';

// ---- Mock NBI ----
const devices = [];
let taskQueue = [];
let faults = [];
const received = [];
function makeDevice(i, extra = {}) {
    const sn = `ZTEG${String(i).padStart(8, '0')}`;
    return Object.assign({
        _id: `00259E-F670L-${sn}`, _lastInform: new Date(Date.now() - (i % 4 === 0 ? 7200000 : 60000)).toISOString(), _registered: '2026-01-01T00:00:00Z', _tags: i % 10 === 0 ? ['vip'] : [],
        _deviceId: { _Manufacturer: 'ZTE', _OUI: '00259E', _ProductClass: 'F670L', _SerialNumber: sn },
        InternetGatewayDevice: {
            DeviceInfo: { SerialNumber: { _value: sn }, ModelName: { _value: 'F670L' }, SoftwareVersion: { _value: 'V9.0' } },
            WANDevice: { 1: { X_GponInterafceConfig: { RXPower: { _value: -20 - (i % 10) } }, WANConnectionDevice: { 1: { WANPPPConnection: { 1: { Username: { _value: `user${i}` }, ExternalIPAddress: { _value: `10.0.${i >> 8}.${i & 255}` } } } } } } },
            LANDevice: { 1: { WLANConfiguration: {
                1: { SSID: { _value: `Net-${i}` }, Enable: { _value: true }, Channel: { _value: 6 }, Standard: { _value: 'b,g,n' }, PreSharedKey: { 1: { KeyPassphrase: { _value: 'x' } } } },
                5: { SSID: { _value: `Net-${i}-5G` }, Enable: { _value: true }, Channel: { _value: 40 }, Standard: { _value: 'a,n,ac' } } } } }
        }
    }, extra);
}
const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    let body = ''; req.on('data', (c) => body += c); req.on('end', () => {
        received.push({ method: req.method, path: u.pathname, search: u.search, body, auth: req.headers.authorization });
        const json = (code, obj, h) => { res.writeHead(code, Object.assign({ 'Content-Type': 'application/json' }, h || {})); res.end(JSON.stringify(obj)); };
        if (u.pathname.startsWith('/devices') && req.method === 'GET') {
            const q = u.searchParams.get('query') ? JSON.parse(u.searchParams.get('query')) : null;
            let list = q && q._id ? devices.filter((d) => d._id === q._id) : devices;
            const skip = Number(u.searchParams.get('skip') || 0), limit = Number(u.searchParams.get('limit') || 1000);
            return json(200, list.slice(skip, skip + limit), { 'X-Total-Count': String(list.length) });
        }
        const m = /^\/devices\/([^/]+)\/tasks$/.exec(u.pathname);
        if (m && req.method === 'POST') {
            const t = Object.assign(JSON.parse(body), { _id: `t${taskQueue.length + 1}`, device: decodeURIComponent(m[1]) });
            if (u.searchParams.get('mode') === 'x') return json(500, {});
            if (global.__immediate) return json(200, t);
            taskQueue.push(t); return json(202, t);
        }
        if (u.pathname === '/tasks' || u.pathname === '/tasks/') return json(200, taskQueue);
        if (u.pathname.startsWith('/tasks/') && req.method === 'DELETE') { taskQueue = taskQueue.filter((t) => t._id !== u.pathname.split('/')[2]); return json(200, {}); }
        if (u.pathname.startsWith('/faults')) return json(200, faults);
        if (u.pathname.startsWith('/presets')) return json(200, [{ _id: 'inform', weight: 0, channel: 'default', provision: 'default', events: { '1 BOOT': true } }]);
        if (u.pathname.startsWith('/provisions')) return json(200, [{ _id: 'default', script: 'SECRET-SCRIPT-BODY' }]);
        if (u.pathname.startsWith('/virtual-parameters')) return json(200, []);
        if (u.pathname.startsWith('/files')) return json(200, []);
        json(404, {});
    });
});

let port;
const req = (name = 'admin1', role = 'admin') => ({ session: { isAdmin: true, adminRole: role, adminUser: name }, ip: '127.0.0.1' });

test.before(async () => {
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    port = server.address().port;
    process.env.ACS_NBI_URL = `http://127.0.0.1:${port}`;
    process.env.ACS_NBI_USER = 'u'; process.env.ACS_NBI_PASS = 'SuperSecretNbiPass';
    const db = require('../../services/dbService');
    await db.dbRun('CREATE TABLE IF NOT EXISTS customers (id INTEGER PRIMARY KEY, name TEXT, phone TEXT, username TEXT, pppoe_username TEXT, onu_sn TEXT, coverage_area_id INTEGER)');
    await db.dbRun('CREATE TABLE IF NOT EXISTS onu_devices (id INTEGER PRIMARY KEY, serial_number TEXT, customer_id INTEGER)');
    for (let i = 0; i < 1500; i++) devices.push(makeDevice(i));
});
test.after(() => server.close());

test('acsParams: tidak mengarang data & band hanya dari bukti perangkat', () => {
    const P = require('../../services/acs/acsParams');
    const d = makeDevice(1);
    const w = P.wifiInterfaces(d);
    assert.deepStrictEqual(w.map((x) => [x.index, x.band, x.passwordWritable]), [[1, '2.4GHz', true], [5, '5GHz', false]]);
    const bare = { _id: 'x', InternetGatewayDevice: { LANDevice: { 1: { WLANConfiguration: { 1: { SSID: { _value: 'a' } } } } } } };
    assert.strictEqual(P.wifiInterfaces(bare)[0].band, null);
    assert.strictEqual(P.opticalInfo(bare).rx_power, null);
    assert.strictEqual(P.summarize(d).rx_power, -21);
    assert.strictEqual(P.isOnline(null, 1000), null);
});

test('allowlist task: menolak path/param berbahaya (ManagementServer, password, injeksi path)', () => {
    const T = require('../../services/acs/acsTaskService');
    assert.throws(() => T.buildTask('set_parameter', { parameters: [{ path: 'InternetGatewayDevice.ManagementServer.URL', type: 'xsd:string', value: 'http://evil' }] }), /dilarang/);
    assert.throws(() => T.buildTask('set_parameter', { parameters: [{ path: 'InternetGatewayDevice.X.Password', type: 'xsd:string', value: 'a' }] }), /dilarang/);
    assert.throws(() => T.buildTask('set_parameter', { parameters: [{ path: 'Foo.Bar', type: 'xsd:string', value: 'a' }] }), /tidak valid/);
    assert.throws(() => T.buildTask('refresh_object', { objectName: 'Device; drop' }), /tidak valid/);
    assert.throws(() => T.buildTask('delete_device'), /tidak diizinkan/);
    const ok = T.buildTask('set_parameter', { parameters: [{ path: 'InternetGatewayDevice.LANDevice.1.WLANConfiguration.1.SSID', type: 'xsd:string', value: 'abc' }] });
    assert.strictEqual(ok.task.name, 'setParameterValues');
});

test('permission: role & API token', () => {
    const A = require('../../services/acs/acsAuth');
    assert.ok(A.can(req('a', 'admin'), 'acs.wifi'));
    assert.ok(!A.can(req('a', 'admin'), 'acs.factory_reset'));
    assert.ok(A.can(req('s', 'super_admin'), 'acs.factory_reset'));
    assert.ok(!A.can({ session: { isAdmin: true, isApiToken: true, adminRole: 'super_admin' } }, 'acs.action'));
    assert.ok(!A.can({ session: { isNoc: true } }, 'acs.view'));
    assert.ok(!A.can({ session: {} }, 'acs.view'));
});

test('sync berhalaman 1.500 ONU + daftar/filter/pagination + benchmark', async () => {
    const S = require('../../services/acs/acsDeviceService');
    received.length = 0;
    let t0 = Date.now();
    const r = await S.syncSummaries();
    const syncMs = Date.now() - t0;
    assert.strictEqual(r.synced, 1500);
    const gets = received.filter((x) => x.path.startsWith('/devices'));
    assert.strictEqual(gets.length, 8, 'harus berhalaman (200/halaman)');
    assert.ok(gets.every((g) => /projection=/.test(g.search) && /limit=200/.test(g.search)), 'selalu pakai projection & limit');
    assert.ok(gets.every((g) => g.auth && g.auth.startsWith('Basic ')));
    t0 = Date.now();
    const l = await S.listDevices({ page: 2, pageSize: 25 });
    const listMs = Date.now() - t0;
    assert.strictEqual(l.total, 1500); assert.strictEqual(l.items.length, 25);
    const off = await S.listDevices({ status: 'offline', pageSize: 200 });
    assert.strictEqual(off.total, 375);
    const s = await S.listDevices({ q: 'ZTEG00000042' });
    assert.strictEqual(s.total, 1);
    assert.strictEqual((await S.listDevices({ q: "x' OR 1=1 --" })).total, 0, 'input pencarian tidak boleh jadi SQL injection');
    assert.strictEqual((await S.listDevices({ tag: 'vip' })).total, 150);
    const st = await S.stats(); assert.strictEqual(st.total, 1500);
    console.log(`[benchmark mock] sync 1500 ONU: ${syncMs} ms; list halaman: ${listMs} ms`);
    assert.ok(listMs < 500);
});

test('task: pending -> success, timeout, failed; status direkonsiliasi', async () => {
    const T = require('../../services/acs/acsTaskService');
    const dev = devices[1]._id;
    taskQueue = []; faults = [];
    const r1 = await T.run(req(), dev, 'reboot');
    assert.strictEqual(r1.status, 'pending');
    await T.reconcile(dev);
    assert.strictEqual((await T.history(dev))[0].status, 'pending');
    taskQueue = [];   // NBI sudah memproses
    await T.reconcile(dev);
    assert.strictEqual((await T.history(dev))[0].status, 'success');

    const r2 = await T.run(req(), dev, 'refresh_inform');
    const db = require('../../services/dbService');
    await db.dbRun("UPDATE acs_task_log SET created_at = datetime('now','+7 hours','-1 hour') WHERE id=?", [r2.id]);
    await T.reconcile(dev);
    assert.strictEqual((await T.history(dev))[0].status, 'timeout');
    assert.strictEqual(taskQueue.length, 0, 'task timeout harus dihapus dari antrean NBI');

    const r3 = await T.run(req(), dev, 'refresh_object', { objectName: 'InternetGatewayDevice.LANDevice' });
    taskQueue = []; faults = [{ _id: `${dev}:default`, device: dev, code: 'cwmp.9005', message: 'Invalid parameter name', timestamp: new Date().toISOString() }];
    await T.reconcile(dev);
    const h = (await T.history(dev))[0];
    assert.strictEqual(h.status, 'failed'); assert.match(h.error, /Invalid parameter/);
    faults = [];
    void r3;
});

test('factory reset: konfirmasi berlapis, terikat admin, sekali pakai', async () => {
    const T = require('../../services/acs/acsTaskService');
    const dev = devices[2]._id; taskQueue = [];
    const sn = devices[2]._deviceId._SerialNumber;
    const rq = T.requestFactoryReset(req('sa', 'super_admin'), dev, sn);
    await assert.rejects(T.confirmFactoryReset(req('other', 'super_admin'), dev, rq.token, rq.mustType), /Token/);
    await assert.rejects(T.confirmFactoryReset(req('sa', 'super_admin'), dev, rq.token, 'RESET salah'), /tidak cocok/);
    const ok = await T.confirmFactoryReset(req('sa', 'super_admin'), dev, rq.token, rq.mustType);
    assert.strictEqual(ok.status, 'pending');
    assert.ok(taskQueue.some((t) => t.name === 'factoryReset'));
    await assert.rejects(T.confirmFactoryReset(req('sa', 'super_admin'), dev, rq.token, rq.mustType), /Token/);
});

test('WiFi: validasi, path nyata saja, password tidak bocor ke log/audit/db', async () => {
    const W = require('../../services/acs/acsWifiService');
    const db = require('../../services/dbService');
    const dev = devices[3]._id; taskQueue = []; received.length = 0;
    await assert.rejects(W.apply(req(), dev, 1, { password: 'short' }), /8-63/);
    await assert.rejects(W.apply(req(), dev, 9, { ssid: 'x' }), /tidak ada/);
    await assert.rejects(W.apply(req(), dev, 5, { password: 'passwordbaru123' }), /tidak menyediakan/);   // 5GHz di fixture tak punya path password
    const PW = 'RahasiaBanget123';
    const r = await W.apply(req(), dev, 1, { ssid: 'SSID-Baru', password: PW, enabled: true });
    assert.strictEqual(r.status, 'pending');
    const posted = received.find((x) => x.method === 'POST');
    assert.match(posted.body, /KeyPassphrase/); assert.match(posted.body, new RegExp(PW), 'password harus sampai ke NBI');
    const dump = JSON.stringify([await db.dbAll('SELECT * FROM acs_audit_log'), await db.dbAll('SELECT * FROM acs_task_log')]);
    assert.ok(!dump.includes(PW), 'password tidak boleh ada di audit/task log');
    assert.ok(!dump.includes('SuperSecretNbiPass'));
    assert.match(dump, /SSID-Baru/);
});

test('aksi ke ACS lama diblokir secara default (tanpa ACS_NBI_URL)', async () => {
    const saved = process.env.ACS_NBI_URL; delete process.env.ACS_NBI_URL;
    const C = require('../../services/acs/acsConfig');
    assert.strictEqual(C.getConfig().provider, 'legacy');
    assert.strictEqual(C.actionsAllowed(), false);
    await assert.rejects(require('../../services/acs/acsTaskService').run(req(), 'x', 'reboot'), /lama dinonaktifkan/);
    assert.ok(!JSON.stringify(C.getPublicConfig()).includes('Pass'));
    process.env.ACS_NBI_URL = saved;
});

test('mapping: eksak & unik, ambigu dilewati, tanpa duplikasi', async () => {
    const M = require('../../services/acs/acsMappingService'); const db = require('../../services/dbService');
    await db.dbRun("INSERT INTO customers (id,name,phone,username,pppoe_username,onu_sn) VALUES (1,'Budi','081','budi','user10',NULL),(2,'Sari','082','sari','user11',NULL),(3,'Dua A','083','da','user12',NULL),(4,'Dua B','084','db','user12',NULL),(5,'Rudi','085','rudi',NULL,?)", [devices[20]._deviceId._SerialNumber]);
    const dry = await M.autoMatch(req(), { apply: false });
    const byDev = Object.fromEntries(dry.matched.map((m) => [m.device_id, m]));
    assert.strictEqual(byDev[devices[10]._id].customer_id, 1);
    assert.strictEqual(byDev[devices[20]._id].customer_id, 5);
    assert.ok(dry.ambiguous.some((a) => a.device_id === devices[12]._id), 'pppoe ganda harus ambigu');
    assert.ok(!byDev[devices[12]._id]);
    await M.autoMatch(req(), { apply: true });
    assert.strictEqual((await M.deviceForCustomer(1)).device_id, devices[10]._id);
    await assert.rejects(M.link(req(), devices[13]._id, 1), /sudah memiliki/);
    await assert.rejects(M.link(req(), devices[10]._id, 2), /sudah ditautkan/);
    await M.unlink(req(), devices[11]._id);   // hasil auto-link
    await M.link(req(), devices[11]._id, 2, 'manual');
    await M.unlink(req(), devices[11]._id);
    assert.strictEqual(await M.deviceForCustomer(2), undefined);
    const l = await require('../../services/acs/acsDeviceService').listDevices({ q: 'Budi' });
    assert.strictEqual(l.total, 1, 'cari ONU berdasarkan nama pelanggan');
});

test('provisioning: isi script tidak dikirim ke frontend', async () => {
    const P = require('../../services/acs/acsProvisioningService');
    const o = await P.overview();
    assert.ok(!JSON.stringify(o).includes('SECRET-SCRIPT-BODY'));
    assert.strictEqual(o.presets.length, 1);
});

test('detail tab memakai projection selektif', async () => {
    const S = require('../../services/acs/acsDeviceService'); received.length = 0;
    const w = await S.getTab(devices[5]._id, 'wifi');
    assert.strictEqual(w.interfaces.length, 2);
    const q = decodeURIComponent(received.find((x) => x.path.startsWith('/devices')).search);
    assert.match(q, /projection=.*WLANConfiguration/); assert.ok(!/DeviceInfo/.test(q));
    await S.getTab(devices[5]._id, 'wifi'); // cache
    assert.strictEqual(received.filter((x) => x.path.startsWith('/devices')).length, 1, 'panggilan kedua dari cache');
    await assert.rejects(S.getTab(devices[5]._id, 'xyz'), /Tab tidak dikenal/);
});
