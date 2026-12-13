const test = require('node:test');
const assert = require('node:assert');
const sqlite3 = require('sqlite3');
const fnmsCable = require('../../services/fnmsCableService');
const fnmsCore = require('../../services/fnmsCoreService');
const fnmsSplitter = require('../../services/fnmsSplitterService');
const mapLayers = require('../../utils/mapLayers');

function makeDb() {
    const db = new sqlite3.Database(':memory:');
    const run = (s, p = []) => new Promise((ok, no) => db.run(s, p, e => (e ? no(e) : ok())));
    return { db, run };
}

test('Phase F: Splitter 1:8, port capacity guard, hubungkan pelanggan existing & tampil di GIS', async () => {
    const { db, run } = makeDb();
    await run('CREATE TABLE metro_sources (id INTEGER PRIMARY KEY, name TEXT, latitude REAL, longitude REAL)');
    await run('CREATE TABLE olts (id INTEGER PRIMARY KEY, name TEXT, ip_address TEXT, brand TEXT, latitude REAL, longitude REAL)');
    await run('CREATE TABLE odps (id INTEGER PRIMARY KEY, name TEXT, code TEXT, status TEXT, capacity INT, used_ports INT, latitude REAL, longitude REAL, type TEXT, splitter_ratio TEXT, splitter_type TEXT)');
    await run('CREATE TABLE customers (id INTEGER PRIMARY KEY, name TEXT, pppoe_username TEXT, status TEXT, odp_id INT, latitude REAL, longitude REAL)');

    await run("INSERT INTO metro_sources VALUES (1,'POP Metro',-7.50,109.20)");
    await run("INSERT INTO olts VALUES (1,'OLT Pusat','10.0.0.1','Hioso',-7.51,109.21)");
    await run("INSERT INTO odps VALUES (1,'ODC-01','ODC1','active',144,0,-7.52,109.22,'ODC',NULL,NULL),(2,'ODP-01','ODP1','active',8,0,-7.53,109.23,'ODP',NULL,NULL)");
    await run("INSERT INTO customers VALUES (101,'Budi','budi01','active',2,-7.531,109.231),(102,'Siti','siti02','active',2,-7.532,109.232)");

    await fnmsSplitter.ensureTables(db);
    const cable = await fnmsCable.createCable(db, { cable_code: 'FO-DIST-01', name: 'Distribusi', category: 'Distribution', fiber_count: 6 });
    const cores = await fnmsCore.ensureCoresForCable(db, cable.id);

    const spl = await fnmsSplitter.createSplitter(db, {
        code: 'SPL-ODP-01',
        name: 'Splitter ODP-01',
        parent_type: 'ODP',
        parent_id: 2,
        ratio: '1:8',
        input_cable_id: cable.id,
        input_core_id: cores[0].id
    });
    assert.strictEqual(spl.total_ports, 8);
    assert.strictEqual(spl.ports.length, 8);

    // Hubungkan Budi ke Port 1
    const link1 = await fnmsSplitter.upsertCustomerLink(db, 101, {
        pop_metro_id: 1,
        olt_id: 1,
        pon_port: '0/1/1',
        odc_id: 1,
        odp_id: 2,
        splitter_id: spl.id,
        splitter_port_number: 1,
        dropcore_cable_id: cable.id,
        onu_sn: 'ZTEG12345'
    });
    assert.strictEqual(link1.splitter_port_number, 1);
    assert.strictEqual(link1.onu_sn, 'ZTEG12345');

    // Pelanggan ke-2 tidak boleh merebut Port 1 yang sedang In Use
    await assert.rejects(() => fnmsSplitter.upsertCustomerLink(db, 102, {
        splitter_id: spl.id,
        splitter_port_number: 1
    }), /sudah digunakan/i);

    // Tidak boleh memilih port > 8 pada splitter 1:8
    await assert.rejects(() => fnmsSplitter.upsertCustomerLink(db, 102, {
        splitter_id: spl.id,
        splitter_port_number: 9
    }), /Kapasitas splitter/i);

    // Hubungkan Siti ke Port 2 -> berhasil, used_ports menjadi 2
    await fnmsSplitter.upsertCustomerLink(db, 102, {
        pop_metro_id: 1, olt_id: 1, odc_id: 1, odp_id: 2,
        splitter_id: spl.id, splitter_port_number: 2
    });
    const refreshed = await fnmsSplitter.getSplitterWithPorts(db, spl.id);
    assert.strictEqual(refreshed.used_ports, 2);

    // Muncul di layer splitters GIS
    const splFeats = await mapLayers.loadLayer(db, 'splitters');
    assert.strictEqual(splFeats.length, 1);
    assert.strictEqual(splFeats[0].properties.used_ports, 2);
});
