/**
 * Integrasi Billing <-> panel ACS Lite: panel ASLI + acslite TIRUAN + database sementara. Bukan uji perangkat nyata.
 * Jalankan: node --test --test-force-exit tests/acs/acslite.test.js
 */
const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');
const { spawn } = require('node:child_process');

const ROOT = path.join(__dirname, '../..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'acsl-test-'));
const TOKEN = 'token-uji-integrasi-0123456789-abcdefgh';
const PANEL_PORT = 7600 + Math.floor(Math.random() * 90);
process.env.DB_PATH = path.join(tmp, 'billing.db'); // tidak menyentuh data/billing.db
Object.assign(process.env, { ACSLITE_ENABLED: 'true', ACSLITE_URL: `http://127.0.0.1:${PANEL_PORT}`, ACSLITE_TOKEN: TOKEN });

// pengaturan tiruan: settings.json dan .env asli tidak boleh tersentuh
const uiSettings = {};
require('../../services/acslite/config').useStore({ getSetting: (k, d) => (k in uiSettings ? uiSettings[k] : d), setSetting: (k, v) => { uiSettings[k] = v; return true; } });

const IGD = 'InternetGatewayDevice.';
const onu = (sn, pppoe, extra = {}) => Object.assign({
    serial_number: sn, manufacturer: 'ZTE', product_class: 'F670L', oui: '001122', ip_address: '10.0.0.9',
    last_inform_time: new Date().toISOString(), rx_power: '-20', temperature: '45', wifi_services: {}, wan_services: { 1: { username_path: IGD + 'WANDevice.1.WANConnectionDevice.1.WANPPPConnection.1.Username' } },
    parameters: { [IGD + 'WANDevice.1.WANConnectionDevice.1.WANPPPConnection.1.Username']: pppoe, [IGD + 'LANDevice.1.WLANConfiguration.1.TotalAssociations']: '3', [IGD + 'LANDevice.1.WLANConfiguration.1.KeyPassphrase']: 'rahasia-wifi' }
}, extra);
const devices = [
    onu('SN-PPPOE', 'budi'), onu('SN-SERIAL', 'tidak-ada'), onu('SN-GANDA', 'kembar'), onu('SN-DUA-A', 'sari'), onu('SN-DUA-B', 'sari'),
    onu('SN-KOSONG', '', { last_inform_time: '2020-01-01T00:00:00Z' })
];
for (let i = 0; i < 1500; i++) devices.push(onu('SKALA' + String(i).padStart(5, '0'), 'skala' + i));
const modemTasks = [];
const mock = http.createServer((q, r) => {
    const u = new URL(q.url, 'http://x');
    if (q.method === 'POST') {
        let raw = '';
        q.on('data', (c) => { raw += c; });
        return q.on('end', () => { if (u.pathname === '/api/tasks') modemTasks.push({ sn: u.searchParams.get('sn'), ...JSON.parse(raw || '{}') }); r.end('{}'); });
    }
    const per = Number(u.searchParams.get('per_page') || 500), page = Number(u.searchParams.get('page') || 1);
    r.end(JSON.stringify({ data: devices.slice((page - 1) * per, page * per), meta: { total_pages: Math.ceil(devices.length / per) } }));
});

let panel, app, base, db;
const who = { admin: { isAdmin: true, adminRole: 'admin', adminUser: 'admin1' }, viewer: { isAdmin: true, adminRole: 'technician_manager', adminUser: 'tm' }, kolektor: {}, apiToken: { isAdmin: true, isApiToken: true, adminRole: 'admin', adminUser: 'API-User' } };
async function call(p, { as = 'admin', method = 'GET', body } = {}) {
    const r = await fetch(base + '/admin/acslite/api' + p, { method, redirect: 'manual', headers: { 'x-who': as, accept: 'application/json', ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
    const j = await r.json().catch(() => ({}));
    return { status: r.status, data: j.data, message: j.message };
}

test.before(async () => {
    db = require(path.join(ROOT, 'services/dbService'));
    await db.dbRun('CREATE TABLE customers (id INTEGER PRIMARY KEY, name TEXT, phone TEXT, username TEXT, pppoe_username TEXT, onu_sn TEXT)');
    await db.dbRun('CREATE TABLE onu_devices (id INTEGER PRIMARY KEY, serial_number TEXT, customer_id INTEGER)');
    const add = (id, name, pppoe, sn = '') => db.dbRun('INSERT INTO customers (id, name, phone, username, pppoe_username, onu_sn) VALUES (?,?,?,?,?,?)', [id, name, '08' + id, 'u' + id, pppoe, sn]);
    await add(1, 'Budi', ' BUDI ');
    await add(2, 'Serial', 'lain', 'sn-serial');
    await add(3, 'Kembar A', 'kembar');
    await add(4, 'Kembar B', 'kembar');
    await add(5, 'Sari', 'sari');
    await add(6, 'Tono', 'tono');

    await new Promise((r) => mock.listen(0, '127.0.0.1', r));
    // panel hanya mau start bila sudah ada pengguna; hash acak, tidak dipakai untuk login
    fs.mkdirSync(path.join(tmp, 'panel'));
    fs.writeFileSync(path.join(tmp, 'panel/users.json'), JSON.stringify([{ id: 'u1', username: 'uji', role: 'admin', salt: '00', hash: require('node:crypto').randomBytes(64).toString('hex'), createdAt: new Date().toISOString() }]));
    panel = spawn(process.execPath, [path.join(ROOT, 'acslite/panel/server.js')], {
        stdio: ['ignore', 'ignore', 'inherit'],
        env: { ...process.env, PANEL_DATA: path.join(tmp, 'panel'), PANEL_PORT: String(PANEL_PORT), ACS_UPSTREAM: 'http://127.0.0.1:' + mock.address().port, ACS_API_KEY: 'uji', BILLING_API_TOKEN: TOKEN, PANEL_GAP_MS: '0' }
    });
    for (let i = 0; i < 100; i++) { try { await fetch(`http://127.0.0.1:${PANEL_PORT}/`); break; } catch (_) { await new Promise((r) => setTimeout(r, 100)); } }

    const express = require(path.join(ROOT, 'node_modules/express'));
    const server = express();
    server.use(express.json());
    server.use((req, res, next) => { req.session = { ...who[req.headers['x-who'] || 'admin'] }; next(); });
    server.use('/admin', require(path.join(ROOT, 'routes/adminAcsLite')));
    await new Promise((r) => { app = server.listen(0, '127.0.0.1', r); });
    base = `http://127.0.0.1:${app.address().port}`;
});
test.after(() => { app.close(); mock.close(); panel.kill(); });

test('konfigurasi: HTTP hanya ke loopback, token minimal 32 karakter', () => {
    const { getConfig } = require(path.join(ROOT, 'services/acslite/config'));
    const before = { ...process.env };
    process.env.ACSLITE_URL = 'http://192.168.1.10:7548';
    assert.match(getConfig().problem, /HTTPS/);
    process.env.ACSLITE_URL = 'https://acs.contoh.test';
    assert.strictEqual(getConfig().ready, true);
    process.env.ACSLITE_TOKEN = 'pendek';
    assert.match(getConfig().problem, /32/);
    process.env.ACSLITE_ENABLED = '';
    assert.strictEqual(getConfig().ready, false);
    Object.assign(process.env, before);
});

test('health check lewat panel asli, token tidak bocor', async () => {
    const r = await call('/status');
    assert.strictEqual(r.status, 200);
    assert.ok(r.data.health, r.data.error || r.data.problem);
    assert.strictEqual(r.data.health.acs, true);
    assert.strictEqual(r.data.health.devices, devices.length);
    assert.ok(!JSON.stringify(r.data).includes(TOKEN));
});

test('sinkron 1.506 perangkat berhalaman; tanpa password di cache', async () => {
    const started = Date.now();
    const r = await call('/sync', { method: 'POST' });
    console.log(`[benchmark mock] sync ${devices.length} perangkat: ${Date.now() - started} ms`);
    assert.strictEqual(r.data.synced, devices.length);
    const rows = await db.dbAll('SELECT * FROM acsl_device');
    assert.strictEqual(rows.length, devices.length);
    assert.ok(!JSON.stringify(rows).includes('rahasia-wifi'));
    const one = rows.find((x) => x.sn === 'SN-PPPOE');
    assert.deepStrictEqual([one.pppoe, one.clients, one.rx, one.temp, one.online], ['budi', 3, -20, 45, 1]);
    assert.strictEqual(rows.find((x) => x.sn === 'SN-KOSONG').online, 0);
    const t = Date.now();
    const list = await call('/devices?page=2');
    assert.ok(Date.now() - t < 500);
    assert.strictEqual(list.data.items.length, 25);
});

test('auto-match: tunggal saja; ganda diserahkan ke admin', async () => {
    const p = (await call('/auto')).data;
    assert.deepStrictEqual(p.matched.map((m) => [m.sn, m.customerId, m.source]).sort(), [['SN-PPPOE', 1, 'pppoe'], ['SN-SERIAL', 2, 'serial']]);
    assert.deepStrictEqual(p.ambiguous.map((m) => m.sn).sort(), ['SN-DUA-A', 'SN-DUA-B', 'SN-GANDA']);
    assert.strictEqual((await db.dbAll('SELECT * FROM acsl_link')).length, 0, 'pratinjau tidak menyimpan');
    const r = await call('/auto', { method: 'POST', body: { pairs: [{ sn: 'SN-PPPOE', customerId: 1 }, { sn: 'SN-SERIAL', customerId: 2 }, { sn: 'SN-GANDA', customerId: 3 }] } });
    assert.deepStrictEqual(r.data, { linked: 2, skipped: 1 });
});

test('mapping manual: satu pelanggan dua perangkat; pindah harus eksplisit; riwayat dan audit tercatat', async () => {
    const link = (sn, body, as) => call(`/devices/${sn}/link`, { method: 'POST', body, as });
    assert.strictEqual((await link('SN-DUA-A', { customerId: 5 })).status, 200);
    assert.strictEqual((await link('SN-DUA-B', { customerId: 5 })).status, 200);
    assert.strictEqual((await link('SN-DUA-A', { customerId: 6 })).status, 409);
    assert.strictEqual((await link('SN-DUA-A', { customerId: 6, move: true })).data.action, 'move');
    assert.strictEqual((await link('TIDAK-ADA', { customerId: 6 })).status, 404);
    assert.strictEqual((await link('SN-GANDA', { customerId: 999 })).status, 404);
    assert.strictEqual((await call('/devices/SN-DUA-B/link', { method: 'DELETE' })).status, 200);
    const h = (await call('/devices/SN-DUA-A/history')).data;
    assert.deepStrictEqual(h.map((x) => x.action), ['move', 'link']);
    const audit = (await db.dbAll("SELECT action FROM acs_audit_log WHERE action LIKE 'ACSLITE_%'")).map((x) => x.action);
    assert.ok(['ACSLITE_LINK', 'ACSLITE_MOVE', 'ACSLITE_UNLINK'].every((a) => audit.includes(a)));
    assert.strictEqual((await call('/devices?filter=linked')).data.total, 3);
    assert.strictEqual((await call("/devices?q=" + encodeURIComponent("x' OR 1=1 --"))).data.total, 0);
});

test('hak akses: manajer teknisi hanya lihat; kolektor dan API token ditolak menulis', async () => {
    const post = (as) => call('/devices/SN-GANDA/link', { method: 'POST', body: { customerId: 3 }, as });
    assert.strictEqual((await call('/devices', { as: 'viewer' })).status, 200);
    assert.strictEqual((await post('viewer')).status, 403);
    assert.strictEqual((await post('apiToken')).status, 403);
    assert.strictEqual((await call('/devices', { as: 'kolektor' })).status, 401);
    assert.strictEqual((await post('kolektor')).status, 401);
});

test('tab detail pelanggan: perangkat dari cache, detail langsung tanpa rahasia', async () => {
    const r = (await call('/customers/1/devices')).data;
    assert.strictEqual(r.enabled, true);
    assert.deepStrictEqual([r.devices.length, r.devices[0].sn, r.devices[0].online, r.devices[0].stale, r.canLink], [1, 'SN-PPPOE', true, false, true]);
    assert.strictEqual((await call('/customers/1/devices', { as: 'viewer' })).data.canLink, false);
    assert.strictEqual((await call('/customers/999/devices')).data.devices.length, 0);
    assert.strictEqual((await call('/customers/1/devices', { as: 'kolektor' })).status, 401);
    const live = await call('/devices/SN-PPPOE/live');
    assert.strictEqual(live.status, 200);
    assert.ok(Array.isArray(live.data.parameters) && live.data.parameters.length && Array.isArray(live.data.wans));
    assert.ok(!JSON.stringify(live.data).includes('rahasia-wifi'));
    assert.strictEqual((await call('/devices/TIDAK-ADA/live')).status, 404);
    process.env.ACSLITE_ENABLED = '';
    assert.deepStrictEqual((await call('/customers/1/devices')).data, { enabled: false });
    process.env.ACSLITE_ENABLED = 'true';
});

test('pengaturan dari UI: hanya admin, token tidak pernah dibaca balik, alamat baru wajib token', async () => {
    const config = require('../../services/acslite/config');
    const url = `http://127.0.0.1:${PANEL_PORT}`;
    assert.strictEqual((await call('/config', { as: 'viewer' })).status, 403);
    assert.strictEqual((await call('/config', { as: 'apiToken', method: 'POST', body: { url } })).status, 403);
    const post = (p, body) => call(p, { method: 'POST', body });
    assert.strictEqual((await post('/config', { url: 'http://acs.contoh.test', token: TOKEN, enabled: true })).status, 400);
    assert.strictEqual((await post('/config/test', { url, token: TOKEN, enabled: true })).data.devices, devices.length);
    assert.strictEqual((await post('/config', { url: url + '/', token: TOKEN, enabled: true, syncIntervalMin: 7 })).status, 200);
    assert.deepStrictEqual([uiSettings.acslite_url, uiSettings.acslite_sync_interval_min, config.getConfig().fromUi], [url, 7, true]);
    const view = (await call('/config')).data;
    assert.ok(view.tokenSet && !JSON.stringify(view).includes(TOKEN));
    assert.strictEqual((await post('/config', { url, token: '', enabled: true })).status, 200);
    const moved = await post('/config/test', { url: 'https://lain.contoh.test', token: '' });
    assert.strictEqual(moved.status, 400);
    assert.match(moved.message, /isi tokennya/);
    require('../../services/acslite/sync').restart();
    Object.keys(uiSettings).forEach((k) => delete uiSettings[k]);
});

test('sertifikat buatan sendiri: ditolak tanpa sertifikatnya, diterima bila diisi', async (t) => {
    const key = path.join(tmp, 'tls.key'), crt = path.join(tmp, 'tls.crt');
    try {
        require('node:child_process').execFileSync('openssl', ['req', '-x509', '-nodes', '-newkey', 'rsa:2048', '-days', '1', '-keyout', key, '-out', crt, '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1'], { stdio: 'ignore' });
    } catch (_) { return t.skip('openssl tidak ada'); }
    const secure = require('node:https').createServer({ key: fs.readFileSync(key), cert: fs.readFileSync(crt) }, (q, r) => { r.setHeader('Content-Type', 'application/json'); r.end('{"ok":true}'); });
    await new Promise((r) => secure.listen(0, '127.0.0.1', r));
    t.after(() => secure.close());
    const config = require('../../services/acslite/config');
    const client = require('../../services/acslite/client');
    const url = `https://127.0.0.1:${secure.address().port}`;
    const input = { url, token: TOKEN, enabled: true };
    await assert.rejects(client.health(config.candidate({ ...input, ca: '' })), /belum dipercaya/);
    assert.deepStrictEqual(await client.health(config.candidate({ ...input, ca: fs.readFileSync(crt, 'utf8') })), { ok: true });
    assert.throws(() => config.candidate({ ...input, ca: 'bukan sertifikat' }), /Sertifikat tidak valid/);
});

test('portal pelanggan: hanya modem sendiri, wajib kode WhatsApp, password tidak tercatat', async () => {
    const config = require('../../services/acslite/config');
    const control = require('../../services/acslite/customer');
    const WRITE = 'token-tulis-uji-0123456789-abcdefghijkl';
    fs.writeFileSync(path.join(tmp, 'panel/billing-token.json'), JSON.stringify({ hash: require('node:crypto').createHash('sha256').update(WRITE).digest('hex'), write: true }));
    const url = `http://127.0.0.1:${PANEL_PORT}`;
    const budi = { id: 1 }, serial = { id: 2 }, req = { ip: '10.0.0.5' };
    config.save({ url, token: WRITE, enabled: true, customerControl: false });
    assert.strictEqual(control.ready(), false);
    await assert.rejects(control.control(req, budi, 'reboot', {}), /tidak tersedia/);
    config.save({ url, token: WRITE, enabled: true, customerControl: true });

    // perangkat uji punya layanan WiFi
    const w = IGD + 'LANDevice.1.WLANConfiguration.1.';
    devices[0].wifi_services = { 1: { ssid_path: w + 'SSID', password_path: w + 'KeyPassphrase' } };
    assert.deepStrictEqual((await control.devicesFor(1)).map((d) => d.sn), ['SN-PPPOE']);

    let code = '';
    const send = (c) => { code = c; return true; };
    await assert.rejects(control.control(req, budi, 'reboot', { code: '000000' }), /Minta kode/);
    await control.requestCode(budi, send);
    await assert.rejects(control.control(req, budi, 'reboot', { sn: 'SN-SERIAL', code }), /tidak ditemukan/);
    await assert.rejects(control.control(req, budi, 'reboot', { code: code === '123456' ? '654321' : '123456' }), /Kode salah/);
    await assert.rejects(control.control(req, budi, 'wifi', { password: '123', code }), /8–63/);
    await assert.rejects(control.requestCode(serial, () => false), /tidak bisa dikirim/);

    await new Promise((r) => setTimeout(r, 5100)); // daftar perangkat panel di-cache 5 detik
    const before = modemTasks.length;
    await control.control(req, budi, 'wifi', { ssid: 'RumahBudi', password: 'rahasia-baru-123', code });
    // tulis, lalu baca balik nama WiFi
    assert.deepStrictEqual(modemTasks.slice(before).map((t) => t.name), ['SetParameterValues', 'GetParameterValues']);
    assert.deepStrictEqual([modemTasks.at(-2).sn, modemTasks.at(-2).payload.parameters[w + 'SSID']], ['SN-PPPOE', 'RumahBudi']);
    await assert.rejects(control.control(req, budi, 'reboot', { code }), /Tunggu satu menit/);
    control.reset();
    await assert.rejects(control.control(req, budi, 'reboot', { code }), /Minta kode/);
    const log = JSON.stringify(await db.dbAll("SELECT * FROM acs_audit_log WHERE action LIKE 'ACSLITE_CUSTOMER%'"));
    assert.ok(log.includes('RumahBudi') && !log.includes('rahasia-baru-123'));

    const kartu = await control.portalData(1);
    assert.deepStrictEqual([kartu.deviceFound, kartu.serialNumber], [true, 'SN-PPPOE']);
    assert.ok(Array.isArray(kartu.connectedUsers) && kartu.lastInform !== '-' && kartu.message === '');
    assert.strictEqual(await control.portalData(999), null);

    // aksi dari halaman admin: hanya admin, tervalidasi, password tidak tercatat
    const admin = (sn, action, body, as) => call(`/devices/${sn}/${action}`, { method: 'POST', body, as });
    assert.strictEqual((await admin('SN-PPPOE', 'wifi', { ssid: 'x' }, 'viewer')).status, 403);
    assert.strictEqual((await admin('SN-PPPOE', 'reboot', {}, 'apiToken')).status, 403);
    assert.strictEqual((await admin('SN-PPPOE', 'reboot', {}, 'kolektor')).status, 401);
    assert.strictEqual((await admin('TIDAK-ADA', 'reboot', {})).status, 404);
    assert.strictEqual((await admin('SN-PPPOE', 'wifi', { password: '123' })).status, 400);
    const count = modemTasks.length;
    const done = await admin('SN-PPPOE', 'wifi', { ssid: 'DariAdmin', password: 'rahasia-admin-9' });
    assert.strictEqual(done.status, 200, done.message);
    assert.deepStrictEqual([modemTasks.length, modemTasks.at(-2).payload.parameters[w + 'SSID']], [count + 2, 'DariAdmin']);
    const adminLog = JSON.stringify(await db.dbAll("SELECT * FROM acs_audit_log WHERE action LIKE 'ACSLITE_ADMIN%'"));
    assert.ok(adminLog.includes('DariAdmin') && !adminLog.includes('rahasia-admin-9'));

    // password WiFi: terenkripsi, hanya untuk pemilik, butuh kode
    const cache = require('../../services/acslite/cache');
    assert.deepStrictEqual((await cache.passwords('SN-PPPOE', 1)).length, 0); // belum ada kunci saat perintah di atas dikirim
    process.env.ACSLITE_CACHE_KEY = 'ab'.repeat(32);
    assert.strictEqual(await cache.rememberPassword('SN-PPPOE', 'sandi-cache-777'), true);
    const rows = JSON.stringify(await db.dbAll('SELECT * FROM acsl_wifi'));
    assert.ok(rows.includes('v1:') && !rows.includes('sandi-cache-777'));
    assert.strictEqual((await cache.passwords('SN-PPPOE', 1))[0].password, 'sandi-cache-777');
    assert.deepStrictEqual(await cache.passwords('SN-PPPOE', 2), []);
    process.env.ACSLITE_CACHE_KEY = 'cd'.repeat(32);
    assert.deepStrictEqual(await cache.passwords('SN-PPPOE', 1), []);
    process.env.ACSLITE_CACHE_KEY = 'ab'.repeat(32);
    control.reset();
    await control.requestCode(budi, send);
    await assert.rejects(control.reveal(req, budi, { sn: 'SN-SERIAL', code }), /tidak ditemukan/);
    assert.strictEqual((await control.reveal(req, budi, { code }))[0].password, 'sandi-cache-777');
    await assert.rejects(control.reveal(req, budi, { code }), /Minta kode/);
    assert.strictEqual((await admin('SN-PPPOE', 'password', {}, 'viewer')).status, 403);
    assert.strictEqual((await admin('SN-PPPOE', 'password', {})).data[0].password, 'sandi-cache-777');
    // modem dipindahkan: pemilik baru tidak melihat password pemilik lama
    await db.dbRun("UPDATE acsl_link SET customer_id = 6 WHERE sn = 'SN-PPPOE'");
    assert.deepStrictEqual((await admin('SN-PPPOE', 'password', {})).data, []);
    await db.dbRun("UPDATE acsl_link SET customer_id = 1 WHERE sn = 'SN-PPPOE'");
    delete process.env.ACSLITE_CACHE_KEY;

    devices[0].wifi_services = {};
    require('../../services/acslite/sync').restart();
    Object.keys(uiSettings).forEach((k) => delete uiSettings[k]);
});

test('ACS Lite mati: data terakhir tetap ada, sinkron gagal dengan pesan jelas', async () => {
    panel.kill();
    await new Promise((r) => setTimeout(r, 500));
    const r = await call('/sync', { method: 'POST' });
    assert.strictEqual(r.status, 502);
    assert.match(r.message, /tidak bisa dihubungi/);
    const s = (await call('/status')).data;
    assert.ok(s.error && s.sync.lastError);
    assert.strictEqual(s.cache.total, devices.length);
    assert.strictEqual((await call('/devices')).data.total, devices.length);
    assert.strictEqual((await call('/customers/1/devices')).data.devices.length, 1);
    assert.strictEqual((await call('/devices/SN-PPPOE/live')).status, 502);
});

test('cache permanen: dashboard tetap terisi saat ACS mati; gagal sinkron tidak menghapus; data kosong tidak menimpa', async () => {
    const control = require('../../services/acslite/customer');
    const cache = require('../../services/acslite/cache');
    const sync = require('../../services/acslite/sync');
    const client = require('../../services/acslite/client');
    const original = client.devices;
    const sample = { sn: 'SN-PPPOE', model: 'F670L', online: true, seen: true, lastInform: new Date().toISOString(), ssid: 'Rumah', rx: -20, mac: 'AA:BB:CC:00:11:22', wanIp: '10.1.1.2',
        wifi: [{ index: 1, band: '2.4', ssid: 'Rumah', enabled: true, channel: 6 }, { index: 2, band: '2.4', ssid: 'Tamu', enabled: false }, { index: 5, band: '5', ssid: 'Rumah-5G', enabled: true, channel: 44 }],
        hosts: [{ HostName: 'hp', IPAddress: '192.168.1.2', MACAddress: 'x', InterfaceType: '802.11' }] };
    try {
        client.devices = async () => ({ data: [sample], pages: 1 });
        assert.strictEqual((await sync.sync()).synced, 1);
        assert.strictEqual((await sync.sync()).changed, 0, 'data sama tidak ditulis ulang');
        let card = await control.portalData(1);
        assert.deepStrictEqual([card.syncState, card.ssid24, card.ssid5, card.macAddress, card.connectedUsers.length, card.online], ['fresh', 'Rumah', 'Rumah-5G', sample.mac, 1, true]);

        // ACS mati: tidak ada panggilan ke ACS saat membaca kartu
        client.devices = async () => { throw Object.assign(new Error('ACS Lite tidak bisa dihubungi.'), { status: 503 }); };
        const asked = client.device;
        client.device = async () => { throw new Error('dashboard tidak boleh memanggil ACS'); };
        await assert.rejects(sync.sync(), /tidak bisa dihubungi/);
        card = await control.portalData(1);
        client.device = asked;
        assert.deepStrictEqual([card.syncState, card.ssid24, card.macAddress, card.online], ['delayed', 'Rumah', sample.mac, false]);
        assert.ok(card.syncedAt !== '-' && /terakhir/.test(card.message));

        // pulih, modem hanya mengirim sebagian: nilai lama dipertahankan, perubahan SSID masuk
        client.devices = async () => ({ data: [{ sn: 'SN-PPPOE', online: true, seen: true, ssid: 'Baru', wifi: [{ index: 1, band: '2.4', ssid: 'Baru' }] }], pages: 1 });
        await sync.sync();
        card = await control.portalData(1);
        assert.deepStrictEqual([card.syncState, card.ssid24, card.ssid5, card.macAddress, card.model, card.rxPower], ['fresh', 'Baru', 'Rumah-5G', sample.mac, 'F670L', '-20']);

        // ACS menjawab kosong (mis. databasenya hilang): data tersimpan tetap tampil
        client.devices = async () => ({ data: [], pages: 1 });
        await sync.sync();
        card = await control.portalData(1);
        assert.deepStrictEqual([card.syncState, card.ssid24], ['cached', 'Baru']);
        assert.strictEqual(await control.portalData(999), null);
        assert.deepStrictEqual([1, 2, 3, 9].map((n) => sync.nextDelayMin(5, n)), [5, 10, 20, 60]);
        assert.ok((await sync.last()).ok);
        assert.deepStrictEqual(await cache.passwords('SN-PPPOE', 2), []);
    } finally { client.devices = original; }
});

test('ganti nama WiFi: cache langsung berubah dan tidak ditimpa nilai lama sebelum modem melapor', async () => {
    const control = require('../../services/acslite/customer');
    const cache = require('../../services/acslite/cache');
    const sync = require('../../services/acslite/sync');
    const client = require('../../services/acslite/client');
    const original = client.devices;
    const report = (ssid, five = ssid) => ({ sn: 'SN-PPPOE', online: true, seen: true, ssid, wifi: [{ index: 1, band: '2.4', ssid }, { index: 5, band: '5', ssid: five }] });
    const names = async () => { const c = await control.portalData(1); return [c.ssid, c.ssid24, c.ssid5, c.pendingBand]; };
    try {
        let now = report('Lama');
        client.devices = async () => ({ data: [now], pages: 1 });
        await sync.sync();
        await cache.rememberSsid('SN-PPPOE', 'Satu');
        assert.deepStrictEqual(await names(), ['Satu', 'Satu', 'Lama', '2.4']);
        await cache.rememberSsid('SN-PPPOE', 'Dua');
        await sync.sync(); // modem belum melapor
        assert.deepStrictEqual(await names(), ['Dua', 'Dua', 'Lama', '2.4']);
        now = report('Dua', 'Lama');
        await sync.sync();
        assert.deepStrictEqual(await names(), ['Dua', 'Dua', 'Lama', '']);
        await cache.rememberSsid('SN-PPPOE', 'Tiga');
        now = report('DariModem', 'Lama'); // diganti di tempat lain: laporan modem yang berlaku
        await sync.sync();
        assert.deepStrictEqual(await names(), ['DariModem', 'DariModem', 'Lama', '']);
        await cache.rememberSsid('SN-PPPOE', 'Ditolak');
        await db.dbRun("UPDATE acsl_pending SET sent_at = '2020-01-01T00:00:00Z'");
        await sync.sync();
        assert.deepStrictEqual(await names(), ['DariModem', 'DariModem', 'Lama', '']);
    } finally { client.devices = original; }
});

