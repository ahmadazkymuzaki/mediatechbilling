/**
 * Server-Side Modem Web Reverse Proxy Router & WebSocket Tunnel
 * MediaTech Billing — /admin/modem-proxy
 *
 * Bridges external Admin browsers (over Billing HTTPS/HTTP domain) to private
 * LAN/CGNAT customer modems/ONUs reachable from the Billing Server network.
 */
const express = require('express');
const http = require('http');
const https = require('https');
const net = require('net');
const tls = require('tls');
const zlib = require('zlib');
const { adminAuth } = require('./adminAuth');
const { technicianAuth } = require('./technicianAuth');

// Izinkan Admin maupun Teknisi terautentikasi mengakses Modem Viewer (dengan isolasi sesi per user)
function adminOrTechnicianAuth(req, res, next) {
    const sess = req && req.session;
    if (sess && (sess.isAdmin || sess.adminUser) && !sess.isTechnician) {
        return adminAuth(req, res, next);
    }
    return technicianAuth(req, res, () => {
        req.isTechnicianModemViewer = true;
        if (req.session && req.technician && req.technician.id) {
            req.session.isTechnician = true;
            req.session.technicianId = req.technician.id;
            req.session.technicianName = req.technician.name || req.technician.phone || '';
        }
        return next();
    });
}
const { createRateLimiter } = require('../middleware/security');
const { verifyPortalJwt } = require('../utils/securityConfig');
const auditService = require('../services/auditService');
const logger = require('../config/logger');
const {
    validateModemTarget,
    resolveAdminActor,
    createModemSession,
    getAuthorizedSession,
    checkSessionRateLimit,
    storeModemCookies,
    buildModemCookieHeader,
    logoutModemSession,
    serializeSessionPublicInfo,
    probeModemConnection,
    pingModemFromServer,
    detectVendorSignature,
    BLOCKED_SERVICE_PORTS,
    _sessions
} = require('../services/modemProxyService');
const {
    buildProxyPrefixes,
    rewriteModemHtml,
    rewriteModemCss,
    rewriteFrameBustingJs
} = require('../services/modemRewriteEngine');

const router = express.Router();

const MAX_REQUEST_BODY_BYTES = 10 * 1024 * 1024;  // 10 MB max upload/form body
const MAX_RESPONSE_BODY_BYTES = 25 * 1024 * 1024; // 25 MB max upstream response
const UPSTREAM_TIMEOUT_MS = 15000;

const connectRateLimit = createRateLimiter({
    windowMs: 5 * 60 * 1000,
    max: 40,
    keyPrefix: 'modem_proxy_connect',
    message: 'Terlalu banyak permintaan koneksi modem. Silakan tunggu sebentar.'
});

const pingRateLimit = createRateLimiter({
    windowMs: 5 * 60 * 1000,
    max: 60,
    keyPrefix: 'modem_proxy_ping',
    message: 'Terlalu banyak permintaan ping modem. Silakan tunggu sebentar.'
});

const keepAliveHttpAgent = new http.Agent({ keepAlive: true, maxSockets: 64, keepAliveMsecs: 15000 });
const keepAliveHttpsAgent = new https.Agent({ keepAlive: true, maxSockets: 64, keepAliveMsecs: 15000, rejectUnauthorized: false });

function escapeHtml(str) {
    return String(str || '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

/**
 * Send JSON without triggering global responseFormatter mutations on custom keys
 */
function sendRawJson(res, statusCode, payload) {
    const body = Buffer.from(JSON.stringify(payload), 'utf8');
    res.status(statusCode);
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Length', body.length);
    return res.end(body);
}

function renderProxyDiagnosticHtml({ title, message, code, eventType = 'modem-error', sessionId = '' }) {
    const safeTitle = escapeHtml(title || 'Koneksi Modem Bermasalah');
    const safeMsg = escapeHtml(message || 'Tidak dapat memuat antarmuka web modem.');
    const safeCode = escapeHtml(code || '');
    const postMsgPayload = JSON.stringify({
        type: eventType,
        error: String(message || ''),
        code: String(code || ''),
        sessionId: String(sessionId || '')
    }).replace(/</g, '\\u003c');

    return `<!DOCTYPE html>
<html lang="id">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>${safeTitle}</title>
<style>
  body { margin:0; min-height:100vh; display:flex; align-items:center; justify-content:center;
         background:#F8FAFC; color:#0F172A; font-family:Inter,system-ui,-apple-system,sans-serif; padding:24px; box-sizing:border-box; }
  .card { max-width:460px; width:100%; background:#FFFFFF; border:1px solid #E2E8F0; border-radius:12px;
          padding:28px 24px; box-shadow:0 4px 16px rgba(15,23,42,0.06); text-align:center; }
  .badge { display:inline-block; padding:4px 10px; border-radius:6px; background:#FEF2F2; color:#DC2626;
           border:1px solid #FECACA; font-size:0.72rem; font-weight:700; letter-spacing:0.05em; margin-bottom:12px; }
  h2 { margin:0 0 8px; font-size:1.08rem; font-weight:700; color:#0F172A; }
  p { margin:0; font-size:0.86rem; color:#475569; line-height:1.6; white-space:pre-line; }
  .code { margin-top:14px; font-family:Consolas,monospace; font-size:0.75rem; color:#94A3B8; }
</style>
</head>
<body>
  <div class="card">
    <div class="badge">${eventType === 'modem-session-ended' ? 'SESI BERAKHIR' : 'DIAGNOSTIK PROXY'}</div>
    <h2>${safeTitle}</h2>
    <p>${safeMsg}</p>
    ${safeCode ? `<div class="code">Kode: ${safeCode}</div>` : ''}
  </div>
  <script>
    try {
      if (window.parent && window.parent !== window) {
        window.parent.postMessage(${postMsgPayload}, window.location.origin);
      }
    } catch (e) {}
  </script>
</body>
</html>`;
}

function renderBasicAuthBridgeHtml({ session, realm, returnPath, authFailed = false }) {
    const safeRealm = escapeHtml(realm || `${session.ip}:${session.port}`);
    const actionUrl = `/admin/modem-proxy/session/${encodeURIComponent(session.sessionId)}/__modem_basic_auth`;
    const safeReturn = escapeHtml(returnPath || '/');
    const notifyPayload = JSON.stringify({
        type: 'modem-loaded',
        sessionId: session.sessionId,
        ip: session.ip,
        port: session.port,
        scheme: session.scheme,
        path: returnPath || '/',
        title: `Autentikasi Modem ${session.ip}`
    }).replace(/</g, '\\u003c');

    return `<!DOCTYPE html>
<html lang="id">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Login HTTP Basic Modem — ${escapeHtml(session.ip)}</title>
<style>
  * { box-sizing:border-box; }
  body { margin:0; min-height:100vh; display:flex; align-items:center; justify-content:center;
         background:#F1F5F9; color:#0F172A; font-family:Inter,system-ui,-apple-system,sans-serif; padding:20px; }
  .box { width:100%; max-width:380px; background:#FFFFFF; border:1px solid #CBD5E1; border-radius:12px;
         padding:26px 24px; box-shadow:0 8px 24px rgba(15,23,42,0.08); }
  .tag { display:inline-block; padding:3px 9px; border-radius:4px; background:#EFF6FF; color:#1D4ED8;
         font-size:0.7rem; font-weight:700; text-transform:uppercase; letter-spacing:0.05em; margin-bottom:10px; }
  h1 { margin:0 0 6px; font-size:1.05rem; font-weight:700; }
  .sub { margin:0 0 18px; font-size:0.82rem; color:#64748B; line-height:1.5; }
  .err { padding:9px 12px; border-radius:6px; background:#FEF2F2; border:1px solid #FECACA; color:#B91C1C;
         font-size:0.8rem; font-weight:600; margin-bottom:14px; }
  label { display:block; font-size:0.78rem; font-weight:600; color:#334155; margin-bottom:5px; }
  input { width:100%; padding:9px 12px; border:1px solid #CBD5E1; border-radius:7px; font-size:0.9rem; margin-bottom:14px; }
  input:focus { outline:none; border-color:#0B5ED7; box-shadow:0 0 0 3px rgba(11,94,215,0.14); }
  button { width:100%; padding:10px 14px; border:none; border-radius:7px; background:#0B5ED7; color:#FFFFFF;
           font-size:0.9rem; font-weight:700; cursor:pointer; }
  button:hover { background:#094BB0; }
</style>
</head>
<body>
  <div class="box">
    <div class="tag">HTTP Basic Auth</div>
    <h1>Autentikasi Perangkat Modem</h1>
    <p class="sub">Modem <strong>${escapeHtml(session.ip)}:${session.port}</strong> (${safeRealm}) meminta kredensial HTTP Basic.</p>
    ${authFailed ? '<div class="err">Username atau password ditolak oleh modem. Silakan coba kembali.</div>' : ''}
    <form method="POST" action="${actionUrl}" autocomplete="off">
      <input type="hidden" name="returnPath" value="${safeReturn}">
      <label for="mUser">Username Modem</label>
      <input id="mUser" name="username" type="text" required autofocus placeholder="admin / root / telecomadmin">
      <label for="mPass">Password Modem</label>
      <input id="mPass" name="password" type="password" placeholder="Masukkan password modem">
      <button type="submit">Masuk ke Modem</button>
    </form>
  </div>
  <script>
    try {
      if (window.parent && window.parent !== window) {
        window.parent.postMessage(${notifyPayload}, window.location.origin);
      }
    } catch (e) {}
  </script>
</body>
</html>`;
}

function isNavigationDocumentRequest(req) {
    const dest = String(req.headers['sec-fetch-dest'] || '').toLowerCase();
    if (dest === 'iframe' || dest === 'frame' || dest === 'document') return true;
    const accept = String(req.headers['accept'] || '').toLowerCase();
    const xhr = String(req.headers['x-requested-with'] || '').toLowerCase() === 'xmlhttprequest';
    return !xhr && accept.includes('text/html');
}

/**
 * Collects the exact upstream request body Buffer regardless of Content-Type:
 * - Uses `req.rawBody` if Express body-parser already consumed the stream
 * - Reads raw stream chunks if Content-Type was text/plain, multipart/form-data, octet-stream, xml, etc.
 * - Falls back to serializing `req.body` if already parsed without `rawBody`
 */
function collectRequestBodyBuffer(req) {
    return new Promise((resolve, reject) => {
        const method = String(req.method || 'GET').toUpperCase();
        if (method === 'GET' || method === 'HEAD') return resolve(null);

        if (Buffer.isBuffer(req.rawBody)) {
            if (req.rawBody.length > MAX_REQUEST_BODY_BYTES) {
                return reject(Object.assign(new Error('Ukuran request melebihi batas 10 MB'), { code: 'PAYLOAD_TOO_LARGE' }));
            }
            return resolve(req.rawBody);
        }

        if (req.readableEnded) {
            if (req.body && typeof req.body === 'object' && Object.keys(req.body).length > 0) {
                const ct = String(req.headers['content-type'] || '').toLowerCase();
                if (ct.includes('application/json')) {
                    return resolve(Buffer.from(JSON.stringify(req.body), 'utf8'));
                }
                const params = new URLSearchParams();
                for (const [k, v] of Object.entries(req.body)) {
                    if (Array.isArray(v)) v.forEach((item) => params.append(k, String(item)));
                    else if (v !== undefined && v !== null) params.append(k, String(v));
                }
                return resolve(Buffer.from(params.toString(), 'utf8'));
            }
            return resolve(Buffer.alloc(0));
        }

        const chunks = [];
        let total = 0;
        req.on('data', (chunk) => {
            total += chunk.length;
            if (total > MAX_REQUEST_BODY_BYTES) {
                req.destroy();
                reject(Object.assign(new Error('Ukuran request melebihi batas 10 MB'), { code: 'PAYLOAD_TOO_LARGE' }));
                return;
            }
            chunks.push(chunk);
        });
        req.on('end', () => resolve(chunks.length ? Buffer.concat(chunks) : Buffer.alloc(0)));
        req.on('error', reject);
    });
}

const BILLING_RESERVED_COOKIES = new Set([
    'admin_session',
    'qa_session',
    'qa_rf',
    'admin_token',
    'customer_token',
    'noc_token',
    'technician_token',
    'cashier_token',
    'collector_token',
    'agent_token',
    'connect.sid'
]);

function extractClientModemCookies(rawCookieHeader) {
    if (!rawCookieHeader || typeof rawCookieHeader !== 'string') return [];
    const pairs = [];
    for (const part of rawCookieHeader.split(';')) {
        const trimmed = part.trim();
        if (!trimmed) continue;
        const eq = trimmed.indexOf('=');
        if (eq <= 0) continue;
        const name = trimmed.slice(0, eq).trim();
        if (!BILLING_RESERVED_COOKIES.has(name)) {
            pairs.push(trimmed);
        }
    }
    return pairs;
}

function rewriteSetCookieForProxySession(setCookieHeader, httpPrefix) {
    const list = Array.isArray(setCookieHeader) ? setCookieHeader : [setCookieHeader];
    return list.filter(Boolean).map((raw) => {
        const parts = String(raw).split(';').map((p) => p.trim()).filter(Boolean);
        if (!parts.length) return null;
        const kept = [parts[0]];
        for (let i = 1; i < parts.length; i++) {
            const low = parts[i].toLowerCase();
            if (low.startsWith('domain=') || low.startsWith('path=') || low === 'secure' || low.startsWith('samesite=')) {
                continue;
            }
            kept.push(parts[i]);
        }
        kept.push(`Path=${httpPrefix}`);
        kept.push('SameSite=Lax');
        return kept.join('; ');
    }).filter(Boolean);
}

/**
 * Rewrites proxy Referer header back into the modem's own origin & path so
 * strict router CSRF checks (Huawei, ZTE, TP-Link, MikroTik, OpenWrt) succeed.
 */
function buildUpstreamHeaders(req, session, modemPathWithQuery, bodyBuffer) {
    const { httpPrefix } = buildProxyPrefixes(session.sessionId);
    const isStandardPort = (session.scheme === 'http' && session.port === 80) || (session.scheme === 'https' && session.port === 443);
    const modemHost = isStandardPort ? session.ip : `${session.ip}:${session.port}`;
    const modemOrigin = `${session.scheme}://${modemHost}`;

    const headers = {
        'Host': modemHost,
        'User-Agent': req.headers['user-agent'] || 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/124.0.0.0 Safari/537.36',
        'Accept': req.headers['accept'] || '*/*',
        'Accept-Language': req.headers['accept-language'] || 'id-ID,id;q=0.9,en-US;q=0.8,en;q=0.7',
        'Accept-Encoding': 'gzip, deflate',
        'Connection': 'keep-alive'
    };

    // Pass relevant XHR / Content headers
    const passthroughHeaders = [
        'content-type',
        'x-requested-with',
        'soapaction',
        'x-csrf-token',
        'x-xsrf-token',
        'x-hw-token',
        'cache-control',
        'pragma',
        'if-modified-since',
        'if-none-match',
        'range'
    ];
    for (const h of passthroughHeaders) {
        if (req.headers[h] !== undefined) {
            headers[h] = req.headers[h];
        }
    }

    // Rewrite Referer & Origin to match the modem's local address
    if (req.headers['referer']) {
        try {
            const refUrl = new URL(req.headers['referer']);
            let refModemPath = refUrl.pathname || '/';
            if (refModemPath.startsWith(httpPrefix)) {
                refModemPath = refModemPath.slice(httpPrefix.length) || '/';
            } else {
                refModemPath = '/';
            }
            headers['Referer'] = `${modemOrigin}${refModemPath}${refUrl.search || ''}`;
        } catch (_) {
            headers['Referer'] = `${modemOrigin}/`;
        }
    } else {
        headers['Referer'] = `${modemOrigin}/`;
    }

    if (req.headers['origin']) {
        headers['Origin'] = modemOrigin;
    }

    // Attach isolated per-session modem cookies + JS-set client modem cookies (Huawei/TP-Link/ZTE), never Billing cookies!
    const pathOnly = modemPathWithQuery.split('?')[0] || '/';
    const jarCookieStr = buildModemCookieHeader(session, pathOnly);
    const clientModemPairs = extractClientModemCookies(req.headers['cookie'] || '');
    const mergedMap = new Map();
    for (const pair of clientModemPairs) {
        const eq = pair.indexOf('=');
        if (eq > 0) mergedMap.set(pair.slice(0, eq).trim(), pair);
    }
    if (jarCookieStr) {
        for (const pair of jarCookieStr.split(';')) {
            const trimmed = pair.trim();
            const eq = trimmed.indexOf('=');
            if (eq > 0) mergedMap.set(trimmed.slice(0, eq).trim(), trimmed); // Server jar takes precedence
        }
    }
    if (mergedMap.size > 0) {
        headers['Cookie'] = Array.from(mergedMap.values()).join('; ');
    }

    // Attach isolated Basic Auth if set on this session (never forward Billing Bearer tokens)
    if (session.basicAuthHeader) {
        headers['Authorization'] = session.basicAuthHeader;
    } else if (req.headers['authorization'] && /^basic\s+/i.test(req.headers['authorization'])) {
        headers['Authorization'] = req.headers['authorization'];
    }

    if (bodyBuffer !== null && bodyBuffer !== undefined) {
        headers['Content-Length'] = bodyBuffer.length;
    }

    return headers;
}

function performUpstreamRequest(session, method, modemPathWithQuery, headers, bodyBuffer) {
    return new Promise((resolve, reject) => {
        const isHttps = session.scheme === 'https';
        const lib = isHttps ? https : http;
        const agent = isHttps ? keepAliveHttpsAgent : keepAliveHttpAgent;

        const upstreamReq = lib.request({
            host: session.ip,
            port: session.port,
            method,
            path: modemPathWithQuery,
            headers,
            agent,
            timeout: UPSTREAM_TIMEOUT_MS,
            rejectUnauthorized: false,
            insecureHTTPParser: true // Crucial: older ZTE/FiberHome/TP-Link embedded HTTP servers often emit non-strict headers!
        }, (upstreamRes) => {
            const chunks = [];
            let totalBytes = 0;

            upstreamRes.on('data', (chunk) => {
                totalBytes += chunk.length;
                if (totalBytes > MAX_RESPONSE_BODY_BYTES) {
                    upstreamReq.destroy();
                    reject(Object.assign(new Error('Ukuran respons dari modem melebihi batas aman 25 MB.'), { code: 'RESPONSE_TOO_LARGE' }));
                    return;
                }
                chunks.push(chunk);
            });

            upstreamRes.on('end', () => {
                resolve({
                    statusCode: upstreamRes.statusCode || 200,
                    headers: upstreamRes.headers || {},
                    rawBuffer: Buffer.concat(chunks)
                });
            });

            upstreamRes.on('error', reject);
        });

        upstreamReq.on('timeout', () => {
            upstreamReq.destroy(Object.assign(new Error(`Timeout (${UPSTREAM_TIMEOUT_MS / 1000}s) saat menunggu respons dari modem ${session.ip}:${session.port}.`), { code: 'ETIMEDOUT' }));
        });

        upstreamReq.on('error', reject);

        if (bodyBuffer && bodyBuffer.length > 0) {
            upstreamReq.write(bodyBuffer);
        }
        upstreamReq.end();
    });
}

function decompressIfNeeded(buffer, contentEncoding) {
    if (!buffer || buffer.length === 0 || !contentEncoding) return buffer;
    const enc = String(contentEncoding).toLowerCase();
    try {
        if (enc.includes('gzip')) return zlib.gunzipSync(buffer);
        if (enc.includes('deflate')) {
            try { return zlib.inflateSync(buffer); } catch (_) { return zlib.inflateRawSync(buffer); }
        }
        if (enc.includes('br') && typeof zlib.brotliDecompressSync === 'function') {
            return zlib.brotliDecompressSync(buffer);
        }
    } catch (_) {
        // Some embedded firmwares mislabel uncompressed output as gzip; return raw buffer safely
    }
    return buffer;
}

function decodeTextBuffer(buffer, contentType = '') {
    const m = String(contentType).match(/charset\s*=\s*([^\s;]+)/i);
    const charset = m ? m[1].toLowerCase().replace(/['"]/g, '') : 'utf-8';
    if (charset === 'iso-8859-1' || charset === 'latin1') {
        return buffer.toString('latin1');
    }
    return buffer.toString('utf8');
}

/* ============================================================================
   1. VIEWER SHELL & SESSION / DIAGNOSTIC API ENDPOINTS
   ============================================================================ */

router.get('/', adminOrTechnicianAuth, (req, res) => {
    const { ip, port, name } = req.query;
    if (req.isTechnicianModemViewer) {
        const qs = new URLSearchParams();
        if (ip) qs.set('ip', ip);
        if (port) qs.set('port', port);
        if (name) qs.set('name', name);
        return res.redirect('/technician/modem-viewer' + (qs.toString() ? `?${qs.toString()}` : ''));
    }
    res.render('admin/tools/modem-viewer', {
        title: 'Modem Viewer',
        page: 'modem_viewer',
        prefillIp: ip || '',
        prefillPort: port || '80',
        prefillName: name || ''
    });
});

// POST /admin/modem-proxy/connect — Validate target, probe modem from server, create isolated session
router.post('/connect', adminOrTechnicianAuth, connectRateLimit, async (req, res) => {
    const { ip, port = 80, customerName = '', protocol = 'auto' } = req.body || {};
    const targetCheck = validateModemTarget(ip, port);

    if (!targetCheck.valid) {
        await auditService.logAdminAction(
            req,
            'MODEM_PROXY_BLOCKED',
            'MODEM_VIEWER',
            String(ip || 'empty').slice(0, 64),
            `Target Modem Viewer ditolak (${targetCheck.code}): ${String(ip || '').slice(0, 64)}:${port}`,
            { status: 'FAILED', severity: 'WARNING', metadata: { code: targetCheck.code } }
        ).catch(() => {});

        return sendRawJson(res, targetCheck.status || 400, {
            success: false,
            code: targetCheck.code,
            message: targetCheck.message
        });
    }

    const preferredScheme = protocol === 'https' ? 'https' : (protocol === 'http' ? 'http' : null);
    const probe = await probeModemConnection(targetCheck.ip, targetCheck.port, preferredScheme);

    if (!probe.reachable) {
        await auditService.logAdminAction(
            req,
            'MODEM_PROXY_CONNECT_FAILED',
            'MODEM_VIEWER',
            `${targetCheck.ip}:${targetCheck.port}`,
            `Gagal terhubung ke modem ${targetCheck.ip}:${targetCheck.port}${customerName ? ` (${String(customerName).slice(0, 80)})` : ''}: ${probe.code}`,
            {
                status: 'FAILED',
                severity: 'WARNING',
                metadata: {
                    targetIp: targetCheck.ip,
                    targetPort: targetCheck.port,
                    customerName: customerName ? String(customerName).slice(0, 80) : null,
                    errorCode: probe.code,
                    latencyMs: probe.latencyMs
                }
            }
        ).catch(() => {});

        return sendRawJson(res, 502, {
            success: false,
            code: probe.code || 'UNREACHABLE',
            latencyMs: probe.latencyMs,
            message: probe.message
        });
    }

    const created = createModemSession({
        req,
        ip: targetCheck.ip,
        port: probe.port || targetCheck.port,
        scheme: probe.scheme || 'http',
        customerName
    });

    if (created.error) {
        return sendRawJson(res, created.status || 400, {
            success: false,
            code: created.error,
            message: created.message
        });
    }

    created.session.vendorHint = probe.vendorHint || null;

    await auditService.logAdminAction(
        req,
        'MODEM_PROXY_CONNECT',
        'MODEM_VIEWER',
        `${created.session.ip}:${created.session.port}`,
        `Membuka sesi Modem Viewer ke ${created.session.scheme}://${created.session.ip}:${created.session.port}${created.session.customerName ? ` (${created.session.customerName})` : ''}`,
        {
            afterData: {
                sessionId: created.session.sessionId.slice(0, 8) + '...',
                targetIp: created.session.ip,
                targetPort: created.session.port,
                scheme: created.session.scheme,
                customerName: created.session.customerName || null,
                vendorHint: created.session.vendorHint,
                tcpLatencyMs: probe.latencyMs,
                connectedAt: new Date(created.session.createdAt).toISOString()
            }
        }
    ).catch(() => {});

    return sendRawJson(res, 200, {
        success: true,
        message: 'Koneksi ke modem berhasil dibuat melalui server proxy.',
        session: serializeSessionPublicInfo(created.session),
        probe: {
            latencyMs: probe.latencyMs,
            httpLatencyMs: probe.httpLatencyMs,
            statusCode: probe.statusCode,
            scheme: created.session.scheme,
            vendorHint: probe.vendorHint,
            requiresBasicAuth: probe.requiresBasicAuth
        }
    });
});

// POST /admin/modem-proxy/ping — Server-side ICMP + TCP + HTTP reachability diagnostic
router.post('/ping', adminOrTechnicianAuth, pingRateLimit, async (req, res) => {
    const { ip, port = 80 } = req.body || {};
    const targetCheck = validateModemTarget(ip, port);
    if (!targetCheck.valid) {
        return sendRawJson(res, targetCheck.status || 400, {
            success: false,
            reachable: false,
            online: false,
            code: targetCheck.code,
            message: targetCheck.message
        });
    }

    const result = await pingModemFromServer(targetCheck.ip, targetCheck.port);
    return sendRawJson(res, 200, {
        success: true,
        ...result
    });
});

// GET /admin/modem-proxy/pppoe-lookup?q= — Cari sesi PPPoE aktif (username / IP) untuk mengisi IP modem otomatis
router.get('/pppoe-lookup', adminOrTechnicianAuth, pingRateLimit, async (req, res) => {
    try {
        const q = String(req.query.q || '').trim().toLowerCase().slice(0, 64);
        if (q.length < 2) return sendRawJson(res, 200, { success: true, data: [] });

        const { getActivePPPoEConnections } = require('../config/mikrotik');
        const result = await getActivePPPoEConnections();
        const rows = (result && result.success && Array.isArray(result.data)) ? result.data : [];

        const data = rows
            .filter(c => c && c.name && c.address && c.address !== '-' &&
                (String(c.name).toLowerCase().includes(q) || String(c.address).includes(q)))
            .slice(0, 15)
            .map(c => ({
                name: String(c.name),
                address: String(c.address),
                uptime: c.uptime ? String(c.uptime) : '',
                router_name: c.router_name ? String(c.router_name) : ''
            }));
        return sendRawJson(res, 200, { success: true, data });
    } catch (err) {
        logger.error('[ModemProxy] pppoe-lookup gagal: ' + err.message);
        return sendRawJson(res, 500, { success: false, message: 'Gagal mencari sesi PPPoE.', data: [] });
    }
});

// GET /admin/modem-proxy/session/:sessionId/info — Check session status & remaining TTL
router.get('/session/:sessionId/info', adminOrTechnicianAuth, (req, res) => {
    const check = getAuthorizedSession(req.params.sessionId, req, { touch: false });
    if (check.error) {
        return sendRawJson(res, check.status, {
            success: false,
            code: check.error,
            message: check.message
        });
    }
    return sendRawJson(res, 200, {
        success: true,
        session: serializeSessionPublicInfo(check.session)
    });
});

// POST or DELETE /admin/modem-proxy/session/:sessionId/logout (and DELETE /session/:sessionId)
async function handleSessionLogout(req, res) {
    const result = await logoutModemSession(req.params.sessionId, req);
    if (result.error) {
        return sendRawJson(res, result.status || 403, {
            success: false,
            code: result.error,
            message: result.message
        });
    }
    return sendRawJson(res, 200, {
        success: true,
        ok: true,
        message: 'Sesi koneksi modem telah dihentikan.'
    });
}

router.post('/session/:sessionId/logout', adminOrTechnicianAuth, handleSessionLogout);
router.delete('/session/:sessionId', adminOrTechnicianAuth, handleSessionLogout);

// Backward-compatible DELETE /session?sessionId=...&ip=...
router.delete('/session', adminOrTechnicianAuth, async (req, res) => {
    const { sessionId, ip } = req.query || {};
    if (sessionId) {
        req.params.sessionId = sessionId;
        return handleSessionLogout(req, res);
    }
    const actor = resolveAdminActor(req);
    if (actor) {
        for (const [sid, s] of _sessions.entries()) {
            if (s.ownerKey === actor.ownerKey && (!ip || s.ip === ip)) {
                await logoutModemSession(sid, req);
            }
        }
    }
    return sendRawJson(res, 200, { success: true, ok: true });
});

// POST /admin/modem-proxy/session/:sessionId/__modem_basic_auth — Inline Basic Auth Bridge
router.post('/session/:sessionId/__modem_basic_auth', adminOrTechnicianAuth, async (req, res) => {
    const check = getAuthorizedSession(req.params.sessionId, req);
    if (check.error) {
        res.status(check.status).setHeader('Content-Type', 'text/html; charset=utf-8');
        return res.send(renderProxyDiagnosticHtml({
            title: 'Sesi Tidak Valid',
            message: check.message,
            code: check.error,
            eventType: check.status === 410 ? 'modem-session-ended' : 'modem-error',
            sessionId: req.params.sessionId
        }));
    }

    let formParams = req.body || {};
    if (!formParams.username && Buffer.isBuffer(req.rawBody)) {
        const sp = new URLSearchParams(req.rawBody.toString('utf8'));
        formParams = Object.fromEntries(sp.entries());
    }

    const user = String(formParams.username || '');
    const pass = String(formParams.password || '');
    const returnPath = String(formParams.returnPath || '/');
    const safeReturn = returnPath.startsWith('/') && !returnPath.startsWith('//') ? returnPath : '/';

    // Store Basic Auth token strictly in-memory on this isolated session (never logged!)
    const encoded = Buffer.from(`${user}:${pass}`, 'utf8').toString('base64');
    check.session.basicAuthHeader = `Basic ${encoded}`;

    return res.redirect(303, `/admin/modem-proxy/session/${encodeURIComponent(check.session.sessionId)}${safeReturn}`);
});

/* ============================================================================
   2. MAIN REVERSE PROXY STREAMER — /admin/modem-proxy/session/:sessionId/*
   ============================================================================ */
router.use('/session/:sessionId', adminOrTechnicianAuth, async (req, res) => {
    const { sessionId } = req.params;
    const check = getAuthorizedSession(sessionId, req);

    if (check.error) {
        const eventType = check.status === 410 ? 'modem-session-ended' : 'modem-error';
        if (isNavigationDocumentRequest(req)) {
            res.status(check.status).setHeader('Content-Type', 'text/html; charset=utf-8');
            return res.send(renderProxyDiagnosticHtml({
                title: check.status === 410 ? 'Sesi Modem Telah Berakhir' : 'Akses Ditolak',
                message: check.message,
                code: check.error,
                eventType,
                sessionId
            }));
        }
        return sendRawJson(res, check.status, {
            success: false,
            code: check.error,
            message: check.message
        });
    }

    const { session } = check;

    // Re-validate target on every proxied request (defense-in-depth if allowlist changed dynamically)
    const targetRevalidation = validateModemTarget(session.ip, session.port);
    if (!targetRevalidation.valid) {
        await logoutModemSession(sessionId, req);
        res.status(403).setHeader('Content-Type', 'text/html; charset=utf-8');
        return res.send(renderProxyDiagnosticHtml({
            title: 'Target Tidak Diizinkan',
            message: targetRevalidation.message,
            code: targetRevalidation.code,
            sessionId
        }));
    }

    if (!checkSessionRateLimit(session)) {
        return sendRawJson(res, 429, {
            success: false,
            code: 'MODEM_PROXY_RATE_LIMIT',
            message: 'Terlalu banyak permintaan dalam waktu singkat pada sesi modem ini.'
        });
    }

    // Exact modem subpath + query string preserved by Express router.use('/session/:sessionId')
    const modemPathWithQuery = req.url && req.url.startsWith('/') ? req.url : '/' + (req.url || '');
    const modemPathname = modemPathWithQuery.split('?')[0] || '/';
    session.lastPath = modemPathWithQuery;

    let bodyBuffer = null;
    try {
        bodyBuffer = await collectRequestBodyBuffer(req);
    } catch (bodyErr) {
        return sendRawJson(res, 413, {
            success: false,
            code: bodyErr.code || 'BODY_READ_ERROR',
            message: bodyErr.message
        });
    }

    const method = String(req.method || 'GET').toUpperCase();
    const upstreamHeaders = buildUpstreamHeaders(req, session, modemPathWithQuery, bodyBuffer);

    let upstream;
    try {
        upstream = await performUpstreamRequest(session, method, modemPathWithQuery, upstreamHeaders, bodyBuffer);
    } catch (err) {
        const code = err.code || 'UPSTREAM_ERROR';
        const friendly = code === 'ECONNREFUSED'
            ? `Modem ${session.ip}:${session.port} menolak koneksi (Connection Refused). Perangkat mungkin baru saja reboot atau port berubah.`
            : (code === 'ETIMEDOUT' || code === 'ESOCKETTIMEDOUT')
                ? `Modem ${session.ip}:${session.port} tidak merespons dalam batas waktu (Timeout). Periksa apakah modem masih menyala.`
                : (code === 'ECONNRESET')
                    ? `Koneksi diputus oleh modem (${session.ip}:${session.port}). Jika modem sedang reboot, tunggu 1–2 menit lalu klik Refresh.`
                    : (err.message || 'Gagal berkomunikasi dengan perangkat modem.');

        if (isNavigationDocumentRequest(req)) {
            res.status(502).setHeader('Content-Type', 'text/html; charset=utf-8');
            return res.send(renderProxyDiagnosticHtml({
                title: 'Gagal Memuat Halaman Modem',
                message: friendly,
                code,
                sessionId
            }));
        }
        res.status(502).setHeader('Content-Type', 'text/plain; charset=utf-8');
        return res.end(friendly);
    }

    const { httpPrefix } = buildProxyPrefixes(session.sessionId);

    // 1. Capture & isolate modem Set-Cookie headers inside session.cookieJar AND scope browser copy strictly to session path
    if (upstream.headers['set-cookie']) {
        storeModemCookies(session, upstream.headers['set-cookie']);
        const scopedCookies = rewriteSetCookieForProxySession(upstream.headers['set-cookie'], httpPrefix);
        if (scopedCookies.length > 0) {
            res.setHeader('Set-Cookie', scopedCookies);
        }
    }

    // 2. Strip frame-blocking & conflicting security headers from modem response,
    //    while keeping Billing same-origin framing safe
    res.removeHeader('X-Frame-Options');
    res.removeHeader('Content-Security-Policy');
    res.removeHeader('Content-Security-Policy-Report-Only');
    res.removeHeader('X-Content-Type-Options');
    res.setHeader('X-Frame-Options', 'SAMEORIGIN');
    res.setHeader('Cache-Control', 'no-store');

    // 3. Handle HTTP Redirects (301, 302, 303, 307, 308)
    if ([301, 302, 303, 307, 308].includes(upstream.statusCode) && upstream.headers['location']) {
        const rawLoc = Array.isArray(upstream.headers['location'])
            ? upstream.headers['location'][0]
            : upstream.headers['location'];

        try {
            const baseModemUrl = `${session.scheme}://${session.ip}:${session.port}${modemPathname}`;
            const resolvedLoc = new URL(rawLoc, baseModemUrl);

            if (resolvedLoc.hostname !== session.ip) {
                // Block SSRF redirect to any other internal/external host!
                auditService.logSecurityIncident({
                    req,
                    eventType: 'MODEM_PROXY_SSRF_REDIRECT_BLOCKED',
                    severity: 'HIGH',
                    riskScore: 85,
                    targetResource: rawLoc,
                    description: `Modem ${session.ip} mencoba melakukan redirect ke host lain (${resolvedLoc.hostname})`,
                    status: 'BLOCKED'
                }).catch(() => {});

                res.status(403).setHeader('Content-Type', 'text/html; charset=utf-8');
                return res.send(renderProxyDiagnosticHtml({
                    title: 'Redirect Diblokir',
                    message: `Modem mengalihkan akses ke alamat eksternal/berbeda (${resolvedLoc.hostname}) yang tidak diizinkan oleh kebijakan keamanan proxy.`,
                    code: 'SSRF_REDIRECT_BLOCKED',
                    sessionId
                }));
            }

            // Seamlessly upgrade scheme/port if modem redirects http://192.168.1.1 -> https://192.168.1.1
            const nextScheme = resolvedLoc.protocol === 'https:' ? 'https' : 'http';
            const nextPort = resolvedLoc.port
                ? parseInt(resolvedLoc.port, 10)
                : (resolvedLoc.protocol === 'https:' && session.scheme === 'http' && session.port === 80 ? 443 : session.port);

            if (!BLOCKED_SERVICE_PORTS.has(nextPort)) {
                session.scheme = nextScheme;
                session.port = nextPort;
            }

            const proxiedLocation = `${httpPrefix}${resolvedLoc.pathname || '/'}${resolvedLoc.search || ''}${resolvedLoc.hash || ''}`;
            return res.redirect(upstream.statusCode, proxiedLocation);
        } catch (_) {
            const cleanRel = String(rawLoc).startsWith('/') ? rawLoc : '/' + String(rawLoc);
            return res.redirect(upstream.statusCode, `${httpPrefix}${cleanRel}`);
        }
    }

    // 4. Handle HTTP 401 Basic Auth challenge cleanly inside iframe
    const wwwAuth = String(upstream.headers['www-authenticate'] || '');
    if (upstream.statusCode === 401 && /basic/i.test(wwwAuth) && isNavigationDocumentRequest(req)) {
        const realmMatch = wwwAuth.match(/realm\s*=\s*"([^"]+)"/i);
        const hadPrevAuth = Boolean(session.basicAuthHeader);
        res.status(200).setHeader('Content-Type', 'text/html; charset=utf-8');
        return res.send(renderBasicAuthBridgeHtml({
            session,
            realm: realmMatch ? realmMatch[1] : `${session.ip}:${session.port}`,
            returnPath: modemPathWithQuery,
            authFailed: hadPrevAuth
        }));
    }

    // Forward safe non-hop-by-hop response headers (excluding Set-Cookie & WWW-Authenticate)
    const passthroughRespHeaders = [
        'content-disposition',
        'accept-ranges',
        'content-range',
        'etag',
        'last-modified'
    ];
    for (const h of passthroughRespHeaders) {
        if (upstream.headers[h] !== undefined) {
            res.setHeader(h, upstream.headers[h]);
        }
    }

    const contentType = String(upstream.headers['content-type'] || '').toLowerCase();
    const isAttachment = /attachment/i.test(String(upstream.headers['content-disposition'] || ''));

    // 5. Binary / File Download fast-path (never corrupt images, fonts, or firmware/backup downloads!)
    if (isAttachment) {
        res.status(upstream.statusCode);
        if (upstream.headers['content-type']) res.setHeader('Content-Type', upstream.headers['content-type']);
        res.setHeader('Content-Length', upstream.rawBuffer.length);
        return res.end(upstream.rawBuffer);
    }

    const decompressed = decompressIfNeeded(upstream.rawBuffer, upstream.headers['content-encoding']);

    // Sniff HTML if modem omitted Content-Type (common on old Boa/GoAhead CGI pages!)
    const looksLikeHtml = !contentType && decompressed.length > 0 && /^\s*(?:<!doctype\s+html|<html|<head|<frameset|<script|<body)/i.test(decompressed.subarray(0, 256).toString('utf8'));

    if (contentType.includes('text/html') || contentType.includes('application/xhtml+xml') || looksLikeHtml) {
        const rawHtml = decodeTextBuffer(decompressed, contentType);
        if (!session.vendorHint) {
            session.vendorHint = detectVendorSignature(upstream.headers, rawHtml.slice(0, 2048));
        }
        const rewrittenHtml = rewriteModemHtml(rawHtml, session, modemPathname);
        const outBuf = Buffer.from(rewrittenHtml, 'utf8');
        res.status(upstream.statusCode);
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        res.setHeader('Content-Length', outBuf.length);
        return res.end(outBuf);
    }

    if (contentType.includes('text/css') || modemPathname.toLowerCase().endsWith('.css')) {
        const rawCss = decodeTextBuffer(decompressed, contentType);
        const rewrittenCss = rewriteModemCss(rawCss, session, modemPathname);
        const outBuf = Buffer.from(rewrittenCss, 'utf8');
        res.status(upstream.statusCode);
        res.setHeader('Content-Type', 'text/css; charset=utf-8');
        res.setHeader('Content-Length', outBuf.length);
        return res.end(outBuf);
    }

    const isJs = contentType.includes('javascript') || contentType.includes('ecmascript') || modemPathname.toLowerCase().endsWith('.js');
    if (isJs) {
        const rawJs = decodeTextBuffer(decompressed, contentType);
        const rewrittenJs = rewriteFrameBustingJs(rawJs, session);
        const outBuf = Buffer.from(rewrittenJs, 'utf8');
        res.status(upstream.statusCode);
        res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
        res.setHeader('Content-Length', outBuf.length);
        return res.end(outBuf);
    }

    // JSON, XML, plain text, images, icons, fonts, binary streams -> send intact!
    const sendBuf = (contentType.includes('json') || contentType.includes('xml') || contentType.startsWith('text/'))
        ? decompressed
        : upstream.rawBuffer;

    if ( sendBuf === upstream.rawBuffer && upstream.headers['content-encoding'] ) {
        res.setHeader('Content-Encoding', upstream.headers['content-encoding']);
    }
    res.status(upstream.statusCode);
    res.setHeader('Content-Type', upstream.headers['content-type'] || 'application/octet-stream');
    res.setHeader('Content-Length', sendBuf.length);
    return res.end(sendBuf);
});

/* ============================================================================
   3. AUTHENTICATED WEBSOCKET UPGRADE REVERSE PROXY
      Handles ws(s)://<billing>/admin/modem-proxy/ws/:sessionId/...
   ============================================================================ */
function parseCookiesMap(cookieHeader) {
    const out = {};
    if (!cookieHeader || typeof cookieHeader !== 'string') return out;
    for (const part of cookieHeader.split(';')) {
        const idx = part.indexOf('=');
        if (idx > 0) {
            const k = part.slice(0, idx).trim();
            const v = part.slice(idx + 1).trim();
            try { out[k] = decodeURIComponent(v); } catch (_) { out[k] = v; }
        }
    }
    return out;
}

function resolveUpgradeAdminSession(req, sessionMiddleware = null) {
    return new Promise((resolve) => {
        // 1. Check persistent admin_token JWT cookie first (fast, stateless)
        const cookies = parseCookiesMap(req.headers.cookie || '');
        if (cookies.admin_token) {
            try {
                const decoded = verifyPortalJwt(cookies.admin_token, 'admin');
                if (decoded && decoded.adminId && String(decoded.adminRole || '').toLowerCase() !== 'noc') {
                    req.session = req.session || {};
                    req.session.isAdmin = true;
                    req.session.adminId = decoded.adminId;
                    req.session.adminUser = decoded.adminUser;
                    req.session.adminRole = decoded.adminRole;
                    return resolve(true);
                }
            } catch (_) {}
        }

        // 2. Fallback to express-session store if sessionMiddleware was passed
        if (typeof sessionMiddleware === 'function') {
            const dummyRes = {
                getHeader: () => undefined,
                setHeader: () => {},
                end: () => {}
            };
            sessionMiddleware(req, dummyRes, () => {
                resolve(Boolean(resolveAdminActor(req)));
            });
            return;
        }

        resolve(false);
    });
}

function attachModemProxyUpgrade(server, sessionMiddleware = null) {
    if (!server || server.__modemProxyUpgradeAttached) return;
    server.__modemProxyUpgradeAttached = true;

    server.on('upgrade', async (req, clientSocket, head) => {
        const rawUrl = String(req.url || '');
        const prefix = '/admin/modem-proxy/ws/';
        if (!rawUrl.startsWith(prefix)) return; // Allow other upgrade handlers if any

        const rejectSocket = (statusLine, reason) => {
            try {
                clientSocket.write(`HTTP/1.1 ${statusLine}\r\nConnection: close\r\nContent-Type: text/plain\r\n\r\n${reason}`);
            } catch (_) {}
            try { clientSocket.destroy(); } catch (_) {}
        };

        try {
            const rest = rawUrl.slice(prefix.length);
            const slashIdx = rest.indexOf('/');
            const sessionId = slashIdx === -1 ? rest.split('?')[0] : rest.slice(0, slashIdx);
            const modemWsPath = slashIdx === -1
                ? ('/' + (rest.includes('?') ? '?' + rest.split('?').slice(1).join('?') : ''))
                : rest.slice(slashIdx);

            const isAuthed = await resolveUpgradeAdminSession(req, sessionMiddleware);
            if (!isAuthed) {
                return rejectSocket('401 Unauthorized', 'Admin authentication required');
            }

            const check = getAuthorizedSession(sessionId, req);
            if (check.error) {
                const statusLine = check.status === 403 ? '403 Forbidden' : '410 Gone';
                return rejectSocket(statusLine, check.message);
            }

            const { session } = check;
            const targetValid = validateModemTarget(session.ip, session.port);
            if (!targetValid.valid) {
                return rejectSocket('403 Forbidden', targetValid.message);
            }

            const isHttps = session.scheme === 'https';
            const modemHost = (session.port === 80 || session.port === 443) ? session.ip : `${session.ip}:${session.port}`;
            const cookieStr = buildModemCookieHeader(session, modemWsPath.split('?')[0] || '/');

            const upstreamSocket = isHttps
                ? tls.connect({ host: session.ip, port: session.port, rejectUnauthorized: false, timeout: 10000 })
                : net.connect({ host: session.ip, port: session.port });

            upstreamSocket.setTimeout(10 * 60 * 1000);
            clientSocket.setTimeout(10 * 60 * 1000);

            session.wsSockets.add(upstreamSocket);
            session.wsSockets.add(clientSocket);

            const cleanup = () => {
                session.wsSockets.delete(upstreamSocket);
                session.wsSockets.delete(clientSocket);
                try { upstreamSocket.destroy(); } catch (_) {}
                try { clientSocket.destroy(); } catch (_) {}
            };

            upstreamSocket.on('error', cleanup);
            clientSocket.on('error', cleanup);
            upstreamSocket.on('timeout', cleanup);
            clientSocket.on('timeout', cleanup);
            upstreamSocket.on('close', cleanup);
            clientSocket.on('close', cleanup);

            const onConnectEvent = isHttps ? 'secureConnect' : 'connect';
            upstreamSocket.once(onConnectEvent, () => {
                const hdrLines = [
                    `GET ${modemWsPath} HTTP/1.1`,
                    `Host: ${modemHost}`,
                    'Upgrade: websocket',
                    'Connection: Upgrade',
                    `Origin: ${session.scheme}://${modemHost}`
                ];

                const wsHeaders = ['sec-websocket-key', 'sec-websocket-version', 'sec-websocket-protocol', 'sec-websocket-extensions', 'user-agent'];
                for (const h of wsHeaders) {
                    if (req.headers[h]) hdrLines.push(`${h}: ${req.headers[h]}`);
                }
                if (cookieStr) hdrLines.push(`Cookie: ${cookieStr}`);
                if (session.basicAuthHeader) hdrLines.push(`Authorization: ${session.basicAuthHeader}`);

                upstreamSocket.write(hdrLines.join('\r\n') + '\r\n\r\n');
                if (head && head.length > 0) upstreamSocket.write(head);

                upstreamSocket.pipe(clientSocket);
                clientSocket.pipe(upstreamSocket);
            });
        } catch (err) {
            logger.error(`[ModemProxy WS] Upgrade error: ${err.message}`);
            rejectSocket('502 Bad Gateway', 'WebSocket proxy error');
        }
    });
}

router.attachModemProxyUpgrade = attachModemProxyUpgrade;

module.exports = router;
