const test = require('node:test');
const assert = require('node:assert');
const sqlite3 = require('sqlite3');
const fnmsCable = require('../../services/fnmsCableService');
const fnmsCore = require('../../services/fnmsCoreService');
const fnmsSplice = require('../../services/fnmsSpliceService');
const fnmsSplitter = require('../../services/fnmsSplitterService');
const fiberTrace = require('../../services/fiberTraceService');
const fnmsOutage = require('../../services/fnmsOutageService');
const fnmsGisExport = require('../../services/fnmsGisExportService');
const mapLayers = require('../../utils/mapLayers');

function makeDb() {
    const db = new sqlite3.Database(':memory:');
    const run = (s, p = []) => new Promise((ok, no) => db.run(s, p, e => (e ? no(e) : ok())));
    const all = (s, p = []) => new Promise((ok, no) => db.all(s, p, (e, r) => (e ? no(e) : ok(r))));
    return { db, run, all };
}

test('Phase J (Phase 14 Acceptance): End-to-End FNMS POP Metro -> 6C Figure 8 -> Splice -> OLT/ODC/ODP/Splitter -> Pelanggan -> Trace -> Fiber Cut -> KML/KMZ', async () => {
    const { db, run, all } = makeDb();

    // Skema existing MediaTech Billing (termasuk billing tables untuk memastikan kompatibilitas)
    await run('CREATE TABLE packages (id INTEGER PRIMARY KEY, name TEXT, price REAL)');
    await run('CREATE TABLE invoices (id INTEGER PRIMARY KEY, customer_id INT, amount REAL, status TEXT)');
    await run('CREATE TABLE metro_sources (id INTEGER PRIMARY KEY, name TEXT, provider TEXT, capacity TEXT, latitude REAL, longitude REAL)');
    await run('CREATE TABLE routers (id INTEGER PRIMARY KEY, name TEXT, ip_address TEXT, username TEXT, password TEXT, latitude REAL, longitude REAL)');
    await run('CREATE TABLE olts (id INTEGER PRIMARY KEY, name TEXT, ip_address TEXT, username TEXT, password TEXT, brand TEXT, latitude REAL, longitude REAL)');
    await run('CREATE TABLE odps (id INTEGER PRIMARY KEY, name TEXT, code TEXT, status TEXT, capacity INT, used_ports INT, latitude REAL, longitude REAL, type TEXT, parent_odp_id INT, uplink_source TEXT)');
    await run('CREATE TABLE poles (id INTEGER PRIMARY KEY, pole_code TEXT, pole_type TEXT, status TEXT, latitude REAL, longitude REAL)');
    await run('CREATE TABLE customers (id INTEGER PRIMARY KEY, name TEXT, pppoe_username TEXT, status TEXT, package_id INT, odp_id INT, olt_id INT, latitude REAL, longitude REAL)');
    await run('CREATE TABLE cable_routes (id INTEGER PRIMARY KEY, customer_id INT, odp_id INT, status TEXT, port_number INT, cable_length INT)');
    await run('CREATE TABLE odp_connections (id INTEGER PRIMARY KEY, from_odp_id INT, to_odp_id INT, status TEXT, polyline_geojson TEXT)');
    await run('CREATE TABLE network_segments (id INTEGER PRIMARY KEY, name TEXT, start_odp_id INT, end_odp_id INT, segment_type TEXT, cable_length INT, status TEXT)');
    await run('CREATE TABLE olt_onus (id INTEGER PRIMARY KEY, olt_id INT, onu_index TEXT, customer_id INT, status TEXT)');
    await run('CREATE TABLE olt_onu_state (olt_id INT, onu_index TEXT, status TEXT, down_reason TEXT)');
    await run('CREATE TABLE noc_incidents (id INTEGER PRIMARY KEY AUTOINCREMENT, incident_number TEXT, title TEXT, category TEXT, priority TEXT, status TEXT, location TEXT, affected_customers_count INT, is_mass_outage INT, created_by TEXT, chronology TEXT, resolved_at DATETIME, updated_at DATETIME)');
    await run('CREATE TABLE noc_incident_customers (incident_id INT, customer_id INT, PRIMARY KEY (incident_id, customer_id))');

    await run("INSERT INTO packages VALUES (1,'Paket 20Mbps',150000)");
    await run("INSERT INTO customers VALUES (501,'Pelanggan Satu','cust501','active',1,2,1,-7.530,109.230),(502,'Pelanggan Dua','cust502','active',1,2,1,-7.531,109.231)");
    await run("INSERT INTO invoices VALUES (1,501,150000,'unpaid')");
    // 1. Buat POP Metro, OLT, ODC, ODP, Tiang
    await run("INSERT INTO metro_sources VALUES (1,'POP Metro Utama','Telkom Astinet','10G',-7.500,109.200)");
    await run("INSERT INTO olts VALUES (1,'OLT-PUSAT','10.0.0.1','admin','rahasia','Hioso',-7.505,109.205)");
    await run("INSERT INTO odps VALUES (1,'ODC-UTAMA','ODC-01','active',144,0,-7.515,109.215,'ODC',NULL,'OLT:1'),(2,'ODP-CABANG-1','ODP-01','active',8,2,-7.525,109.225,'ODP',NULL,'ODC:1')");
    await run("INSERT INTO poles VALUES (1,'T-001','besi','active',-7.510,109.210)");
    await run("INSERT INTO olt_onus VALUES (1,1,'0/1/1:1',501,'offline')");
    await run("INSERT INTO olt_onu_state VALUES (1,'0/1/1:1','offline','LOS / OPTICAL LOSS')");

    // Inisialisasi semua tabel FNMS secara non-destruktif
    await fnmsOutage.ensureTables(db);

    // 2. Buat kabel Figure 8 6 Core + segmen
    const cMetro = await fnmsCable.createCable(db, {
        cable_code: 'FO-METRO-001',
        name: 'Backbone POP Metro -> JC-01',
        category: 'Backbone',
        cable_type: 'Figure 8',
        fiber_count: 6,
        start_node_type: 'METRO', start_node_id: 1, start_label: 'POP Metro Utama'
    });
    const segMetro = await fnmsCable.addSegment(db, cMetro.id, {
        segment_name: 'POP Metro -> JC-01',
        from_node_type: 'METRO', from_node_id: 1, from_label: 'POP Metro Utama',
        to_node_type: 'POLE', to_node_id: 1, to_label: 'T-001'
    });
    const coresMetro = await fnmsCore.ensureCoresForCable(db, cMetro.id);
    assert.strictEqual(coresMetro.length, 6);

    // 3 & 4. Alokasi Core 1-2 untuk Metro dan Core 3 untuk distribusi
    await fnmsCore.allocateCore(db, coresMetro[0].id, { status: 'In Use', assignment_label: 'Metro Link 1', source_label: 'POP', dest_label: 'OLT' });
    await fnmsCore.allocateCore(db, coresMetro[1].id, { status: 'In Use', assignment_label: 'Metro Link 2', source_label: 'POP', dest_label: 'Backup' });
    await fnmsCore.allocateCore(db, coresMetro[2].id, { status: 'In Use', assignment_label: 'Distribusi ODC-ODP' });

    // 5. Buat kabel lanjutan (Distribusi & Cabang)
    const cDist = await fnmsCable.createCable(db, { cable_code: 'FO-DIST-001', name: 'Distribusi ke ODP-01', category: 'Distribution', fiber_count: 4 });
    const cBranch = await fnmsCable.createCable(db, { cable_code: 'FO-BR-001', name: 'Cabang ke ODP-02', category: 'Distribution', fiber_count: 4 });
    const coresDist = await fnmsCore.ensureCoresForCable(db, cDist.id);
    const coresBranch = await fnmsCore.ensureCoresForCable(db, cBranch.id);

    // 6, 7, 8. Closure + Straight Splice + Branch Splice + Splitter Termination
    const jc = await fnmsSplice.createClosure(db, { code: 'JC-001', name: 'Closure Simpang', latitude: -7.512, longitude: 109.212 });
    await fnmsSplice.createSplice(db, {
        closure_id: jc.id, splice_type: 'STRAIGHT',
        in_cable_id: cMetro.id, in_core_id: coresMetro[2].id,
        out_cable_id: cDist.id, out_core_id: coresDist[0].id
    });
    await fnmsSplice.createSplice(db, {
        closure_id: jc.id, splice_type: 'BRANCH',
        in_cable_id: cMetro.id, in_core_id: coresMetro[3].id,
        out_cable_id: cBranch.id, out_core_id: coresBranch[0].id
    });

    // 9, 10, 11, 12. Splitter ODP & Hubungkan Pelanggan Existing
    const spl1 = await fnmsSplitter.createSplitter(db, {
        code: 'SPL-ODP-01', name: 'Splitter ODP-01', parent_type: 'ODP', parent_id: 2, ratio: '1:8',
        input_cable_id: cDist.id, input_core_id: coresDist[0].id
    });
    await fnmsSplice.createSplice(db, {
        splice_type: 'TERMINATION',
        in_cable_id: cDist.id, in_core_id: coresDist[0].id,
        termination_target_type: 'SPLITTER', termination_target_id: spl1.id, termination_target_label: 'SPL-ODP-01'
    });
    await fnmsSplitter.upsertCustomerLink(db, 501, {
        pop_metro_id: 1, olt_id: 1, pon_port: '0/1/1', odc_id: 1, odp_id: 2,
        splitter_id: spl1.id, splitter_port_number: 1, dropcore_cable_id: cDist.id, onu_sn: 'ZTEG501'
    });

    // 13 & 14. Forward Trace & Backward Trace
    const fwd = await fiberTrace.traceCoreForward(db, coresMetro[2].id);
    assert.strictEqual(fwd.affected_customers.length, 1);
    assert.strictEqual(fwd.affected_customers[0].customer_id, 501);

    const bwd = await fiberTrace.traceCoreBackward(db, coresDist[0].id);
    assert.ok(bwd.nodes.some(n => n.label.includes('FO-METRO-001 #3')));

    // 15 & 16. Simulasi Fiber Cut pada Core 3 -> hanya Pelanggan 501 terdampak (502 tidak)
    const out = await fnmsOutage.createOutage(db, {
        title: 'Fiber Cut FO-METRO-001 Core 3',
        outage_type: 'Fiber Cut',
        severity: 'critical',
        cable_id: cMetro.id,
        segment_id: segMetro.id,
        core_ids: [coresMetro[2].id]
    });
    assert.strictEqual(out.affected_customers_count, 1);
    assert.strictEqual(out.impacts.find(i => i.entity_type === 'CUSTOMER').entity_id, 501);

    // 17 & 18. Export KML/KMZ & Viewport-based Map Collection
    const kmz = await fnmsGisExport.exportLayersToKmzBuffer(db);
    assert.strictEqual(kmz.slice(0, 2).toString('ascii'), 'PK');
    const custFeats = await mapLayers.loadLayer(db, 'customers');
    const vp = mapLayers.toCollection(custFeats, { bbox: mapLayers.parseBbox('109.2,-7.6,109.3,-7.4'), zoom: 14 });
    assert.strictEqual(vp.features.length, 2);

    // 19 & 20. Data billing existing (customers & invoices) tetap utuh
    const inv = await all('SELECT * FROM invoices');
    const cust = await all('SELECT * FROM customers');
    assert.strictEqual(inv.length, 1);
    assert.strictEqual(cust.length, 2);
});
