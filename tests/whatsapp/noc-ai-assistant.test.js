const test = require('node:test');
const assert = require('node:assert');
const sqlite3 = require('sqlite3');
const nocConfig = require('../../services/nocAiConfig');
const noc = require('../../services/aiNocCorrelationService');
const store = require('../../services/nocAiStore');

const raw = new sqlite3.Database(':memory:');
const run = (q, p = []) => new Promise((res, rej) => raw.run(q, p, function (e) { e ? rej(e) : res({ lastID: this.lastID, changes: this.changes }); }));
const all = (q, p = []) => new Promise((res, rej) => raw.all(q, p, (e, r) => (e ? rej(e) : res(r))));
const get = (q, p = []) => new Promise((res, rej) => raw.get(q, p, (e, r) => (e ? rej(e) : res(r))));
const NOW = Date.parse('2026-12-21T10:00:00.000Z');
const ago = (min) => new Date(NOW - min * 60000).toISOString();

let cfgOverride = {};
const baseCfg = () => nocConfig.get();
noc.deps.config = () => { const c = baseCfg(); return { ...c, ...cfgOverride, layers: { ...c.layers, ...(cfgOverride.layers || {}) }, thresholds: { ...c.thresholds, ...(cfgOverride.thresholds || {}) } }; };
const memStore = {};
nocConfig.deps.store = { get: (k, d) => (k in memStore ? memStore[k] : d), set: (k, v) => { memStore[k] = v; } };

/* Dunia uji: 4 OLT. OLT 1 PON 0/1: 6 ONU (pelanggan 101-106, ODP A). OLT 1 PON 0/2: 4 ONU (201-204, ODP B). OLT 2,3,4: 1 ONU tiap OLT. */
async function build({ olts = [[1, 'OLT-A', 1], [2, 'OLT-B', 1], [3, 'OLT-C', 1], [4, 'OLT-D', 1]], onus = [], fo = [] } = {}) {
    for (const t of ['olts', 'olt_poll_status', 'olt_onus', 'olt_onu_state', 'customers', 'cable_routes', 'odps', 'fo_outages', 'fo_outage_impacts', 'noc_devices', 'noc_device_status']) await run(`DROP TABLE IF EXISTS ${t}`);
    await run('DROP TABLE IF EXISTS logs_db.olt_onu_events');
    await run('CREATE TABLE olts (id INTEGER PRIMARY KEY, name TEXT, ip_address TEXT)');
    await run('CREATE TABLE olt_poll_status (olt_id INTEGER PRIMARY KEY, last_success_at TEXT, last_error TEXT)');
    await run('CREATE TABLE olt_onus (olt_id INTEGER, onu_index TEXT, sn TEXT, status TEXT, rx_power TEXT, distance_m REAL, customer_id INTEGER)');
    await run('CREATE TABLE olt_onu_state (olt_id INTEGER, onu_index TEXT, pon_port TEXT, status TEXT, down_reason TEXT, last_valid_rx REAL, rx_before_disconnect REAL)');
    await run(`CREATE TABLE customers (id INTEGER PRIMARY KEY, name TEXT, phone TEXT, onu_sn TEXT, odp_id TEXT, router_id INTEGER, status TEXT)`);
    await run('CREATE TABLE cable_routes (customer_id INTEGER, odp_id INTEGER)');
    await run('CREATE TABLE odps (id INTEGER PRIMARY KEY, code TEXT, name TEXT)');
    await run('CREATE TABLE fo_outages (id INTEGER PRIMARY KEY, outage_type TEXT, status TEXT)');
    await run('CREATE TABLE fo_outage_impacts (outage_id INTEGER, entity_type TEXT, entity_id INTEGER)');
    await run('CREATE TABLE noc_devices (id INTEGER PRIMARY KEY, external_ref_table TEXT, external_ref_id INTEGER, device_type TEXT, is_active INTEGER)');
    await run('CREATE TABLE noc_device_status (device_id INTEGER, status TEXT, last_checked_at TEXT)');
    await run('CREATE TABLE logs_db.olt_onu_events (id INTEGER PRIMARY KEY AUTOINCREMENT, olt_id INTEGER, onu_index TEXT, event_type TEXT, occurred_at TEXT)');
    await run(`INSERT INTO odps VALUES (10,'ODP-A','A'),(20,'ODP-B','B')`);
    for (const [id, name, fresh] of olts) {
        await run('INSERT INTO olts VALUES (?,?,?)', [id, name, '192.168.9.' + id]);
        await run('INSERT INTO olt_poll_status VALUES (?,?,?)', [id, fresh ? ago(1) : ago(120), fresh ? null : 'timeout 192.168.9.' + id]);
    }
    for (const o of onus) { // {cid, olt, idx, up, reason, rx, odp, name}
        await run('INSERT INTO olt_onus VALUES (?,?,?,?,?,?,?)', [o.olt, o.idx, 'SN' + o.cid, o.up ? 'Up' : 'Down', o.rx == null ? '-20' : String(o.rx), 850, o.cid]);
        await run('INSERT INTO olt_onu_state VALUES (?,?,?,?,?,?,?)', [o.olt, o.idx, o.idx.split(':')[0], o.up ? 'Up' : 'Down', o.up ? null : (o.reason || 'unknown'), -20, -20]);
        await run('INSERT INTO customers VALUES (?,?,?,?,?,?,?)', [o.cid, o.name || 'Tetangga-' + o.cid, '0811' + o.cid, 'SN' + o.cid, o.odp || '', o.router || null, 'active']);
    }
    for (const f of fo) { await run('INSERT INTO fo_outages VALUES (?,?,?)', [f.id, 'Fiber Cut', 'open']); await run(`INSERT INTO fo_outage_impacts VALUES (?,?,?)`, [f.id, 'CUSTOMER', f.cid]); }
    noc.reset();
}
const grp = (cids, olt, pon, odp, state) => cids.map((cid, i) => ({ cid, olt, idx: `${pon}:${i + 1}`, odp, ...state(cid, i) }));
const C = (id, extra = {}) => ({ id, name: 'Pelanggan ' + id, odp_id: '', onu_sn: 'SN' + id, ...extra });
const pppoeDown = { tersedia: true, online: false, nonaktif: false };
const pppoeUp = { tersedia: true, online: true, nonaktif: false, traffic: { download_mbps: 5 } };
const verdict = async (p) => (await noc.correlate({ now: NOW, ...p })).verdict;
const layerState = (res, n) => res.layers[n - 1].state;

test.before(async () => {
    noc.deps.db = store.deps.db = { dbRun: run, dbAll: all, dbGet: get };
    noc.deps.now = () => NOW;
    await run(`ATTACH DATABASE ':memory:' AS logs_db`);
});
test.after(() => raw.close());
test.beforeEach(() => { cfgOverride = {}; for (const k of Object.keys(memStore)) delete memStore[k]; });

/* ------------------------------- pengaturan ------------------------------- */
test('pengaturan: bawaan, aksi penulis ke perangkat OFF, validasi dan simpan', () => {
    const c = nocConfig.get();
    assert.strictEqual(c.enabled, true);
    assert.ok(Object.values(c.layers).every((v) => v === true) && Object.keys(c.layers).length === 7);
    assert.strictEqual(c.actions.auto_reconcile_isolir, false);
    assert.strictEqual(c.actions.allow_remote_onu_reboot, false);
    assert.strictEqual(c.actions.suppress_mass_tickets, true);
    assert.strictEqual(c.thresholds.rx_critical, -27);
    assert.strictEqual(c.actions.recovery_stable_minutes, 3);
    assert.strictEqual(nocConfig.validate({ 'noc_ai.bukan_kunci': 1 }).ok, false);
    assert.strictEqual(nocConfig.validate({ 'noc_ai.thresholds.pon_min_onus': 1 }).ok, false);
    assert.strictEqual(nocConfig.validate({ 'noc_ai.layers.metro': 'mungkin' }).ok, false);
    assert.strictEqual(nocConfig.validate({ 'noc_ai.thresholds.rx_critical': -20 }).ok, false, 'critical harus lebih negatif dari warn');
    const saved = nocConfig.save({ 'noc_ai.layers.olt_backbone': 'false', 'noc_ai.thresholds.pon_min_onus': '5' });
    assert.strictEqual(saved.ok, true);
    assert.strictEqual(memStore['noc_ai.layers.olt_backbone'], false);
    assert.strictEqual(nocConfig.get().thresholds.pon_min_onus, 5);
    assert.strictEqual(nocConfig.save({ 'noc_ai.enabled': 'x' }).ok, false);
});

test('master switch OFF: semua lapis dilewati tanpa vonis', async () => {
    await build({ onus: [{ cid: 1, olt: 1, idx: '0/1:1', up: false, reason: 'los' }] });
    cfgOverride = { enabled: false };
    const res = await noc.correlate({ customer: C(1), mikrotik: pppoeDown, now: NOW });
    assert.strictEqual(res.enabled, false);
    assert.strictEqual(res.verdict, null);
    assert.ok(res.layers.every((l) => l.state === 'skipped'));
});

/* --------------------------------- Lapis 1 --------------------------------- */
test('Lapis 1: Metro down dan mode backup; toggle OFF melewatkannya', async () => {
    await build({ onus: [{ cid: 1, olt: 1, idx: '0/1:1', up: true }] });
    assert.strictEqual((await verdict({ customer: C(1), upstream: { aktif: true, jenis: 'down' } })).code, 'METRO_DOWN');
    const b = await verdict({ customer: C(1), upstream: { aktif: true, jenis: 'backup' } });
    assert.strictEqual(b.code, 'METRO_BACKUP_MODE');
    assert.strictEqual(b.mass, true);
    cfgOverride = { layers: { metro: false } };
    const res = await noc.correlate({ customer: C(1), upstream: { aktif: true, jenis: 'down' }, now: NOW });
    assert.strictEqual(layerState(res, 1), 'skipped');
    assert.notStrictEqual(res.verdict && res.verdict.code, 'METRO_DOWN');
});

/* --------------------------------- Lapis 2 --------------------------------- */
test('Lapis 2: router cabang offline', async () => {
    await build({ onus: [{ cid: 1, olt: 1, idx: '0/1:1', up: true, router: 7 }] });
    await run(`INSERT INTO noc_devices VALUES (1,'routers',7,'mikrotik',1)`);
    await run(`INSERT INTO noc_device_status VALUES (1,'offline',?)`, [ago(2)]);
    const v = await verdict({ customer: C(1, { router_id: 7 }) });
    assert.strictEqual(v.code, 'BRANCH_ROUTER_DOWN');
    await run('DELETE FROM noc_device_status'); await run(`INSERT INTO noc_device_status VALUES (1,'offline',?)`, [ago(300)]);
    noc.reset();
    assert.notStrictEqual((await verdict({ customer: C(1, { router_id: 7 }) }) || {}).code, 'BRANCH_ROUTER_DOWN', 'status basi tidak dipercaya');
});

/* --------------------------------- Lapis 3 --------------------------------- */
test('OLT 2, 3, 4 putus bersamaan: MULTI_OLT_BACKBONE_OUTAGE, tanpa IP atau nama tetangga di keluaran', async () => {
    await build({ olts: [[1, 'OLT-A', 1], [2, 'OLT-B', 0], [3, 'OLT-C', 0], [4, 'OLT-D', 0]], onus: [
        { cid: 2, olt: 2, idx: '0/1:1', up: false, name: 'RAHASIA-Budi' }, { cid: 3, olt: 3, idx: '0/1:1', up: false, name: 'RAHASIA-Sari' }, { cid: 4, olt: 4, idx: '0/1:1', up: false, name: 'RAHASIA-Tono' }] });
    const res = await noc.correlate({ customer: C(2), mikrotik: pppoeDown, now: NOW });
    assert.strictEqual(res.verdict.code, 'MULTI_OLT_BACKBONE_OUTAGE');
    assert.strictEqual(res.verdict.mass, true);
    assert.strictEqual(res.verdict.bukti.olt_tidak_terbaca, 3);
    const safe = JSON.stringify(noc.forAi(res));
    assert.ok(!/\d+\.\d+\.\d+\.\d+/.test(safe) && !safe.includes('RAHASIA') && !/OLT-/.test(safe), 'tanpa IP, nama tetangga, nama OLT');
    cfgOverride = { layers: { olt_backbone: false } };
    const res2 = await noc.correlate({ customer: C(2), mikrotik: pppoeDown, now: NOW });
    assert.strictEqual(layerState(res2, 3), 'skipped');
    assert.notStrictEqual(res2.verdict && res2.verdict.code, 'MULTI_OLT_BACKBONE_OUTAGE');
});

test('satu OLT pelanggan tak terbaca: SINGLE_OLT_OUTAGE; semua OLT basi: monitoring, bukan vonis gangguan', async () => {
    await build({ olts: [[1, 'OLT-A', 1], [2, 'OLT-B', 0]], onus: [{ cid: 2, olt: 2, idx: '0/1:1', up: false }, { cid: 1, olt: 1, idx: '0/1:1', up: true }] });
    assert.strictEqual((await verdict({ customer: C(2), mikrotik: pppoeDown })).code, 'SINGLE_OLT_OUTAGE');
    assert.notStrictEqual((await verdict({ customer: C(1), mikrotik: pppoeUp }) || {}).code, 'SINGLE_OLT_OUTAGE');
    await build({ olts: [[1, 'OLT-A', 0], [2, 'OLT-B', 0]], onus: [{ cid: 2, olt: 2, idx: '0/1:1', up: false }] });
    const res = await noc.correlate({ customer: C(2), mikrotik: pppoeDown, now: NOW });
    assert.strictEqual(layerState(res, 3), 'unknown');
    assert.ok(!res.verdict || !['MULTI_OLT_BACKBONE_OUTAGE', 'SINGLE_OLT_OUTAGE'].includes(res.verdict.code));
});

/* --------------------------------- Lapis 4 --------------------------------- */
test('PON: fiber cut vs mati listrik massal; ambang bisa diubah', async () => {
    const down = (reason) => grp([101, 102, 103, 104, 105, 106], 1, '0/1', '10', (cid, i) => (i < 4 ? { up: false, reason } : { up: true }));
    await build({ onus: down('los') });
    const fiber = await verdict({ customer: C(101), mikrotik: pppoeDown });
    assert.strictEqual(fiber.code, 'PON_MASS_FIBER_DISRUPTION');
    assert.match(fiber.ringkasan, /indikasi/i);
    assert.ok(!/kabel.*putus/i.test(fiber.ringkasan), 'tidak mengklaim pasti kabel putus');
    await build({ onus: down('power_down') });
    assert.strictEqual((await verdict({ customer: C(101), mikrotik: pppoeDown })).code, 'PON_AREA_POWER_OUTAGE');
    cfgOverride = { thresholds: { pon_min_onus: 5 } };   // 4 offline < 5
    assert.notStrictEqual((await verdict({ customer: C(101), mikrotik: pppoeDown }) || {}).code, 'PON_AREA_POWER_OUTAGE');
});

/* --------------------------------- Lapis 5 --------------------------------- */
test('ODP: 1 ODP putus saat PON normal; outage FNMS terkonfirmasi', async () => {
    // PON 0/2 punya 10 ONU, hanya 3 yang di ODP 20 offline (30% < 35%): PON sehat, ODP 20 bergejolak
    const onus = [...grp([201, 202, 203], 1, '0/2', '20', () => ({ up: false, reason: 'unknown' })), ...grp([204, 205, 206, 207, 208, 209, 210], 1, '0/2', '30', () => ({ up: true }))];
    await build({ onus });
    const v = await verdict({ customer: C(201), mikrotik: pppoeDown });
    assert.strictEqual(v.code, 'ODP_CLUSTER_DISRUPTION');
    assert.deepStrictEqual([v.bukti.pelanggan_offline, v.bukti.pelanggan_terpantau], [3, 3]);
    await build({ onus: [{ cid: 301, olt: 1, idx: '0/3:1', up: false, reason: 'unknown', odp: '40' }, { cid: 302, olt: 1, idx: '0/3:2', up: true, odp: '40' }], fo: [{ id: 9, cid: 301 }] });
    assert.strictEqual((await verdict({ customer: C(301), mikrotik: pppoeDown })).code, 'CONFIRMED_FNMS_OUTAGE');
});

/* --------------------------------- Lapis 6 --------------------------------- */
test('individu: dropcore LOS (tetangga online) memberi petunjuk tiket instan dan telemetri', async () => {
    await build({ onus: [{ cid: 401, olt: 1, idx: '0/4:1', up: false, reason: 'los', odp: '50' }, { cid: 402, olt: 1, idx: '0/4:2', up: true, odp: '50' }, { cid: 403, olt: 1, idx: '0/4:3', up: true, odp: '50' }] });
    const res = await noc.correlate({ customer: C(401), mikrotik: pppoeDown, now: NOW });
    assert.strictEqual(res.verdict.code, 'INDIVIDUAL_DROPCORE_LOS');
    assert.strictEqual(res.verdict.mass, false);
    assert.strictEqual(res.verdict.ticket_hint, 'instant');
    assert.deepStrictEqual([res.verdict.bukti.tetangga_online, res.verdict.bukti.tetangga_total], [2, 2]);
    assert.strictEqual(res.topologi.olt, 'OLT-A');   // untuk tiket teknisi, bukan untuk LLM
    assert.strictEqual(res.topologi.pon, '0/4');
});

test('individu: mati listrik, tanpa tetangga, ONU online PPPoE offline, redaman buruk, flapping', async () => {
    await build({ onus: [{ cid: 501, olt: 1, idx: '0/5:1', up: false, reason: 'power_down' }, { cid: 502, olt: 1, idx: '0/5:2', up: false, reason: 'unknown' },
        { cid: 503, olt: 1, idx: '0/5:3', up: true, rx: -21 }, { cid: 504, olt: 1, idx: '0/5:4', up: true, rx: -28.5 }, { cid: 505, olt: 1, idx: '0/5:5', up: true, rx: -20 }] });
    assert.strictEqual((await verdict({ customer: C(501), mikrotik: pppoeDown })).code, 'INDIVIDUAL_POWER_DOWN');
    assert.strictEqual((await verdict({ customer: C(502), mikrotik: pppoeDown })).code, 'ONU_OFFLINE_UNKNOWN_CAUSE');
    const up = await verdict({ customer: C(503), mikrotik: pppoeDown });
    assert.strictEqual(up.code, 'ONU_UP_PPPOE_DOWN');
    assert.match(up.rekomendasi, /bukan masalah kabel fiber/i);
    assert.strictEqual((await verdict({ customer: C(504), mikrotik: pppoeUp })).code, 'OPTICAL_SIGNAL_DEGRADED');
    for (let i = 0; i < 4; i += 1) await run(`INSERT INTO logs_db.olt_onu_events (olt_id, onu_index, event_type, occurred_at) VALUES (1,'0/5:5','onu_offline',?)`, [ago(30 + i)]);
    assert.strictEqual((await verdict({ customer: C(505), mikrotik: pppoeUp })).code, 'OPTICAL_SIGNAL_DEGRADED');
});

test('pelanggan tanpa ONU tertaut: unknown, bukan ditebak', async () => {
    await build({ onus: [{ cid: 1, olt: 1, idx: '0/1:1', up: true }] });
    const res = await noc.correlate({ customer: C(999, { onu_sn: '' }), mikrotik: pppoeDown, now: NOW });
    assert.strictEqual(layerState(res, 6), 'unknown');
    assert.strictEqual(res.verdict, null);
});

/* --------------------------------- Lapis 7 --------------------------------- */
test('rumah: bandwidth penuh, WiFi padat, modem panas; hanya bila lapis 1-6 normal', async () => {
    await build({ onus: [{ cid: 601, olt: 1, idx: '0/6:1', up: true, rx: -20 }] });
    const pk = { package_name: 'Paket 20 Mbps' };
    assert.strictEqual((await verdict({ customer: C(601, pk), mikrotik: { ...pppoeUp, traffic: { download_mbps: 17 } } })).code, 'BANDWIDTH_SATURATED');
    assert.strictEqual((await verdict({ customer: C(601, pk), mikrotik: pppoeUp, modem: { perangkat_terhubung: 14 } })).code, 'WIFI_CROWDED');
    assert.strictEqual((await verdict({ customer: C(601, pk), mikrotik: pppoeUp, modem: { suhu_c: 72 } })).code, 'MODEM_OVERHEAT');
    assert.strictEqual(await verdict({ customer: C(601, pk), mikrotik: pppoeUp, modem: { perangkat_terhubung: 3, suhu_c: 40 } }), null);
    cfgOverride = { layers: { home_wifi: false } };
    assert.strictEqual(await verdict({ customer: C(601, pk), mikrotik: { ...pppoeUp, traffic: { download_mbps: 19 } } }), null);
});

test('scrub membuang IP, MAC, dan kredensial', () => {
    const t = noc.scrub('OLT 192.168.1.5:8080 mac B0:30:55:E2:0A:68 community: rahasia123 password=abc');
    assert.ok(!/192\.168|B0:30|rahasia123|abc/.test(t), t);
    assert.deepStrictEqual(noc.forAi({ verdict: null }), { noc: null });
});

/* ------------------------------- penyimpanan ------------------------------- */
test('penyimpanan: pengawas tidak ganda, status valid, log keputusan terbaru dulu', async () => {
    store.deps.db = { dbRun: run, dbAll: all, dbGet: get };
    const a = await store.addWatcher({ customer: { id: 1, name: 'A', phone: '0811' }, scope: 'pon', verdictCode: 'PON_MASS_FIBER_DISRUPTION', now: NOW });
    const b = await store.addWatcher({ customer: { id: 1, name: 'A', phone: '0811' }, scope: 'pon', verdictCode: 'PON_MASS_FIBER_DISRUPTION', now: NOW });
    assert.strictEqual(a.created, true); assert.strictEqual(b.created, false); assert.strictEqual(a.id, b.id);
    assert.strictEqual((await store.listWatchers({ status: 'watching' })).length, 1);
    await assert.rejects(() => store.setWatcherStatus(a.id, 'aneh'));
    await store.setWatcherStatus(a.id, 'recovered', NOW);
    assert.strictEqual((await store.listWatchers({ status: 'watching' })).length, 0);
    await store.logDecision({ customer: { id: 1, name: 'A' }, complaint: 'wifi mati', verdict: { code: 'METRO_DOWN', layer: 1, scope: 'metro' }, actions: ['watcher'], simulated: true, now: NOW });
    await store.logDecision({ customer: { id: 2, name: 'B' }, complaint: 'lemot', verdict: null, now: NOW + 1000 });
    const logs = await store.listDecisions(10);
    assert.strictEqual(logs[0].verdict_code, 'NORMAL');
    assert.deepStrictEqual(logs[1].actions, ['watcher']);
    assert.strictEqual(logs[1].simulated, 1);
});

/* ============================ Tahap B: integrasi bot ============================ */
const diag = require('../../services/aiDiagnosis');
const esc = require('../../services/aiEscalation');
const actions = require('../../services/aiNocActions');
const ai = require('../../services/geminiAi');
const aiChain = require('../../services/aiChain');

const cust = (id, extra = {}) => ({ id, name: 'Pelanggan ' + id, phone: '0811' + id, status: 'active', pppoe_username: 'u' + id, recent_invoices: [], onu_sn: 'SN' + id, odp_id: '', address: 'Jl. Uji', ...extra });
const offlineMk = { tersedia: true, online: false, nonaktif: false };
function stubDiag(mk = offlineMk, modem = null) {
    diag.deps.pppoeStatus = async () => mk;
    diag.deps.modemData = async () => modem;
    diag.deps.checkUpstreamStatus = async () => ({ aktif: false });
    diag.deps.nocCorrelate = null;
}
const ponFiber = () => grp([101, 102, 103, 104, 105, 106], 1, '0/1', '10', (cid, i) => (i < 4 ? { up: false, reason: 'los' } : { up: true }));
const created = [];
function rigEsc() {
    esc.reset(); created.length = 0;
    esc.deps.troubleReport = { getTroubleReportsByPhone: () => [], createTroubleReport: (d) => { created.push(d); return { id: 'TR777', ...d }; } };
}

test('diagnose: gangguan massal PON menggantikan langkah dasar; hasil lengkap tidak ikut ke LLM', async () => {
    await build({ onus: ponFiber() });
    stubDiag();
    const guidance = require('../../services/aiNocGuidance');
    guidance.deps.workerReady = () => false;
    const d0 = await diag.diagnose(cust(101), 'internet mati', []);
    assert.ok(!d0.langkah.some((l) => /kabari otomatis/.test(l)), 'belum ada pekerja pemulihan: tidak berjanji kabar otomatis');
    guidance.deps.workerReady = () => true;
    const d = await diag.diagnose(cust(101), 'internet mati', []);
    assert.strictEqual(d.noc.kode, 'PON_MASS_FIBER_DISRUPTION');
    assert.ok(d.kesimpulan[0].startsWith('GANGGUAN TERDETEKSI SISTEM'));
    assert.ok(d.langkah.some((l) => /Tidak perlu restart modem/.test(l)));
    assert.ok(!d.langkah.some((l) => /memeriksa kabel fiber/.test(l)), 'langkah dasar digantikan');
    assert.ok(d.langkah.some((l) => /kabari otomatis/.test(l)), 'pemulihan otomatis ON menjanjikan kabar');
    const json = JSON.stringify(d);
    assert.ok(!json.includes('topologi') && !json.includes('OLT-A') && !json.includes('Tetangga-') && !/\d+\.\d+\.\d+\.\d+/.test(json));
    assert.ok(d._noc && d._noc.topologi.olt === 'OLT-A', 'topologi internal tersedia untuk tiket');
    assert.ok(!Object.keys(d).includes('_noc'));
    memStore['noc_ai.actions.auto_recovery_notify'] = false;
    const d2 = await diag.diagnose(cust(101), 'internet mati', []);
    assert.ok(!d2.langkah.some((l) => /kabari otomatis/.test(l)), 'tidak menjanjikan kabar bila fitur OFF');
});

test('diagnose: NOC dimatikan atau akun isolir tidak mengubah diagnosis dasar', async () => {
    await build({ onus: ponFiber() });
    stubDiag();
    cfgOverride = { enabled: false };
    const off = await diag.diagnose(cust(101), 'internet mati', []);
    assert.strictEqual(off.noc, undefined);
    assert.ok(off.kesimpulan.some((k) => /OFFLINE/.test(k)));
    cfgOverride = {};
    const iso = await diag.diagnose(cust(101, { status: 'suspended' }), 'internet mati', []);
    assert.strictEqual(iso.noc, undefined);
    assert.ok(iso.kesimpulan.some((k) => /DIISOLIR/.test(k)));
    diag.deps.nocCorrelate = async () => { throw new Error('rusak'); };
    const broken = await diag.diagnose(cust(101), 'internet mati', []);
    assert.ok(broken.kesimpulan.some((k) => /OFFLINE/.test(k)), 'kegagalan korelasi tidak menggagalkan diagnosis');
});

test('diagnose: ONU online PPPoE offline menegaskan fiber aman, bukan menyuruh cek kabel', async () => {
    await build({ onus: [{ cid: 503, olt: 1, idx: '0/5:3', up: true, rx: -21 }] });
    stubDiag();
    const d = await diag.diagnose(cust(503), 'wifi mati', []);
    assert.strictEqual(d.noc.kode, 'ONU_UP_PPPOE_DOWN');
    assert.ok(d.langkah[0].includes('bukan masalah kabel fiber'));
    assert.ok(!d.langkah.some((l) => /lampu LOS/.test(l)));
});

test('tiket: gangguan massal ditahan; toggle suppress OFF melepas; auto_create_ticket OFF menolak', async () => {
    await build({ onus: ponFiber() });
    stubDiag(); rigEsc();
    const history = [{ role: 'user', content: 'internet mati' }, { role: 'assistant', content: 'coba restart' }];
    const d = await diag.diagnose(cust(101), 'internet mati', history);
    assert.strictEqual(esc.eligible({ customer: cust(101), diagnosis: d, history }).ok, false);
    assert.match(esc.eligible({ customer: cust(101), diagnosis: d, history }).why, /massal/);
    const out = esc.finalize({ reply: 'Kami cek ya\n[[TIKET]]', customer: cust(101), diagnosis: d, history, lastMessage: 'mati' });
    assert.strictEqual(out.ticket, null);
    assert.strictEqual(created.length, 0, 'tidak ada tiket individu saat gangguan massal');
    memStore['noc_ai.actions.suppress_mass_tickets'] = false;
    assert.strictEqual(esc.eligible({ customer: cust(101), diagnosis: d, history }).ok, true, 'suppress OFF: syarat tiket kembali seperti biasa');
});

test('tiket: LOS dropcore terkonfirmasi boleh instan di chat pertama dengan blok telemetri tanpa IP', async () => {
    await build({ onus: [{ cid: 401, olt: 1, idx: '0/4:1', up: false, reason: 'los', odp: '10', rx: -19 }, { cid: 402, olt: 1, idx: '0/4:2', up: true, odp: '10' }, { cid: 403, olt: 1, idx: '0/4:3', up: true, odp: '10' }] });
    stubDiag(); rigEsc();
    const d = await diag.diagnose(cust(401, { odp_id: '10' }), 'internet mati total', []);   // tanpa riwayat balasan
    assert.strictEqual(d.noc.kode, 'INDIVIDUAL_DROPCORE_LOS');
    assert.ok(d.langkah.some((l) => /penanda tiket/.test(l)));
    const out = esc.finalize({ reply: 'Kami teruskan ke teknisi.\n[[TIKET]]', customer: cust(401, { odp_id: '10' }), diagnosis: d, history: [], lastMessage: 'mati total' });
    assert.ok(out.ticket, 'tiket instan dibuat');
    assert.strictEqual(created[0].priority, 'high');
    const desc = created[0].description;
    assert.match(desc, /\[RINGKASAN TELEMETRI NOC\]/);
    assert.match(desc, /OLT: OLT-A \| PON\/ONU: 0\/4:1 \| ODP: ODP-A/);
    assert.match(desc, /INDIVIDUAL_DROPCORE_LOS \(lapis 6\)/);
    assert.match(desc, /tetangga satu ODP online: 2\/2/);
    assert.ok(!/\d+\.\d+\.\d+\.\d+/.test(desc) && !desc.includes('Tetangga-'));
    esc.reset(); created.length = 0;
    memStore['noc_ai.actions.instant_los_ticket'] = false;
    const d2 = await diag.diagnose(cust(401, { odp_id: '10' }), 'internet mati total', []);
    assert.strictEqual(esc.eligible({ customer: cust(401, { odp_id: '10' }), diagnosis: d2, history: [] }).ok, false, 'tanpa tiket instan: tetap wajib dipandu dulu');
    memStore['noc_ai.actions.auto_create_ticket'] = false;
    assert.match(esc.eligible({ customer: cust(401, { odp_id: '10' }), diagnosis: d2, history: [{ role: 'assistant', content: 'x' }] }).why, /dimatikan/);
});

test('NOC dimatikan: tiket berjalan seperti semula (syarat lama)', async () => {
    await build({ onus: ponFiber() });
    stubDiag(); rigEsc();
    cfgOverride = { enabled: false };
    memStore['noc_ai.enabled'] = false;
    const history = [{ role: 'assistant', content: 'coba restart' }];
    const d = await diag.diagnose(cust(101), 'internet mati', history);
    assert.strictEqual(esc.eligible({ customer: cust(101), diagnosis: d, history }).ok, true);
    assert.ok(!/RINGKASAN TELEMETRI/.test(esc.createTicket({ customer: cust(101), diagnosis: d, lastMessage: 'x' }) && created[0].description));
});

test('aksi NOC: pengawas hanya untuk gangguan massal dan tidak ganda; simulasi tidak mendaftarkan', async () => {
    await build({ onus: ponFiber() });
    stubDiag();
    await run('DELETE FROM ai_outage_watchers').catch(() => {}); await run('DELETE FROM logs_db.ai_noc_decision_logs').catch(() => {});
    const d = await diag.diagnose(cust(101), 'internet mati', []);
    const r1 = await actions.record({ customer: cust(101), diagnosis: d, text: 'internet mati', now: NOW });
    assert.deepStrictEqual(r1.actions, ['pengawas_pemulihan', 'tiket_individu_ditahan']);
    const r2 = await actions.record({ customer: cust(101), diagnosis: d, text: 'masih mati', now: NOW + 1000 });
    assert.ok(r2.actions.includes('pengawas_sudah_ada'));
    assert.strictEqual((await store.listWatchers({ status: 'watching' })).length, 1);
    const sim = await actions.record({ customer: cust(102), diagnosis: d, text: 'uji', simulated: true, now: NOW });
    assert.ok(!sim.actions.includes('pengawas_pemulihan'));
    assert.strictEqual((await store.listWatchers({ status: 'watching' })).length, 1, 'simulasi tidak menambah pengawas');
    const logs = await store.listDecisions(10);
    assert.strictEqual(logs.length, 3);
    assert.strictEqual(logs[0].simulated, 1);
    await build({ onus: [{ cid: 1, olt: 1, idx: '0/1:1', up: true, rx: -20 }] });
    const ok = await diag.diagnose(cust(1), 'internet lambat', []);
    assert.deepStrictEqual((await actions.record({ customer: cust(1), diagnosis: ok, text: 'lambat', now: NOW })).actions, []);
});

test('prompt LLM: kunci berawalan _ dibuang dan ada aturan korelasi jaringan', async () => {
    let captured = '';
    const orig = aiChain.complete;
    aiChain.complete = async ({ system }) => { captured = system; return { text: 'ok', provider: 'x', model: 'y' }; };
    try {
        await ai.generateCsResponse({ id: 1 }, 'internet mati', null, { diagnosis: { kesimpulan: ['a'], _noc: { topologi: { olt: 'RAHASIA-OLT' } }, noc: { kode: 'X' } }, history: [] });
    } finally { aiChain.complete = orig; }
    assert.ok(!captured.includes('RAHASIA-OLT') && !captured.includes('_noc'));
    assert.match(captured, /HASIL KORELASI JARINGAN/);
    assert.match(captured, /jangan pernah menyatakan pasti 'kabel putus'/);
});
