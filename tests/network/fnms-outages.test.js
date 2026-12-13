const test = require('node:test');
const assert = require('node:assert');
const sqlite3 = require('sqlite3');
const fnmsCable = require('../../services/fnmsCableService');
const fnmsCore = require('../../services/fnmsCoreService');
const fnmsSplice = require('../../services/fnmsSpliceService');
const fnmsSplitter = require('../../services/fnmsSplitterService');
const fnmsOutage = require('../../services/fnmsOutageService');
const mapLayers = require('../../utils/mapLayers');

function makeDb() {
    const db = new sqlite3.Database(':memory:');
    const run = (s, p = []) => new Promise((ok, no) => db.run(s, p, e => (e ? no(e) : ok())));
    return { db, run };
}

test('Phase H: simulasi Fiber Cut 1 core hanya berdampak pada pelanggan downstream core tersebut, korelasi OLT/ONU, NOC & resolve', async () => {
    const { db, run } = makeDb();
    await run('CREATE TABLE odps (id INTEGER PRIMARY KEY, name TEXT, code TEXT, status TEXT, capacity INT, used_ports INT, latitude REAL, longitude REAL, type TEXT)');
    await run('CREATE TABLE customers (id INTEGER PRIMARY KEY, name TEXT, pppoe_username TEXT, status TEXT, odp_id INT, latitude REAL, longitude REAL)');
    await run('CREATE TABLE poles (id INTEGER PRIMARY KEY, pole_code TEXT, status TEXT, latitude REAL, longitude REAL)');
    await run('CREATE TABLE cable_routes (id INTEGER PRIMARY KEY, customer_id INT, odp_id INT, status TEXT)');
    await run('CREATE TABLE odp_connections (id INTEGER PRIMARY KEY, from_odp_id INT, to_odp_id INT, status TEXT, polyline_geojson TEXT)');
    await run('CREATE TABLE olt_onus (id INTEGER PRIMARY KEY, olt_id INT, onu_index TEXT, customer_id INT, status TEXT)');
    await run('CREATE TABLE olt_onu_state (olt_id INT, onu_index TEXT, status TEXT, down_reason TEXT)');
    await run('CREATE TABLE noc_incidents (id INTEGER PRIMARY KEY AUTOINCREMENT, incident_number TEXT, title TEXT, category TEXT, priority TEXT, status TEXT, location TEXT, affected_customers_count INT, is_mass_outage INT, created_by TEXT, chronology TEXT, resolved_at DATETIME, updated_at DATETIME)');
    await run('CREATE TABLE noc_incident_customers (incident_id INT, customer_id INT, PRIMARY KEY (incident_id, customer_id))');

    await run("INSERT INTO odps VALUES (1,'ODP-01','O1','active',16,2,-7.51,109.21,'ODP')");
    await run("INSERT INTO customers VALUES (101,'Andi (Core1)','andi01','active',1,-7.511,109.211),(102,'Budi (Core2)','budi02','active',1,-7.512,109.212)");
    await run("INSERT INTO olt_onus VALUES (1,1,'0/1/1:1',101,'offline'),(2,1,'0/1/1:2',102,'online')");
    await run("INSERT INTO olt_onu_state VALUES (1,'0/1/1:1','offline','LOS / OPTICAL LOSS'),(1,'0/1/1:2','online',NULL)");

    await fnmsOutage.ensureTables(db);

    const cable = await fnmsCable.createCable(db, { cable_code: 'FO-DIST-01', name: 'Distribusi', category: 'Distribution', fiber_count: 4 });
    const seg = await fnmsCable.addSegment(db, cable.id, {
        segment_name: 'Segmen A', from_node_type: 'POINT', to_node_type: 'ODP', to_node_id: 1,
        coordinates_geojson: JSON.stringify({ type: 'LineString', coordinates: [[109.20, -7.50], [109.21, -7.51]] })
    });
    const cores = await fnmsCore.ensureCoresForCable(db, cable.id);

    const spl1 = await fnmsSplitter.createSplitter(db, { code: 'SPL-A', name: 'Splitter A', parent_type: 'ODP', parent_id: 1, ratio: '1:4', input_cable_id: cable.id, input_core_id: cores[0].id });
    const spl2 = await fnmsSplitter.createSplitter(db, { code: 'SPL-B', name: 'Splitter B', parent_type: 'ODP', parent_id: 1, ratio: '1:4', input_cable_id: cable.id, input_core_id: cores[1].id });

    await fnmsSplice.createSplice(db, { splice_type: 'TERMINATION', in_cable_id: cable.id, in_core_id: cores[0].id, termination_target_type: 'SPLITTER', termination_target_id: spl1.id });
    await fnmsSplice.createSplice(db, { splice_type: 'TERMINATION', in_cable_id: cable.id, in_core_id: cores[1].id, termination_target_type: 'SPLITTER', termination_target_id: spl2.id });

    await fnmsSplitter.upsertCustomerLink(db, 101, { odp_id: 1, splitter_id: spl1.id, splitter_port_number: 1 });
    await fnmsSplitter.upsertCustomerLink(db, 102, { odp_id: 1, splitter_id: spl2.id, splitter_port_number: 1 });

    // Simulasi putus hanya pada Core 1 -> hanya Andi (101) yang terdampak, Budi (102) aman
    const out = await fnmsOutage.createOutage(db, {
        title: 'Putus Core 1 FO-DIST-01',
        outage_type: 'Fiber Cut',
        severity: 'critical',
        cable_id: cable.id,
        segment_id: seg.id,
        core_ids: [cores[0].id],
        location_notes: 'Tiang 003'
    });
    assert.strictEqual(out.affected_customers_count, 1);
    assert.ok(out.noc_incident_id > 0);
    const custImpact = out.impacts.find(i => i.entity_type === 'CUSTOMER');
    assert.strictEqual(custImpact.entity_id, 101);
    assert.strictEqual(custImpact.onu_status, 'offline');
    assert.strictEqual(custImpact.down_reason, 'LOS / OPTICAL LOSS');

    // Muncul di GIS outages
    const gisOutages = await mapLayers.loadLayer(db, 'outages');
    assert.ok(gisOutages.some(f => f.properties.source === 'fo_outages'));

    // Resolve outage -> segmen kembali active & core kembali In Use
    const resolved = await fnmsOutage.resolveOutage(db, out.id, 'Sambung ulang OK');
    assert.strictEqual(resolved.status, 'resolved');
    const cAfter = await fnmsCable.getCableWithSegments(db, cable.id);
    assert.strictEqual(cAfter.segments[0].status, 'active');
});
