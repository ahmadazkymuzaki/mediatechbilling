const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const fs = require('fs');
const path = require('path');
const express = require('express');
const { openGisDb } = require('../../services/gis/db');
const { GisRepository } = require('../../services/gis/repository');
const tokenService = require('../../services/gis/tokenService');
const { renderMapPage, googleKey, safeJson, cspHeader } = require('../../services/gis/mapPage');
const { createGisMapPageRouter } = require('../../routes/gisMapPage');
const { createGisRouter } = require('../../routes/gisApi');

const ROOT = path.join(__dirname, '../..');
async function fresh() { const g = await openGisDb(':memory:'); return { g, repo: new GisRepository(g) }; }
function start(mounts) {
    const app = express(); mounts.forEach(([p, r]) => app.use(p, r));
    return new Promise((r) => { const s = http.createServer(app).listen(0, '127.0.0.1', () => r(s)); });
}
function get(srv, p) {
    return new Promise((resolve, reject) => {
        http.get({ host: '127.0.0.1', port: srv.address().port, path: p, agent: false }, (res) => {
            const c = []; res.on('data', (d) => c.push(d)); res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(c).toString() }));
        }).on('error', reject);
    });
}
const close = (s) => new Promise((r) => s.close(r));
const GOOD_KEY = 'AIzaSyA_FAKEFAKEFAKEFAKEFAKEFAKE12345';

test('halaman peta: token google_maps valid -> 200 dengan header keamanan & CSP ketat', async () => {
    const { g, repo } = await fresh();
    const t = await tokenService.createToken(repo, { purpose: 'google_maps', layers: ['odp', 'odc', 'poles'] });
    const srv = await start([['/gis', createGisMapPageRouter({ getRepo: async () => repo, env: {} })]]);
    const r = await get(srv, `/gis/peta/${t.token}`);
    assert.equal(r.status, 200); assert.match(r.headers['content-type'], /text\/html/);
    assert.equal(r.headers['cache-control'], 'private, no-store');
    assert.equal(r.headers['x-robots-tag'], 'noindex, nofollow'); assert.equal(r.headers['referrer-policy'], 'origin');
    assert.equal(r.headers['x-content-type-options'], 'nosniff');
    const csp = r.headers['content-security-policy'];
    assert.ok(csp.includes("default-src 'none'") && csp.includes("frame-ancestors 'none'") && csp.includes("base-uri 'none'"));
    assert.ok(!/script-src[^;]*unsafe-inline/.test(csp) && !/script-src[^;]*unsafe-eval/.test(csp), 'skrip inline/eval tidak diizinkan');
    assert.ok(r.body.includes('Peta') && r.body.includes('gis-cfg'));
    await close(srv); await g.close();
});

test('referrer: hanya origin (OSM/Google butuh Referer) dan token di path tidak pernah ikut terkirim ke pihak lain', async () => {
    const html = renderMapPage({ token: 'a'.repeat(43), layers: [], apiKey: '' });
    assert.ok(html.includes('<meta name="referrer" content="origin">'));
    assert.ok(!/content="(unsafe-url|no-referrer-when-downgrade|same-origin|origin-when-cross-origin)"/.test(html), 'tidak boleh kebijakan yang membawa path');
    const js = fs.readFileSync(path.join(ROOT, 'public/js/gis-public-map.js'), 'utf8');
    assert.ok(js.includes("referrerPolicy: 'origin'"), 'tile OSM mengirim Referer berisi origin');
    assert.ok(js.includes('openstreetmap.org/copyright'), 'atribusi OSM sesuai kebijakan tile');
});

test('halaman peta: tidak ada skrip inline yang dapat dieksekusi (hanya src atau JSON)', async () => {
    const html = renderMapPage({ token: 'a'.repeat(43), layers: [{ layer_code: 'odp', layer_name: 'ODP', color: '#6366f1' }], apiKey: '' });
    const scripts = [...html.matchAll(/<script([^>]*)>([\s\S]*?)<\/script>/g)];
    assert.ok(scripts.length >= 2);
    for (const [, attrs, body] of scripts) {
        const ok = /\bsrc=/.test(attrs) || /type="application\/json"/.test(attrs);
        assert.ok(ok, 'skrip inline eksekusi ditemukan: ' + body.slice(0, 40));
    }
    assert.ok(!/\son[a-z]+=/i.test(html), 'tidak ada atribut event inline');
});

test('XSS: JSON konfigurasi tidak bisa menutup tag script / komentar', () => {
    const evil = '</script><img src=x onerror=alert(1)><!--';
    const out = safeJson({ name: evil, sep: ' ' });
    assert.ok(!out.includes('</script>') && !out.includes('<img') && !out.includes('<!--') && !out.includes(' '));
    assert.equal(JSON.parse(out).name, evil, 'nilai tetap utuh setelah di-parse');
    const html = renderMapPage({ token: 'a'.repeat(43), layers: [{ layer_code: 'x', layer_name: evil, color: '#fff' }], apiKey: '', title: evil });
    assert.ok(!html.includes('<img src=x'), 'judul/layer berbahaya tidak lolos');
});

test('API key Google: hanya dari environment, divalidasi formatnya, tidak ada di repo', async () => {
    assert.equal(googleKey({}), '');
    assert.equal(googleKey({ GOOGLE_MAPS_API_KEY: GOOD_KEY }), GOOD_KEY);
    for (const bad of ['short', 'x"; alert(1); //', 'a b c d e f g h i j k l m n o', `${GOOD_KEY}<script>`, 'A'.repeat(200)]) assert.equal(googleKey({ GOOGLE_MAPS_API_KEY: bad }), '', bad);
    const { g, repo } = await fresh();
    const t = await tokenService.createToken(repo, { purpose: 'google_maps' });
    const withKey = await start([['/gis', createGisMapPageRouter({ getRepo: async () => repo, env: { GOOGLE_MAPS_API_KEY: GOOD_KEY } })]]);
    assert.ok((await get(withKey, `/gis/peta/${t.token}`)).body.includes(GOOD_KEY), 'key dari env dikirim ke halaman bertoken valid');
    assert.equal((await get(withKey, `/gis/peta/${'z'.repeat(43)}`)).body.includes(GOOD_KEY), false, 'key TIDAK bocor ke tautan tidak valid');
    await close(withKey);
    const noKey = await start([['/gis', createGisMapPageRouter({ getRepo: async () => repo, env: {} })]]);
    assert.ok(!(await get(noKey, `/gis/peta/${t.token}`)).body.includes('AIza'));
    await close(noKey);
    // tidak ada key yang tertulis di sumber
    for (const f of ['public/js/gis-public-map.js', 'services/gis/mapPage.js', 'routes/gisMapPage.js', 'public/css/gis-public-map.css']) {
        assert.ok(!/AIza[0-9A-Za-z_-]{20,}/.test(fs.readFileSync(path.join(ROOT, f), 'utf8')), f);
    }
    await g.close();
});

test('token salah/kedaluwarsa/dicabut/tujuan Earth: 404 seragam', async () => {
    const { g, repo } = await fresh();
    const maps = await tokenService.createToken(repo, { purpose: 'google_maps' });
    const earth = await tokenService.createToken(repo, { purpose: 'google_earth' });
    const exp = await tokenService.createToken(repo, { purpose: 'google_maps' });
    const rev = await tokenService.createToken(repo, { purpose: 'google_maps' });
    await g.run(`UPDATE gis_access_tokens SET expires_at = datetime('now','-1 day') WHERE id = ?`, [exp.id]);
    await tokenService.revokeToken(repo, rev.id, 'a');
    const srv = await start([['/gis', createGisMapPageRouter({ getRepo: async () => repo, env: {} })]]);
    const results = await Promise.all([earth.token, exp.token, rev.token, 'x'.repeat(43), '../../etc/passwd', 'abc'].map((t) => get(srv, `/gis/peta/${encodeURIComponent(t)}`)));
    results.forEach((r) => assert.equal(r.status, 404));
    assert.equal(new Set(results.map((r) => r.body)).size, 1, 'isi respons identik');
    assert.equal((await get(srv, `/gis/peta/${maps.token}`)).status, 200);
    await close(srv); await g.close();
});

test('halaman peta memakai API data yang sama dan hanya layer dalam scope token', async () => {
    const { g, repo } = await fresh();
    await repo.upsert({ layer_code: 'odp', feature_code: 'ODP-1', name: 'ODP Satu', geometry: { type: 'Point', coordinates: [109.2, -7.4] }, properties: { capacity: 8, available_ports: 3 } });
    await repo.upsert({ layer_code: 'customers', feature_code: 'C1', name: 'Budi', geometry: { type: 'Point', coordinates: [109.3, -7.4] } });
    const t = await tokenService.createToken(repo, { purpose: 'google_maps', layers: ['odp'] });
    const srv = await start([['/gis', createGisMapPageRouter({ getRepo: async () => repo, env: {} })], ['/api/gis', createGisRouter({ assumeRole: 'super_admin', getRepo: async () => repo })]]);
    const page = await get(srv, `/gis/peta/${t.token}`);
    const cfg = JSON.parse(page.body.match(/<script type="application\/json" id="gis-cfg">([\s\S]*?)<\/script>/)[1]);
    assert.deepEqual(cfg.layers.map((l) => l.code), ['odp'], 'layer di luar scope tidak ada di konfigurasi');
    const data = await new Promise((resolve) => http.get({ host: '127.0.0.1', port: srv.address().port, path: '/api/gis/google-maps/geojson?limit=2000', agent: false, headers: { Authorization: `Bearer ${cfg.token}` } }, (res) => { const c = []; res.on('data', (d) => c.push(d)); res.on('end', () => resolve(JSON.parse(Buffer.concat(c).toString()))); }));
    assert.equal(data.features.length, 1); assert.equal(data.features[0].properties.name, 'ODP Satu');
    assert.ok(data.features[0].properties.navigate_url.startsWith('https://www.google.com/maps/'));
    await close(srv); await g.close();
});

test('pembuatan token google_maps mengembalikan map_url; token Earth tidak', async () => {
    const { g, repo } = await fresh();
    const srv = await start([['/api/gis', createGisRouter({ assumeRole: 'super_admin', getRepo: async () => repo })]]);
    const post = (body) => new Promise((resolve) => {
        const d = JSON.stringify(body);
        const rq = http.request({ host: '127.0.0.1', port: srv.address().port, path: '/api/gis/tokens', method: 'POST', agent: false, headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(d) } }, (res) => { const c = []; res.on('data', (x) => c.push(x)); res.on('end', () => resolve(JSON.parse(Buffer.concat(c).toString()))); });
        rq.write(d); rq.end();
    });
    const m = await post({ purpose: 'google_maps', label: 'Tim' });
    assert.ok(m.map_url.endsWith(`/gis/peta/${m.token}`)); assert.equal(m.network_link_url, null);
    const e = await post({ purpose: 'google_earth' });
    assert.equal(e.map_url, null); assert.ok(e.network_link_url);
    await close(srv); await g.close();
});

test('JS peta valid, tanpa eval/document.write, link eksternal noopener, href dibatasi ke Google Maps', () => {
    const js = fs.readFileSync(path.join(ROOT, 'public/js/gis-public-map.js'), 'utf8');
    assert.doesNotThrow(() => new Function(js));
    assert.ok(!/\beval\(|document\.write\(|new Function\(/.test(js));
    assert.ok(js.includes('noopener noreferrer') && js.includes("indexOf('https://www.google.com/maps/') === 0"));
    assert.ok(js.includes("'Authorization': 'Bearer '"), 'token dikirim lewat header, bukan query');
    assert.ok(!/google-maps\/geojson\?token/.test(js));
    assert.ok(cspHeader().includes('https://maps.googleapis.com'));
});
