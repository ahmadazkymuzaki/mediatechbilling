/**
 * Uji deteksi IP client terpusat (tanpa database, tanpa jaringan).
 * Jalankan: node scripts/test-client-ip-resolution.js
 * Skenario A–G sesuai docs/CLIENT_IP_DETECTION_FIX.md + regresi rate limiter.
 */
const assert = require('assert');
const path = require('path');

// Stub modul yang menyentuh DB agar rate limiter dapat diuji tanpa efek samping.
const stub = (rel, exp) => { const p = require.resolve(path.join('..', rel)); require.cache[p] = { id: p, filename: p, loaded: true, exports: exp }; };
stub('config/logger', { warn() {}, info() {}, error() {}, debug() {} });
stub('services/auditService', { logSecurityIncident: async () => {} });

const { resolveTrustedClientIp: R, getClientIp, clientIpMiddleware } = require('../utils/ipSecurityUtils');
const { createRateLimiter } = require('../middleware/security');

const req = (peer, headers = {}) => ({ socket: { remoteAddress: peer }, headers, method: 'POST', originalUrl: '/login', path: '/login' });
const withEnv = (env, fn) => {
    const old = {};
    for (const k of Object.keys(env)) { old[k] = process.env[k]; if (env[k] === undefined) delete process.env[k]; else process.env[k] = env[k]; }
    try { return fn(); } finally { for (const k of Object.keys(old)) { if (old[k] === undefined) delete process.env[k]; else process.env[k] = old[k]; } }
};
const NO = { TRUSTED_PROXY_IPS: undefined, TRUSTED_CF_CONNECTING_IP: undefined };
let n = 0;
const t = (name, fn) => { fn(); n++; console.log('  ok  ' + name); };

console.log('Deteksi IP client');
t('A. WiFi lokal: Nginx loopback meneruskan IP LAN klien', () => withEnv(NO, () => {
    assert.strictEqual(R(req('127.0.0.1', { 'x-real-ip': '192.168.50.23', 'x-forwarded-for': '192.168.50.23' })), '192.168.50.23');
}));
t('B. Mobile data: IP publik dari X-Real-IP, bukan IP proxy', () => withEnv(NO, () => {
    assert.strictEqual(R(req('::ffff:127.0.0.1', { 'x-real-ip': '114.122.5.5', 'x-forwarded-for': '114.122.5.5' })), '114.122.5.5');
}));
t('B2. Peer LAN tidak tepercaya (TRUSTED_PROXY_IPS kosong): header diabaikan, IP peer dicatat', () => withEnv(NO, () => {
    assert.strictEqual(R(req('192.168.50.10', { 'x-real-ip': '114.122.5.5' })), '192.168.50.10');
}));
t('B3. Proxy LAN 192.168.50.10 didaftarkan: IP asli dipakai', () => withEnv({ ...NO, TRUSTED_PROXY_IPS: '192.168.50.10' }, () => {
    assert.strictEqual(R(req('192.168.50.10', { 'x-real-ip': '114.122.5.5' })), '114.122.5.5');
    assert.strictEqual(R(req('::ffff:192.168.50.10', { 'x-forwarded-for': '114.122.5.5' })), '114.122.5.5');
}));
t('B4. CIDR proxy tepercaya; host lain di LAN tetap tidak dipercaya', () => withEnv({ ...NO, TRUSTED_PROXY_IPS: '192.168.50.8/30' }, () => {
    assert.strictEqual(R(req('192.168.50.10', { 'x-real-ip': '114.122.5.5' })), '114.122.5.5');
    assert.strictEqual(R(req('192.168.50.77', { 'x-real-ip': '9.9.9.9' })), '192.168.50.77');
}));
t('C1. Cloudflare dimatikan (default): CF-Connecting-IP diabaikan', () => withEnv(NO, () => {
    assert.strictEqual(R(req('127.0.0.1', { 'cf-connecting-ip': '9.9.9.9', 'x-real-ip': '114.122.5.5' })), '114.122.5.5');
}));
t('C2. Cloudflare diaktifkan + peer tepercaya: CF-Connecting-IP dipakai', () => withEnv({ ...NO, TRUSTED_CF_CONNECTING_IP: 'true' }, () => {
    assert.strictEqual(R(req('127.0.0.1', { 'cf-connecting-ip': '114.122.5.5', 'x-real-ip': '127.0.0.1' })), '114.122.5.5');
}));
t('C3. Cloudflare diaktifkan tetapi peer publik (bypass origin): CF-Connecting-IP palsu ditolak', () => withEnv({ ...NO, TRUSTED_CF_CONNECTING_IP: 'true' }, () => {
    assert.strictEqual(R(req('203.0.113.50', { 'cf-connecting-ip': '9.9.9.9' })), '203.0.113.50');
}));
t('C4. CF-Connecting-IP tidak valid diabaikan', () => withEnv({ ...NO, TRUSTED_CF_CONNECTING_IP: 'true' }, () => {
    assert.strictEqual(R(req('127.0.0.1', { 'cf-connecting-ip': 'not-an-ip', 'x-real-ip': '114.122.5.5' })), '114.122.5.5');
}));
t('D. Direct origin dari internet: semua header dipalsukan, IP peer yang dicatat', () => withEnv(NO, () => {
    assert.strictEqual(R(req('203.0.113.50', { 'x-forwarded-for': '1.1.1.1, 8.8.8.8', 'x-real-ip': '1.1.1.1', 'cf-connecting-ip': '9.9.9.9', 'true-client-ip': '7.7.7.7' })), '203.0.113.50');
}));
t('E1. XFF palsu di depan, Nginx menambahkan IP asli di kanan: hop kanan yang dipakai', () => withEnv(NO, () => {
    assert.strictEqual(R(req('127.0.0.1', { 'x-forwarded-for': '1.1.1.1, 8.8.8.8, 114.122.5.5' })), '114.122.5.5');
}));
t('E2. Rantai proxy tepercaya dilewati dari kanan', () => withEnv({ ...NO, TRUSTED_PROXY_IPS: '192.168.50.10' }, () => {
    assert.strictEqual(R(req('127.0.0.1', { 'x-forwarded-for': '6.6.6.6, 114.122.5.5, 192.168.50.10' })), '114.122.5.5');
}));
t('E3. Header IP private palsu dari klien publik tidak berpengaruh', () => withEnv(NO, () => {
    assert.strictEqual(R(req('198.51.100.9', { 'x-forwarded-for': '192.168.50.10', 'x-real-ip': '10.0.0.1' })), '198.51.100.9');
}));
t('F. Tanpa header forwarded: fallback aman ke IP peer, tidak mengarang IP', () => withEnv(NO, () => {
    assert.strictEqual(R(req('127.0.0.1', {})), '127.0.0.1');
    assert.strictEqual(R(req('203.0.113.50', {})), '203.0.113.50');
    assert.strictEqual(R({ headers: {}, ip: '::ffff:203.0.113.9' }), '203.0.113.9');
    assert.strictEqual(R({ headers: {} }), '0.0.0.0');
}));
t('G. IPv6, IPv4-mapped, dan IP dengan port', () => withEnv(NO, () => {
    assert.strictEqual(R(req('::1', { 'x-real-ip': '2001:DB8::1' })), '2001:db8::1');
    assert.strictEqual(R(req('127.0.0.1', { 'x-real-ip': '::ffff:114.122.5.5' })), '114.122.5.5');
    assert.strictEqual(R(req('127.0.0.1', { 'x-real-ip': '[2001:db8::7]:443' })), '2001:db8::7');
    assert.strictEqual(R(req('2001:db8::50', { 'x-real-ip': '1.1.1.1' })), '2001:db8::50');
    assert.strictEqual(R(req('127.0.0.1', { 'x-forwarded-for': 'garbage, 114.122.5.5' })), '114.122.5.5');
}));
t('H. getClientIp & middleware memakai hasil resolver yang sama', () => withEnv(NO, () => {
    const r = req('127.0.0.1', { 'x-real-ip': '114.122.5.5' });
    clientIpMiddleware(r, {}, () => {});
    assert.strictEqual(r.clientIp, '114.122.5.5');
    assert.strictEqual(getClientIp(r), '114.122.5.5');
}));

console.log('Rate limiter (regresi)');
const limiterTest = () => withEnv(NO, () => {
    const lim = createRateLimiter({ windowMs: 60000, max: 3, keyPrefix: 't' });
    const res = { setHeader() {}, status() { return this; }, json() {}, send() {} };
    let passed = 0;
    // Klien publik merotasi XFF palsu tetapi IP peer sama -> tetap dibatasi.
    for (let i = 0; i < 6; i++) lim({ ...req('203.0.113.77', { 'x-forwarded-for': `10.0.0.${i}`, accept: 'application/json' }), xhr: true }, res, () => passed++);
    assert.strictEqual(passed, 3, 'XFF palsu tidak boleh melewati rate limit');
    // IP lain tetap bisa lewat.
    let other = 0;
    lim(req('203.0.113.78', {}), res, () => other++);
    assert.strictEqual(other, 1);
});
t('Rotasi XFF palsu tidak melewati rate limit; klien lain tidak terdampak', limiterTest);

console.log(`\n${n} tes lulus`);
