const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const helmet = require('helmet');
const http = require('node:http');

const {
    securityHeadersMiddleware,
    createCspReportRouter,
    getRecentCspViolations,
    buildPermissionsPolicy
} = require('../../middleware/securityHeaders');

function startTestServer() {
    const app = express();
    app.set('trust proxy', 'loopback');
    app.use(helmet({
        contentSecurityPolicy: false,
        crossOriginEmbedderPolicy: false,
        hsts: { maxAge: 31536000, includeSubDomains: true },
        noSniff: true,
        frameguard: { action: 'sameorigin' },
        referrerPolicy: { policy: 'strict-origin-when-cross-origin' }
    }));
    app.use(securityHeadersMiddleware);
    app.use('/api/security', createCspReportRouter());

    app.get('/', (req, res) => res.send(`<html><body data-nonce="${res.locals.cspNonce || ''}">home</body></html>`));
    app.get('/admin/login', (req, res) => res.send('<html><body>login</body></html>'));
    app.get('/admin/network/ap/remote/12', (req, res) => res.send('<html><body>ap-ui</body></html>'));
    app.get('/admin/network/olt/remote/6', (req, res) => res.send('<html><body>olt-ui</body></html>'));

    return new Promise((resolve) => {
        const server = app.listen(0, '127.0.0.1', () => {
            resolve({ server, port: server.address().port });
        });
    });
}

function request(port, method, path, headers = {}, body = null) {
    return new Promise((resolve, reject) => {
        const req = http.request({ host: '127.0.0.1', port, method, path, headers }, (res) => {
            let data = '';
            res.on('data', (chunk) => { data += chunk; });
            res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: data }));
        });
        req.on('error', reject);
        if (body) req.write(body);
        req.end();
    });
}

test('All 6 core security headers present in enforce mode (HTTPS via proxy)', async () => {
    const prevMode = process.env.CSP_MODE;
    process.env.CSP_MODE = 'enforce';
    const { server, port } = await startTestServer();
    try {
        const res = await request(port, 'GET', '/admin/login', { 'x-forwarded-proto': 'https' });
        assert.equal(res.status, 200);
        assert.equal(res.headers['x-content-type-options'], 'nosniff');
        assert.equal(res.headers['x-frame-options'], 'SAMEORIGIN');
        assert.equal(res.headers['referrer-policy'], 'strict-origin-when-cross-origin');
        assert.match(res.headers['strict-transport-security'], /max-age=31536000/);
        assert.match(res.headers['strict-transport-security'], /includeSubDomains/i);

        const csp = res.headers['content-security-policy'];
        assert.ok(csp, 'Content-Security-Policy header must be set');
        assert.equal(res.headers['content-security-policy-report-only'], undefined);
        assert.match(csp, /default-src 'self'/);
        assert.match(csp, /object-src 'none'/);
        assert.match(csp, /frame-ancestors 'self'/);
        assert.match(csp, /base-uri 'self'/);
        assert.match(csp, /challenges\.cloudflare\.com/);
        assert.match(csp, /tripay\.co\.id/);
        assert.match(csp, /tile\.openstreetmap\.org/);
        assert.match(csp, /fcm\.googleapis\.com/);
        assert.match(csp, /upgrade-insecure-requests/);
        assert.match(csp, /report-uri \/api\/security\/csp-report/);

        const pp = res.headers['permissions-policy'];
        assert.equal(pp, buildPermissionsPolicy());
        assert.match(pp, /camera=\(self\)/);
        assert.match(pp, /geolocation=\(self\)/);
        assert.match(pp, /fullscreen=\(self\)/);
        assert.match(pp, /microphone=\(\)/);
        assert.match(pp, /usb=\(\)/);
        assert.match(pp, /bluetooth=\(\)/);
    } finally {
        server.close();
        if (prevMode === undefined) delete process.env.CSP_MODE;
        else process.env.CSP_MODE = prevMode;
    }
});

test('HTTP (non-HTTPS) request does not include upgrade-insecure-requests', async () => {
    const prevMode = process.env.CSP_MODE;
    process.env.CSP_MODE = 'enforce';
    const { server, port } = await startTestServer();
    try {
        const res = await request(port, 'GET', '/admin/login');
        assert.ok(res.headers['content-security-policy']);
        assert.doesNotMatch(res.headers['content-security-policy'], /upgrade-insecure-requests/);
    } finally {
        server.close();
        if (prevMode === undefined) delete process.env.CSP_MODE;
        else process.env.CSP_MODE = prevMode;
    }
});

test('CSP_MODE=report-only sends Report-Only header without blocking', async () => {
    const prevMode = process.env.CSP_MODE;
    process.env.CSP_MODE = 'report-only';
    const { server, port } = await startTestServer();
    try {
        const res = await request(port, 'GET', '/admin/login');
        assert.equal(res.headers['content-security-policy'], undefined);
        assert.ok(res.headers['content-security-policy-report-only']);
        assert.ok(res.headers['permissions-policy']);
    } finally {
        server.close();
        if (prevMode === undefined) delete process.env.CSP_MODE;
        else process.env.CSP_MODE = prevMode;
    }
});

test('CSP_MODE=off disables CSP header for instant rollback', async () => {
    const prevMode = process.env.CSP_MODE;
    process.env.CSP_MODE = 'off';
    const { server, port } = await startTestServer();
    try {
        const res = await request(port, 'GET', '/admin/login');
        assert.equal(res.headers['content-security-policy'], undefined);
        assert.equal(res.headers['content-security-policy-report-only'], undefined);
        assert.ok(res.headers['permissions-policy']);
    } finally {
        server.close();
        if (prevMode === undefined) delete process.env.CSP_MODE;
        else process.env.CSP_MODE = prevMode;
    }
});

test('Embedded remote AP/OLT hardware WebUI proxies are exempt from CSP', async () => {
    const prevMode = process.env.CSP_MODE;
    process.env.CSP_MODE = 'enforce';
    const { server, port } = await startTestServer();
    try {
        const apRes = await request(port, 'GET', '/admin/network/ap/remote/12');
        const oltRes = await request(port, 'GET', '/admin/network/olt/remote/6');
        assert.equal(apRes.headers['content-security-policy'], undefined);
        assert.equal(oltRes.headers['content-security-policy'], undefined);
        assert.equal(apRes.headers['x-content-type-options'], 'nosniff');
    } finally {
        server.close();
        if (prevMode === undefined) delete process.env.CSP_MODE;
        else process.env.CSP_MODE = prevMode;
    }
});

test('Public homepage / uses Strict CSP with per-request nonce and NO unsafe-inline in script-src (Grade A+)', async () => {
    const prevMode = process.env.CSP_MODE;
    process.env.CSP_MODE = 'enforce';
    const { server, port } = await startTestServer();
    try {
        const res1 = await request(port, 'GET', '/', { 'x-forwarded-proto': 'https' });
        const res2 = await request(port, 'GET', '/', { 'x-forwarded-proto': 'https' });
        const csp1 = res1.headers['content-security-policy'];
        const csp2 = res2.headers['content-security-policy'];
        assert.ok(csp1 && csp2);

        const scriptDirective1 = csp1.split(';').map((s) => s.trim()).find((s) => s.startsWith('script-src '));
        const scriptDirective2 = csp2.split(';').map((s) => s.trim()).find((s) => s.startsWith('script-src '));
        assert.ok(scriptDirective1 && scriptDirective2);
        assert.doesNotMatch(scriptDirective1, /'unsafe-inline'/);
        assert.doesNotMatch(scriptDirective1, /'unsafe-eval'/);
        assert.match(scriptDirective1, /'nonce-[A-Za-z0-9+/=]+'/);
        assert.notEqual(scriptDirective1, scriptDirective2, 'Nonce must be unique per request');
    } finally {
        server.close();
        if (prevMode === undefined) delete process.env.CSP_MODE;
        else process.env.CSP_MODE = prevMode;
    }
});

test('POST /api/security/csp-report accepts application/csp-report and sanitizes fields', async () => {
    const { server, port } = await startTestServer();
    try {
        const payload = JSON.stringify({
            'csp-report': {
                'document-uri': 'https://mediatechdigital.net/admin/login',
                'effective-directive': 'script-src',
                'blocked-uri': 'https://evil.example/x.js\r\nINJECTED',
                'source-file': 'https://mediatechdigital.net/admin/login',
                'line-number': 42
            }
        });
        const res = await request(port, 'POST', '/api/security/csp-report', {
            'content-type': 'application/csp-report',
            'content-length': Buffer.byteLength(payload)
        }, payload);
        assert.equal(res.status, 204);
        const recent = getRecentCspViolations();
        assert.ok(recent.length >= 1);
        assert.equal(recent[0].effectiveDirective, 'script-src');
        assert.doesNotMatch(recent[0].blockedUri, /[\r\n]/);
    } finally {
        server.close();
    }
});
