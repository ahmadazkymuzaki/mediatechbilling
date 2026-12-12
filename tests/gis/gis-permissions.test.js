const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const express = require('express');
const { openGisDb } = require('../../services/gis/db');
const { GisRepository } = require('../../services/gis/repository');
const permissions = require('../../services/gis/permissions');
const { createGisRouter } = require('../../routes/gisApi');

async function fresh() { const g = await openGisDb(':memory:'); return { g, repo: new GisRepository(g) }; }
function app(repo, session) {
    const a = express(); a.use((req, res, next) => { req.session = session; next(); });
    a.use('/api/gis', createGisRouter({ getRepo: async () => repo })); // tanpa assumeRole: izin murni dari sesi
    return new Promise((r) => { const s = http.createServer(a).listen(0, '127.0.0.1', () => r(s)); });
}
function call(srv, method, p, body) {
    return new Promise((resolve, reject) => {
        const data = body ? JSON.stringify(body) : null;
        const rq = http.request({ host: '127.0.0.1', port: srv.address().port, path: p, method, agent: false, headers: data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {} }, (res) => {
            const c = []; res.on('data', (d) => c.push(d)); res.on('end', () => { const t = Buffer.concat(c).toString(); resolve({ status: res.statusCode, json: (() => { try { return JSON.parse(t); } catch (e) { return null; } })() }); });
        }); rq.on('error', reject); if (data) rq.write(data); rq.end();
    });
}
const close = (s) => new Promise((r) => s.close(r));
const SUPER = { isAdmin: true, adminRole: 'super_admin', adminUser: 'boss' };
const ADMIN = { isAdmin: true, adminRole: 'admin', adminUser: 'andi' };

test('bawaan peran: super_admin semua; admin tanpa token/izin; API token hanya baca+ekspor; NOC & tanpa sesi ditolak', async () => {
    const { g, repo } = await fresh();
    assert.equal(await permissions.can(repo, SUPER, 'gis.token.manage'), true);
    assert.equal(await permissions.can(repo, ADMIN, 'gis.import'), true);
    assert.equal(await permissions.can(repo, ADMIN, 'gis.token.manage'), false);
    assert.equal(await permissions.can(repo, ADMIN, 'gis.permissions.manage'), false);
    assert.equal(await permissions.can(repo, { isApiToken: true, isAdmin: true }, 'gis.export'), true);
    assert.equal(await permissions.can(repo, { isApiToken: true, isAdmin: true }, 'gis.import'), false);
    assert.equal(await permissions.can(repo, { isNoc: true, isAdmin: false }, 'gis.view'), false);
    assert.equal(await permissions.can(repo, { isAdmin: true, adminRole: 'noc' }, 'gis.view'), false);
    assert.equal(await permissions.can(repo, undefined, 'gis.view'), false);
    assert.equal(await permissions.can(repo, ADMIN, 'gis.bukan_izin'), false);
    await g.close();
});

test('API menegakkan izin: admin biasa 403 untuk token/izin, boleh impor/sinkron/ekspor', async () => {
    const { g, repo } = await fresh();
    const srv = await app(repo, ADMIN);
    assert.equal((await call(srv, 'GET', '/api/gis/layers')).status, 200);
    assert.equal((await call(srv, 'GET', '/api/gis/export?format=geojson')).status, 200);
    assert.equal((await call(srv, 'GET', '/api/gis/tokens')).status, 403);
    assert.equal((await call(srv, 'POST', '/api/gis/tokens', { label: 'x' })).status, 403);
    assert.equal((await call(srv, 'DELETE', '/api/gis/tokens/1')).status, 403);
    assert.equal((await call(srv, 'GET', '/api/gis/permissions')).status, 403);
    assert.equal((await call(srv, 'PUT', '/api/gis/permissions', { subject: 'andi', permission: 'gis.token.manage', allowed: true })).status, 403, 'tidak bisa menaikkan izin sendiri');
    const me = (await call(srv, 'GET', '/api/gis/permissions/me')).json;
    assert.equal(me.role, 'admin'); assert.ok(!me.permissions.includes('gis.token.manage'));
    await close(srv); await g.close();
});

test('tanpa sesi admin (mis. NOC) semua endpoint GIS 403', async () => {
    const { g, repo } = await fresh();
    const srv = await app(repo, { isNoc: true, isAdmin: false });
    for (const [m, p] of [['GET', '/api/gis/health'], ['GET', '/api/gis/features'], ['GET', '/api/gis/export'], ['POST', '/api/gis/sync/billing'], ['GET', '/api/gis/jobs'], ['GET', '/api/gis/conflicts'], ['GET', '/api/gis/google-maps/geojson']]) {
        assert.equal((await call(srv, m, p)).status, 403, `${m} ${p}`);
    }
    await close(srv); await g.close();
});

test('super_admin menimpa izin per admin: cabut impor / beri token; dapat dikembalikan ke bawaan; tercatat di audit', async () => {
    const { g, repo } = await fresh();
    const boss = await app(repo, SUPER);
    assert.equal((await call(boss, 'PUT', '/api/gis/permissions', { subject: 'andi', permission: 'gis.import', allowed: false })).status, 200);
    assert.equal((await call(boss, 'PUT', '/api/gis/permissions', { subject: 'andi', permission: 'gis.token.manage', allowed: true })).status, 200);
    assert.equal((await call(boss, 'PUT', '/api/gis/permissions', { subject: 'andi', permission: 'gis.hack', allowed: true })).status, 400);
    assert.equal((await call(boss, 'PUT', '/api/gis/permissions', { subject: '../x;', permission: 'gis.view', allowed: true })).status, 400);
    assert.equal(await permissions.can(repo, ADMIN, 'gis.import'), false);
    assert.equal(await permissions.can(repo, ADMIN, 'gis.token.manage'), true);
    const andi = await app(repo, ADMIN);
    assert.equal((await call(andi, 'GET', '/api/gis/tokens')).status, 200);
    assert.equal((await call(andi, 'POST', '/api/gis/import/00000000-0000-4000-8000-000000000000/apply', {})).status, 403);
    assert.equal((await call(boss, 'PUT', '/api/gis/permissions', { subject: 'andi', permission: 'gis.import', allowed: null })).status, 200);
    assert.equal(await permissions.can(repo, ADMIN, 'gis.import'), true, 'kembali ke bawaan');
    assert.ok((await g.all(`SELECT * FROM gis_audit_logs WHERE action='permission.changed'`)).length >= 3);
    // super_admin tidak bisa mengunci dirinya sendiri
    await call(boss, 'PUT', '/api/gis/permissions', { subject: 'boss', permission: 'gis.permissions.manage', allowed: false });
    assert.equal(await permissions.can(repo, SUPER, 'gis.permissions.manage'), true);
    await close(boss); await close(andi); await g.close();
});
