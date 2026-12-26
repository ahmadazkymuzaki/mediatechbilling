const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const express = require('express');
const ejs = require('ejs');
const sqlite3 = require('sqlite3');

const backbone = require('../../services/backboneTopologyService');
const noc = require('../../services/aiNocCorrelationService');

const raw = new sqlite3.Database(':memory:');
const run = (q, p = []) => new Promise((res, rej) => raw.run(q, p, function (e) { e ? rej(e) : res({ lastID: this.lastID, changes: this.changes }); }));
const all = (q, p = []) => new Promise((res, rej) => raw.all(q, p, (e, r) => (e ? rej(e) : res(r))));
const get = (q, p = []) => new Promise((res, rej) => raw.get(q, p, (e, r) => (e ? rej(e) : res(r))));

let server = null;
let baseUrl = '';
let isAdminSession = true;

const apiCall = (method, urlPath, body) => new Promise((resolve, reject) => {
    const payload = body ? JSON.stringify(body) : null;
    const req = http.request(baseUrl + urlPath, {
        method,
        headers: {
            'Content-Type': 'application/json',
            ...(payload ? { 'Content-Length': Buffer.byteLength(payload) } : {})
        }
    }, (res) => {
        let buf = '';
        res.on('data', (c) => (buf += c));
        res.on('end', () => {
            let json = null;
            try { json = JSON.parse(buf); } catch (_) {}
            resolve({ status: res.statusCode, text: buf, json });
        });
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
});

test.before(async () => {
    backbone.deps.db = { dbRun: run, dbAll: all, dbGet: get };
    backbone.resetSchemaPromise();
    backbone.resetCaches();

    await run(`CREATE TABLE routers (id INTEGER PRIMARY KEY, name TEXT, ip_address TEXT, api_port INTEGER, is_active INTEGER)`);
    await run(`CREATE TABLE olts (id INTEGER PRIMARY KEY, name TEXT, brand TEXT, ip_address TEXT, web_port INTEGER, snmp_port INTEGER)`);
    await run(`CREATE TABLE access_points (id INTEGER PRIMARY KEY, name TEXT, brand TEXT, model TEXT, ip_address TEXT, is_active INTEGER, last_status TEXT)`);
    await run(`CREATE TABLE olt_onus (olt_id INTEGER, onu_index TEXT, sn TEXT, status TEXT, rx_power TEXT, distance_m REAL, customer_id INTEGER)`);
    await run(`CREATE TABLE olt_onu_state (olt_id INTEGER, onu_index TEXT, pon_port TEXT, status TEXT, down_reason TEXT, last_valid_rx REAL, rx_before_disconnect REAL)`);
    await run(`CREATE TABLE noc_devices (id INTEGER PRIMARY KEY, external_ref_table TEXT, external_ref_id INTEGER, is_active INTEGER)`);
    await run(`CREATE TABLE noc_device_status (device_id INTEGER, latency_ms INTEGER, cpu_load REAL, memory_usage REAL, uptime TEXT, details_json TEXT)`);

    await run(`INSERT INTO routers VALUES (1, 'MEDIATECH', '192.168.50.1', 8728, 1)`);
    await run(`INSERT INTO olts VALUES (1, 'OLT GUNUNG SANGKUR', 'Hioso', '192.168.20.89', 80, 161)`);
    await run(`INSERT INTO olts VALUES (2, 'SERVER CURUGLOR', 'Hioso', '192.168.20.92', 80, 161)`);
    await run(`INSERT INTO olts VALUES (3, 'SERVER CURUG BUNGLON', 'Hioso', '192.168.20.95', 80, 161)`);

    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
        req.session = isAdminSession ? { isAdmin: true, adminRole: 'admin' } : {};
        next();
    });
    app.use('/admin', require('../../routes/adminBackbone'));
    await new Promise((r) => { server = app.listen(0, '127.0.0.1', r); });
    baseUrl = `http://127.0.0.1:${server.address().port}`;
});

test.after(() => {
    if (server) server.close();
    raw.close();
});

test('aset visual hardware asli tersedia lengkap di public/images/hardware', () => {
    const hwDir = path.join(__dirname, '../../public/images/hardware');
    for (const file of ['hioso-ha7304.png', 'hioso-ha7304.jpg', 'hioso-ha7302cst.svg', 'server-x86.jpg', 'mikrotik-rb.svg', 'zte-c300.svg', 'switch-htb.svg', 'radio-ptp.svg', 'metro-ethernet.jpg', 'starlink-mini.jpg', 'modem-indihome.jpg', 'ups-black.jpg']) {
        const full = path.join(hwDir, file);
        assert.ok(fs.existsSync(full), `File gambar hardware wajib ada: ${file}`);
        assert.ok(fs.statSync(full).size > 500, `File gambar hardware tidak boleh kosong: ${file}`);
    }
});

test('algoritma estafet (Server x86 -> OLT 1 -> OLT 2 -> OLT 3): OLT 1 off menandai OLT 2 & OLT 3 sebagai terdampak estafet', () => {
    const nodes = [
        {
            id: 10, name: 'PC Server x86', node_type: 'server_x86', is_root: true, has_ups: true,
            ports: [{ id: 'SFP4', label: 'SFP4', kind: 'sfp_plus', role: 'downlink' }],
            telemetry: { reachable: true, ping_alive: true, latency_ms: 1, livePorts: [{ name: 'SFP4', up: false }] }
        },
        {
            id: 11, name: 'OLT 1 Gunung Sangkur', node_type: 'olt', is_root: false, has_ups: true,
            ports: [
                { id: 'SFP1', label: 'SFP1', kind: 'sfp', role: 'uplink' },
                { id: 'SFP2', label: 'SFP2', kind: 'sfp', role: 'downlink' }
            ],
            telemetry: { reachable: false, ping_alive: false, latency_ms: null, livePorts: [] }
        },
        {
            id: 12, name: 'OLT 2 Curuglor', node_type: 'olt', is_root: false, has_ups: false,
            ports: [
                { id: 'SFP1', label: 'SFP1', kind: 'sfp', role: 'uplink' },
                { id: 'SFP2', label: 'SFP2', kind: 'sfp', role: 'downlink' }
            ],
            telemetry: { reachable: false, ping_alive: false, latency_ms: null, livePorts: [] }
        },
        {
            id: 13, name: 'OLT 3 Curug Bunglon', node_type: 'olt', is_root: false, has_ups: false,
            ports: [{ id: 'SFP1', label: 'SFP1', kind: 'sfp', role: 'uplink' }],
            telemetry: { reachable: false, ping_alive: false, latency_ms: null, livePorts: [] }
        }
    ];
    const links = [
        { id: 1, from_node_id: 10, from_port: 'SFP4', to_node_id: 11, to_port: 'SFP1', media_type: 'fiber' },
        { id: 2, from_node_id: 11, from_port: 'SFP2', to_node_id: 12, to_port: 'SFP1', media_type: 'fiber' },
        { id: 3, from_node_id: 12, from_port: 'SFP2', to_node_id: 13, to_port: 'SFP1', media_type: 'fiber' }
    ];

    const out = backbone.analyzeCascadeGraph({ nodes, links });
    assert.equal(out.summary.root_cause_down, 1, 'hanya boleh ada 1 titik putus sumber (OLT 1)');
    assert.equal(out.summary.cascade_shadowed, 2, 'OLT 2 dan OLT 3 harus ditandai terdampak estafet');

    const olt1 = out.nodes.find((n) => n.id === 11);
    const olt2 = out.nodes.find((n) => n.id === 12);
    const olt3 = out.nodes.find((n) => n.id === 13);

    assert.equal(olt1.diagnosis.is_root_cause, true);
    assert.equal(olt1.diagnosis.code, 'BACKBONE_FO_CUT'); // POP ber-UPS + port SFP4 hulu LINK DOWN -> indikasi kuat FO Cut
    assert.equal(olt2.diagnosis.is_cascade_shadowed, true);
    assert.equal(olt2.diagnosis.root_cause_node_name, 'OLT 1 Gunung Sangkur');
    assert.equal(olt3.diagnosis.is_cascade_shadowed, true);
    assert.equal(olt3.diagnosis.root_cause_node_name, 'OLT 1 Gunung Sangkur');
    assert.deepEqual(out.incidents[0].affected_downstream, ['OLT 2 Curuglor', 'OLT 3 Curug Bunglon']);
});

test('pembeda Mati Listrik PLN vs FO Distribusi Putus saat OLT masih nyala (Ping OK)', () => {
    const nodes = [
        {
            id: 20, name: 'OLT Pusat HiOSO 4-PON', node_type: 'olt', is_root: true, has_ups: true,
            ports: [
                { id: 'PON0/1', label: 'PON 1', kind: 'pon', role: 'pon' },
                { id: 'PON0/2', label: 'PON 2', kind: 'pon', role: 'pon' }
            ],
            telemetry: {
                reachable: true,
                ping_alive: true,
                latency_ms: 2,
                livePorts: [{ name: 'PON0/1', up: true }, { name: 'PON0/2', up: false }],
                ponStats: {
                    '1': { total: 20, online: 4, down: 16, power: 14, los: 2 }, // Mayoritas Dying Gasp -> Matlis!
                    '2': { total: 18, online: 0, down: 18, power: 0, los: 18 }  // Mayoritas LOS -> FO Distribusi Putus!
                }
            }
        }
    ];

    const out = backbone.analyzeCascadeGraph({ nodes, links: [] });
    const olt = out.nodes[0];
    assert.equal(olt.pon_issues.length, 2);
    assert.equal(olt.pon_issues[0].code, 'PON_AREA_POWER_OUTAGE');
    assert.equal(olt.pon_issues[1].code, 'PON_DISTRIBUTION_FO_CUT');
    assert.equal(olt.ports[0].status, 'pon_power_outage');
    assert.equal(olt.ports[1].status, 'pon_fiber_cut');
});

test('Upstream Metro DOWN + Backup Starlink Mini & IndiHome UP: kabel Metro merah, Server x86 tetap ONLINE', () => {
    const nodes = [
        { id: 1, name: 'Metro iForte', node_type: 'wan_upstream', visual_preset: 'wan_metro', is_root: false, has_ups: true, ports: [{ id: 'SFP_OUT', label: 'SFP+ OUT', kind: 'sfp_plus', role: 'downlink' }], telemetry: { reachable: false, ping_alive: false, livePorts: [] } },
        { id: 2, name: 'Starlink Mini', node_type: 'wan_upstream', visual_preset: 'wan_starlink_mini', is_root: false, has_ups: true, ports: [{ id: 'STARLINK_LAN', label: 'LAN OUT', kind: 'rj45', role: 'downlink' }], telemetry: { reachable: true, ping_alive: true, livePorts: [{ name: 'STARLINK_LAN', up: true }] } },
        { id: 3, name: 'Modem IndiHome', node_type: 'wan_upstream', visual_preset: 'wan_indihome', is_root: false, has_ups: true, ports: [{ id: 'Eth3_INET', label: 'Eth3 (INET)', kind: 'rj45', role: 'downlink' }], telemetry: { reachable: true, ping_alive: true, livePorts: [{ name: 'Eth3_INET', up: true }] } },
        { id: 4, name: 'PC Server x86', node_type: 'server_x86', visual_preset: 'x86_custom', is_root: true, has_ups: true, ports: [{ id: 'SFP3', label: 'SFP3', kind: 'sfp' }, { id: 'ether4', label: 'ether4', kind: 'rj45' }, { id: 'ether6', label: 'ether6', kind: 'rj45' }], telemetry: { reachable: true, ping_alive: true, latency_ms: 1, livePorts: [{ name: 'SFP3', up: false }, { name: 'ether4', up: true }, { name: 'ether6', up: true }] } }
    ];
    const links = [
        { id: 101, from_node_id: 1, from_port: 'SFP_OUT', to_node_id: 4, to_port: 'SFP3', media_type: 'fiber' },
        { id: 102, from_node_id: 2, from_port: 'STARLINK_LAN', to_node_id: 4, to_port: 'ether4', media_type: 'lan' },
        { id: 103, from_node_id: 3, from_port: 'Eth3_INET', to_node_id: 4, to_port: 'ether6', media_type: 'lan' }
    ];
    const out = backbone.analyzeCascadeGraph({ nodes, links });
    const metroLink = out.links.find((l) => l.id === 101);
    const starlinkLink = out.links.find((l) => l.id === 102);
    const indihomeLink = out.links.find((l) => l.id === 103);
    const x86 = out.nodes.find((n) => n.id === 4);

    assert.equal(metroLink.state, 'breakpoint_fo_cut', 'Kabel Metro yang down harus merah putus');
    assert.equal(starlinkLink.state, 'up', 'Kabel Starlink Mini tetap hijau aktif');
    assert.equal(indihomeLink.state, 'up', 'Kabel Modem IndiHome tetap hijau aktif');
    assert.equal(x86.diagnosis.state, 'online', 'Server x86 tetap ONLINE karena failover ke backup');
});

test('API route & auto-seed + custom port PC Server x86 + korelasi NOC AI estafet', async () => {
    // 1. Wajib login admin
    isAdminSession = false;
    const unauth = await apiCall('GET', '/admin/network/backbone/api/state');
    assert.ok([301, 302, 401, 403].includes(unauth.status));
    isAdminSession = true;

    // 2. Stub probe live: Server x86 ONLINE, OLT 1..3 TIMEOUT (simulasi kabel keluar dari Server x86 ke OLT 1 putus!)
    backbone.deps.fetchRouterIfaces = async () => ([
        { name: 'SFP3_INPUT METRO IFORTE', type: 'ether', up: true },
        { name: 'SFP4_OUT OLT KETANGGUNG', type: 'ether', up: false },
        { name: 'ether1', type: 'ether', up: true }
    ]);
    backbone.deps.pingHost = async (host) => ({
        alive: host === '192.168.50.1',
        latency_ms: host === '192.168.50.1' ? 1 : null
    });
    backbone.deps.tcpCheck = async () => ({ alive: false, latency_ms: null });
    backbone.deps.fetchOltStats = async () => ({ online: false, error: 'timeout' });

    const seeded = await apiCall('POST', '/admin/network/backbone/api/auto-seed');
    assert.equal(seeded.status, 200);
    assert.equal(seeded.json.added, 4);

    const nodes = seeded.json.nodes;
    const x86 = nodes.find((n) => n.node_type === 'server_x86');
    const olt1 = nodes.find((n) => n.ref_id === 1 && n.ref_table === 'olts');
    const olt2 = nodes.find((n) => n.ref_id === 2 && n.ref_table === 'olts');
    const olt3 = nodes.find((n) => n.ref_id === 3 && n.ref_table === 'olts');
    assert.ok(x86 && olt1 && olt2 && olt3);
    assert.ok(x86.ports.some((p) => p.id === 'SFP4_OUT OLT KETANGGUNG'), 'Port asli MikroTik x86 harus ter-import otomatis');

    // Set OLT 1 punya UPS lalu tarik kabel estafet sesuai port fisik asli HiOSO HA7304: x86 [SFP4] -> OLT 1 [G1 SFP], OLT 1 [G2 SFP] -> OLT 2 [G1 SFP], OLT 2 [G2 SFP] -> OLT 3 [G1 SFP]
    await apiCall('POST', '/admin/network/backbone/api/nodes', { ...olt1, has_ups: true });
    await apiCall('POST', '/admin/network/backbone/api/links', { from_node_id: x86.id, from_port: 'SFP4_OUT OLT KETANGGUNG', to_node_id: olt1.id, to_port: 'G1', media_type: 'fiber' });
    await apiCall('POST', '/admin/network/backbone/api/links', { from_node_id: olt1.id, from_port: 'G2', to_node_id: olt2.id, to_port: 'G1', media_type: 'fiber' });
    await apiCall('POST', '/admin/network/backbone/api/links', { from_node_id: olt2.id, from_port: 'G2', to_node_id: olt3.id, to_port: 'G1', media_type: 'fiber' });

    // Tolak self-loop link
    const selfLoop = await apiCall('POST', '/admin/network/backbone/api/links', { from_node_id: olt1.id, from_port: 'G1', to_node_id: olt1.id, to_port: 'G2' });
    assert.equal(selfLoop.status, 400);

    const live = (await apiCall('GET', '/admin/network/backbone/api/state?force=1')).json;
    assert.equal(live.summary.root_cause_down, 1);
    assert.equal(live.summary.cascade_shadowed, 2);

    // 3. Verifikasi integrasi ke NOC AI untuk pelanggan yang berada di OLT 3 (paling ujung estafet!)
    const verdictOlt3 = await backbone.findDeviceVerdictForNocAi({ oltId: 3 });
    assert.ok(verdictOlt3);
    assert.equal(verdictOlt3.is_cascade, true);
    assert.equal(verdictOlt3.root_cause_node_name, 'OLT GUNUNG SANGKUR');

    const prevNocDb = noc.deps.db;
    const prevNocBb = noc.deps.backbone;
    try {
        await run(`CREATE TABLE olts_poll_dummy (id INT)`);
        await run(`CREATE TABLE olt_poll_status (olt_id INTEGER PRIMARY KEY, last_success_at TEXT, last_error TEXT)`);
        await run(`CREATE TABLE customers (id INTEGER PRIMARY KEY, name TEXT, onu_sn TEXT, odp_id TEXT)`);
        await run(`CREATE TABLE cable_routes (customer_id INTEGER, odp_id INTEGER)`);
        await run(`CREATE TABLE odps (id INTEGER PRIMARY KEY, code TEXT, name TEXT)`);
        await run(`CREATE TABLE fo_outages (id INTEGER PRIMARY KEY, outage_type TEXT, status TEXT)`);
        await run(`CREATE TABLE fo_outage_impacts (outage_id INTEGER, entity_type TEXT, entity_id INTEGER)`);
        await run(`INSERT INTO olt_onus VALUES (3, 'PON0/1:5', 'SN305', 'Down', '-20', 500, 305)`);
        await run(`INSERT INTO customers VALUES (305, 'Pelanggan Ujung', 'SN305', '')`);

        noc.deps.db = { dbRun: run, dbAll: all, dbGet: get };
        noc.deps.backbone = (params) => backbone.findDeviceVerdictForNocAi(params);
        noc.reset();

        const corr = await noc.correlate({
            customer: { id: 305, name: 'Pelanggan Ujung', onu_sn: 'SN305', odp_id: '' },
            mikrotik: { tersedia: true, online: false, nonaktif: false }
        });
        assert.equal(corr.verdict.code, 'BACKBONE_CASCADE_OUTAGE');
        assert.equal(corr.verdict.mass, true);
        assert.equal(corr.topologi.sumber_putus_hulu, 'OLT GUNUNG SANGKUR');
        assert.match(corr.topologi.jalur_backbone, /OLT GUNUNG SANGKUR -> SERVER CURUGLOR -> SERVER CURUG BUNGLON/);

        const safeAi = JSON.stringify(noc.forAi(corr));
        assert.ok(!safeAi.includes('GUNUNG SANGKUR') && !safeAi.includes('192.168'), 'nama OLT & IP internal tidak boleh bocor ke pelanggan');
    } finally {
        noc.deps.db = prevNocDb;
        noc.deps.backbone = prevNocBb;
        noc.reset();
    }
});

test('tampilan backbone.ejs: render valid, semua ID elemen cocok, dan bebas variabel global bocor', () => {
    const file = path.join(__dirname, '../../views/admin/network/backbone.ejs');
    const src = fs.readFileSync(file, 'utf8').replace(/<%- include\([^)]*sidebar[^)]*\) %>/, '');
    const html = ejs.render(src, { title: 'Topologi Backbone & Estafet OLT', page: 'backbone_topology' }, { filename: file });
    const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
    assert.equal(scripts.length, 1);
    new Function(scripts[0]); // validasi sintaks JS browser

    const usedIds = [...scripts[0].matchAll(/\$\('([A-Za-z0-9_]+)'\)/g)].map((m) => m[1]);
    for (const id of new Set(usedIds)) {
        assert.ok(html.includes(`id="${id}"`), `Elemen #${id} direferensikan di script tetapi belum ada di HTML`);
    }
});
