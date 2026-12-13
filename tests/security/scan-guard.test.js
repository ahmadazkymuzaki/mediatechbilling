const os = require('os');
const path = require('path');
const fs = require('fs');
// Database sementara: JANGAN pernah menyentuh data/billing.db saat tes.
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'scanguard-'));
process.env.DB_PATH = path.join(TMP, 'test.db');

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const express = require('express');
const { createScanGuard, isTrapPath } = require('../../services/scanGuard');

const PUBLIC_IP = '203.0.113.50';

function makeBlocker() {
    const blocks = new Map();
    const calls = [];
    return {
        calls, blocks,
        getBlock: (ip) => { const b = blocks.get(ip); return b && (!b.expiresAtMs || b.expiresAtMs > Date.now()) ? b : null; },
        block: async (a) => { calls.push(a); blocks.set(a.ip, { ...a, expiresAtMs: Date.now() + a.durationMs, createdBy: 'SCAN_GUARD' }); }
    };
}

function startApp({ config = {}, blocker = makeBlocker(), ip = PUBLIC_IP, session = null, logger } = {}) {
    const app = express();
    app.use((req, res, next) => { req.clientIp = (req.headers['x-test-ip'] || ip); if (session) req.session = session; next(); });
    const warns = [];
    const guard = createScanGuard({ config: { mode: 'block', threshold: 20, windowMs: 60000, ...config }, blocker, logger: logger || { warn: (m) => warns.push(m), info() {} } });
    app.use(guard);
    app.get('/ok', (req, res) => res.send('ok'));
    app.get('/admin/secret.zip', (req, res) => res.status(401).send('no'));
    app.use((req, res) => res.status(404).send('nf'));
    return new Promise((r) => { const s = http.createServer(app).listen(0, '127.0.0.1', () => r({ s, guard, blocker, warns })); });
}
const req = (s, p, headers = {}) => new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port: s.address().port, path: p, agent: false, headers }, (res) => {
        const c = []; res.on('data', (d) => c.push(d)); res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(c).toString() }));
    }).on('error', reject);
});
const seq = async (s, paths, headers) => { const out = []; for (const p of paths) out.push((await req(s, p, headers)).status); return out; };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const close = (s) => new Promise((r) => s.close(r));
const dirb = (n, prefix = '/dir') => Array.from({ length: n }, (_, i) => `${prefix}${i}`);

test('simulasi dirb: 404 beruntun melewati ambang -> IP diblokir, permintaan berikutnya 403 + Retry-After', async () => {
    const { s, blocker, guard } = await startApp();
    await seq(s, dirb(25));
    await wait(50);
    assert.equal(blocker.calls.length, 1);
    assert.equal(blocker.calls[0].ip, PUBLIC_IP);
    assert.equal(blocker.calls[0].durationMs, 30 * 60 * 1000, 'blokir pertama 30 menit');
    const r = await req(s, '/ok');
    assert.equal(r.status, 403);
    assert.ok(Number(r.headers['retry-after']) > 0 && Number(r.headers['retry-after']) <= 1800);
    assert.equal(r.headers['cache-control'], 'no-store');
    assert.ok(!r.body.includes(PUBLIC_IP), 'IP tidak ditampilkan');
    assert.ok(guard.stats.rejected >= 1);
    await close(s);
});

test('path jebakan bernilai 5 poin: 4 kali sudah cukup; 1-3 kali tidak memblokir', async () => {
    const a = await startApp();
    await seq(a.s, ['/.env', '/wp-login.php', '/phpmyadmin/index.php']); await wait(30);
    assert.equal(a.blocker.calls.length, 0);
    assert.equal((await req(a.s, '/ok')).status, 200, 'pengunjung salah ketik tidak langsung diblokir');
    await seq(a.s, ['/.git/config']); await wait(30);
    assert.equal(a.blocker.calls.length, 1);
    await close(a.s);
});

test('mode log: hanya mencatat (sekali per 10 menit), tidak pernah memblokir', async () => {
    const { s, blocker, warns } = await startApp({ config: { mode: 'log' } });
    await seq(s, dirb(60)); await wait(50);
    assert.equal(blocker.calls.length, 0);
    assert.equal((await req(s, '/ok')).status, 200);
    assert.equal(warns.filter((w) => w.includes('LOG-ONLY')).length, 1);
    await close(s);
});

test('mode off: tidak melakukan apa pun', async () => {
    const { s, blocker } = await startApp({ config: { mode: 'off' } });
    await seq(s, dirb(40)); await wait(30);
    assert.equal(blocker.calls.length, 0); assert.equal((await req(s, '/ok')).status, 200);
    await close(s);
});

test('dikecualikan: loopback/LAN, allowlist (IP & CIDR), dan sesi yang sedang login', async () => {
    for (const ip of ['127.0.0.1', '::1', '192.168.1.20', '10.5.5.5']) {
        const { s, blocker } = await startApp({ ip }); await seq(s, dirb(40)); await wait(30);
        assert.equal(blocker.calls.length, 0, ip); assert.equal((await req(s, '/ok')).status, 200, ip); await close(s);
    }
    const al = await startApp({ config: { allowlist: ['203.0.113.0/24'] } }); await seq(al.s, dirb(40)); await wait(30);
    assert.equal(al.blocker.calls.length, 0); await close(al.s);
    for (const session of [{ adminUser: 'a' }, { customer_username: 'c' }, { agentId: 3 }, { collectorToken: 't' }, { technicianSessionId: 'x' }]) {
        const lg = await startApp({ session }); await seq(lg.s, dirb(40)); await wait(30);
        assert.equal(lg.blocker.calls.length, 0, JSON.stringify(session)); await close(lg.s);
    }
});

test('SCAN_GUARD_TEST_LOCAL: loopback/LAN ikut dinilai agar bisa diuji dari PC sendiri', async () => {
    const { s, blocker } = await startApp({ ip: '127.0.0.1', config: { testLocal: true } });
    await seq(s, dirb(25)); await wait(30);
    assert.equal(blocker.calls.length, 1);
    await close(s);
});

test('tidak dihitung: aset statis 404, robots/favicon/.well-known, 200 OK, dan 401 pada path berekstensi .zip', async () => {
    const { s, blocker } = await startApp();
    const ignored = [...dirb(15, '/img/x').map((p) => p + '.png'), '/favicon.ico', '/robots.txt', '/.well-known/acme-challenge/abc', '/sitemap.xml'];
    for (let i = 0; i < 3; i++) await seq(s, ignored);
    await seq(s, Array(60).fill('/ok'));
    await seq(s, Array(60).fill('/admin/secret.zip'));
    await wait(30);
    assert.equal(blocker.calls.length, 0);
    await close(s);
});

test('jenjang naik bila kambuh: 30 menit -> 6 jam -> 24 jam', async () => {
    const blocker = makeBlocker();
    const { s } = await startApp({ blocker, config: { threshold: 5 } });
    const durs = [];
    for (let i = 0; i < 4; i++) {
        blocker.blocks.clear();
        await seq(s, dirb(6, `/r${i}_`)); await wait(40);
        durs.push(blocker.calls[i]?.durationMs / 60000);
    }
    assert.deepEqual(durs, [30, 360, 1440, 1440]);
    await close(s);
});

test('buka blokir: setelah blokir dihapus (mis. dari halaman Security) akses pulih', async () => {
    const { s, blocker } = await startApp();
    await seq(s, dirb(25)); await wait(30);
    assert.equal((await req(s, '/ok')).status, 403);
    blocker.blocks.delete(PUBLIC_IP); // setara klik "Buka Blokir"
    assert.equal((await req(s, '/ok')).status, 200);
    await close(s);
});

test('blokir kedaluwarsa otomatis; IP lain tidak terpengaruh', async () => {
    const { s, blocker } = await startApp();
    await seq(s, dirb(25)); await wait(30);
    blocker.blocks.get(PUBLIC_IP).expiresAtMs = Date.now() - 1;
    assert.equal((await req(s, '/ok')).status, 200);
    blocker.blocks.set(PUBLIC_IP, { expiresAtMs: Date.now() + 60000 });
    assert.equal((await req(s, '/ok', { 'x-test-ip': '198.51.100.9' })).status, 200, 'IP lain bebas');
    await close(s);
});

test('pemutus: terlalu banyak IP terblokir sekaligus -> blokir baru dihentikan', async () => {
    const { s, blocker, guard } = await startApp({ config: { maxBlocksPer10Min: 3, threshold: 5 } });
    for (let i = 1; i <= 6; i++) await seq(s, dirb(6, `/b${i}_`), { 'x-test-ip': `198.51.100.${i}` });
    await wait(50);
    assert.equal(blocker.calls.length, 3);
    assert.ok(guard.stats.breakerTrips >= 1);
    await close(s);
});

test('kegagalan penyimpanan blokir tidak merusak respons', async () => {
    const blocker = { getBlock: () => null, block: async () => { throw new Error('db down'); } };
    const { s } = await startApp({ blocker });
    await seq(s, dirb(25)); await wait(30);
    assert.equal((await req(s, '/ok')).status, 200);
    await close(s);
});

test('daftar jebakan: mengenali pola scanner, tidak mengenali path billing yang sah', () => {
    for (const p of ['/.env', '/.git/HEAD', '/wp-login.php', '/WP-ADMIN/', '/phpmyadmin/', '/a/b.php', '/%2e%65nv'.replace('%2e%65nv', '.env'), '/backup.sql', '/xmlrpc.php', '/cgi-bin/x', '/admin/.env', '/api/v1/.git/config', '/x/.DS_Store']) assert.ok(isTrapPath(p), p);
    for (const p of ['/', '/admin/login', '/customer/dashboard', '/api/gis/layers', '/gis/peta/abc', '/.well-known/acme-challenge/x', '/paket-internet', '/uploads/a.jpg', '/register', '/admin/billing/mapping-new']) assert.ok(!isTrapPath(p), p);
});

test('integrasi authSecurityService (DB sementara): blokir tersimpan, terbaca, tidak menimpa blokir manual, bisa dibuka', async () => {
    const { authSecurityService: svc } = require('../../services/authSecurityService');
    await svc.ensureInitialized();
    const ip = '203.0.113.77';
    assert.equal(svc.getScanBlock(ip), null);
    await svc.autoBlockIpFromScan({ ip, reason: 'uji', durationMs: 60000, details: { score: 25 } });
    const b = svc.getScanBlock(ip);
    assert.ok(b && b.createdBy === 'SCAN_GUARD' && b.expiresAtMs > Date.now());
    // blokir manual admin tidak dianggap blokir scan (tidak memengaruhi akses situs umum)
    await svc.manualBlockIp({ ipOrCidr: '203.0.113.88', reason: 'manual', durationMinutes: 5 });
    assert.equal(svc.getScanBlock('203.0.113.88'), null);
    // scan guard tidak menimpa blokir manual
    const kept = await svc.autoBlockIpFromScan({ ip: '203.0.113.88', reason: 'x', durationMs: 1000 });
    assert.notEqual(kept.createdBy, 'SCAN_GUARD');
    // buka lewat jalur yang sama dengan tombol di halaman Security
    const out = await svc.unlockAccountOrLockout(`manual_ip:${ip}`, null);
    assert.equal(out.unlocked, true);
    assert.equal(svc.getScanBlock(ip), null);
});

test('skrip darurat scan-guard-unblock: --list dan membuka hanya blokir SCAN_GUARD', async () => {
    const { execFileSync } = require('child_process');
    const sqlite3 = require('sqlite3');
    const { authSecurityService: svc } = require('../../services/authSecurityService');
    await svc.ensureInitialized();
    await svc.autoBlockIpFromScan({ ip: '203.0.113.99', reason: 'uji cli', durationMs: 600000 });
    await svc.manualBlockIp({ ipOrCidr: '203.0.113.100', reason: 'manual cli', durationMinutes: 10 });
    await wait(200);
    const env = { ...process.env, DATABASE_PATH: process.env.DB_PATH };
    const script = path.join(__dirname, '../../scripts/scan-guard-unblock.js');
    const list = execFileSync(process.execPath, [script, '--list'], { env, encoding: 'utf8' });
    assert.ok(list.includes('203.0.113.99') && !list.includes('203.0.113.100'));
    const done = execFileSync(process.execPath, [script, '203.0.113.99'], { env, encoding: 'utf8' });
    assert.match(done, /1 blokir dibuka/);
    const db = new sqlite3.Database(process.env.DB_PATH);
    const rows = await new Promise((res, rej) => db.all(`SELECT target_value, is_active FROM security_lockouts WHERE target_value IN ('203.0.113.99','203.0.113.100')`, (e, r) => (e ? rej(e) : res(r))));
    db.close();
    assert.equal(rows.find((r) => r.target_value === '203.0.113.99').is_active, 0);
    assert.equal(rows.find((r) => r.target_value === '203.0.113.100').is_active, 1, 'blokir manual tidak tersentuh');
});

test.after(() => { try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (_) {} });
