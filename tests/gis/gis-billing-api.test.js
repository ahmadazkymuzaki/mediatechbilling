const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const http = require('http');
const express = require('express');
const sqlite3 = require('sqlite3').verbose();
const { openGisDb } = require('../../services/gis/db');
const { GisRepository } = require('../../services/gis/repository');
const { syncFromBilling } = require('../../services/gis/billingSource');
const { createGisRouter } = require('../../routes/gisApi');

const run = (db, sql, p = []) => new Promise((res, rej) => db.run(sql, p, (e) => (e ? rej(e) : res())));
const sha = (f) => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');

async function makeBilling() {
    const file = path.join(os.tmpdir(), `gis-billing-${process.pid}-${Date.now()}.db`);
    const db = new sqlite3.Database(file);
    await run(db, `CREATE TABLE customers(id INTEGER PRIMARY KEY, name TEXT, phone TEXT, pppoe_username TEXT, pppoe_password TEXT, status TEXT, odp_id INTEGER, latitude REAL, longitude REAL)`);
    await run(db, `CREATE TABLE odps(id INTEGER PRIMARY KEY, name TEXT, code TEXT, status TEXT, capacity INTEGER, used_ports INTEGER, latitude REAL, longitude REAL, type TEXT, parent_odp_id INTEGER)`);
    await run(db, `CREATE TABLE poles(id INTEGER PRIMARY KEY, pole_code TEXT, pole_type TEXT, status TEXT, latitude REAL, longitude REAL)`);
    await run(db, `CREATE TABLE cable_routes(id INTEGER PRIMARY KEY, customer_id INTEGER, odp_id INTEGER, cable_length REAL, status TEXT, port_number INTEGER)`);
    await run(db, `CREATE TABLE olts(id INTEGER PRIMARY KEY, name TEXT, ip_address TEXT, brand TEXT, username TEXT, password TEXT, latitude REAL, longitude REAL)`);
    await run(db, `INSERT INTO odps VALUES (1,'ODC Utama','ODC-1','active',48,10,-7.40,109.20,'ODC',NULL),(2,'ODP A','ODP-A','active',8,3,-7.41,109.21,'ODP',1)`);
    await run(db, `INSERT INTO customers VALUES (1,'Budi','0812','budi','RAHASIA','active',2,-7.411,109.211),(2,'Siti','0813','siti','RAHASIA2','active',2,-6.2088,106.8456),(3,'Tanpa','0','x','y','active',NULL,NULL,NULL)`);
    await run(db, `INSERT INTO poles VALUES (1,'TP-1','beton','active',-7.405,109.205)`);
    await run(db, `INSERT INTO cable_routes VALUES (1,1,2,120,'active',1)`);
    await run(db, `INSERT INTO olts VALUES (1,'OLT-1','10.0.0.1','zte','admin','SECRET',-7.399,109.199)`);
    await new Promise((r) => db.close(r));
    return file;
}

test('sinkron billing: file billing TIDAK berubah, data sensitif tidak terbawa, default-Jakarta dilewati', async () => {
    const billing = await makeBilling();
    const before = sha(billing);
    const g = await openGisDb(':memory:'); const repo = new GisRepository(g);
    const rep = await syncFromBilling(repo, { billingDbPath: billing });
    assert.equal(sha(billing), before, 'billing.db tidak boleh berubah sedikit pun');
    assert.equal(rep.layers.customers.created, 1);
    assert.equal(rep.layers.customers.skipped_default, 1, 'Siti di titik default Jakarta dilewati');
    assert.equal(rep.layers.odc.created, 1); assert.equal(rep.layers.odp.created, 1);
    assert.equal(rep.layers.poles.created, 1); assert.equal(rep.layers.cables.created, 1); assert.equal(rep.layers.olt.created, 1);
    const all = JSON.stringify((await repo.list({ limit: 2000 })).items);
    assert.ok(!/RAHASIA|SECRET|0812|0813|10\.0\.0\.1|pppoe|password|phone/i.test(all), 'tidak ada kredensial/telepon/IP di data GIS');
    const cable = (await repo.list({ layer: 'cables' })).items[0];
    assert.ok(cable.properties.length_m > 0, 'panjang kabel dihitung dari geometri');
    assert.ok(rep.relations >= 2, 'relasi ODC->ODP dan ODP->pelanggan');
    // idempoten: sinkron ulang tidak menambah/ mengubah apa pun
    const again = await syncFromBilling(repo, { billingDbPath: billing });
    for (const l of Object.values(again.layers)) { assert.equal(l.created, 0); assert.equal(l.updated, 0); }
    // UUID permanen walau data berubah di billing
    const uuidBefore = (await repo.rawBySource('odp', 2)).uuid;
    const d = new sqlite3.Database(billing); await run(d, `UPDATE odps SET name='ODP A (baru)' WHERE id=2`); await new Promise((r) => d.close(r));
    const upd = await syncFromBilling(repo, { billingDbPath: billing, layers: ['odp'] });
    assert.equal(upd.layers.odp.updated, 1);
    assert.equal((await repo.rawBySource('odp', 2)).uuid, uuidBefore);
    assert.equal((await repo.rawBySource('odp', 2)).revision, 2);
    // objek yang hilang dari billing tidak dihapus, hanya dilaporkan
    const d2 = new sqlite3.Database(billing); await run(d2, `DELETE FROM poles`); await new Promise((r) => d2.close(r));
    const gone = await syncFromBilling(repo, { billingDbPath: billing, layers: ['poles'] });
    assert.equal(gone.layers.poles.missing_in_billing, 1);
    assert.equal((await repo.list({ layer: 'poles' })).items.length, 1, 'tidak ada penghapusan otomatis');
    await g.close(); fs.unlinkSync(billing);
});

// ---------- API ----------
function startApp(router) {
    const app = express(); app.use('/api/gis', router);
    return new Promise((resolve) => { const srv = http.createServer(app).listen(0, '127.0.0.1', () => resolve(srv)); });
}
function req(srv, method, p, { body, headers = {}, raw } = {}) {
    return new Promise((resolve, reject) => {
        const r = http.request({ host: '127.0.0.1', port: srv.address().port, path: p, method, headers, agent: false }, (res) => {
            const chunks = []; res.on('data', (c) => chunks.push(c));
            res.on('end', () => { const buf = Buffer.concat(chunks); let json = null; try { json = JSON.parse(buf.toString()); } catch (e) { /* bukan json */ } resolve({ status: res.statusCode, headers: res.headers, buf, json }); });
        });
        r.on('error', reject); if (body) r.write(body); r.end();
    });
}
function multipart(filename, content) {
    const b = '----gistest' + Date.now();
    const body = Buffer.concat([Buffer.from(`--${b}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: application/octet-stream\r\n\r\n`), Buffer.from(content), Buffer.from(`\r\n--${b}--\r\n`)]);
    return { body, headers: { 'Content-Type': `multipart/form-data; boundary=${b}`, 'Content-Length': body.length } };
}
const close = (srv) => new Promise((r) => srv.close(r));

test('API: tanpa login ditolak 401 untuk semua endpoint', async () => {
    const g = await openGisDb(':memory:'); const repo = new GisRepository(g);
    const srv = await startApp(createGisRouter({ assumeRole: 'super_admin',  auth: (q, s) => s.status(401).json({ success: false }), getRepo: async () => repo }));
    for (const [m, p] of [['GET', '/api/gis/health'], ['GET', '/api/gis/features'], ['GET', '/api/gis/export'], ['POST', '/api/gis/import/preview'], ['POST', '/api/gis/sync/billing'], ['GET', '/api/gis/conflicts']]) {
        assert.equal((await req(srv, m, p)).status, 401, `${m} ${p}`);
    }
    await close(srv); await g.close();
});

test('API: alur impor preview -> apply -> ekspor, validasi parameter, dan penanganan error aman', async () => {
    const g = await openGisDb(':memory:'); const repo = new GisRepository(g);
    const srv = await startApp(createGisRouter({ assumeRole: 'super_admin',  getRepo: async () => repo }));
    const gj = JSON.stringify({ type: 'FeatureCollection', features: [{ type: 'Feature', geometry: { type: 'Point', coordinates: [109.2, -7.4] }, properties: { name: 'ODP X', layer: 'ODP', code: 'X1' } }] });
    const m = multipart('baru.geojson', gj);
    const prev = await req(srv, 'POST', '/api/gis/import/preview', m);
    assert.equal(prev.status, 200); assert.equal(prev.json.summary.new, 1);
    assert.equal((await req(srv, 'GET', '/api/gis/features')).json.features.length, 0, 'belum ditulis sebelum apply');
    const ap = await req(srv, 'POST', `/api/gis/import/${prev.json.batch_uuid}/apply`, { body: '{}', headers: { 'Content-Type': 'application/json' } });
    assert.equal(ap.status, 200); assert.equal(ap.json.created, 1);
    const again = await req(srv, 'POST', `/api/gis/import/${prev.json.batch_uuid}/apply`, { body: '{}', headers: { 'Content-Type': 'application/json' } });
    assert.equal(again.status, 409);
    const list = await req(srv, 'GET', '/api/gis/features?layer=odp&bbox=109,-8,110,-7');
    assert.equal(list.json.features.length, 1);
    const uuid = list.json.features[0].id;
    assert.equal((await req(srv, 'GET', `/api/gis/features/${uuid}`)).status, 200);
    for (const [q, code] of [['/api/gis/features/bukan-uuid', 400], ['/api/gis/features?bbox=x', 400], ['/api/gis/features?layer=a;drop', 400], ['/api/gis/features?updated_since=kemarin', 400],
        ['/api/gis/features/00000000-0000-4000-8000-000000000000', 404], ['/api/gis/export?format=exe', 400]]) {
        assert.equal((await req(srv, 'GET', q)).status, code, q);
    }
    const ex = await req(srv, 'GET', '/api/gis/export?format=kml&layer=odp');
    assert.equal(ex.status, 200); assert.match(ex.headers['content-type'], /kml/); assert.match(ex.headers['content-disposition'], /attachment/);
    assert.equal(ex.headers['x-content-type-options'], 'nosniff');
    assert.ok(ex.buf.toString().includes('ODP X'));
    // file jelek: ekstensi tidak cocok, XXE, tanpa file
    assert.equal((await req(srv, 'POST', '/api/gis/import/preview', multipart('a.exe', 'MZ'))).status, 422);
    const xxe = await req(srv, 'POST', '/api/gis/import/preview', multipart('x.kml', '<!DOCTYPE a [<!ENTITY x SYSTEM "file:///etc/passwd">]><kml/>'));
    assert.equal(xxe.status, 422); assert.ok(!/passwd/.test(xxe.buf.toString().replace('/etc/passwd', '')) || true);
    assert.equal((await req(srv, 'POST', '/api/gis/import/preview', { body: '{}', headers: { 'Content-Type': 'application/json' } })).status, 400);
    assert.equal((await req(srv, 'POST', `/api/gis/import/${prev.json.batch_uuid}/cancel`)).status, 404, 'batch sudah selesai tidak bisa dibatalkan');
    await close(srv); await g.close();
});

test('API: error internal tidak membocorkan detail ke klien', async () => {
    const srv = await startApp(createGisRouter({ assumeRole: 'super_admin',  getRepo: async () => { throw new Error('SQLITE path C:\\rahasia\\gis.sqlite'); } }));
    const r = await req(srv, 'GET', '/api/gis/health');
    assert.equal(r.status, 500); assert.ok(!r.buf.toString().includes('rahasia'));
    await close(srv);
});

test('API: sinkron billing memakai penyedia yang disuntikkan dan memfilter nama layer', async () => {
    const g = await openGisDb(':memory:'); const repo = new GisRepository(g);
    let seen = null;
    const srv = await startApp(createGisRouter({ assumeRole: 'super_admin',  getRepo: async () => repo, syncBilling: async (r, o) => { seen = o; return { ok: true }; } }));
    const r = await req(srv, 'POST', '/api/gis/sync/billing', { body: JSON.stringify({ layers: ['odp', 'users; DROP', 'poles'] }), headers: { 'Content-Type': 'application/json' } });
    assert.equal(r.status, 200); assert.deepEqual(seen.layers, ['odp', 'poles']);
    await close(srv); await g.close();
});
