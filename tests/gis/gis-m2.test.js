const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const express = require('express');
const { openGisDb } = require('../../services/gis/db');
const { GisRepository } = require('../../services/gis/repository');
const tokenService = require('../../services/gis/tokenService');
const earth = require('../../services/gis/earthService');
const { navLinks } = require('../../services/gis/navigation');
const { createGisRouter } = require('../../routes/gisApi');
const { createGisPublicRouter } = require('../../routes/gisPublic');

const pt = (lng, lat) => ({ type: 'Point', coordinates: [lng, lat] });
async function fresh() {
    const g = await openGisDb(':memory:'); const repo = new GisRepository(g);
    await repo.upsert({ layer_code: 'odp', feature_code: 'ODP-1', name: 'ODP Satu', geometry: pt(109.2, -7.4), properties: { capacity: 8, billing_id: 5 }, source_type: 'odp', source_id: '5' });
    await repo.upsert({ layer_code: 'odp', feature_code: 'ODP-2', name: 'ODP Jauh', geometry: pt(115, -8) });
    await repo.upsert({ layer_code: 'customers', feature_code: 'C1', name: 'Budi Santoso', geometry: pt(109.21, -7.41), properties: { odp_id: 5 } });
    await repo.upsert({ layer_code: 'backbone', feature_code: 'BB1', name: 'Jalur', geometry: { type: 'LineString', coordinates: [[109.2, -7.4], [109.3, -7.5]] } });
    return { g, repo };
}
function start(...mounts) {
    const app = express(); mounts.forEach(([p, r]) => app.use(p, r));
    return new Promise((r) => { const s = http.createServer(app).listen(0, '127.0.0.1', () => r(s)); });
}
function get(srv, p, headers = {}) {
    return new Promise((resolve, reject) => {
        http.get({ host: '127.0.0.1', port: srv.address().port, path: p, agent: false, headers }, (res) => {
            const c = []; res.on('data', (d) => c.push(d));
            res.on('end', () => { const body = Buffer.concat(c).toString(); let json = null; try { json = JSON.parse(body); } catch (e) { /* bukan json */ } resolve({ status: res.statusCode, headers: res.headers, body, json }); });
        }).on('error', reject);
    });
}
const close = (s) => new Promise((r) => s.close(r));
const flush = () => new Promise((r) => setTimeout(r, 30));

test('token: acak 256-bit, hanya hash disimpan, default tanpa layer pelanggan', async () => {
    const { g, repo } = await fresh();
    const t = await tokenService.createToken(repo, { label: 'Earth Pro', actor: 'admin' });
    assert.match(t.token, /^[A-Za-z0-9_-]{43}$/);
    const row = await g.get('SELECT * FROM gis_access_tokens WHERE id = ?', [t.id]);
    assert.ok(!JSON.stringify(row).includes(t.token), 'token asli tidak tersimpan');
    assert.equal(row.token_hash.length, 64);
    assert.ok(!t.layers.includes('customers'));
    assert.notEqual((await tokenService.createToken(repo, {})).token, t.token);
    await assert.rejects(() => tokenService.createToken(repo, { layers: ['users'] }), (e) => e.status === 400);
    await assert.rejects(() => tokenService.createToken(repo, { purpose: 'admin' }), (e) => e.status === 400);
    const long = await tokenService.createToken(repo, { days: 99999 });
    assert.ok(Date.parse(long.expires_at.replace(' ', 'T') + 'Z') - Date.now() <= 366 * 86400000, 'masa berlaku dibatasi 365 hari');
    await g.close();
});

test('token: kedaluwarsa, dicabut, format salah, dan tujuan salah semuanya ditolak', async () => {
    const { g, repo } = await fresh();
    const t = await tokenService.createToken(repo, {});
    assert.ok(await tokenService.verifyToken(repo, t.token, 'google_earth'));
    assert.equal(await tokenService.verifyToken(repo, t.token, 'google_maps'), null, 'tujuan beda');
    for (const bad of ['', 'abc', null, undefined, '../../etc/passwd', 'A'.repeat(43), 'x'.repeat(200)]) assert.equal(await tokenService.verifyToken(repo, bad), null, String(bad));
    await g.run(`UPDATE gis_access_tokens SET expires_at = datetime('now','-1 day') WHERE id = ?`, [t.id]);
    assert.equal(await tokenService.verifyToken(repo, t.token), null, 'kedaluwarsa');
    const t2 = await tokenService.createToken(repo, {});
    await tokenService.revokeToken(repo, t2.id, 'admin');
    assert.equal(await tokenService.verifyToken(repo, t2.token), null, 'dicabut');
    await assert.rejects(() => tokenService.revokeToken(repo, t2.id), (e) => e.status === 404);
    await g.close();
});

test('NetworkLink: dokumen induk memuat satu link per layer, tanpa rahasia, dengan BBOX', async () => {
    const { g, repo } = await fresh();
    const t = await tokenService.createToken(repo, { layers: ['odp', 'backbone'] });
    const srv = await start(['/api/gis/google-earth', createGisPublicRouter({ getRepo: async () => repo })]);
    const r = await get(srv, `/api/gis/google-earth/network-link/${t.token}.kml`);
    assert.equal(r.status, 200); assert.match(r.headers['content-type'], /google-earth\.kml/);
    assert.equal((r.body.match(/<NetworkLink>/g) || []).length, 2);
    assert.ok(r.body.includes('BBOX=[bboxWest]') && r.body.includes('onInterval'));
    assert.ok(r.body.includes(`/api/gis/google-earth/data/${t.token}.kml?layer=odp`));
    assert.equal(r.headers['x-robots-tag'], 'noindex, nofollow'); assert.equal(r.headers['referrer-policy'], 'no-referrer');
    await close(srv); await g.close();
});

test('data KML: filter BBOX/layer, nama pelanggan disamarkan, layer di luar scope = 404', async () => {
    const { g, repo } = await fresh();
    const t = await tokenService.createToken(repo, { layers: ['odp', 'customers'] });
    await flush();
    const srv = await start(['/api/gis/google-earth', createGisPublicRouter({ getRepo: async () => repo })]);
    const base = `/api/gis/google-earth/data/${t.token}.kml`;
    const all = await get(srv, `${base}?layer=odp`);
    assert.ok(all.body.includes('ODP Satu') && all.body.includes('ODP Jauh'));
    const box = await get(srv, `${base}?layer=odp&BBOX=109,-8,110,-7`);
    assert.ok(box.body.includes('ODP Satu') && !box.body.includes('ODP Jauh'), 'BBOX dari Earth bekerja');
    const cust = await get(srv, `${base}?layer=customers`);
    assert.equal(cust.status, 200); assert.ok(!cust.body.includes('Budi Santoso') && cust.body.includes('Pelanggan'));
    for (const body of [cust.body, all.body]) assert.ok(!/odp_id|billing_id|source_id|source_type/.test(body), 'ID internal billing tidak bocor di KML publik');
    assert.equal((await get(srv, `${base}?layer=backbone`)).status, 404, 'di luar scope');
    assert.equal((await get(srv, `${base}?layer=../x`)).status, 404);
    assert.equal((await get(srv, `${base}?layer=odp&BBOX=bukan`)).status, 400);
    await close(srv); await g.close();
});

test('token salah/kedaluwarsa/dicabut: respons identik 404 (tidak jadi oracle)', async () => {
    const { g, repo } = await fresh();
    const t = await tokenService.createToken(repo, {});
    await tokenService.revokeToken(repo, t.id);
    const srv = await start(['/api/gis/google-earth', createGisPublicRouter({ getRepo: async () => repo })]);
    const a = await get(srv, `/api/gis/google-earth/network-link/${t.token}.kml`);
    const b = await get(srv, `/api/gis/google-earth/network-link/${'z'.repeat(43)}.kml`);
    const c = await get(srv, `/api/gis/google-earth/data/xyz.kml?layer=odp`);
    assert.deepEqual([a.status, b.status, c.status], [404, 404, 404]);
    assert.equal(a.body, b.body);
    await close(srv); await g.close();
});

test('Google Maps GeoJSON: admin (sesi) melihat penuh, token disamarkan & dibatasi, paginasi kursor', async () => {
    const { g, repo } = await fresh();
    const tk = await tokenService.createToken(repo, { purpose: 'google_maps', layers: ['odp', 'customers'] });
    const deny = (q, s) => s.status(401).json({ success: false });
    const srvToken = await start(['/api/gis', createGisRouter({ assumeRole: 'super_admin',  auth: deny, getRepo: async () => repo })]);
    assert.equal((await get(srvToken, '/api/gis/google-maps/geojson')).status, 401, 'tanpa token & tanpa login');
    const r = await get(srvToken, `/api/gis/google-maps/geojson?token=${tk.token}&layer=customers,odp,backbone`);
    assert.equal(r.status, 200); assert.match(r.headers['content-type'], /geo\+json/);
    const names = r.json.features.map((f) => f.properties.name);
    assert.ok(!names.includes('Budi Santoso') && names.includes('Pelanggan'), 'nama pelanggan disamarkan');
    assert.ok(!r.json.features.some((f) => f.properties.layer === 'backbone'), 'layer di luar scope tidak keluar');
    assert.ok(r.json.features.every((f) => !('source_id' in f.properties) && !('billing_id' in f.properties) && !('odp_id' in f.properties)));
    assert.ok(r.json.features.find((f) => f.properties.layer === 'odp').properties.navigate_url.includes('google.com/maps/dir'));
    const viaBearer = await get(srvToken, '/api/gis/google-maps/geojson', { Authorization: `Bearer ${tk.token}` });
    assert.equal(viaBearer.status, 200);
    assert.equal((await get(srvToken, '/api/gis/google-maps/geojson?token=' + 'q'.repeat(43))).status, 401);
    assert.equal((await get(srvToken, `/api/gis/google-maps/geojson?token=${tk.token}&layer=backbone`)).status, 403);
    const earthTok = await tokenService.createToken(repo, { purpose: 'google_earth' });
    assert.equal((await get(srvToken, `/api/gis/google-maps/geojson?token=${earthTok.token}`)).status, 401, 'token Earth tidak berlaku di Maps');
    const p1 = await get(srvToken, `/api/gis/google-maps/geojson?token=${tk.token}&limit=1`);
    assert.equal(p1.json.features.length, 1); assert.ok(p1.json.next_cursor);
    const p2 = await get(srvToken, `/api/gis/google-maps/geojson?token=${tk.token}&limit=5&cursor=${p1.json.next_cursor}`);
    assert.ok(p2.json.features.every((f) => f.id !== p1.json.features[0].id));
    await close(srvToken);
    // admin via sesi: data penuh
    const srvAdmin = await start(['/api/gis', createGisRouter({ assumeRole: 'super_admin',  getRepo: async () => repo })]);
    const full = await get(srvAdmin, '/api/gis/google-maps/geojson?layer=customers');
    assert.equal(full.json.features[0].properties.name, 'Budi Santoso');
    assert.equal((await get(srvAdmin, '/api/gis/google-maps/geojson?bbox=x')).status, 400);
    await close(srvAdmin); await g.close();
});

test('API token admin: buat (token tampil sekali), daftar tanpa token asli, cabut', async () => {
    const { g, repo } = await fresh();
    const srv = await start(['/api/gis', createGisRouter({ assumeRole: 'super_admin',  getRepo: async () => repo })]);
    const post = (p, body) => new Promise((resolve) => {
        const data = JSON.stringify(body || {});
        const rq = http.request({ host: '127.0.0.1', port: srv.address().port, path: p, method: 'POST', agent: false, headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } }, (res) => {
            const c = []; res.on('data', (d) => c.push(d)); res.on('end', () => resolve({ status: res.statusCode, json: JSON.parse(Buffer.concat(c).toString()) }));
        }); rq.write(data); rq.end();
    });
    const created = await post('/api/gis/tokens', { label: 'Tim lapangan', purpose: 'google_earth', days: 30 });
    assert.equal(created.status, 201);
    assert.ok(created.json.network_link_url.endsWith(`/network-link/${created.json.token}.kml`));
    const list = await get(srv, '/api/gis/tokens');
    assert.ok(!list.body.includes(created.json.token), 'daftar tidak membocorkan token asli');
    assert.equal(list.json.tokens[0].active, true);
    assert.equal((await post('/api/gis/tokens', { layers: ['users'] })).status, 400);
    const del = await new Promise((resolve) => http.request({ host: '127.0.0.1', port: srv.address().port, path: `/api/gis/tokens/${created.json.id}`, method: 'DELETE', agent: false }, (res) => { res.resume(); res.on('end', () => resolve(res.statusCode)); }).end());
    assert.equal(del, 200);
    assert.equal((await get(srv, '/api/gis/tokens')).json.tokens[0].active, false);
    await close(srv); await g.close();
});

test('tautan navigasi: URL resmi Google, koordinat tidak valid -> null', () => {
    const n = navLinks(-7.4, 109.2);
    assert.match(n.directions, /^https:\/\/www\.google\.com\/maps\/dir\/\?api=1&destination=-7\.400000,109\.200000/);
    assert.match(n.earth_web, /^https:\/\/earth\.google\.com\/web\//);
    assert.equal(navLinks('x', 1), null);
});

test('skema aditif (v3): migrasi ulang tidak merusak data/token yang sudah ada', async () => {
    const { g, repo } = await fresh();
    const t = await tokenService.createToken(repo, {});
    await g.migrate(); await g.migrate();
    assert.ok(await tokenService.verifyToken(repo, t.token));
    assert.equal((await g.get(`SELECT value FROM gis_meta WHERE key='schema_version'`)).value, '3');
    assert.equal((await repo.counts()).total, 4);
    await g.close();
});
