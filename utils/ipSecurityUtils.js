/**
 * MediaTech Billing — Trusted Direct IP Resolution, Private LAN Detection & IPv4/IPv6 CIDR Matcher
 *
 * Infrastructure Model (Sections 1, 4, 6, 8):
 * - Ubuntu Server managed with aaPanel using Direct Public IP (NO Cloudflare Proxy / CDN).
 * - Never trusts `CF-Connecting-IP`, `True-Client-IP`, `X-Client-IP`, or client-forged `X-Forwarded-For`!
 * - Only accepts `X-Real-IP` / rightmost `X-Forwarded-For` when the immediate TCP socket peer
 *   (`req.socket.remoteAddress`) is a verified local loopback (`127.0.0.1` / `::1` aaPanel Nginx/Apache)
 *   or an explicitly configured `TRUSTED_PROXY_IPS` entry.
 * - Rejects private LAN IP spoofing inside HTTP headers when arriving over an untrusted/public hop.
 */
const net = require('net');

function stripIpv6MappedPrefix(raw) {
    if (!raw || typeof raw !== 'string') return '';
    let s = raw.trim();
    // Remove bracketed IPv6 with port: [::1]:8080
    if (s.startsWith('[')) {
        const end = s.indexOf(']');
        if (end > 0) s = s.slice(1, end);
    } else if (s.includes('.') && s.includes(':') && !s.startsWith('::ffff:')) {
        // Strip IPv4:port (e.g. 203.0.113.10:54321)
        const idx = s.lastIndexOf(':');
        if (idx > 0 && /^\d+$/.test(s.slice(idx + 1))) {
            s = s.slice(0, idx);
        }
    }
    if (s.toLowerCase().startsWith('::ffff:')) {
        const v4 = s.slice(7);
        if (net.isIP(v4) === 4) return v4;
    }
    if (s === '::1') return '127.0.0.1';
    // Strip IPv6 zone index (%eth0)
    const pctIdx = s.indexOf('%');
    if (pctIdx > 0) s = s.slice(0, pctIdx);
    return s;
}

function normalizeIpAddress(raw) {
    if (!raw) return null;
    const candidate = stripIpv6MappedPrefix(String(raw).split(',')[0].trim());
    const version = net.isIP(candidate);
    if (!version) return null;
    return version === 6 ? candidate.toLowerCase() : candidate;
}

function ipv4ToUint32(ip) {
    const parts = String(ip).trim().split('.');
    if (parts.length !== 4) return null;
    let out = 0;
    for (let i = 0; i < 4; i++) {
        if (!/^\d{1,3}$/.test(parts[i])) return null;
        const octet = Number(parts[i]);
        if (octet < 0 || octet > 255) return null;
        out = ((out << 8) | octet) >>> 0;
    }
    return out >>> 0;
}

function uint32ToIpv4(num) {
    return [
        (num >>> 24) & 255,
        (num >>> 16) & 255,
        (num >>> 8) & 255,
        num & 255
    ].join('.');
}

function ipv6ToBigInt(ip) {
    const clean = stripIpv6MappedPrefix(ip);
    if (net.isIP(clean) === 4) {
        const v4 = ipv4ToUint32(clean);
        if (v4 === null) return null;
        return (BigInt(0xffff) << 32n) | BigInt(v4);
    }
    if (net.isIP(clean) !== 6) return null;

    let normalized = clean.toLowerCase();
    // Handle embedded IPv4 tail in IPv6
    if (normalized.includes('.')) {
        const lastColon = normalized.lastIndexOf(':');
        const v4Part = normalized.slice(lastColon + 1);
        const v4Num = ipv4ToUint32(v4Part);
        if (v4Num === null) return null;
        const hi = ((v4Num >>> 16) & 0xffff).toString(16);
        const lo = (v4Num & 0xffff).toString(16);
        normalized = `${normalized.slice(0, lastColon)}:${hi}:${lo}`;
    }

    const halves = normalized.split('::');
    if (halves.length > 2) return null;

    const left = halves[0] ? halves[0].split(':').filter(Boolean) : [];
    const right = halves.length === 2 && halves[1] ? halves[1].split(':').filter(Boolean) : [];
    const missing = 8 - (left.length + right.length);
    if ((halves.length === 1 && missing !== 0) || missing < 0) return null;

    const groups = [...left, ...Array(halves.length === 2 ? missing : 0).fill('0'), ...right];
    if (groups.length !== 8) return null;

    let acc = 0n;
    for (const g of groups) {
        const val = parseInt(g, 16);
        if (Number.isNaN(val) || val < 0 || val > 0xffff) return null;
        acc = (acc << 16n) | BigInt(val);
    }
    return acc;
}

/**
 * Convert dotted IPv4 subnet mask (e.g. 255.255.255.0) to CIDR prefix length (e.g. 24).
 */
function subnetMaskToPrefix(maskStr) {
    const num = ipv4ToUint32(maskStr);
    if (num === null) return null;
    const bin = num.toString(2).padStart(32, '0');
    if (!/^1*0*$/.test(bin)) return null;
    return bin.indexOf('0') === -1 ? 32 : bin.indexOf('0');
}

/**
 * Validate and normalize an IP or CIDR or `IP/SubnetMask` entry for IP Whitelist / Blocklist.
 * Returns `{ valid, normalized, entryType, ipVersion, prefix, message }`.
 */
function parseAndNormalizeIpOrCidr(rawInput) {
    const raw = String(rawInput || '').trim();
    if (!raw) {
        return { valid: false, message: 'Alamat IP atau CIDR tidak boleh kosong.' };
    }

    if (!raw.includes('/')) {
        const cleanIp = normalizeIpAddress(raw);
        const ver = cleanIp ? net.isIP(cleanIp) : 0;
        if (!ver) {
            return { valid: false, message: `Format alamat IP "${raw}" tidak valid.` };
        }
        return {
            valid: true,
            normalized: cleanIp,
            entryType: 'SINGLE_IP',
            ipVersion: ver,
            prefix: ver === 4 ? 32 : 128
        };
    }

    const parts = raw.split('/');
    if (parts.length !== 2) {
        return { valid: false, message: `Format CIDR/Subnet "${raw}" tidak valid.` };
    }

    const baseIp = normalizeIpAddress(parts[0]);
    const ver = baseIp ? net.isIP(baseIp) : 0;
    if (!ver) {
        return { valid: false, message: `Alamat IP dasar pada "${raw}" tidak valid.` };
    }

    let prefix = null;
    if (ver === 4 && parts[1].includes('.')) {
        prefix = subnetMaskToPrefix(parts[1]);
        if (prefix === null) {
            return { valid: false, message: `Subnet mask "${parts[1]}" tidak valid.` };
        }
    } else if (/^\d{1,3}$/.test(parts[1].trim())) {
        prefix = Number(parts[1].trim());
    } else {
        return { valid: false, message: `Prefix CIDR "${parts[1]}" tidak valid.` };
    }

    const maxPrefix = ver === 4 ? 32 : 128;
    if (prefix < 0 || prefix > maxPrefix) {
        return { valid: false, message: `Prefix CIDR untuk IPv${ver} harus antara 0 hingga ${maxPrefix}.` };
    }

    // Prevent accidental 0.0.0.0/0 or ::/0 wildcard whitelisting!
    if ((ver === 4 && prefix < 8) || (ver === 6 && prefix < 16)) {
        return {
            valid: false,
            message: `Cakupan CIDR /${prefix} terlalu luas dan berisiko keamanan. Gunakan minimal /8 (IPv4) atau /16 (IPv6).`
        };
    }

    if (ver === 4) {
        if (prefix === 32) {
            return { valid: true, normalized: baseIp, entryType: 'SINGLE_IP', ipVersion: 4, prefix: 32 };
        }
        const ipNum = ipv4ToUint32(baseIp);
        const mask = prefix === 0 ? 0 : ((0xffffffff << (32 - prefix)) >>> 0);
        const networkIp = uint32ToIpv4((ipNum & mask) >>> 0);
        const scope = classifyIpScope(networkIp);
        return {
            valid: true,
            normalized: `${networkIp}/${prefix}`,
            entryType: scope === 'PRIVATE_LAN' ? 'LOCAL_SUBNET' : 'CIDR',
            ipVersion: 4,
            prefix
        };
    }

    if (prefix === 128) {
        return { valid: true, normalized: baseIp, entryType: 'SINGLE_IP', ipVersion: 6, prefix: 128 };
    }
    return {
        valid: true,
        normalized: `${baseIp}/${prefix}`,
        entryType: classifyIpScope(baseIp) === 'PRIVATE_LAN' ? 'LOCAL_SUBNET' : 'CIDR',
        ipVersion: 6,
        prefix
    };
}

/**
 * Match a candidate IP against a normalized single IP or CIDR range (IPv4 & IPv6).
 */
function ipMatchesCidrOrSingle(candidateIp, ruleIpOrCidr) {
    const cleanCand = normalizeIpAddress(candidateIp);
    if (!cleanCand || !ruleIpOrCidr) return false;

    const ruleStr = String(ruleIpOrCidr).trim();
    if (!ruleStr.includes('/')) {
        const cleanRule = normalizeIpAddress(ruleStr);
        return Boolean(cleanRule && cleanCand === cleanRule);
    }

    const [ruleBaseRaw, prefixRaw] = ruleStr.split('/');
    const ruleBase = normalizeIpAddress(ruleBaseRaw);
    const prefix = Number(prefixRaw);
    if (!ruleBase || Number.isNaN(prefix)) return false;

    const candVer = net.isIP(cleanCand);
    const ruleVer = net.isIP(ruleBase);
    if (!candVer || candVer !== ruleVer) return false;

    if (candVer === 4) {
        if (prefix < 0 || prefix > 32) return false;
        if (prefix === 0) return true;
        const candNum = ipv4ToUint32(cleanCand);
        const ruleNum = ipv4ToUint32(ruleBase);
        if (candNum === null || ruleNum === null) return false;
        const mask = (0xffffffff << (32 - prefix)) >>> 0;
        return ((candNum & mask) >>> 0) === ((ruleNum & mask) >>> 0);
    }

    if (prefix < 0 || prefix > 128) return false;
    if (prefix === 0) return true;
    const candBig = ipv6ToBigInt(cleanCand);
    const ruleBig = ipv6ToBigInt(ruleBase);
    if (candBig === null || ruleBig === null) return false;
    const shift = BigInt(128 - prefix);
    return (candBig >> shift) === (ruleBig >> shift);
}

/**
 * Classify IP scope according to RFC 1918, RFC 4193 (IPv6 ULA), and Loopback (Section 6):
 * - 127.0.0.0/8, ::1 -> 'LOOPBACK'
 * - 10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16, fc00::/7, fe80::/10 -> 'PRIVATE_LAN'
 * - Carrier-Grade NAT 100.64.0.0/10 -> 'CGNAT'
 * - Everything else -> 'PUBLIC'
 */
function classifyIpScope(ipInput) {
    const ip = normalizeIpAddress(ipInput);
    if (!ip) return 'UNKNOWN';
    const ver = net.isIP(ip);
    if (ver === 4) {
        const n = ipv4ToUint32(ip);
        if (n === null) return 'UNKNOWN';
        const b1 = (n >>> 24) & 255;
        const b2 = (n >>> 16) & 255;
        if (b1 === 127) return 'LOOPBACK';
        if (b1 === 10) return 'PRIVATE_LAN';
        if (b1 === 172 && b2 >= 16 && b2 <= 31) return 'PRIVATE_LAN';
        if (b1 === 192 && b2 === 168) return 'PRIVATE_LAN';
        if (b1 === 169 && b2 === 254) return 'PRIVATE_LAN';
        if (b1 === 100 && b2 >= 64 && b2 <= 127) return 'CGNAT';
        return 'PUBLIC';
    }
    if (ver === 6) {
        if (ip === '::1') return 'LOOPBACK';
        const firstWord = parseInt(ip.split(':')[0] || '0', 16);
        // fc00::/7 (Unique Local Address: fc00..fdff)
        if ((firstWord & 0xfe00) === 0xfc00) return 'PRIVATE_LAN';
        // fe80::/10 (Link-local)
        if ((firstWord & 0xffc0) === 0xfe80) return 'PRIVATE_LAN';
        return 'PUBLIC';
    }
    return 'UNKNOWN';
}

function isTrustedProxyPeer(socketIp) {
    const clean = normalizeIpAddress(socketIp);
    if (!clean) return false;
    // Always trust local loopback (aaPanel Nginx/Apache reverse proxy on the same Ubuntu server)
    if (classifyIpScope(clean) === 'LOOPBACK') {
        return true;
    }
    const configured = String(process.env.TRUSTED_PROXY_IPS || '').trim();
    if (!configured) return false;
    const rules = configured.split(',').map((s) => s.trim()).filter(Boolean);
    return rules.some((rule) => ipMatchesCidrOrSingle(clean, rule));
}

/**
 * Resolve trusted client IP address for Direct Public IP Ubuntu/aaPanel deployment (Sections 1, 6, 8):
 * 1. NEVER reads `CF-Connecting-IP`, `True-Client-IP`, or `X-Client-IP`.
 * 2. If the TCP socket peer (`req.socket.remoteAddress`) is NOT a trusted proxy (loopback or `TRUSTED_PROXY_IPS`),
 *    returns `socketIp` directly and completely ignores `X-Forwarded-For` and `X-Real-IP`!
 * 3. If the TCP socket peer IS local loopback (`127.0.0.1` aaPanel Nginx/Apache):
 *    - Prefers `X-Real-IP` set by local Nginx (`proxy_set_header X-Real-IP $remote_addr;`).
 *    - Otherwise takes the RIGHTMOST non-trusted hop from `X-Forwarded-For` (never `[0]`, which a client can forge!).
 *    - Never accepts an invalid IP string.
 */
function isCfHeaderEnabled() {
    return /^(1|true|yes|on)$/i.test(String(process.env.TRUSTED_CF_CONNECTING_IP || '').trim());
}

function resolveTrustedClientIp(req) {
    if (!req) return '0.0.0.0';
    const rawSocket = req.socket?.remoteAddress || req.connection?.remoteAddress || '';
    const socketIp = normalizeIpAddress(rawSocket);

    if (!socketIp) {
        return normalizeIpAddress(req.ip) || '0.0.0.0';
    }

    // Direct connection to Node.js port (not coming through local Nginx/Apache proxy):
    // Ignore ALL HTTP IP headers so attackers can NEVER spoof X-Forwarded-For or X-Real-IP!
    if (!isTrustedProxyPeer(socketIp)) {
        return socketIp;
    }

    // Connection came from a trusted reverse proxy (loopback aaPanel Nginx or TRUSTED_PROXY_IPS):
    // Opsional (default NONAKTIF): Cloudflare Tunnel / proxy tepercaya yang menyetel CF-Connecting-IP.
    // Hanya dibaca karena peer TCP sudah terverifikasi tepercaya di atas.
    if (isCfHeaderEnabled()) {
        const cfIp = normalizeIpAddress(req.headers?.['cf-connecting-ip']);
        if (cfIp && !isTrustedProxyPeer(cfIp)) return cfIp;
    }

    const xRealIp = normalizeIpAddress(req.headers?.['x-real-ip']);
    if (xRealIp && !isTrustedProxyPeer(xRealIp)) {
        return xRealIp;
    }

    const xffHeader = req.headers?.['x-forwarded-for'];
    if (typeof xffHeader === 'string' && xffHeader.trim()) {
        const hops = xffHeader
            .split(',')
            .map((h) => normalizeIpAddress(h.trim()))
            .filter(Boolean);
        // Walk from RIGHT to LEFT to pick the peer address appended by our local reverse proxy
        for (let i = hops.length - 1; i >= 0; i--) {
            if (!isTrustedProxyPeer(hops[i])) {
                return hops[i];
            }
        }
    }

    return socketIp;
}

/**
 * Satu-satunya pintu masuk untuk mendapatkan IP client di seluruh aplikasi.
 * Jangan membaca req.ip / req.socket.remoteAddress / X-Forwarded-For langsung di modul lain.
 */
function getClientIp(req) {
    return resolveTrustedClientIp(req);
}

/** Middleware ringan: menempelkan req.clientIp (hasil resolver terpusat) pada setiap request. */
function clientIpMiddleware(req, res, next) {
    try { req.clientIp = resolveTrustedClientIp(req); } catch (_) { req.clientIp = '0.0.0.0'; }
    next();
}

module.exports = {
    getClientIp,
    clientIpMiddleware,
    normalizeIpAddress,
    parseAndNormalizeIpOrCidr,
    ipMatchesCidrOrSingle,
    classifyIpScope,
    isTrustedProxyPeer,
    resolveTrustedClientIp,
    subnetMaskToPrefix
};
