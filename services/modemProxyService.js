/**
 * Modem Proxy Session, Target Security (SSRF Guard) & Server-Side Connectivity Service
 * MediaTech Billing — Server-Side Modem Web Reverse Proxy
 *
 * Responsibilities:
 * 1. Strict IPv4 & Port validation + configurable CIDR subnet allowlist (blocks SSRF,
 *    loopback, cloud metadata, multicast, hostnames, octal/hex IP tricks, and sensitive internal ports).
 * 2. Isolated per-connection proxy sessions bound to the creating Admin account, with
 *    sliding TTL, max lifetime, per-session isolated Cookie Jar, optional Basic Auth bridge,
 *    WebSocket socket registry, and burst-safe rate limiting.
 * 3. Server-side ICMP + TCP + HTTP/HTTPS reachability & latency diagnostics.
 * 4. Structured audit logging without ever recording modem passwords or auth cookies.
 */
const crypto = require('crypto');
const net = require('net');
const tls = require('tls');
const os = require('os');
const http = require('http');
const https = require('https');
const { getSetting, getSettingsWithCache } = require('../config/settingsManager');
const auditService = require('./auditService');
const logger = require('../config/logger');

const DEFAULT_ALLOWED_CIDRS = [
    '10.0.0.0/8',
    '172.16.0.0/12',
    '192.168.0.0/16',
    '100.64.0.0/10' // Carrier-Grade NAT (RFC 6598) commonly used by ISPs for PPPoE/ONT management
];

// Sensitive infrastructure/service ports that must NEVER be proxied as a web modem UI
const BLOCKED_SERVICE_PORTS = new Set([
    20, 21, 22, 23, 25, 53, 67, 68, 69, 110, 111, 123, 135, 137, 138, 139,
    143, 161, 162, 389, 445, 514, 636, 873, 1433, 1521, 2049, 2375, 2376,
    3306, 3389, 4369, 5432, 5672, 5900, 5984, 6379, 6443, 7557, 8728, 8729,
    9042, 9200, 9300, 11211, 27017, 27018
]);

const SESSION_IDLE_TTL_MS = 30 * 60 * 1000;   // 30 minutes sliding idle timeout
const SESSION_MAX_TTL_MS = 2 * 60 * 60 * 1000; // 2 hours hard maximum session lifetime
const MAX_TOTAL_SESSIONS = 50;
const MAX_SESSIONS_PER_ADMIN = 8;
const RATE_WINDOW_MS = 10 * 1000;
const MAX_REQ_PER_WINDOW = 350; // Allows bursts of 100+ sprites/JS/CSS files on initial modem load

// Strict decimal IPv4 regex (rejects octal 0177.0.0.1, hex 0x7f.0.0.1, integer 2130706433, IPv6, and hostnames)
const STRICT_IPV4_REGEX = /^(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})$/;

function ipv4ToUint32(ip) {
    const m = String(ip || '').trim().match(STRICT_IPV4_REGEX);
    if (!m) return null;
    const octets = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])];
    if (octets.some((o) => !Number.isInteger(o) || o < 0 || o > 255)) return null;
    return (((octets[0] << 24) >>> 0) + (octets[1] << 16) + (octets[2] << 8) + octets[3]) >>> 0;
}

function parseCidr(cidrStr) {
    const raw = String(cidrStr || '').trim();
    const parts = raw.split('/');
    if (parts.length !== 2) return null;
    const baseInt = ipv4ToUint32(parts[0]);
    const prefix = Number(parts[1]);
    if (baseInt === null || !Number.isInteger(prefix) || prefix < 0 || prefix > 32) return null;
    const mask = prefix === 0 ? 0 : ((0xffffffff << (32 - prefix)) >>> 0);
    return { cidr: raw, network: (baseInt & mask) >>> 0, mask, prefix };
}

function ipMatchesCidr(ipInt, parsedCidr) {
    if (ipInt === null || !parsedCidr) return false;
    return ((ipInt & parsedCidr.mask) >>> 0) === parsedCidr.network;
}

// Reserved / Special-purpose ranges unconditionally blocked regardless of config
const ALWAYS_BLOCKED_CIDRS = [
    '0.0.0.0/8',       // Current network
    '127.0.0.0/8',     // Loopback
    '169.254.0.0/16',  // Link-local & Cloud Metadata (169.254.169.254)
    '224.0.0.0/4',     // Multicast
    '240.0.0.0/4'      // Reserved & Broadcast (255.255.255.255)
].map(parseCidr);

function getConfiguredAllowedCidrs() {
    try {
        const settings = getSettingsWithCache() || {};
        const custom = (settings.modem_proxy && settings.modem_proxy.allowed_cidrs)
            || settings['modem_proxy.allowed_cidrs']
            || settings.modem_proxy_allowed_cidrs;

        let list = DEFAULT_ALLOWED_CIDRS;
        if (Array.isArray(custom) && custom.length > 0) {
            list = custom;
        } else if (typeof custom === 'string' && custom.trim()) {
            list = custom.split(/[\s,;]+/).filter(Boolean);
        }
        const parsed = list.map(parseCidr).filter(Boolean);
        return parsed.length > 0 ? parsed : DEFAULT_ALLOWED_CIDRS.map(parseCidr);
    } catch (_) {
        return DEFAULT_ALLOWED_CIDRS.map(parseCidr);
    }
}

function getLocalInterfaceIps() {
    const ips = new Set(['127.0.0.1', '0.0.0.0']);
    try {
        const nets = os.networkInterfaces();
        for (const list of Object.values(nets)) {
            for (const entry of (list || [])) {
                if (entry && entry.family === 'IPv4' && entry.address) {
                    ips.add(entry.address);
                }
            }
        }
    } catch (_) {}
    return ips;
}

/**
 * Strictly validates a target modem IP & port against SSRF, reserved ranges,
 * blocked service ports, self-loopback to the billing server, and CIDR allowlist.
 */
function validateModemTarget(rawIp, rawPort = 80, opts = {}) {
    const cleanedIp = String(rawIp || '').trim();
    if (!cleanedIp) {
        return { valid: false, code: 'MISSING_IP', status: 400, message: 'Alamat IP modem wajib diisi.' };
    }

    // Reject URLs, schemes, brackets, IPv6, or hostnames
    if (cleanedIp.includes(':') || cleanedIp.includes('/') || /[a-zA-Z]/.test(cleanedIp)) {
        return {
            valid: false,
            code: 'INVALID_IP_FORMAT',
            status: 400,
            message: 'Masukkan alamat IPv4 numerik yang valid (contoh: 192.168.1.1). Hostname atau IPv6 tidak diizinkan.'
        };
    }

    const ipInt = ipv4ToUint32(cleanedIp);
    if (ipInt === null) {
        return {
            valid: false,
            code: 'INVALID_IP_FORMAT',
            status: 400,
            message: `Format alamat IP "${cleanedIp}" tidak valid (setiap oktet harus bernilai 0–255 tanpa angka nol di depan).`
        };
    }

    for (const blocked of ALWAYS_BLOCKED_CIDRS) {
        if (ipMatchesCidr(ipInt, blocked)) {
            return {
                valid: false,
                code: 'SSRF_RESERVED_BLOCKED',
                status: 403,
                message: `Akses ke alamat IP internal/metadata sistem (${cleanedIp}) ditolak demi keamanan.`
            };
        }
    }

    const allowedCidrs = opts.allowedCidrs
        ? opts.allowedCidrs.map(parseCidr).filter(Boolean)
        : getConfiguredAllowedCidrs();

    const inAllowlist = allowedCidrs.some((cidr) => ipMatchesCidr(ipInt, cidr));
    if (!inAllowlist) {
        return {
            valid: false,
            code: 'OUTSIDE_ALLOWLIST',
            status: 403,
            message: `Alamat IP ${cleanedIp} berada di luar subnet jaringan manajemen yang diizinkan (${allowedCidrs.map((c) => c.cidr).join(', ')}).`
        };
    }

    const portNum = Number(rawPort);
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
        return {
            valid: false,
            code: 'INVALID_PORT',
            status: 400,
            message: 'Nomor port tidak valid (harus berupa angka antara 1 hingga 65535).'
        };
    }

    if (BLOCKED_SERVICE_PORTS.has(portNum)) {
        return {
            valid: false,
            code: 'FORBIDDEN_SERVICE_PORT',
            status: 403,
            message: `Port ${portNum} merupakan port layanan infrastruktur sensitif dan tidak diizinkan untuk Modem Web Viewer.`
        };
    }

    // Prevent self-proxy loop onto the Billing Server's own listening port
    const billingPort = parseInt(getSetting('server_port', 4555), 10);
    const currentListenPort = opts.billingServerPort ? Number(opts.billingServerPort) : billingPort;
    const localIps = getLocalInterfaceIps();
    if (localIps.has(cleanedIp) && (portNum === billingPort || (currentListenPort && portNum === currentListenPort))) {
        return {
            valid: false,
            code: 'SELF_PROXY_BLOCKED',
            status: 403,
            message: 'Akses proxy ke port server aplikasi billing sendiri tidak diizinkan.'
        };
    }

    return {
        valid: true,
        ip: cleanedIp,
        port: portNum
    };
}

/**
 * Resolves the authenticated Admin or Technician identity from req/req.session.
 * Strictly rejects unauthenticated users, NOC-only sessions, Customers, Collectors, Agents, etc.
 * Technicians receive an isolated ownerKey (`tech:<id>`) so they can never access another user's modem session.
 */
function resolveAdminActor(req) {
    const sess = req && req.session;
    const reqTech = req && req.technician;
    const role = String((sess && sess.adminRole) || '').toLowerCase();

    if (role === 'noc' || (sess && sess.isNoc)) return null;

    // 1. Authenticated Technician (via technicianAuth middleware or active technician session)
    const techId = (reqTech && reqTech.id) || (sess && sess.isTechnician && sess.technicianId) || null;
    if (techId && !(sess && sess.isAdmin)) {
        const techName = (reqTech && (reqTech.name || reqTech.phone))
            || (sess && (sess.technicianName || sess.technicianPhone))
            || `teknisi-${techId}`;
        return {
            ownerKey: `tech:${String(techId)}`,
            adminId: `tech:${String(techId)}`,
            adminUser: `Teknisi:${String(techName)}`,
            adminRole: 'technician',
            isTechnician: true
        };
    }

    // 2. Authenticated Admin
    if (!sess) return null;
    if (!sess.isAdmin && !sess.adminUser) return null;

    const adminId = sess.adminId ? String(sess.adminId) : null;
    const adminUser = sess.adminUser ? String(sess.adminUser) : 'admin';
    const ownerKey = adminId ? `id:${adminId}` : `user:${adminUser.toLowerCase()}`;
    return {
        ownerKey,
        adminId,
        adminUser,
        adminRole: sess.adminRole || 'admin',
        isTechnician: false
    };
}

/* ============================================================================
   ISOLATED SESSION STORE & COOKIE JAR
   ============================================================================ */
const sessions = new Map();

function parseSetCookieEntry(rawHeader) {
    if (!rawHeader || typeof rawHeader !== 'string') return null;
    const parts = rawHeader.split(';').map((p) => p.trim()).filter(Boolean);
    if (!parts.length) return null;

    const eqIdx = parts[0].indexOf('=');
    if (eqIdx <= 0) return null;
    const name = parts[0].slice(0, eqIdx).trim();
    const value = parts[0].slice(eqIdx + 1).trim();
    if (!name) return null;

    let cookiePath = '/';
    let expiresAt = null;
    let deleted = false;

    for (let i = 1; i < parts.length; i++) {
        const attr = parts[i];
        const aIdx = attr.indexOf('=');
        const k = (aIdx === -1 ? attr : attr.slice(0, aIdx)).trim().toLowerCase();
        const v = aIdx === -1 ? '' : attr.slice(aIdx + 1).trim();

        if (k === 'path' && v) {
            cookiePath = v.startsWith('/') ? v : '/' + v;
        } else if (k === 'max-age') {
            const sec = Number(v);
            if (Number.isFinite(sec)) {
                if (sec <= 0) deleted = true;
                else expiresAt = Date.now() + sec * 1000;
            }
        } else if (k === 'expires' && v && expiresAt === null) {
            const ts = Date.parse(v);
            if (!Number.isNaN(ts)) {
                if (ts <= Date.now()) deleted = true;
                else expiresAt = ts;
            }
        }
    }

    if (value === '' && expiresAt !== null && expiresAt <= Date.now()) {
        deleted = true;
    }

    return {
        key: `${name}@@${cookiePath}`,
        name,
        value,
        path: cookiePath,
        expiresAt,
        deleted
    };
}

function storeModemCookies(session, setCookieHeader) {
    if (!session || !setCookieHeader) return;
    const list = Array.isArray(setCookieHeader) ? setCookieHeader : [setCookieHeader];
    for (const raw of list) {
        const parsed = parseSetCookieEntry(raw);
        if (!parsed) continue;
        if (parsed.deleted) {
            session.cookieJar.delete(parsed.key);
            // Also delete root-path variant if modem clears cookie without matching path
            session.cookieJar.delete(`${parsed.name}@@/`);
        } else {
            session.cookieJar.set(parsed.key, {
                name: parsed.name,
                value: parsed.value,
                path: parsed.path,
                expiresAt: parsed.expiresAt
            });
        }
    }
}

function buildModemCookieHeader(session, requestPath = '/') {
    if (!session || !session.cookieJar || session.cookieJar.size === 0) return '';
    const now = Date.now();
    const cleanPath = requestPath && requestPath.startsWith('/') ? requestPath : '/' + (requestPath || '');
    const matched = [];

    for (const [key, entry] of session.cookieJar.entries()) {
        if (entry.expiresAt && now > entry.expiresAt) {
            session.cookieJar.delete(key);
            continue;
        }
        if (cleanPath.startsWith(entry.path) || entry.path === '/') {
            matched.push(entry);
        }
    }

    // More specific paths first (RFC 6265)
    matched.sort((a, b) => b.path.length - a.path.length);
    const dedup = new Map();
    for (const c of matched) {
        if (!dedup.has(c.name)) dedup.set(c.name, `${c.name}=${c.value}`);
    }
    return Array.from(dedup.values()).join('; ');
}

function cleanupExpiredSessions() {
    const now = Date.now();
    for (const [sid, s] of sessions.entries()) {
        if (now > s.expiresAt || now > s.hardExpiresAt) {
            terminateSessionInternal(sid, 'expired');
        }
    }
}

const cleanupTimer = setInterval(cleanupExpiredSessions, 60 * 1000);
if (typeof cleanupTimer.unref === 'function') cleanupTimer.unref();

function terminateSessionInternal(sessionId, reason = 'logout') {
    const s = sessions.get(sessionId);
    if (!s) return null;
    s.status = reason === 'expired' ? 'expired' : 'closed';
    s.closedAt = Date.now();
    s.cookieJar.clear();
    s.basicAuthHeader = null;
    for (const sock of s.wsSockets) {
        try { sock.destroy(); } catch (_) {}
    }
    s.wsSockets.clear();
    sessions.delete(sessionId);
    return s;
}

function createModemSession({ req, ip, port, scheme = 'http', customerName = '' }) {
    cleanupExpiredSessions();
    const actor = resolveAdminActor(req);
    if (!actor) {
        return { error: 'UNAUTHORIZED', status: 401, message: 'Autentikasi admin diperlukan.' };
    }

    // Enforce per-admin session limit (evict oldest session owned by same admin if full)
    const owned = [];
    for (const s of sessions.values()) {
        if (s.ownerKey === actor.ownerKey) owned.push(s);
    }
    if (owned.length >= MAX_SESSIONS_PER_ADMIN) {
        owned.sort((a, b) => a.lastActivityAt - b.lastActivityAt);
        terminateSessionInternal(owned[0].sessionId, 'evicted');
    }

    if (sessions.size >= MAX_TOTAL_SESSIONS) {
        return {
            error: 'MAX_SESSIONS_REACHED',
            status: 429,
            message: 'Jumlah sesi Modem Viewer aktif telah mencapai batas maksimum server. Tutup sesi lama terlebih dahulu.'
        };
    }

    const now = Date.now();
    const sessionId = crypto.randomBytes(16).toString('hex');
    const safeCustomerName = String(customerName || '').trim().slice(0, 100);
    const normalizedScheme = (scheme === 'https' || Number(port) === 443 || Number(port) === 8443) ? 'https' : 'http';

    const session = {
        sessionId,
        ownerKey: actor.ownerKey,
        adminId: actor.adminId,
        adminUser: actor.adminUser,
        ip,
        port: Number(port),
        scheme: normalizedScheme,
        customerName: safeCustomerName,
        createdAt: now,
        lastActivityAt: now,
        expiresAt: now + SESSION_IDLE_TTL_MS,
        hardExpiresAt: now + SESSION_MAX_TTL_MS,
        status: 'connected',
        lastPath: '/',
        vendorHint: null,
        cookieJar: new Map(),
        basicAuthHeader: null,
        wsSockets: new Set(),
        rateWindowStart: now,
        rateCount: 0,
        totalRequests: 0
    };

    sessions.set(sessionId, session);
    return { session };
}

function getAuthorizedSession(sessionId, req, { touch = true } = {}) {
    const cleanId = String(sessionId || '').trim();
    if (!/^[a-f0-9]{32}$/i.test(cleanId)) {
        return { error: 'INVALID_SESSION', status: 404, message: 'Sesi koneksi modem tidak ditemukan atau sudah dihentikan.' };
    }

    const actor = resolveAdminActor(req);
    if (!actor) {
        return { error: 'UNAUTHORIZED', status: 401, message: 'Sesi login admin berakhir. Silakan login kembali.' };
    }

    const session = sessions.get(cleanId);
    if (!session) {
        return { error: 'SESSION_NOT_FOUND', status: 410, message: 'Sesi koneksi modem telah berakhir atau sudah di-logout.' };
    }

    const now = Date.now();
    if (now > session.expiresAt || now > session.hardExpiresAt) {
        terminateSessionInternal(cleanId, 'expired');
        return { error: 'SESSION_EXPIRED', status: 410, message: 'Waktu sesi koneksi modem telah habis (kedaluwarsa). Silakan klik Connect kembali.' };
    }

    if (session.ownerKey !== actor.ownerKey) {
        auditService.logSecurityIncident({
            req,
            eventType: 'MODEM_SESSION_UNAUTHORIZED_ACCESS',
            severity: 'HIGH',
            riskScore: 80,
            targetResource: `/admin/modem-proxy/session/${cleanId}`,
            description: `Admin "${actor.adminUser}" mencoba mengakses sesi modem milik admin "${session.adminUser}"`,
            details: { sessionOwner: session.adminUser, attemptedBy: actor.adminUser },
            status: 'BLOCKED'
        }).catch(() => {});
        return {
            error: 'FORBIDDEN_SESSION_OWNER',
            status: 403,
            message: 'Akses ditolak: sesi koneksi modem ini terikat pada akun admin lain.'
        };
    }

    if (touch) {
        session.lastActivityAt = now;
        session.expiresAt = Math.min(session.hardExpiresAt, now + SESSION_IDLE_TTL_MS);
    }

    return { session, actor };
}

function checkSessionRateLimit(session) {
    const now = Date.now();
    if (now - session.rateWindowStart > RATE_WINDOW_MS) {
        session.rateWindowStart = now;
        session.rateCount = 0;
    }
    session.rateCount += 1;
    session.totalRequests += 1;
    return session.rateCount <= MAX_REQ_PER_WINDOW;
}

async function logoutModemSession(sessionId, req) {
    const check = getAuthorizedSession(sessionId, req, { touch: false });
    if (check.error) {
        // Even if already expired/not-found, respond idempotently if not forbidden
        if (check.status === 403 || check.status === 401) return check;
        return { ok: true, alreadyClosed: true };
    }
    const closed = terminateSessionInternal(sessionId, 'logout');
    if (closed) {
        await auditService.logAdminAction(
            req,
            'MODEM_PROXY_LOGOUT',
            'MODEM_VIEWER',
            `${closed.ip}:${closed.port}`,
            `Menghentikan sesi Modem Viewer ke ${closed.ip}:${closed.port}${closed.customerName ? ` (${closed.customerName})` : ''}`,
            {
                afterData: {
                    sessionId: closed.sessionId.slice(0, 8) + '...',
                    targetIp: closed.ip,
                    targetPort: closed.port,
                    customerName: closed.customerName || null,
                    connectedAt: new Date(closed.createdAt).toISOString(),
                    loggedOutAt: new Date(closed.closedAt).toISOString(),
                    durationSec: Math.round((closed.closedAt - closed.createdAt) / 1000)
                }
            }
        ).catch(() => {});
    }
    return { ok: true, closed };
}

function serializeSessionPublicInfo(session) {
    if (!session) return null;
    return {
        sessionId: session.sessionId,
        ip: session.ip,
        port: session.port,
        scheme: session.scheme,
        customerName: session.customerName || '',
        status: session.status,
        vendorHint: session.vendorHint || null,
        connectedAt: new Date(session.createdAt).toISOString(),
        expiresAt: new Date(session.expiresAt).toISOString(),
        ttlRemainingSec: Math.max(0, Math.round((session.expiresAt - Date.now()) / 1000)),
        entryUrl: `/admin/modem-proxy/session/${session.sessionId}/`
    };
}

/* ============================================================================
   SERVER-SIDE CONNECTIVITY, TCP HANDSHAKE & HTTP/HTTPS PROBE
   ============================================================================ */
function measureTcpHandshake(ip, port, timeoutMs = 4000) {
    return new Promise((resolve) => {
        const started = Date.now();
        const socket = new net.Socket();
        let done = false;

        const finish = (result) => {
            if (done) return;
            done = true;
            try { socket.destroy(); } catch (_) {}
            resolve(result);
        };

        socket.setTimeout(timeoutMs);
        socket.once('connect', () => {
            finish({ reachable: true, latencyMs: Date.now() - started });
        });
        socket.once('timeout', () => {
            finish({ reachable: false, code: 'ETIMEDOUT', latencyMs: Date.now() - started, reason: `Timeout (${timeoutMs}ms): perangkat tidak merespons pada ${ip}:${port}` });
        });
        socket.once('error', (err) => {
            const code = err.code || 'SOCKET_ERR';
            const reason = code === 'ECONNREFUSED'
                ? `Koneksi ditolak (Connection Refused) pada port ${port} — modem aktif tetapi port web mungkin berbeda (coba 80, 8080, 8888, atau 443)`
                : (code === 'EHOSTUNREACH' || code === 'ENETUNREACH')
                    ? `Jaringan/host ${ip} tidak terjangkau dari server billing`
                    : (err.message || 'Gagal membuka soket TCP');
            finish({ reachable: false, code, latencyMs: Date.now() - started, reason });
        });

        try {
            socket.connect(port, ip);
        } catch (err) {
            finish({ reachable: false, code: err.code || 'CONNECT_ERR', latencyMs: Date.now() - started, reason: err.message });
        }
    });
}

function quickHttpHeadOrGet(scheme, ip, port, timeoutMs = 5000) {
    return new Promise((resolve) => {
        const lib = scheme === 'https' ? https : http;
        const started = Date.now();
        const req = lib.request({
            host: ip,
            port,
            path: '/',
            method: 'GET',
            timeout: timeoutMs,
            rejectUnauthorized: false,
            headers: {
                'Host': port === 80 || port === 443 ? ip : `${ip}:${port}`,
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/124.0.0.0 Safari/537.36',
                'Accept': 'text/html,application/xhtml+xml,*/*;q=0.8',
                'Connection': 'close'
            }
        }, (res) => {
            let snippet = '';
            res.setEncoding('utf8');
            res.on('data', (chunk) => {
                if (snippet.length < 2048) snippet += chunk.slice(0, 2048 - snippet.length);
            });
            res.on('end', () => {
                resolve({
                    ok: true,
                    scheme,
                    statusCode: res.statusCode,
                    headers: res.headers,
                    snippet,
                    latencyMs: Date.now() - started
                });
            });
        });

        req.on('timeout', () => {
            req.destroy(Object.assign(new Error('HTTP probe timeout'), { code: 'ETIMEDOUT' }));
        });
        req.on('error', (err) => {
            resolve({
                ok: false,
                scheme,
                code: err.code || 'HTTP_ERR',
                message: err.message,
                latencyMs: Date.now() - started
            });
        });
        req.end();
    });
}

function detectVendorSignature(headers = {}, htmlSnippet = '') {
    const serverHdr = String(headers['server'] || '').toLowerCase();
    const wwwAuth = String(headers['www-authenticate'] || '').toLowerCase();
    const body = String(htmlSnippet || '').toLowerCase();

    if (body.includes('zte') || body.includes('zxhn') || body.includes('f609') || body.includes('f670') || serverHdr.includes('mini_httpd')) return 'ZTE';
    if (body.includes('huawei') || body.includes('x_hw_token') || body.includes('echolife') || body.includes('hg8')) return 'Huawei';
    if (body.includes('fiberhome') || body.includes('an5506') || body.includes('hg6')) return 'FiberHome';
    if (body.includes('tp-link') || body.includes('tplink') || wwwAuth.includes('tp-link')) return 'TP-Link';
    if (body.includes('routeros') || body.includes('webfig') || body.includes('mikrotik')) return 'MikroTik';
    if (body.includes('luci') || body.includes('openwrt')) return 'OpenWrt';
    if (body.includes('tenda')) return 'Tenda';
    if (body.includes('totolink')) return 'TOTOLINK';
    return null;
}

/**
 * Probes TCP + HTTP/HTTPS on the modem from the Billing Server so we know immediately
 * on Connect whether the modem is reachable, which scheme (http vs https) it speaks,
 * and what diagnostic error to show if offline/refused.
 */
async function probeModemConnection(ip, port, preferredScheme = null) {
    const tcp = await measureTcpHandshake(ip, port, 4500);
    if (!tcp.reachable) {
        return {
            reachable: false,
            code: tcp.code || 'UNREACHABLE',
            latencyMs: tcp.latencyMs,
            message: tcp.reason
        };
    }

    const preferHttps = preferredScheme === 'https' || port === 443 || port === 8443;
    const order = preferHttps ? ['https', 'http'] : ['http', 'https'];

    let probe = await quickHttpHeadOrGet(order[0], ip, port, 5500);
    if (!probe.ok || (probe.statusCode === 400 && /https|ssl|tls/i.test(probe.snippet || ''))) {
        const second = await quickHttpHeadOrGet(order[1], ip, port, 5500);
        if (second.ok) probe = second;
    }

    if (!probe.ok) {
        return {
            reachable: false,
            tcpOpen: true,
            code: probe.code || 'PROTOCOL_ERROR',
            latencyMs: tcp.latencyMs,
            message: `Port TCP ${ip}:${port} terbuka (${tcp.latencyMs}ms), namun layanan web modem tidak merespons HTTP/HTTPS (${probe.code || probe.message}).`
        };
    }

    // Check if HTTP immediately redirects to HTTPS on the SAME IP (common on Huawei/ZTE/MikroTik)
    let detectedScheme = probe.scheme;
    let detectedPort = port;
    if ([301, 302, 307, 308].includes(probe.statusCode) && probe.headers && probe.headers.location) {
        try {
            const loc = new URL(probe.headers.location, `${probe.scheme}://${ip}:${port}/`);
            if (loc.hostname === ip && loc.protocol === 'https:') {
                const redirPort = loc.port ? parseInt(loc.port, 10) : 443;
                if (!BLOCKED_SERVICE_PORTS.has(redirPort)) {
                    detectedScheme = 'https';
                    detectedPort = redirPort;
                }
            }
        } catch (_) {}
    }

    const vendorHint = detectVendorSignature(probe.headers, probe.snippet);
    const requiresBasicAuth = probe.statusCode === 401 && /basic/i.test(String(probe.headers?.['www-authenticate'] || ''));

    return {
        reachable: true,
        scheme: detectedScheme,
        port: detectedPort,
        statusCode: probe.statusCode,
        latencyMs: tcp.latencyMs,
        httpLatencyMs: probe.latencyMs,
        vendorHint,
        requiresBasicAuth
    };
}

/**
 * Server-side Ping + TCP fallback check for the "Ping" toolbar button.
 */
async function pingModemFromServer(ip, port) {
    let icmpReachable = null;
    let icmpLatencyMs = null;

    try {
        const ping = require('ping');
        if (ping && ping.promise && typeof ping.promise.probe === 'function') {
            const icmp = await ping.promise.probe(ip, { timeout: 2 });
            if (icmp && typeof icmp.alive === 'boolean') {
                icmpReachable = icmp.alive;
                const parsedTime = parseFloat(icmp.time);
                if (Number.isFinite(parsedTime)) icmpLatencyMs = Math.round(parsedTime * 10) / 10;
            }
        }
    } catch (err) {
        logger.debug(`[ModemProxy] ICMP probe unavailable, using TCP fallback: ${err.message}`);
    }

    const tcp = await measureTcpHandshake(ip, port, 3500);
    const reachable = Boolean(tcp.reachable || icmpReachable);
    const latencyMs = tcp.reachable ? tcp.latencyMs : icmpLatencyMs;

    let httpInfo = null;
    if (tcp.reachable) {
        const preferHttps = port === 443 || port === 8443;
        const h = await quickHttpHeadOrGet(preferHttps ? 'https' : 'http', ip, port, 3500);
        if (h.ok) {
            httpInfo = { scheme: h.scheme, statusCode: h.statusCode };
        } else {
            const h2 = await quickHttpHeadOrGet(preferHttps ? 'http' : 'https', ip, port, 3500);
            if (h2.ok) httpInfo = { scheme: h2.scheme, statusCode: h2.statusCode };
        }
    }

    let summary;
    if (tcp.reachable) {
        summary = `Reachable · TCP ${ip}:${port} merespons dalam ${tcp.latencyMs}ms`
            + (icmpReachable && icmpLatencyMs !== null ? ` (ICMP ${icmpLatencyMs}ms)` : '')
            + (httpInfo ? ` · ${httpInfo.scheme.toUpperCase()} ${httpInfo.statusCode}` : '');
    } else if (icmpReachable) {
        summary = `Host ${ip} aktif (ICMP ${icmpLatencyMs ?? '<1'}ms), tetapi port web ${port} tertutup/menolak koneksi (${tcp.code || 'CLOSED'}). Coba port 80, 8080, 8888, atau 443.`;
    } else {
        summary = tcp.reason || `Unreachable · ${ip}:${port} tidak dapat dijangkau dari server billing.`;
    }

    return {
        reachable,
        online: tcp.reachable, // Web interface online requires TCP port reachable
        icmpReachable,
        tcpReachable: tcp.reachable,
        latencyMs,
        icmpLatencyMs,
        tcpLatencyMs: tcp.reachable ? tcp.latencyMs : null,
        httpStatus: httpInfo ? httpInfo.statusCode : null,
        scheme: httpInfo ? httpInfo.scheme : null,
        code: tcp.reachable ? 'OK' : (tcp.code || 'UNREACHABLE'),
        message: summary
    };
}

module.exports = {
    DEFAULT_ALLOWED_CIDRS,
    BLOCKED_SERVICE_PORTS,
    validateModemTarget,
    resolveAdminActor,
    createModemSession,
    getAuthorizedSession,
    checkSessionRateLimit,
    storeModemCookies,
    buildModemCookieHeader,
    logoutModemSession,
    terminateSessionInternal,
    serializeSessionPublicInfo,
    probeModemConnection,
    pingModemFromServer,
    detectVendorSignature,
    _sessions: sessions
};
