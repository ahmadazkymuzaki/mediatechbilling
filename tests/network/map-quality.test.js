const test = require('node:test');
const assert = require('node:assert');
const sqlite3 = require('sqlite3');
const Q = require('../../utils/mapQuality');

async function seed() {
    const db = new sqlite3.Database(':memory:');
    const run = (s) => new Promise((ok, no) => db.run(s, e => (e ? no(e) : ok())));
    await run('CREATE TABLE customers (id INTEGER PRIMARY KEY, name TEXT, phone TEXT, odp_id INT, latitude REAL, longitude REAL)');
    await run('CREATE TABLE odps (id INTEGER PRIMARY KEY, name TEXT, code TEXT, capacity INT, used_ports INT, latitude REAL, longitude REAL)');
    await run('CREATE TABLE poles (id INTEGER PRIMARY KEY, pole_code TEXT, latitude REAL, longitude REAL)');
    await run('CREATE TABLE cable_routes (id INTEGER PRIMARY KEY, customer_id INT, odp_id INT)');
    await run('CREATE TABLE network_segments (id INTEGER PRIMARY KEY, start_odp_id INT, end_odp_id INT)');
    await run('CREATE TABLE odp_connections (id INTEGER PRIMARY KEY, from_odp_id INT, to_odp_id INT)');
    await run('CREATE TABLE coverage_areas (id INTEGER PRIMARY KEY, name TEXT, latitude REAL, longitude REAL)');
    await run('CREATE TABLE olt_onus (id INTEGER PRIMARY KEY, olt_id INT, sn TEXT, name TEXT, customer_id INT)');
    await run('CREATE TABLE olts (id INTEGER PRIMARY KEY, name TEXT)');
    await run('CREATE TABLE access_points (id INTEGER PRIMARY KEY, name TEXT)');
    await run("INSERT INTO customers VALUES (1,'A','1',1,-7.5,109.2),(2,'B','2',1,-7.5,109.2),(3,'C','3',99,-7.5001,109.2001),(4,'D','4',NULL,-6.2088,106.8456),(5,'E','5',NULL,NULL,NULL),(6,'=cmd','6',NULL,0,0),(7,'F','7',NULL,-7.51,109.21),(8,'G','8',NULL,-7.52,109.22),(9,'H','9',NULL,-3.0,100.0)");
    await run("INSERT INTO odps VALUES (1,'ODP1','O1',2,5,-7.5,109.2),(2,'ODP2','O2',8,0,NULL,NULL)");
    await run('INSERT INTO cable_routes VALUES (1,1,1),(2,404,1)');
    await run('INSERT INTO network_segments VALUES (1,1,77)');
    await run("INSERT INTO olt_onus VALUES (1,1,'sn','x',NULL),(2,1,'sn2','y',3)");
    await run("INSERT INTO olts VALUES (1,'OLT')");
    return db;
}

test('laporan mendeteksi masalah data utama dan tidak mengubah data', async () => {
    const db = await seed();
    const rep = await Q.buildReport(db);
    const c = Object.fromEntries(rep.items.map(i => [i.key, i.count]));
    assert.strictEqual(c.cust_no_coords, 1);
    assert.strictEqual(c.cust_default, 1);
    assert.strictEqual(c.cust_invalid, 1);
    assert.strictEqual(c.cust_orphan_odp, 1);
    assert.strictEqual(c.cust_dup_coords, 1);
    assert.strictEqual(c.cust_outlier, 1); // H jauh dari pusat
    assert.strictEqual(c.odp_no_coords, 1);
    assert.strictEqual(c.odp_ports_mismatch, 1);
    assert.strictEqual(c.odp_over_capacity, 1); // used 5 > kapasitas 2
    assert.strictEqual(c.cable_orphan, 1);
    assert.strictEqual(c.backbone_orphan, 1);
    assert.strictEqual(c.onu_unlinked, 1);
    assert.strictEqual(c.device_unplaced, 1);
    const n = await new Promise(r => db.get('SELECT COUNT(*) n FROM customers', (e, row) => r(row.n)));
    assert.strictEqual(n, 9);
});

test('pemeriksaan yang gagal (tabel/kolom tidak ada) ditandai unavailable, bukan error', async () => {
    const db = new sqlite3.Database(':memory:');
    const rep = await Q.buildReport(db);
    assert.ok(rep.items.every(i => i.unavailable && i.count === 0));
});

test('CSV: rumus dinetralkan, koma/kutip di-escape, kunci tak dikenal ditolak', async () => {
    const csv = Q.toCsv([{ nama: '=HYPERLINK("x")', alamat: 'Jl, A' }]);
    assert.ok(csv.includes("\"'=HYPERLINK(\"\"x\"\")\""));
    assert.ok(csv.includes('"Jl, A"'));
    const db = await seed();
    assert.strictEqual(await Q.getCheckRows(db, 'bukan_kunci'), null);
    assert.ok(Q.CHECK_KEYS.includes('cust_default'));
});
