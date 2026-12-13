const test = require('node:test');
const assert = require('node:assert');
const sqlite3 = require('sqlite3');
const fnmsCable = require('../../services/fnmsCableService');
const mapLayers = require('../../utils/mapLayers');

function makeDb() {
    const db = new sqlite3.Database(':memory:');
    const run = (s, p = []) => new Promise((ok, no) => db.run(s, p, e => (e ? no(e) : ok())));
    return { db, run };
}

test('Phase C: buat kabel Figure 8 6 Core, multi-segmen berurutan, hitung panjang & tampil di GIS mapLayers', async () => {
    const { db, run } = makeDb();
    await run('CREATE TABLE metro_sources (id INTEGER PRIMARY KEY, name TEXT, latitude REAL, longitude REAL)');
    await run('CREATE TABLE poles (id INTEGER PRIMARY KEY, pole_code TEXT, pole_type TEXT, status TEXT, latitude REAL, longitude REAL)');
    await run('CREATE TABLE olts (id INTEGER PRIMARY KEY, name TEXT, ip_address TEXT, brand TEXT, latitude REAL, longitude REAL)');
    await run('CREATE TABLE odps (id INTEGER PRIMARY KEY, name TEXT, code TEXT, status TEXT, capacity INT, used_ports INT, latitude REAL, longitude REAL, type TEXT, parent_odp_id INT, uplink_source TEXT)');
    await run('CREATE TABLE network_segments (id INTEGER PRIMARY KEY, name TEXT, start_odp_id INT, end_odp_id INT, segment_type TEXT, cable_length INT, status TEXT)');
    await run('CREATE TABLE odp_connections (id INTEGER PRIMARY KEY, from_odp_id INT, to_odp_id INT, connection_type TEXT, cable_length INT, status TEXT)');

    await run("INSERT INTO metro_sources VALUES (1,'POP Metro',-7.500,109.200)");
    await run("INSERT INTO poles VALUES (1,'Tiang 001','besi','active',-7.502,109.202),(2,'Tiang 002','besi','active',-7.504,109.204)");
    await run("INSERT INTO olts VALUES (1,'OLT 001','10.0.0.1','Hioso',-7.506,109.206)");

    await fnmsCable.ensureTables(db);
    // Pastikan idempotent jika dipanggil ulang
    await fnmsCable.ensureTables(db);

    const cable = await fnmsCable.createCable(db, {
        cable_code: 'FO-METRO-001',
        name: 'Backbone POP Metro - OLT 001',
        category: 'Backbone',
        cable_type: 'Figure 8',
        fiber_count: 6,
        manufacturer: 'Furukawa',
        installation_method: 'Aerial',
        start_node_type: 'METRO',
        start_node_id: 1,
        start_label: 'POP Metro',
        end_node_type: 'OLT',
        end_node_id: 1,
        end_label: 'OLT 001'
    });
    assert.strictEqual(cable.cable_code, 'FO-METRO-001');
    assert.strictEqual(cable.fiber_count, 6);

    const seg1 = await fnmsCable.addSegment(db, cable.id, {
        segment_order: 1,
        segment_name: 'POP Metro → Tiang 001',
        from_node_type: 'METRO', from_node_id: 1, from_label: 'POP Metro',
        to_node_type: 'POLE', to_node_id: 1, to_label: 'Tiang 001',
        pole_ids: [1]
    });
    const seg2 = await fnmsCable.addSegment(db, cable.id, {
        segment_order: 2,
        segment_name: 'Tiang 001 → Tiang 002',
        from_node_type: 'POLE', from_node_id: 1, from_label: 'Tiang 001',
        to_node_type: 'POLE', to_node_id: 2, to_label: 'Tiang 002',
        pole_ids: [1, 2]
    });
    const seg3 = await fnmsCable.addSegment(db, cable.id, {
        segment_order: 3,
        segment_name: 'Tiang 002 → OLT 001',
        from_node_type: 'POLE', from_node_id: 2, from_label: 'Tiang 002',
        to_node_type: 'OLT', to_node_id: 1, to_label: 'OLT 001',
        pole_ids: [2]
    });

    assert.ok(seg1.length_m > 100 && seg2.length_m > 100 && seg3.length_m > 100);

    const full = await fnmsCable.getCableWithSegments(db, cable.id);
    assert.strictEqual(full.segments.length, 3);
    assert.ok(full.total_length_m > 400);

    // Segmen muncul di layer backbone GIS
    const bb = await mapLayers.loadLayer(db, 'backbone');
    assert.strictEqual(bb.length, 3);
    assert.ok(bb.every(f => f.properties.cable_code === 'FO-METRO-001' && f.properties.tier === 'feeder'));

    // Tandai segmen 2 rusak -> muncul di layer outages GIS
    await fnmsCable.updateSegment(db, seg2.id, { status: 'damaged' });
    const outages = await mapLayers.loadLayer(db, 'outages');
    assert.strictEqual(outages.length, 1);
    assert.ok(outages[0].properties.title.includes('FO-METRO-001'));

    // Hapus segmen 3 -> panjang total kabel berkurang otomatis
    await fnmsCable.deleteSegment(db, seg3.id);
    const afterDel = await fnmsCable.getCableWithSegments(db, cable.id);
    assert.strictEqual(afterDel.segments.length, 2);
    assert.ok(afterDel.total_length_m < full.total_length_m);
});

test('Phase C: impor non-destruktif dari odp_connections existing tanpa duplikasi', async () => {
    const { db, run } = makeDb();
    await run('CREATE TABLE odps (id INTEGER PRIMARY KEY, name TEXT, latitude REAL, longitude REAL)');
    await run('CREATE TABLE odp_connections (id INTEGER PRIMARY KEY, from_odp_id INT, to_odp_id INT, cable_length INT, status TEXT, polyline_geojson TEXT, notes TEXT)');
    await run("INSERT INTO odps VALUES (1,'ODP-A',-7.50,109.20),(2,'ODP-B',-7.51,109.21)");
    await run("INSERT INTO odp_connections VALUES (10,1,2,350,'active',NULL,'Existing link')");

    await fnmsCable.ensureTables(db);
    const r1 = await fnmsCable.importLegacyConnections(db);
    assert.strictEqual(r1.imported, 1);
    const r2 = await fnmsCable.importLegacyConnections(db);
    assert.strictEqual(r2.imported, 0); // idempotent, tidak duplikat

    const list = await fnmsCable.listCables(db);
    assert.strictEqual(list.length, 1);
    assert.strictEqual(list[0].legacy_connection_id, 10);
});
