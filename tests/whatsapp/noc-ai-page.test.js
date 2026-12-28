const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const express = require('express');
const sqlite3 = require('sqlite3');
const nocConfig = require('../../services/nocAiConfig');
const store = require('../../services/nocAiStore');
const readiness = require('../../services/nocAiReadiness');
const simulator = require('../../services/nocAiSimulator');
const actions = require('../../services/aiNocActions');

const raw = new sqlite3.Database(':memory:');
const run = (q, p = []) => new Promise((res, rej) => raw.run(q, p, function (e) { e ? rej(e) : res({ lastID: this.lastID, changes: this.changes }); }));
const all = (q, p = []) => new Promise((res, rej) => raw.all(q, p, (e, r) => (e ? rej(e) : res(r))));
const get = (q, p = []) => new Promise((res, rej) => raw.get(q, p, (e, r) => (e ? rej(e) : res(r))));
const NOW = Date.parse('2026-12-21T10:00:00.000Z');
const mem = {};
nocConfig.deps.store = { get: (k, d) => (k in mem ? mem[k] : d), set: (k, v) => { mem[k] = v; } };

let server, base, isAdmin = true;
const call = (method, path, body) => new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null;
    const req = http.request(base + path, { method, headers: { 'Content-Type': 'application/json', ...(data ? { 'Content-Length': Buffer.byteLength(data) } : {}) } }, (res) => {
        let buf = ''; res.on('data', (c) => (buf += c)); res.on('end', () => resolve({ status: res.statusCode, text: buf, json: (() => { try { return JSON.parse(buf); } catch (_) { return null; } })() }));
    });
    req.on('error', reject); if (data) req.write(data); req.end();
});

test.before(async () => {
    store.deps.db = readiness.deps.db = { dbRun: run, dbAll: all, dbGet: get };
    readiness.deps.now = () => NOW;
    await run(`ATTACH DATABASE ':memory:' AS logs_db`);
    await run(`CREATE TABLE customers (id INTEGER PRIMARY KEY, name TEXT, status TEXT, onu_sn TEXT, odp_id TEXT)`);
    await run(`CREATE TABLE olt_onus (olt_id INTEGER, sn TEXT, customer_id INTEGER)`);
    await run(`CREATE TABLE olts (id INTEGER PRIMARY KEY, name TEXT)`);
    await run(`CREATE TABLE olt_poll_status (olt_id INTEGER, last_success_at TEXT, last_error TEXT)`);
    await run(`CREATE TABLE fo_outages (id INTEGER PRIMARY KEY, status TEXT)`);
    await run(`INSERT INTO customers VALUES (1,'A','active','SN1','10'),(2,'B','active','','' ),(3,'C','active','SN3',''),(4,'D','suspended','SN4','')`);
    await run(`INSERT INTO olt_onus VALUES (1,'SN1',NULL),(1,'sn-3',3)`);
    await run(`INSERT INTO olts VALUES (1,'OLT-A'),(2,'OLT-B')`);
    await run(`INSERT INTO olt_poll_status VALUES (1,'${new Date(NOW - 60000).toISOString()}',NULL),(2,'${new Date(NOW - 3 * 3600000).toISOString()}','HTTP 405')`);
    await run(`INSERT INTO fo_outages VALUES (1,'open'),(2,'resolved')`);
    const app = express();
    app.use(express.json());
    app.use((req, res, next) => { req.session = isAdmin ? { isAdmin: true, adminRole: 'admin' } : {}; next(); });
    app.use('/admin', require('../../routes/adminNocAi'));
    await new Promise((r) => { server = app.listen(0, '127.0.0.1', r); });
    base = `http://127.0.0.1:${server.address().port}`;
});
test.after(() => server && server.close());
test.beforeEach(() => { isAdmin = true; for (const k of Object.keys(mem)) delete mem[k]; });

test('halaman dan API wajib login admin', async () => {
    isAdmin = false;
    for (const [m, p] of [['GET', '/admin/network/noc-ai/api/config'], ['POST', '/admin/network/noc-ai/api/config'], ['POST', '/admin/network/noc-ai/api/simulate'], ['GET', '/admin/network/noc-ai/api/decisions']]) {
        const r = await call(m, p, {});
        assert.ok([301, 302, 401, 403].includes(r.status), `${m} ${p} -> ${r.status}`);
    }
});

test('config: baca, simpan sebagian, tolak kunci tak dikenal, fitur belum tersedia, dan nilai di luar rentang', async () => {
    const r0 = await call('GET', '/admin/network/noc-ai/api/config');
    assert.strictEqual(r0.json.config.enabled, true);
    assert.strictEqual(r0.json.spec['noc_ai.actions.auto_reconcile_isolir'].belum_tersedia, true);
    assert.strictEqual(r0.json.spec['noc_ai.actions.allow_remote_onu_reboot'].belum_tersedia, false);
    assert.strictEqual(r0.json.spec['noc_ai.actions.allow_acslite_wifi_change'].belum_tersedia, false);
    const ok = await call('POST', '/admin/network/noc-ai/api/config', {
        patch: {
            'noc_ai.layers.metro': false,
            'noc_ai.thresholds.pon_min_onus': 5,
            'noc_ai.actions.allow_remote_onu_reboot': false,
            'noc_ai.actions.allow_acslite_wifi_change': false
        }
    });
    assert.strictEqual(ok.status, 200);
    assert.strictEqual(ok.json.config.layers.metro, false);
    assert.strictEqual(ok.json.config.thresholds.pon_min_onus, 5);
    assert.strictEqual(ok.json.config.actions.allow_remote_onu_reboot, false);
    assert.strictEqual(ok.json.config.actions.allow_acslite_wifi_change, false);
    for (const patch of [{ 'noc_ai.hack': true }, { 'noc_ai.actions.auto_reconcile_isolir': true }, { 'noc_ai.actions.package_mutation': true }, { 'noc_ai.thresholds.pon_min_pct': 900 }, { 'noc_ai.thresholds.rx_critical': -10 }]) {
        const bad = await call('POST', '/admin/network/noc-ai/api/config', { patch });
        assert.strictEqual(bad.status, 400, JSON.stringify(patch));
    }
    assert.strictEqual((await call('POST', '/admin/network/noc-ai/api/config', {})).status, 400);
    assert.strictEqual(mem['noc_ai.actions.auto_reconcile_isolir'], undefined, 'fitur terkunci tidak pernah tersimpan');
});

test('kesiapan data: tautan ONU, ODP, dan kesegaran polling OLT', async () => {
    const r = (await call('GET', '/admin/network/noc-ai/api/readiness')).json;
    assert.strictEqual(r.pelanggan_aktif, 3);
    assert.strictEqual(r.tertaut_onu, 2);
    assert.strictEqual(r.punya_odp, 1);
    assert.strictEqual(r.olt_segar, 1);
    assert.deepStrictEqual(r.olt.map((o) => o.status), ['segar', 'gagal']);
    assert.strictEqual(r.outage_fnms_aktif, 1);
});

test('simulasi: validasi input, tidak ditemukan, dan hasil dry-run tercatat sebagai simulasi', async () => {
    assert.strictEqual((await call('POST', '/admin/network/noc-ai/api/simulate', { customer_id: 'x', message: 'a' })).status, 400);
    assert.strictEqual((await call('POST', '/admin/network/noc-ai/api/simulate', { customer_id: 5, message: ' ' })).status, 400);
    simulator.deps.billing = { getCustomerById: async (id) => (id === 5 ? { id: 5, name: 'Uji', phone: '0811', status: 'active', recent_invoices: [] } : null) };
    assert.strictEqual((await call('POST', '/admin/network/noc-ai/api/simulate', { customer_id: 9, message: 'mati' })).status, 404);
    let ticketMade = false;
    simulator.deps.diagnosis = { diagnose: async () => { const d = { kesimpulan: ['X'], langkah: ['Y'], dicek_langsung: true }; Object.defineProperty(d, '_noc', { enumerable: false, value: { enabled: true, layers: [{ n: 1, id: 'metro', label: 'Metro', state: 'ok', note: '' }], topologi: { onu_tertaut: true, olt: 'OLT-A', pon: '0/1', onu_index: '0/1:1', odp: 'ODP-A' }, verdict: { code: 'PON_MASS_FIBER_DISRUPTION', layer: 4, scope: 'pon', mass: true, ticket_hint: 'none', ringkasan: 'r', rekomendasi: 'k', bukti: {} } } }); return d; } };
    simulator.deps.escalation = { eligible: () => ({ ok: false, why: 'gangguan massal' }), extract: (t) => ({ text: t }), createTicket: () => { ticketMade = true; } };
    const r = await call('POST', '/admin/network/noc-ai/api/simulate', { customer_id: 5, message: 'internet mati' });
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.json.dry_run, true);
    assert.strictEqual(r.json.vonis.kode, 'PON_MASS_FIBER_DISRUPTION');
    assert.strictEqual(r.json.keputusan.kode, 'DITAHAN_MASSAL');
    assert.ok(r.json.aksi_tercatat.includes('tiket_individu_ditahan'));
    assert.ok(!r.json.aksi_tercatat.includes('pengawas_pemulihan'), 'simulasi tidak mendaftarkan pengawas');
    assert.strictEqual(ticketMade, false);
    assert.strictEqual((await store.listWatchers({ status: 'watching' })).length, 0);
    const logs = (await call('GET', '/admin/network/noc-ai/api/decisions')).json.decisions;
    assert.strictEqual(logs[0].simulated, 1);
    for (const k of Object.keys(simulator.deps)) simulator.deps[k] = null;
});

test('pengawas: daftar dan ubah status hanya recovered/dismissed', async () => {
    const w = await store.addWatcher({ customer: { id: 7, name: 'Warga', phone: '0812' }, scope: 'pon', verdictCode: 'PON_MASS_FIBER_DISRUPTION', now: NOW });
    const list = (await call('GET', '/admin/network/noc-ai/api/watchers')).json.watchers;
    assert.ok(list.some((x) => x.id === w.id && x.status === 'watching'));
    assert.strictEqual((await call('POST', `/admin/network/noc-ai/api/watchers/${w.id}/status`, { status: 'watching' })).status, 400);
    assert.strictEqual((await call('POST', `/admin/network/noc-ai/api/watchers/abc/status`, { status: 'recovered' })).status, 400);
    assert.strictEqual((await call('POST', `/admin/network/noc-ai/api/watchers/${w.id}/status`, { status: 'dismissed' })).status, 200);
    assert.strictEqual((await store.listWatchers({ status: 'watching' })).length, 0);
});

test('tampilan: 4 tab, semua elemen yang dipakai skrip ada, dan skrip valid', () => {
    const fs = require('fs'), ejs = require('ejs'), path = require('path');
    const file = path.join(__dirname, '../../views/admin/network/noc-ai.ejs');
    const src = fs.readFileSync(file, 'utf8').replace(/<%- include\([^)]*sidebar[^)]*\) %>/, '');
    const html = ejs.render(src, { title: 'NOC AI Assistant' }, { filename: file });
    for (const tab of ['tabLayers', 'tabActions', 'tabSim', 'tabMon']) assert.ok(html.includes(`id="${tab}"`), tab);
    const script = html.match(/<script>([\s\S]*?)<\/script>/)[1];
    new Function(script); // sintaks valid
    const used = [...script.matchAll(/\$\('([A-Za-z]+)'\)/g)].map((m) => m[1]);
    for (const id of new Set(used)) assert.ok(html.includes(`id="${id}"`), `elemen #${id} dipakai skrip tetapi tidak ada`);
    assert.ok(!/\b(?:192\.168|10\.\d+)\.\d+\.\d+/.test(html), 'tanpa IP internal');
    assert.ok(!/\blet\s|\bconst\s/.test(script.split('\n').filter((l) => !l.startsWith(' ')).join('\n')), 'tanpa deklarasi global (aman untuk persistent-nav)');
});
