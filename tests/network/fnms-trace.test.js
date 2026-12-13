const test = require('node:test');
const assert = require('node:assert');
const sqlite3 = require('sqlite3');
const fnmsCable = require('../../services/fnmsCableService');
const fnmsCore = require('../../services/fnmsCoreService');
const fnmsSplice = require('../../services/fnmsSpliceService');
const fnmsSplitter = require('../../services/fnmsSplitterService');
const fiberTrace = require('../../services/fiberTraceService');

function makeDb() {
    const db = new sqlite3.Database(':memory:');
    const run = (s, p = []) => new Promise((ok, no) => db.run(s, p, e => (e ? no(e) : ok())));
    return { db, run };
}

test('Phase G: forward trace, backward trace, customer trace, GeoJSON & unconnected detection', async () => {
    const { db, run } = makeDb();
    await run('CREATE TABLE metro_sources (id INTEGER PRIMARY KEY, name TEXT, provider TEXT, latitude REAL, longitude REAL)');
    await run('CREATE TABLE olts (id INTEGER PRIMARY KEY, name TEXT, ip_address TEXT, brand TEXT, latitude REAL, longitude REAL)');
    await run('CREATE TABLE odps (id INTEGER PRIMARY KEY, name TEXT, code TEXT, status TEXT, capacity INT, used_ports INT, latitude REAL, longitude REAL, type TEXT)');
    await run('CREATE TABLE customers (id INTEGER PRIMARY KEY, name TEXT, pppoe_username TEXT, status TEXT, odp_id INT, olt_id INT, latitude REAL, longitude REAL)');

    await run("INSERT INTO metro_sources VALUES (1,'POP Metro','Telkom',-7.500,109.200)");
    await run("INSERT INTO olts VALUES (1,'OLT-01','10.0.0.1','Hioso',-7.505,109.205)");
    await run("INSERT INTO odps VALUES (1,'ODC-01','ODC1','active',144,0,-7.510,109.210,'ODC'),(2,'ODP-01','ODP1','active',8,0,-7.515,109.215,'ODP')");
    await run("INSERT INTO customers VALUES (101,'Budi','budi01','active',2,1,-7.516,109.216)");

    await fnmsSplitter.ensureTables(db);

    const c1 = await fnmsCable.createCable(db, {
        cable_code: 'FO-001', name: 'Feeder Utama', category: 'Feeder', fiber_count: 6,
        start_node_type: 'OLT', start_node_id: 1, start_label: 'OLT-01'
    });
    await fnmsCable.addSegment(db, c1.id, {
        segment_name: 'OLT -> JC', from_node_type: 'OLT', from_node_id: 1, from_label: 'OLT-01',
        to_node_type: 'ODC', to_node_id: 1, to_label: 'ODC-01'
    });
    const c2 = await fnmsCable.createCable(db, { cable_code: 'FO-002', name: 'Distribusi ODP', category: 'Distribution', fiber_count: 4 });
    const cores1 = await fnmsCore.ensureCoresForCable(db, c1.id);
    const cores2 = await fnmsCore.ensureCoresForCable(db, c2.id);

    const jc = await fnmsSplice.createClosure(db, { code: 'JC-01', name: 'Closure 1', latitude: -7.508, longitude: 109.208 });
    const spl = await fnmsSplitter.createSplitter(db, {
        code: 'SPL-01', name: 'Splitter ODP-01', parent_type: 'ODP', parent_id: 2, ratio: '1:8',
        input_cable_id: c2.id, input_core_id: cores2[0].id
    });

    // Straight splice FO-001 Core 1 -> FO-002 Core 1
    await fnmsSplice.createSplice(db, {
        closure_id: jc.id, splice_type: 'STRAIGHT',
        in_cable_id: c1.id, in_core_id: cores1[0].id,
        out_cable_id: c2.id, out_core_id: cores2[0].id
    });
    // Termination FO-002 Core 1 -> SPL-01
    await fnmsSplice.createSplice(db, {
        splice_type: 'TERMINATION',
        in_cable_id: c2.id, in_core_id: cores2[0].id,
        termination_target_type: 'SPLITTER', termination_target_id: spl.id, termination_target_label: 'SPL-01'
    });

    await fnmsSplitter.upsertCustomerLink(db, 101, {
        pop_metro_id: 1, olt_id: 1, pon_port: '0/1/1', odc_id: 1, odp_id: 2,
        splitter_id: spl.id, splitter_port_number: 1, dropcore_cable_id: c2.id, onu_sn: 'ZTEG01'
    });

    // 1. Forward trace dari FO-001 Core 1 harus menemukan Budi
    const fwd = await fiberTrace.traceCoreForward(db, cores1[0].id);
    assert.strictEqual(fwd.affected_customers.length, 1);
    assert.strictEqual(fwd.affected_customers[0].customer_id, 101);
    assert.strictEqual(fwd.unconnected_endpoints.length, 0);
    assert.ok(fwd.geojson.features.length >= 2);

    // 2. Backward trace dari FO-002 Core 1 harus menemukan origin OLT-01
    const bwd = await fiberTrace.traceCoreBackward(db, cores2[0].id);
    assert.ok(bwd.root && bwd.root.label.includes('OLT-01'));
    assert.ok(bwd.nodes.some(n => n.label.includes('FO-001 #1')));

    // 3. Customer trace untuk Budi mengembalikan rantai lengkap + GeoJSON
    const ct = await fiberTrace.traceCustomer(db, 101);
    assert.ok(ct.nodes.some(n => n.type === 'METRO'));
    assert.ok(ct.nodes.some(n => n.type === 'OLT'));
    assert.ok(ct.nodes.some(n => n.type === 'SPLITTER'));
    assert.ok(ct.nodes.some(n => n.type === 'CUSTOMER'));
    assert.ok(ct.geojson.features.some(f => f.geometry.type === 'LineString'));

    // 4. Unconnected endpoint detection pada core yang belum disambung (FO-001 Core 6)
    const unc = await fiberTrace.traceCoreForward(db, cores1[5].id);
    assert.strictEqual(unc.unconnected_endpoints.length, 1);
    assert.strictEqual(unc.unconnected_endpoints[0].core_number, 6);
});
