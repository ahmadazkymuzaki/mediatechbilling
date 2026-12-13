const test = require('node:test');
const assert = require('node:assert');
const sqlite3 = require('sqlite3');
const fnmsCable = require('../../services/fnmsCableService');
const fnmsSplice = require('../../services/fnmsSpliceService');
const fnmsGisExport = require('../../services/fnmsGisExportService');

function makeDb() {
    const db = new sqlite3.Database(':memory:');
    const run = (s, p = []) => new Promise((ok, no) => db.run(s, p, e => (e ? no(e) : ok())));
    return { db, run };
}

test('Phase I: export GeoJSON, KML 2.2, KMZ ZIP & QR Code tanpa membocorkan kredensial', async () => {
    const { db, run } = makeDb();
    await run('CREATE TABLE olts (id INTEGER PRIMARY KEY, name TEXT, ip_address TEXT, username TEXT, password TEXT, brand TEXT, latitude REAL, longitude REAL)');
    await run('CREATE TABLE odps (id INTEGER PRIMARY KEY, name TEXT, code TEXT, status TEXT, capacity INT, used_ports INT, latitude REAL, longitude REAL, type TEXT)');
    await run('CREATE TABLE poles (id INTEGER PRIMARY KEY, pole_code TEXT, pole_type TEXT, status TEXT, latitude REAL, longitude REAL)');
    await run('CREATE TABLE cable_routes (id INTEGER PRIMARY KEY, customer_id INT, odp_id INT, status TEXT)');
    await run('CREATE TABLE odp_connections (id INTEGER PRIMARY KEY, from_odp_id INT, to_odp_id INT, status TEXT)');
    await run('CREATE TABLE network_segments (id INTEGER PRIMARY KEY, name TEXT, start_odp_id INT, end_odp_id INT, segment_type TEXT, cable_length INT, status TEXT)');
    await run("INSERT INTO olts VALUES (1,'OLT-01','10.0.0.1','admin','rahasia_olt','Hioso',-7.50,109.20)");
    await run("INSERT INTO odps VALUES (1,'ODP-01','O1','active',8,2,-7.51,109.21,'ODP')");

    await fnmsSplice.ensureTables(db);
    await fnmsSplice.createClosure(db, { code: 'JC-01', name: 'Closure 1', latitude: -7.505, longitude: 109.205 });
    const cable = await fnmsCable.createCable(db, { cable_code: 'FO-01', name: 'Feeder 1', category: 'Feeder', fiber_count: 6 });
    await fnmsCable.addSegment(db, cable.id, {
        segment_name: 'OLT -> ODP', from_node_type: 'OLT', from_node_id: 1, to_node_type: 'ODP', to_node_id: 1
    });

    const fc = await fnmsGisExport.exportLayersToGeoJson(db, ['olt', 'odp', 'closures', 'backbone']);
    assert.strictEqual(fc.features.length, 4);
    assert.ok(!JSON.stringify(fc).includes('rahasia_olt'));

    const kml = fnmsGisExport.geoJsonToKml(fc, 'Test FNMS');
    assert.ok(kml.includes('<kml xmlns="http://www.opengis.net/kml/2.2">'));
    assert.ok(kml.includes('<Folder>'));
    assert.ok(kml.includes('<Point>'));
    assert.ok(kml.includes('<LineString>'));
    assert.ok(!kml.includes('rahasia_olt'));

    const kmzBuf = await fnmsGisExport.exportLayersToKmzBuffer(db, ['olt', 'closures'], 'Test KMZ');
    assert.ok(Buffer.isBuffer(kmzBuf) && kmzBuf.length > 100);
    assert.strictEqual(kmzBuf.slice(0, 2).toString('ascii'), 'PK'); // ZIP header

    const qr = await fnmsGisExport.generateInfraQrDataUrl('https://mediatechdigital.net', 'closure', 1);
    assert.strictEqual(qr.targetUrl, 'https://mediatechdigital.net/technician/fnms/scan/closure/1');
    assert.ok(qr.qrDataUrl.startsWith('data:image/png;base64,'));
});
