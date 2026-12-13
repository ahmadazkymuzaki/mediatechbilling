const test = require('node:test');
const assert = require('node:assert');
const sqlite3 = require('sqlite3');
const L = require('../../utils/mapLayers');

function makeDb() {
    const db = new sqlite3.Database(':memory:');
    const run = (s, p = []) => new Promise((ok, no) => db.run(s, p, e => (e ? no(e) : ok())));
    return { db, run };
}

async function seed() {
    const { db, run } = makeDb();
    await run('CREATE TABLE customers (id INTEGER PRIMARY KEY, name TEXT, phone TEXT, status TEXT, odp_id INTEGER, latitude REAL, longitude REAL, pppoe_username TEXT, address TEXT, package_id INTEGER)');
    await run('CREATE TABLE packages (id INTEGER PRIMARY KEY, name TEXT)');
    await run('CREATE TABLE odps (id INTEGER PRIMARY KEY, name TEXT, code TEXT, address TEXT, status TEXT, capacity INT, used_ports INT, latitude REAL, longitude REAL, type TEXT)');
    await run('CREATE TABLE poles (id INTEGER PRIMARY KEY, pole_code TEXT, pole_type TEXT, status TEXT, latitude REAL, longitude REAL)');
    await run('CREATE TABLE cable_routes (id INTEGER PRIMARY KEY, customer_id INT, odp_id INT, status TEXT, port_number INT, cable_length INT)');
    await run('CREATE TABLE network_segments (id INTEGER PRIMARY KEY, name TEXT, start_odp_id INT, end_odp_id INT, segment_type TEXT, cable_length INT, status TEXT)');
    await run('CREATE TABLE odp_connections (id INTEGER PRIMARY KEY, from_odp_id INT, to_odp_id INT, connection_type TEXT, cable_length INT, status TEXT, polyline_geojson TEXT)');
    await run("INSERT INTO customers VALUES (1,'A','0812','active',1,-7.5,109.2,'a1','Jl X',NULL),(2,'B','0813','active',1,-6.2088,106.8456,NULL,NULL,NULL),(3,'C','0814','active',1,NULL,NULL,NULL,NULL,NULL),(4,'D','0815','active',1,0,0,NULL,NULL,NULL)");
    await run("INSERT INTO odps VALUES (1,'ODP1','O1','Jl Y','active',8,2,-7.51,109.21,'ODP'),(2,'ODC1','C1',NULL,'active',0,0,-7.52,109.22,'ODC')");
    await run("INSERT INTO poles VALUES (1,'T-1','besi','active',-7.5,109.2)");
    await run("INSERT INTO cable_routes VALUES (1,1,1,'connected',1,50)");
    await run("INSERT INTO odp_connections VALUES (1,1,2,'fiber',100,'active','{\"type\":\"LineString\",\"coordinates\":[[109.21,-7.51],[109.215,-7.515],[109.22,-7.52]]}')");
    return db;
}

test('parseBbox menolak input tidak valid', () => {
    assert.deepStrictEqual(L.parseBbox('109,-8,110,-7'), { w: 109, s: -8, e: 110, n: -7 });
    assert.strictEqual(L.parseBbox('a,b,c,d'), null);
    assert.strictEqual(L.parseBbox('110,-8,109,-7'), null);
    assert.strictEqual(L.parseBbox(undefined), null);
});

test('layer pelanggan: koordinat kosong/0,0 dibuang, titik default ditandai, tanpa data pribadi', async () => {
    const db = await seed();
    const feats = await L.loadLayer(db, 'customers');
    const fc = L.toCollection(feats);
    assert.strictEqual(fc.features.length, 2);
    assert.strictEqual(fc.features.find(f => f.properties.id === 2).properties.suspect, 1);
    for (const f of fc.features) assert.ok(!('phone' in f.properties));
    assert.deepStrictEqual(fc.features[0].geometry.coordinates, [109.2, -7.5]); // [lng,lat]
});

test('filter bbox menyaring titik di luar viewport', async () => {
    const db = await seed();
    const feats = await L.loadLayer(db, 'customers');
    const fc = L.toCollection(feats, { bbox: L.parseBbox('109,-8,110,-7') });
    assert.deepStrictEqual(fc.features.map(f => f.properties.id), [1]);
});

test('ODP dan ODC dipisah berdasarkan type', async () => {
    const db = await seed();
    assert.strictEqual((await L.loadLayer(db, 'odp')).length, 1);
    assert.strictEqual((await L.loadLayer(db, 'odc')).length, 1);
});

test('kabel akses memakai garis lurus ODP->pelanggan; backbone memakai polyline_geojson', async () => {
    const db = await seed();
    const cab = await L.loadLayer(db, 'cables');
    assert.deepStrictEqual(cab[0].geometry.coordinates, [[109.21, -7.51], [109.2, -7.5]]);
    const bb = await L.loadLayer(db, 'backbone');
    assert.strictEqual(bb.length, 1);
    assert.strictEqual(bb[0].geometry.coordinates.length, 3);
});

test('simplifikasi garis mengurangi titik pada zoom rendah, detail penuh pada zoom tinggi', () => {
    const pts = [];
    for (let i = 0; i <= 100; i++) pts.push([-7 + i * 0.0001, 109 + i * 0.0001 + (i % 2) * 1e-7]);
    assert.ok(L.simplifyLine(pts, L.toleranceForZoom(10)).length < 10);
    assert.strictEqual(L.toleranceForZoom(18), 0);
});

test('batas jumlah fitur menandai truncated', () => {
    const feats = Array.from({ length: L.MAX_FEATURES + 5 }, (_, i) => ({ _pt: [0.1, 0.1], properties: { id: i }, geometry: { type: 'Point', coordinates: [0.1, 0.1] } }));
    const fc = L.toCollection(feats);
    assert.strictEqual(fc.features.length, L.MAX_FEATURES);
    assert.strictEqual(fc.truncated, true);
});

test('computeBounds mengutamakan titik non-default; pencarian hanya hasil berkoordinat valid', async () => {
    const db = await seed();
    const by = { customers: await L.loadLayer(db, 'customers'), odp: await L.loadLayer(db, 'odp'), odc: [], poles: [] };
    const b = L.computeBounds(by);
    assert.ok(b[0][0] > -8 && b[1][0] < -7); // tidak tertarik ke titik default Jakarta
    assert.deepStrictEqual(await L.searchMap(db, 'a'), []); // < 2 huruf
    const rc = await L.searchMap(db, 'a1');
    assert.ok(rc.some(x => x.type === 'customer' && x.id === 1));
    const r2 = await L.searchMap(db, 'odp');
    assert.ok(r2.some(x => x.type === 'odp'));
    const r3 = await L.searchMap(db, '%%');
    assert.deepStrictEqual(r3, []); // wildcard di-escape
});

test('OLT/AP: tanpa kolom koordinat layer kosong, bisa ditempatkan, password tidak pernah ikut', async () => {
    const { db, run } = makeDb();
    await run('CREATE TABLE olts (id INTEGER PRIMARY KEY, name TEXT, ip_address TEXT, username TEXT, password TEXT, brand TEXT)');
    await run('CREATE TABLE access_points (id INTEGER PRIMARY KEY, name TEXT, ip_address TEXT, username TEXT, password TEXT, brand TEXT)');
    await run("INSERT INTO olts VALUES (1,'OLT A','10.0.0.1','admin','rahasia','Hioso')");
    await run("INSERT INTO access_points VALUES (1,'AP A','10.0.1.1','u','rahasia2','Ubnt')");

    assert.deepStrictEqual(await L.loadLayer(db, 'olt'), []);
    assert.deepStrictEqual((await L.listUnplaced(db)).map(x => x.type + ':' + x.id).sort(), ['ap:1', 'olt:1']);

    assert.strictEqual(await L.setDeviceLocation(db, 'olt', 1, -7.5, 109.2), true); // kolom dibuat otomatis
    assert.strictEqual(await L.setDeviceLocation(db, 'olt', 99, -7.5, 109.2), false);
    const feats = await L.loadLayer(db, 'olt');
    assert.strictEqual(feats.length, 1);
    assert.ok(!JSON.stringify(feats).includes('rahasia'));
    assert.deepStrictEqual((await L.listUnplaced(db)).map(x => x.type), ['ap']);
});

test('setDeviceLocation menolak tipe tak dikenal, koordinat tidak valid, dan titik default', async () => {
    const { db } = makeDb();
    await assert.rejects(() => L.setDeviceLocation(db, 'customers', 1, -7.5, 109.2), /Tipe/);
    await assert.rejects(() => L.setDeviceLocation(db, 'olt', 1, 999, 109.2), /tidak valid/);
    await assert.rejects(() => L.setDeviceLocation(db, 'olt', 1, -6.2088, 106.8456), /tidak valid/);
    await assert.rejects(() => L.setDeviceLocation(db, 'olt', 1, 'abc', 109.2), /tidak valid/);
});

test('auto-derive hierarki penuh: OLT->ODC, ODC->ODP, Parent ODP->Sub-ODP, dan ODP->Pelanggan tanpa duplikasi', async () => {
    const { db, run } = makeDb();
    await run('CREATE TABLE olts (id INTEGER PRIMARY KEY, name TEXT, ip_address TEXT, brand TEXT, latitude REAL, longitude REAL)');
    await run('CREATE TABLE odps (id INTEGER PRIMARY KEY, name TEXT, code TEXT, status TEXT, capacity INT, used_ports INT, latitude REAL, longitude REAL, type TEXT, parent_odp_id INT, uplink_source TEXT)');
    await run('CREATE TABLE customers (id INTEGER PRIMARY KEY, name TEXT, status TEXT, odp_id INT, latitude REAL, longitude REAL)');
    await run('CREATE TABLE cable_routes (id INTEGER PRIMARY KEY, customer_id INT, odp_id INT, status TEXT, port_number INT, cable_length INT)');
    await run('CREATE TABLE network_segments (id INTEGER PRIMARY KEY, name TEXT, start_odp_id INT, end_odp_id INT, segment_type TEXT, cable_length INT, status TEXT)');
    await run('CREATE TABLE odp_connections (id INTEGER PRIMARY KEY, from_odp_id INT, to_odp_id INT, connection_type TEXT, cable_length INT, status TEXT)');

    await run("INSERT INTO olts VALUES (1,'PUSAT','10.0.0.1','Hioso',-7.50,109.20)");
    await run("INSERT INTO odps VALUES (10,'ODC-UTAMA','ODC-01','active',144,12,-7.51,109.21,'ODC',NULL,'OLT:1')");
    await run("INSERT INTO odps VALUES (20,'ODP-INDUK','ODP-01','active',16,4,-7.52,109.22,'ODP',NULL,'ODC:10')");
    await run("INSERT INTO odps VALUES (21,'SUB-ODP-1','ODP-01A','active',8,2,-7.53,109.23,'ODP',20,'')");
    await run("INSERT INTO customers VALUES (101,'Pelanggan A','active',21,-7.535,109.235),(102,'Pelanggan Default','active',21,-6.2088,106.8456)");

    const bb = await L.loadLayer(db, 'backbone');
    const tiers = bb.map(f => f.properties.tier).sort();
    assert.deepStrictEqual(tiers, ['distribution', 'feeder', 'subodp']);

    const cab = await L.loadLayer(db, 'cables');
    assert.strictEqual(cab.length, 1);
    assert.strictEqual(cab[0].properties.id, 'cust:101');
    assert.strictEqual(cab[0].properties.from, 'SUB-ODP-1');
    assert.strictEqual(cab[0].properties.to, 'Pelanggan A');
});

test('odp_connections dengan sumber langsung OLT tergambar sebagai feeder tanpa duplikasi', async () => {
    const { db, run } = makeDb();
    await run('CREATE TABLE olts (id INTEGER PRIMARY KEY, name TEXT, ip_address TEXT, brand TEXT, latitude REAL, longitude REAL)');
    await run('CREATE TABLE odps (id INTEGER PRIMARY KEY, name TEXT, code TEXT, status TEXT, capacity INT, used_ports INT, latitude REAL, longitude REAL, type TEXT, parent_odp_id INT, uplink_source TEXT)');
    await run('CREATE TABLE network_segments (id INTEGER PRIMARY KEY, name TEXT, start_odp_id INT, end_odp_id INT, segment_type TEXT, cable_length INT, status TEXT)');
    await run('CREATE TABLE odp_connections (id INTEGER PRIMARY KEY, from_type TEXT, from_odp_id INT, from_olt_id INT, to_type TEXT, to_odp_id INT, to_olt_id INT, connection_type TEXT, cable_length INT, status TEXT)');

    await run("INSERT INTO olts VALUES (1,'X86','10.0.0.1','MikroTik',-7.50,109.20),(2,'OLT-2','10.0.0.2','Hioso',-7.51,109.21),(3,'OLT-3','10.0.0.3','Hioso',-7.52,109.22)");
    await run("INSERT INTO odps VALUES (10,'ODP-KTG-1','KTG-1','active',8,2,-7.53,109.23,'ODP',NULL,'OLT:1')");
    await run("INSERT INTO odp_connections VALUES (1,'OLT',NULL,1,'ODP',10,NULL,'fiber',250,'active'),(2,'OLT',NULL,2,'OLT',NULL,3,'fiber',500,'active')");

    const bb = await L.loadLayer(db, 'backbone');
    assert.strictEqual(bb.length, 2);
    assert.ok(bb.every(f => f.properties.tier === 'feeder'));
    assert.ok(bb.some(f => f.properties.from === 'OLT X86' && f.properties.to === 'ODP-KTG-1'));
    assert.ok(bb.some(f => f.properties.from === 'OLT OLT-2' && f.properties.to === 'OLT OLT-3' && f.properties.type === 'Trunk OLT → OLT'));
});

test('rantai penuh Metro -> MikroTik -> OLT tergambar di layer backbone', async () => {
    const { db, run } = makeDb();
    await run('CREATE TABLE metro_sources (id INTEGER PRIMARY KEY, name TEXT, latitude REAL, longitude REAL)');
    await run('CREATE TABLE routers (id INTEGER PRIMARY KEY, name TEXT, latitude REAL, longitude REAL)');
    await run('CREATE TABLE olts (id INTEGER PRIMARY KEY, name TEXT, ip_address TEXT, brand TEXT, latitude REAL, longitude REAL)');
    await run('CREATE TABLE odps (id INTEGER PRIMARY KEY, name TEXT, code TEXT, status TEXT, capacity INT, used_ports INT, latitude REAL, longitude REAL, type TEXT, parent_odp_id INT, uplink_source TEXT)');
    await run('CREATE TABLE network_segments (id INTEGER PRIMARY KEY, name TEXT, start_odp_id INT, end_odp_id INT, segment_type TEXT, cable_length INT, status TEXT)');
    await run('CREATE TABLE odp_connections (id INTEGER PRIMARY KEY, from_type TEXT, from_odp_id INT, from_olt_id INT, from_router_id INT, from_metro_id INT, to_type TEXT, to_odp_id INT, to_olt_id INT, to_router_id INT, to_metro_id INT, connection_type TEXT, cable_length INT, status TEXT)');

    await run("INSERT INTO metro_sources VALUES (1,'Astinet',-7.49,109.19)");
    await run("INSERT INTO routers VALUES (1,'CCR-X86',-7.50,109.20)");
    await run("INSERT INTO olts VALUES (1,'OLT-PUSAT','10.0.0.1','Hioso',-7.51,109.21)");
    await run("INSERT INTO odp_connections VALUES (1,'METRO',NULL,NULL,NULL,1,'ROUTER',NULL,NULL,1,NULL,'fiber',100,'active'),(2,'ROUTER',NULL,NULL,1,NULL,'OLT',NULL,1,NULL,NULL,'fiber',50,'active')");

    const bb = await L.loadLayer(db, 'backbone');
    assert.strictEqual(bb.length, 2);
    assert.ok(bb.some(f => f.properties.from === 'Metro Astinet' && f.properties.to === 'MikroTik CCR-X86'));
    assert.ok(bb.some(f => f.properties.from === 'MikroTik CCR-X86' && f.properties.to === 'OLT OLT-PUSAT'));
});

test('layer router dan metro tampil di peta tanpa membocorkan kredensial', async () => {
    const { db, run } = makeDb();
    await run('CREATE TABLE routers (id INTEGER PRIMARY KEY, name TEXT, ip_address TEXT, username TEXT, password TEXT, latitude REAL, longitude REAL)');
    await run('CREATE TABLE metro_sources (id INTEGER PRIMARY KEY, name TEXT, provider TEXT, capacity TEXT, latitude REAL, longitude REAL)');
    await run("INSERT INTO routers VALUES (1,'MEDIATECH','223.25.110.134','admin','supersecret',-7.54,109.22)");
    await run("INSERT INTO metro_sources VALUES (1,'Astinet','Telkom','10G',-7.53,109.21)");

    const rFeats = await L.loadLayer(db, 'router');
    assert.strictEqual(rFeats.length, 1);
    assert.strictEqual(rFeats[0].properties.name, 'MEDIATECH');
    assert.strictEqual(rFeats[0].properties.ip, '223.25.110.134');
    assert.ok(!JSON.stringify(rFeats).includes('supersecret'));
    assert.ok(!JSON.stringify(rFeats).includes('admin'));

    const mFeats = await L.loadLayer(db, 'metro');
    assert.strictEqual(mFeats.length, 1);
    assert.strictEqual(mFeats[0].properties.name, 'Astinet');
    assert.strictEqual(mFeats[0].properties.provider, 'Telkom');
    assert.strictEqual(mFeats[0].properties.capacity, '10G');

    const b = L.computeBounds({ router: rFeats, metro: mFeats });
    assert.ok(b && b[0][0] <= -7.54 && b[1][0] >= -7.53);
});

test('Phase B GIS layers: closures, splitters (eksplisit + derived ODP), outages (eksplisit + broken links) & searchMap', async () => {
    const { db, run } = makeDb();
    await run('CREATE TABLE customers (id INTEGER PRIMARY KEY, name TEXT, phone TEXT, status TEXT, odp_id INTEGER, latitude REAL, longitude REAL, pppoe_username TEXT, address TEXT, package_id INTEGER)');
    await run('CREATE TABLE packages (id INTEGER PRIMARY KEY, name TEXT)');
    await run('CREATE TABLE odps (id INTEGER PRIMARY KEY, name TEXT, code TEXT, address TEXT, status TEXT, capacity INT, used_ports INT, latitude REAL, longitude REAL, type TEXT, splitter_ratio TEXT, splitter_type TEXT)');
    await run('CREATE TABLE poles (id INTEGER PRIMARY KEY, pole_code TEXT, pole_type TEXT, status TEXT, latitude REAL, longitude REAL)');
    await run('CREATE TABLE cable_routes (id INTEGER PRIMARY KEY, customer_id INT, odp_id INT, status TEXT, port_number INT, cable_length INT)');
    await run('CREATE TABLE odp_connections (id INTEGER PRIMARY KEY, from_odp_id INT, to_odp_id INT, connection_type TEXT, cable_length INT, status TEXT, polyline_geojson TEXT)');
    await run('CREATE TABLE fo_closures (id INTEGER PRIMARY KEY, code TEXT, name TEXT, closure_type TEXT, capacity_trays INT, status TEXT, address TEXT, latitude REAL, longitude REAL)');
    await run('CREATE TABLE fo_splitters (id INTEGER PRIMARY KEY, code TEXT, name TEXT, parent_type TEXT, parent_id INT, ratio TEXT, total_ports INT, used_ports INT, status TEXT, latitude REAL, longitude REAL)');
    await run('CREATE TABLE fo_outages (id INTEGER PRIMARY KEY, title TEXT, outage_type TEXT, severity TEXT, status TEXT, latitude REAL, longitude REAL, affected_customers_count INT, reported_at TEXT)');

    await run("INSERT INTO customers VALUES (1,'Cust Rusak','0812','active',1,-7.51,109.21,'u1','Jl A',NULL)");
    await run("INSERT INTO odps VALUES (1,'ODP-01','O1','Jl A','active',8,3,-7.50,109.20,'ODP','1:8','PLC'),(2,'ODP-02','O2','Jl B','active',16,4,-7.52,109.22,'ODP','1:16','PLC')");
    await run("INSERT INTO poles VALUES (1,'TIANG-RUSAK','besi','damaged',-7.53,109.23)");
    await run("INSERT INTO cable_routes VALUES (1,1,1,'damaged',1,45)");
    await run("INSERT INTO odp_connections VALUES (1,1,2,'fiber',200,'damaged',NULL)");
    await run("INSERT INTO fo_closures VALUES (1,'JC-01','Closure Simpang','Inline',4,'active','Simpang 3',-7.505,109.205)");
    await run("INSERT INTO fo_splitters VALUES (1,'SPL-1','Splitter ODP-01','ODP',1,'1:8',8,3,'active',-7.50,109.20)");
    await run("INSERT INTO fo_outages VALUES (1,'Backbone Putus','Fiber Cut','critical','open',-7.515,109.215,12,'2026-12-13')");

    const closures = await L.loadLayer(db, 'closures');
    assert.strictEqual(closures.length, 1);
    assert.strictEqual(closures[0].properties.code, 'JC-01');

    const splitters = await L.loadLayer(db, 'splitters');
    // ODP 1 pakai fo_splitters eksplisit, ODP 2 auto-derived dari odps.splitter_ratio (tanpa duplikasi ODP 1)
    assert.strictEqual(splitters.length, 2);
    assert.ok(splitters.some(s => s.properties.derived === 0 && s.properties.parent_id === 1));
    assert.ok(splitters.some(s => s.properties.derived === 1 && s.properties.parent_id === 2 && s.properties.total_ports === 16));

    const outages = await L.loadLayer(db, 'outages');
    // 1 fo_outages + 1 cable_routes damaged + 1 odp_connections damaged + 1 poles damaged = 4
    assert.strictEqual(outages.length, 4);

    const sr = await L.searchMap(db, 'JC-01');
    assert.ok(sr.some(x => x.type === 'closure' && x.id === 1));
});
