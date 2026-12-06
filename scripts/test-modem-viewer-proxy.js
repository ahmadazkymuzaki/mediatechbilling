/**
 * End-to-End Automated Test Suite — Server-Side Modem Viewer Reverse Proxy
 * MediaTech Billing (/admin/modem-proxy)
 *
 * Covers all mandatory verification scenarios:
 * - Test A: Billing Server & Modem on same LAN subnet (real private IPv4 interface)
 * - Test B: Admin from outside the network (Playwright browser strictly blocked from
 *           making ANY direct connection to 192.168.x.x / 10.x.x.x / 172.x.x.x — all
 *           HTML, CSS, SVG, AJAX, WebSocket & New Tab traffic proven to flow 100% via Billing Server!)
 * - Test C: Full Modem UI Interaction:
 *           * HTTP 302 redirect on entry (/ -> /login.asp)
 *           * Form login POST with Referer CSRF check & Set-Cookie isolation
 *           * Multi-resource loading (CSS url(), SVG logo, external JS)
 *           * Page navigation (/index.asp -> /html/wlan.asp) & Wi-Fi SSID save POST
 *           * Fetch JSON API & raw text/plain XHR POST (MikroTik/TP-Link style)
 *           * Live WebSocket upgrade & message exchange through /admin/modem-proxy/ws/:sid/...
 *           * HTTP 401 Basic Auth modem bridge (TP-Link/FiberHome legacy style)
 * - Test D: Logout Modem terminates server session, invalidates New Tab & subsequent requests (410),
 *           writes audit log, and leaks zero passwords/cookies in logs
 * - Test E: Security:
 *           * Unauthenticated, Technician, Customer, and NOC roles denied
 *           * SSRF targets (127.0.0.1, 169.254.169.254, 0.0.0.0, 8.8.8.8, octal IP, hostname, SSH/MySQL/RouterOS ports) blocked
 *           * Malicious modem 302 redirect to cloud metadata 169.254.169.254 blocked
 *           * Cross-Admin session isolation (Admin #2 blocked with 403 from Admin #1's sessionId)
 */
require('dotenv').config();
process.env.NODE_ENV = 'test';

const assert = require('assert');
const crypto = require('crypto');
const http = require('http');
const os = require('os');
const path = require('path');
const request = require('supertest');
const { chromium } = require('@playwright/test');
const { createQaApp } = require('./test-enterprise-saas-redesign');
const adminModemProxyRouter = require('../routes/adminModemProxy');
const { validateModemTarget } = require('../services/modemProxyService');
const { dbAll } = require('../services/dbService');

const ARTIFACT_DIR = 'C:/Users/ahmad/.gemini/antigravity/brain/0adc2198-459e-4895-bbf2-3a93e6240867';

function pickHostPrivateLanIp() {
    const nets = os.networkInterfaces();
    for (const list of Object.values(nets)) {
        for (const entry of (list || [])) {
            if (entry && entry.family === 'IPv4' && !entry.internal) {
                const check = validateModemTarget(entry.address, 8080);
                if (check.valid) return entry.address;
            }
        }
    }
    throw new Error('Host machine needs at least one active RFC1918 IPv4 interface to bind simulated LAN modem');
}

async function launchBrowser() {
    for (const opts of [
        { headless: true, channel: 'msedge' },
        { headless: true, channel: 'chrome' },
        { headless: true }
    ]) {
        try {
            return await chromium.launch(opts);
        } catch (_) {}
    }
    throw new Error('Unable to launch Chromium/Edge for Modem Viewer E2E test');
}

/**
 * Starts a realistic simulated ONT/Router Web Management Server on `lanIp`
 * featuring 302 redirects, Referer CSRF checks, Cookie auth, CSS/SVG assets,
 * settings form POST, JSON + raw text/plain APIs, SSRF redirect trap, and RFC 6455 WebSocket!
 */
async function startSimulatedOntServer(lanIp) {
    const state = {
        ssid: 'ZTE_2.4G_Default',
        validCookie: 'ONT_SID=secret_zte_cookie_998877',
        directBrowserHits: 0
    };

    const svgLogo = `<svg xmlns="http://www.w3.org/2000/svg" width="120" height="36" viewBox="0 0 120 36">
      <rect width="120" height="36" rx="6" fill="#0B5ED7"/>
      <text x="60" y="23" font-family="Arial" font-size="14" font-weight="bold" fill="#FFFFFF" text-anchor="middle">ZXHN F670L</text>
    </svg>`;

    const server = http.createServer((req, res) => {
        const u = new URL(req.url, `http://${lanIp}`);
        const p = u.pathname;
        const cookies = String(req.headers.cookie || '');
        const isAuthed = cookies.includes(state.validCookie);

        // Root redirects to /login.asp (like real ZTE/Huawei/TP-Link)
        if (req.method === 'GET' && p === '/') {
            res.writeHead(302, { Location: `http://${lanIp}:${server.address().port}${isAuthed ? '/index.asp' : '/login.asp'}` });
            return res.end();
        }

        // Static CSS with relative url()
        if (req.method === 'GET' && p === '/css/ont.css') {
            res.writeHead(200, { 'Content-Type': 'text/css' });
            return res.end(`
                body { font-family: Arial, sans-serif; background: #f4f6fb; margin: 0; padding: 20px; color: #1e293b; }
                .ont-card { background: #fff; border: 1px solid #cbd5e1; border-radius: 8px; padding: 18px; max-width: 640px; margin: 0 auto; }
                .ont-banner { background-image: url('../img/logo.svg'); background-repeat: no-repeat; min-height: 40px; padding-left: 136px; display: flex; align-items: center; font-weight: bold; }
            `);
        }

        if (req.method === 'GET' && p === '/img/logo.svg') {
            res.writeHead(200, { 'Content-Type': 'image/svg+xml' });
            return res.end(svgLogo);
        }

        if (req.method === 'GET' && p === '/js/ont.js') {
            res.writeHead(200, { 'Content-Type': 'application/javascript' });
            return res.end(`
                function checkURL(url) { return String(url || '').length > 0; }
                function buildZteMenuHtml(src) {
                    var mask = { style: {} };
                    mask.style.background = "black";
                    var temp = '<img src="img/logo.svg">' + "style=\\"background:url(" + src + ");\\">";
                    return checkURL(temp);
                }
                if (top != self) { top.document.title = 'ZXHN F670L Ready'; }
                window.__ontScriptLoaded = buildZteMenuHtml('/img/logo.svg');
            `);
        }

        if (req.method === 'GET' && p === '/login.asp') {
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Server': 'Mini web server 1.0 ZTE corp' });
            return res.end(`<!DOCTYPE html>
<html>
<head>
  <title>ZXHN F670L Login</title>
  <link rel="stylesheet" href="/css/ont.css">
  <script src="/js/ont.js"></script>
</head>
<body>
  <div class="ont-card">
    <div class="ont-banner">ZTE ZXHN F670L GPON ONT</div>
    <img id="ontLogoImg" src="http://${lanIp}:${server.address().port}/img/logo.svg" alt="ONT Logo">
    <h3 id="pageHeading">Login Administrator Modem</h3>
    <form id="ontLoginForm" method="POST" action="/goform/login">
      <input type="text" id="Frm_Username" name="Frm_Username" value="">
      <input type="password" id="Frm_Password" name="Frm_Password" value="">
      <button type="submit" id="LoginId">Log In</button>
    </form>
  </div>
  <script>
    function checkURL(url) { return !!url; }
    function zteInlineMenuCheck(src) {
      var mask = { style: {} };
      mask.style.background = "black";
      var h = "<div style=\\"background:url(" + src + ");\\"><img src=\\"img/logo.svg\\"></div>";
      return checkURL(h);
    }
    window.__zteInlineMenuOk = zteInlineMenuCheck('img/logo.svg');
  </script>
</body>
</html>`);
        }

        if (req.method === 'POST' && p === '/goform/login') {
            // Strict router CSRF Referer validation (ensures proxy rewrote Referer to modem IP!)
            const ref = String(req.headers.referer || '');
            if (!ref.startsWith(`http://${lanIp}`)) {
                res.writeHead(403, { 'Content-Type': 'text/plain' });
                return res.end('CSRF Referer Mismatch: ' + ref);
            }
            let body = '';
            req.on('data', (c) => body += c);
            req.on('end', () => {
                const params = new URLSearchParams(body);
                if (params.get('Frm_Username') === 'admin' && params.get('Frm_Password') === 'Telkomdso123') {
                    res.writeHead(302, {
                        'Set-Cookie': `${state.validCookie}; Path=/; HttpOnly`,
                        'Location': '/index.asp'
                    });
                    return res.end();
                }
                res.writeHead(302, { Location: '/login.asp?err=1' });
                return res.end();
            });
            return;
        }

        // Protected pages require isolated modem cookie!
        if (!isAuthed) {
            res.writeHead(302, { Location: '/login.asp' });
            return res.end();
        }

        if (req.method === 'GET' && p === '/index.asp') {
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
            return res.end(`<!DOCTYPE html>
<html>
<head>
  <title>ZXHN F670L Status</title>
  <link rel="stylesheet" href="/css/ont.css">
</head>
<body>
  <div class="ont-card">
    <h2 id="dashHeading">PON Optical & WAN Status</h2>
    <div id="opticalBox">Loading...</div>
    <div id="rawRpcBox">Waiting...</div>
    <div id="wsStatusBox">WS_INIT</div>
    <p>Active SSID: <strong id="currentSsidText">${state.ssid}</strong></p>
    <a id="navWlanLink" href="/html/wlan.asp">Buka Pengaturan WLAN</a>
  </div>
  <script>
    fetch('/api/optical-info')
      .then(r => r.json())
      .then(d => { document.getElementById('opticalBox').textContent = 'RX:' + d.rxPower + ' | WAN:' + d.wanIp; });

    var xhr = new XMLHttpRequest();
    xhr.open('POST', 'http://${lanIp}:${server.address().port}/jsproxy/rpc', true);
    xhr.setRequestHeader('Content-Type', 'text/plain');
    xhr.onload = function() { document.getElementById('rawRpcBox').textContent = xhr.responseText; };
    xhr.send('RAW_MIKROTIK_STYLE_FRAME:GET_UPTIME');

    try {
      var ws = new WebSocket('ws://${lanIp}:${server.address().port}/ws/pon');
      ws.onmessage = function(ev) { document.getElementById('wsStatusBox').textContent = ev.data; };
    } catch (e) {
      document.getElementById('wsStatusBox').textContent = 'WS_ERR:' + e.message;
    }
  </script>
</body>
</html>`);
        }

        if (req.method === 'GET' && p === '/api/optical-info') {
            // Unformatted raw JSON without `success` key — verifies responseFormatter doesn't corrupt it!
            res.writeHead(200, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ rxPower: '-18.42 dBm', txPower: '2.15 dBm', wanIp: '10.88.12.45' }));
        }

        if (req.method === 'POST' && p === '/jsproxy/rpc') {
            let raw = '';
            req.on('data', (c) => raw += c);
            req.on('end', () => {
                res.writeHead(200, { 'Content-Type': 'text/plain' });
                res.end(raw === 'RAW_MIKROTIK_STYLE_FRAME:GET_UPTIME' ? 'RPC_OK:14d_06h' : 'RPC_BAD:' + raw);
            });
            return;
        }

        if (req.method === 'GET' && p === '/html/wlan.asp') {
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
            return res.end(`<!DOCTYPE html>
<html>
<head><title>WLAN Settings</title><link rel="stylesheet" href="../css/ont.css"></head>
<body>
  <div class="ont-card">
    <h3 id="wlanHeading">Konfigurasi SSID Wi-Fi</h3>
    <form method="POST" action="/goform/setWlan">
      <input type="text" id="ssidField" name="ESSID" value="${state.ssid}">
      <button type="submit" id="saveWlanBtn">Simpan SSID</button>
    </form>
  </div>
</body>
</html>`);
        }

        if (req.method === 'POST' && p === '/goform/setWlan') {
            let body = '';
            req.on('data', (c) => body += c);
            req.on('end', () => {
                const sp = new URLSearchParams(body);
                if (sp.get('ESSID')) state.ssid = sp.get('ESSID');
                res.writeHead(302, { Location: '/index.asp' });
                res.end();
            });
            return;
        }

        // Malicious SSRF redirect endpoint for Test E
        if (p === '/evil-ssrf-redirect') {
            res.writeHead(302, { Location: 'http://169.254.169.254/latest/meta-data/' });
            return res.end();
        }

        res.writeHead(404, { 'Content-Type': 'text/plain' });
        res.end('ONT 404');
    });

    // RFC 6455 WebSocket responder on /ws/pon
    server.on('upgrade', (req, socket) => {
        const cookies = String(req.headers.cookie || '');
        if (!cookies.includes(state.validCookie)) {
            socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
            socket.destroy();
            return;
        }
        const key = req.headers['sec-websocket-key'];
        const accept = crypto
            .createHash('sha1')
            .update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')
            .digest('base64');

        socket.write(
            'HTTP/1.1 101 Switching Protocols\r\n' +
            'Upgrade: websocket\r\n' +
            'Connection: Upgrade\r\n' +
            `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
        );

        // Send a single unmasked text frame: "PON_WS_LIVE_OK"
        const payload = Buffer.from('PON_WS_LIVE_OK', 'utf8');
        const frame = Buffer.concat([Buffer.from([0x81, payload.length]), payload]);
        socket.write(frame);
    });

    await new Promise((resolve) => server.listen(0, lanIp, resolve));
    return { server, port: server.address().port, state };
}

/**
 * Simulated legacy TP-Link HTTP Basic Auth (401 WWW-Authenticate) modem
 */
async function startBasicAuthModemServer(lanIp) {
    const expected = 'Basic ' + Buffer.from('admin:tplink123').toString('base64');
    const server = http.createServer((req, res) => {
        if (req.headers.authorization !== expected) {
            res.writeHead(401, {
                'WWW-Authenticate': 'Basic realm="TP-Link Wireless N Router WR840N"',
                'Content-Type': 'text/html'
            });
            return res.end('<h1>401 Unauthorized</h1>');
        }
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end('<!DOCTYPE html><html><head><title>TL-WR840N</title></head><body><h2 id="tplinkOk">TP-Link TL-WR840N Management Ready</h2></body></html>');
    });
    await new Promise((resolve) => server.listen(0, lanIp, resolve));
    return { server, port: server.address().port };
}

async function run() {
    let checks = 0;
    const ok = (msg) => {
        checks++;
        console.log(`  ✅ [${checks}] ${msg}`);
    };

    console.log('\n🚀 Starting End-to-End Modem Viewer Reverse Proxy & Security QA Suite...\n');

    const lanIp = pickHostPrivateLanIp();
    const ont = await startSimulatedOntServer(lanIp);
    const basicModem = await startBasicAuthModemServer(lanIp);

    const app = createQaApp();
    const billingServer = http.createServer(app);
    adminModemProxyRouter.attachModemProxyUpgrade(billingServer, app.__sessionMiddleware);
    await new Promise((resolve) => billingServer.listen(0, '127.0.0.1', resolve));
    const billingPort = billingServer.address().port;
    const billingBaseUrl = `http://127.0.0.1:${billingPort}`;

    let browser = null;
    try {
        // =====================================================================
        // TEST E (Part 1) — RBAC, SSRF, ALLOWLIST & CROSS-ADMIN ISOLATION
        // =====================================================================
        // 1. Unauthenticated blocked
        const unauthRes = await request(billingBaseUrl).post('/admin/modem-proxy/connect').send({ ip: lanIp, port: ont.port });
        assert([302, 401, 403].includes(unauthRes.status), `Unauthenticated user must be rejected, got ${unauthRes.status}`);

        // 2. Technician, Customer, and NOC roles blocked
        for (const forbiddenRole of ['technician', 'customer', 'noc']) {
            const rAgent = request.agent(billingBaseUrl);
            await rAgent.post('/__qa_login').send({ role: forbiddenRole }).expect(200);
            const rPage = await rAgent.get('/admin/modem-proxy');
            assert([302, 401, 403].includes(rPage.status), `Role "${forbiddenRole}" must be blocked from /admin/modem-proxy`);
            const rConn = await rAgent.post('/admin/modem-proxy/connect').send({ ip: lanIp, port: ont.port });
            assert([302, 401, 403].includes(rConn.status), `Role "${forbiddenRole}" must be blocked from POST /connect`);
        }
        ok('Test E.1 — RBAC enforced: Unauthenticated, Technician, Customer, and NOC accounts denied access');

        // 3. SSRF & Allowlist validation with Super Admin session
        const admin1 = request.agent(billingBaseUrl);
        await admin1.post('/__qa_login').send({ role: 'super_admin' }).expect(200);

        const ssrfCases = [
            { ip: '127.0.0.1', port: 80, expectStatus: 403, desc: 'Loopback 127.0.0.1' },
            { ip: '169.254.169.254', port: 80, expectStatus: 403, desc: 'Cloud Metadata 169.254.169.254' },
            { ip: '0.0.0.0', port: 80, expectStatus: 403, desc: 'Zero network 0.0.0.0' },
            { ip: '8.8.8.8', port: 80, expectStatus: 403, desc: 'Public IP 8.8.8.8 outside allowlist' },
            { ip: '224.0.0.1', port: 80, expectStatus: 403, desc: 'Multicast 224.0.0.1' },
            { ip: 'localhost', port: 80, expectStatus: 400, desc: 'Hostname localhost' },
            { ip: '0177.0.0.1', port: 80, expectStatus: 400, desc: 'Octal IP bypass 0177.0.0.1' },
            { ip: '192.168.999.1', port: 80, expectStatus: 400, desc: 'Out-of-range octet 999' },
            { ip: lanIp, port: 22, expectStatus: 403, desc: 'Blocked SSH port 22' },
            { ip: lanIp, port: 3306, expectStatus: 403, desc: 'Blocked MySQL port 3306' },
            { ip: lanIp, port: 7557, expectStatus: 403, desc: 'Blocked GenieACS NBI port 7557' },
            { ip: lanIp, port: 8728, expectStatus: 403, desc: 'Blocked MikroTik API port 8728' }
        ];

        for (const tc of ssrfCases) {
            const r = await admin1.post('/admin/modem-proxy/connect').send({ ip: tc.ip, port: tc.port });
            assert.strictEqual(r.status, tc.expectStatus, `SSRF check failed for ${tc.desc}: expected ${tc.expectStatus}, got ${r.status}`);
            assert.strictEqual(r.body.success, false);
        }
        ok(`Test E.2 — All ${ssrfCases.length} SSRF, cloud metadata, public IP, octal/hostname, and sensitive port attacks blocked`);

        // 4. Cross-Admin Session Isolation + Malicious 302 SSRF Redirect Blocking
        const conn1 = await admin1
            .post('/admin/modem-proxy/connect')
            .send({ ip: lanIp, port: ont.port, customerName: 'Pelanggan Isolasi Admin' })
            .expect(200);
        assert(conn1.body.success && conn1.body.session.sessionId);
        const sid1 = conn1.body.session.sessionId;

        const admin2 = request.agent(billingBaseUrl);
        await admin2.post('/__qa_login').send({ role: 'admin_secondary' }).expect(200);

        const hijackGet = await admin2.get(`/admin/modem-proxy/session/${sid1}/login.asp`);
        assert.strictEqual(hijackGet.status, 403, 'Admin #2 must receive 403 when accessing Admin #1 session');

        const hijackLogout = await admin2.post(`/admin/modem-proxy/session/${sid1}/logout`);
        assert.strictEqual(hijackLogout.status, 403, 'Admin #2 must receive 403 when attempting to logout Admin #1 session');

        // Login on sid1 to test malicious 302 redirect inside authenticated modem
        await admin1
            .post(`/admin/modem-proxy/session/${sid1}/goform/login`)
            .set('Content-Type', 'application/x-www-form-urlencoded')
            .send('Frm_Username=admin&Frm_Password=Telkomdso123')
            .expect(302);

        const evilRedir = await admin1.get(`/admin/modem-proxy/session/${sid1}/evil-ssrf-redirect`);
        assert.strictEqual(evilRedir.status, 403, '302 Redirect from modem to 169.254.169.254 must be blocked with 403');
        await admin1.post(`/admin/modem-proxy/session/${sid1}/logout`).expect(200);
        ok('Test E.3 — Cross-Admin session hijack (403) & upstream 302 SSRF redirect to 169.254.169.254 blocked');

        // =====================================================================
        // TEST A, B, C, D — FULL BROWSER E2E (EXTERNAL ADMIN -> BILLING -> MODEM)
        // =====================================================================
        browser = await launchBrowser();
        const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });

        // CRITICAL FOR TEST B: Block the Admin Browser from making ANY direct request to private LAN IPs!
        // This mathematically proves the Admin can be on 4G/external internet with zero route to 192.168.x.x!
        let blockedDirectLanAttempts = 0;
        await context.route('**/*', (route) => {
            const reqUrl = route.request().url();
            try {
                const parsed = new URL(reqUrl);
                if (parsed.hostname === lanIp || /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(parsed.hostname)) {
                    blockedDirectLanAttempts++;
                    return route.abort('addressunreachable');
                }
            } catch (_) {}
            return route.continue();
        });

        const page = await context.newPage();
        await page.goto(`${billingBaseUrl}/admin/login`, { waitUntil: 'domcontentloaded' });
        await page.evaluate(async () => {
            await fetch('/__qa_login', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ role: 'super_admin' })
            });
        });

        await page.goto(`${billingBaseUrl}/admin/modem-proxy`, { waitUntil: 'domcontentloaded' });
        // Normalize parent html & body zoom=0.75 for deterministic CDP iframe coordinate hit-testing in headless Chromium
        await page.addStyleTag({ content: 'html, body { zoom: 1 !important; }' });
        await page.fill('#ipInput', lanIp);
        await page.fill('#portInput', String(ont.port));
        await page.fill('#nameInput', 'Budi Santoso - ODP Kalisalak');

        // Test Server-Side Ping button
        await page.click('#btnPing');
        await page.waitForSelector('#pingResultCard.visible', { timeout: 8000 });
        const pingText = await page.textContent('#pingResultBody');
        assert(pingText.includes('Reachable') && pingText.includes('ms'), `Unexpected ping output: ${pingText}`);
        ok(`Test A & Ping — Server-side Ping succeeded (${pingText.trim()})`);

        // Click Connect -> Billing Server probes ONT & loads login page inside #modemFrame
        await page.click('#btnConnect');
        await page.waitForFunction(() => {
            const st = document.getElementById('statusText');
            return st && st.textContent.trim() === 'Terhubung';
        }, { timeout: 12000 });

        const modemFrame = page.frame({ url: /\/admin\/modem-proxy\/session\// });
        assert(modemFrame, 'Modem iframe did not load /admin/modem-proxy/session/<id>/ URL');

        await modemFrame.waitForSelector('#ontLoginForm', { timeout: 8000 });
        const loginHeading = await modemFrame.textContent('#pageHeading');
        assert.strictEqual(loginHeading.trim(), 'Login Administrator Modem');

        // Verify image & external JS inside modem loaded through proxy with zero direct LAN hits
        const imgNaturalWidth = await modemFrame.evaluate(() => document.getElementById('ontLogoImg').naturalWidth);
        const jsLoaded = await modemFrame.evaluate(() => Boolean(window.__ontScriptLoaded && window.__zteInlineMenuOk));
        assert(imgNaturalWidth > 0, 'Modem SVG logo failed to load through reverse proxy');
        assert(jsLoaded, 'Modem external JS failed to load through reverse proxy');
        assert.strictEqual(blockedDirectLanAttempts, 0, `Browser leaked ${blockedDirectLanAttempts} direct requests to LAN IP!`);

        await page.screenshot({ path: path.join(ARTIFACT_DIR, 'modem_viewer_login_screen.png') });
        ok('Test A & B — External Admin loaded ONT Login UI, CSS, SVG logo, and JS 100% via Billing Server (0 direct LAN requests)');

        // TEST C: Login to Modem -> Redirect -> Cookie Session -> JSON Fetch + Raw XHR + WebSocket -> Navigate & Save Form
        const fLoc = page.frameLocator('#modemFrame');
        await fLoc.locator('#Frm_Username').fill('admin');
        await fLoc.locator('#Frm_Password').fill('Telkomdso123');
        await fLoc.locator('#LoginId').click();
        await fLoc.locator('#dashHeading').waitFor({ state: 'visible', timeout: 10000 });

        await modemFrame.waitForFunction(() => {
            const opt = document.getElementById('opticalBox');
            const rpc = document.getElementById('rawRpcBox');
            const ws = document.getElementById('wsStatusBox');
            return opt && opt.textContent.includes('-18.42 dBm')
                && rpc && rpc.textContent === 'RPC_OK:14d_06h'
                && ws && ws.textContent === 'PON_WS_LIVE_OK';
        }, { timeout: 8000 });

        ok('Test C.1 — Modem form login, cookie session, JSON fetch(), raw text/plain XHR, and live WebSocket tunnel verified');

        // Navigate inside modem to WLAN settings & update SSID
        await fLoc.locator('#navWlanLink').click();
        await fLoc.locator('#wlanHeading').waitFor({ state: 'visible', timeout: 10000 });
        await fLoc.locator('#ssidField').fill('MediaTech_Fiber_5G');
        await fLoc.locator('#saveWlanBtn').click();
        await fLoc.locator('#currentSsidText').waitFor({ state: 'visible', timeout: 10000 });
        const updatedSsid = await fLoc.locator('#currentSsidText').textContent();
        assert.strictEqual(updatedSsid.trim(), 'MediaTech_Fiber_5G');

        await page.screenshot({ path: path.join(ARTIFACT_DIR, 'modem_viewer_authenticated_dashboard.png') });
        ok('Test C.2 — Multi-page modem navigation & Wi-Fi SSID configuration POST persisted cleanly');

        // Verify "Tab Baru" opens proxied session URL (NOT local LAN IP) and shares authenticated modem session
        const [newTab] = await Promise.all([
            context.waitForEvent('page', { timeout: 8000 }),
            page.click('#btnNewTab', { timeout: 8000 })
        ]);
        await newTab.waitForURL(/\/admin\/modem-proxy\/session\//, { timeout: 8000 });
        assert(newTab.url().includes('/admin/modem-proxy/session/'), `New Tab must use proxy URL, got ${newTab.url()}`);
        const newTabSsid = await newTab.textContent('#currentSsidText', { timeout: 8000 });
        assert.strictEqual(newTabSsid.trim(), 'MediaTech_Fiber_5G');
        const proxiedTabUrl = newTab.url();
        await newTab.close();
        ok('Test B & Tab Baru — New Tab opened through authenticated proxy session & shared logged-in modem state');

        // TEST D: Click "Logout Modem" -> Session terminated, UI shows "Session Berakhir", old session URL returns 410
        await page.click('#btnClearSession');
        await page.waitForFunction(() => {
            const st = document.getElementById('statusText');
            return st && st.textContent.trim() === 'Session Berakhir';
        }, { timeout: 8000 });

        const checkClosedTab = await context.newPage();
        const closedResp = await checkClosedTab.goto(proxiedTabUrl, { waitUntil: 'domcontentloaded' });
        assert.strictEqual(closedResp.status(), 410, `Expected 410 Gone on logged-out session URL, got ${closedResp.status()}`);
        await checkClosedTab.close();

        // Verify Audit Log entries & zero leaked credentials/cookies
        const recentAudits = await dbAll(
            `SELECT action, module, description, after_data, metadata FROM activity_logs
             WHERE module = 'MODEM_VIEWER' ORDER BY id DESC LIMIT 10`
        );
        const actions = recentAudits.map((a) => a.action);
        assert(actions.includes('MODEM_PROXY_CONNECT'), 'Missing MODEM_PROXY_CONNECT audit log');
        assert(actions.includes('MODEM_PROXY_LOGOUT'), 'Missing MODEM_PROXY_LOGOUT audit log');
        const serializedLogs = JSON.stringify(recentAudits);
        assert(!serializedLogs.includes('Telkomdso123'), 'Modem password MUST NEVER appear in audit logs');
        assert(!serializedLogs.includes('secret_zte_cookie_998877'), 'Modem auth cookie MUST NEVER appear in audit logs');
        ok('Test D — Logout Modem destroyed session (HTTP 410 on old URL) & wrote clean audit logs without credential leaks');

        // TEST C.3: Verify HTTP 401 Basic Auth Bridge (TP-Link WR840N style)
        await page.click('#overlayExpired button.btn-outline-secondary');
        await page.fill('#ipInput', lanIp);
        await page.fill('#portInput', String(basicModem.port));
        await page.fill('#nameInput', 'Siti - TP-Link WR840N');
        await page.click('#btnConnect');

        await page.waitForFunction(() => {
            const st = document.getElementById('statusText');
            return st && st.textContent.trim() === 'Terhubung';
        }, { timeout: 10000 });

        await fLoc.locator('#mUser').waitFor({ state: 'visible', timeout: 8000 });
        await fLoc.locator('#mUser').fill('admin');
        await fLoc.locator('#mPass').fill('tplink123');
        await fLoc.locator('button[type="submit"]').click();
        await fLoc.locator('#tplinkOk').waitFor({ state: 'visible', timeout: 10000 });
        const tplinkText = await fLoc.locator('#tplinkOk').textContent();
        assert.strictEqual(tplinkText.trim(), 'TP-Link TL-WR840N Management Ready');
        assert.strictEqual(blockedDirectLanAttempts, 0, 'Zero direct LAN requests throughout entire test run');
        ok('Test C.3 — HTTP 401 Basic Auth bridge authenticated legacy TP-Link router cleanly inside Modem Viewer');

        // TEST C.4 (Live Read-Only Hardware Verification): ZTE / SIGMA F663NV3A ONT at 10.20.20.134:80 (if reachable)
        const net = require('net');
        const zteReachable = await new Promise((resolve) => {
            const sock = net.createConnection({ host: '10.20.20.134', port: 80 });
            sock.setTimeout(1500);
            sock.once('connect', () => { sock.destroy(); resolve(true); });
            sock.once('timeout', () => { sock.destroy(); resolve(false); });
            sock.once('error', () => { sock.destroy(); resolve(false); });
        });

        if (zteReachable) {
            await page.click('#btnClearSession');
            await page.waitForFunction(() => {
                const st = document.getElementById('statusText');
                return st && st.textContent.trim() === 'Session Berakhir';
            }, { timeout: 8000 });
            await page.click('#overlayExpired button.btn-outline-secondary');

            await page.fill('#ipInput', '10.20.20.134');
            await page.fill('#portInput', '80');
            await page.fill('#nameInput', 'Live ONT SIGMA F663NV3A (Read-Only)');
            await page.click('#btnConnect');

            await page.waitForFunction(() => {
                const st = document.getElementById('statusText');
                return st && st.textContent.trim() === 'Terhubung';
            }, { timeout: 10000 });

            // Extract active proxy session ID and inspect read-only template.gch menu tree rendering
            const zteSid = await page.evaluate(() => {
                const f = document.getElementById('modemFrame');
                const m = f && f.src ? f.src.match(/\/admin\/modem-proxy\/session\/([a-f0-9]{24,64})/i) : null;
                return m ? m[1] : null;
            });
            assert(zteSid, 'Expected valid proxy session ID for live ZTE F663NV3A');

            const zteSyntaxErrors = [];
            const zteTab = await context.newPage();
            zteTab.on('pageerror', (err) => {
                if (err && /SyntaxError/i.test(String(err.stack || err.message))) {
                    zteSyntaxErrors.push(err.message);
                }
            });
            await zteTab.goto(
                `${billingBaseUrl}/admin/modem-proxy/session/${zteSid}/template.gch?pid=1002&nextpage=status_dev_info_t.gch`,
                { waitUntil: 'load', timeout: 12000 }
            );
            await zteTab.waitForFunction(() => {
                const m0 = document.getElementById('menu0');
                return m0 && m0.textContent && m0.textContent.includes('Network') && m0.textContent.includes('Security');
            }, { timeout: 8000 });

            const menuText = await zteTab.evaluate(() => document.getElementById('menu0').textContent);
            assert(menuText.includes('Status') && menuText.includes('Network') && menuText.includes('Administration'),
                `Expected ZTE left menu items in #menu0, got: ${menuText}`);
            assert.strictEqual(zteSyntaxErrors.length, 0, `Expected 0 JS SyntaxErrors on ZTE template.gch, got: ${zteSyntaxErrors.join('; ')}`);

            await page.screenshot({ path: path.join(ARTIFACT_DIR, 'zte_f663_menu_fixed.png') });
            await zteTab.close();
            await page.click('#btnClearSession');
            assert.strictEqual(blockedDirectLanAttempts, 0, 'Zero direct LAN requests during live ZTE F663NV3A menu render');
            ok('Test C.4 (Live Hardware) — Real SIGMA/ZTE F663NV3A (10.20.20.134:80) populated full menu (Status, Network, Security, Application, Administration) with 0 JS SyntaxErrors');
        }

        // Visual Full-Bleed Layout Check at real Admin zoom (0.75)
        const realLayoutPage = await context.newPage();
        await realLayoutPage.goto(`${billingBaseUrl}/admin/modem-proxy`, { waitUntil: 'networkidle' });
        await realLayoutPage.fill('#ipInput', lanIp);
        await realLayoutPage.fill('#portInput', String(ont.port));
        await realLayoutPage.fill('#nameInput', 'Budi Santoso - Full Layout');
        await realLayoutPage.click('#btnConnect');
        await realLayoutPage.waitForFunction(() => {
            const st = document.getElementById('statusText');
            const panel = document.getElementById('mvSidePanel');
            return st && st.textContent.trim() === 'Terhubung' && panel && panel.classList.contains('collapsed');
        }, { timeout: 10000 });

        const shellRect = await realLayoutPage.evaluate(() => {
            const r = document.getElementById('mvShell').getBoundingClientRect();
            const zoom = parseFloat(window.getComputedStyle(document.body).zoom) || 1;
            return { bottomPx: r.bottom * zoom, vh: window.innerHeight };
        });
        assert(shellRect.vh - shellRect.bottomPx < 28,
            `Modem Viewer shell should stretch to bottom of viewport (gap=${shellRect.vh - shellRect.bottomPx}px)`);
        await realLayoutPage.screenshot({ path: path.join(ARTIFACT_DIR, 'modem_viewer_full_layout.png') });
        await realLayoutPage.close();
        ok('UI Layout — Full-bleed height & auto-collapsed side drawer verified (<28px bottom margin at 0.75 zoom)');

        await context.close();
    } catch (innerErr) {
        console.error('\n❌ Step Failure Detail:', innerErr);
        throw innerErr;
    } finally {
        if (browser) await Promise.race([browser.close(), new Promise((r) => setTimeout(r, 1500))]).catch(() => {});
        for (const srv of [billingServer, ont.server, basicModem.server]) {
            try {
                if (srv.closeAllConnections) srv.closeAllConnections();
                srv.close();
            } catch (_) {}
        }
    }

    console.log(`\n🎉 ALL ${checks} END-TO-END MODEM VIEWER PROXY & SECURITY CHECKS PASSED!\n`);
    process.exit(0);
}

run().catch((err) => {
    console.error('\n❌ Modem Viewer E2E Test Failed:', err);
    process.exit(1);
});
