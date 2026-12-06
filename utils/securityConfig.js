const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const jwt = require('jsonwebtoken');

const SECRETS_FILE = path.resolve(__dirname, '../data/.security-secrets.json');
let cachedSecrets = null;
const revokedJtis = new Map(); // jtiOrHash -> expMs

function loadOrInitSecrets() {
    if (cachedSecrets) return cachedSecrets;

    let diskSecrets = {};
    try {
        if (fs.existsSync(SECRETS_FILE)) {
            diskSecrets = JSON.parse(fs.readFileSync(SECRETS_FILE, 'utf8')) || {};
        }
    } catch (_) {
        diskSecrets = {};
    }

    const keys = [
        'SESSION_SECRET',
        'JWT_SECRET',
        'MIKROTIK_WEBHOOK_SECRET',
        'MIKROTIK_BACKUP_TOKEN',
        'QR_HUB_SECRET'
    ];

    let changed = false;
    const resolved = {};
    for (const key of keys) {
        if (process.env[key] && String(process.env[key]).trim().length >= 16) {
            resolved[key] = String(process.env[key]).trim();
        } else if (diskSecrets[key] && String(diskSecrets[key]).trim().length >= 16) {
            resolved[key] = String(diskSecrets[key]).trim();
        } else {
            resolved[key] = crypto.randomBytes(32).toString('hex');
            diskSecrets[key] = resolved[key];
            changed = true;
        }
    }

    if (changed) {
        try {
            const dir = path.dirname(SECRETS_FILE);
            if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
            fs.writeFileSync(SECRETS_FILE, JSON.stringify(diskSecrets, null, 2), { mode: 0o600 });
        } catch (_) {
            // Non-fatal if read-only fs during tests
        }
    }

    cachedSecrets = resolved;
    return cachedSecrets;
}

function getSessionSecret() {
    return loadOrInitSecrets().SESSION_SECRET;
}

function getJwtSecret() {
    return loadOrInitSecrets().JWT_SECRET;
}

function getMikrotikWebhookSecret() {
    if (process.env.MIKROTIK_WEBHOOK_SECRET) {
        return String(process.env.MIKROTIK_WEBHOOK_SECRET).trim();
    }
    try {
        const { getSetting } = require('../config/settingsManager');
        const configured = getSetting('mikrotik_webhook_secret', '');
        if (configured && String(configured).trim().length >= 12) {
            return String(configured).trim();
        }
    } catch (_) {}
    return loadOrInitSecrets().MIKROTIK_WEBHOOK_SECRET;
}

function getMikrotikBackupToken() {
    if (process.env.MIKROTIK_BACKUP_TOKEN) {
        return String(process.env.MIKROTIK_BACKUP_TOKEN).trim();
    }
    try {
        const { getSetting } = require('../config/settingsManager');
        const configured = getSetting('mikrotik_backup_token', '');
        if (configured && String(configured).trim().length >= 12) {
            return String(configured).trim();
        }
    } catch (_) {}
    return loadOrInitSecrets().MIKROTIK_BACKUP_TOKEN;
}

function timingSafeEqualStr(a, b) {
    if (typeof a !== 'string' || typeof b !== 'string') return false;
    const bufA = Buffer.from(a, 'utf8');
    const bufB = Buffer.from(b, 'utf8');
    if (bufA.length !== bufB.length) {
        // Constant-time dummy comparison to avoid length timing leaks
        crypto.timingSafeEqual(bufA, bufA);
        return false;
    }
    return crypto.timingSafeEqual(bufA, bufB);
}

function signPortalJwt(payload, portalRole, options = {}) {
    const jti = crypto.randomBytes(16).toString('hex');
    const claims = {
        ...payload,
        tokenType: portalRole,
        role: portalRole,
        jti
    };
    return jwt.sign(claims, getJwtSecret(), {
        expiresIn: options.expiresIn || '7d',
        issuer: 'mediatech-billing',
        audience: `portal:${portalRole}`
    });
}

function isJwtRevoked(token, decoded) {
    const now = Date.now();
    for (const [k, exp] of revokedJtis.entries()) {
        if (exp <= now) revokedJtis.delete(k);
    }
    if (decoded && decoded.jti && revokedJtis.has(decoded.jti)) {
        return true;
    }
    const tokenHash = crypto.createHash('sha256').update(String(token)).digest('hex');
    return revokedJtis.has(tokenHash);
}

function revokeJwt(token) {
    if (!token || typeof token !== 'string') return;
    try {
        const decoded = jwt.decode(token);
        const expMs = decoded && decoded.exp ? decoded.exp * 1000 : (Date.now() + 30 * 24 * 60 * 60 * 1000);
        if (decoded && decoded.jti) {
            revokedJtis.set(decoded.jti, expMs);
        }
        const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
        revokedJtis.set(tokenHash, expMs);
    } catch (_) {
        const tokenHash = crypto.createHash('sha256').update(String(token)).digest('hex');
        revokedJtis.set(tokenHash, Date.now() + 24 * 60 * 60 * 1000);
    }
}

function verifyPortalJwt(token, expectedRole) {
    if (!token || typeof token !== 'string') {
        throw new Error('Missing token');
    }
    const decoded = jwt.verify(token, getJwtSecret(), {
        issuer: 'mediatech-billing',
        audience: `portal:${expectedRole}`
    });
    if (!decoded || decoded.tokenType !== expectedRole || decoded.role !== expectedRole) {
        throw new Error('Invalid token role');
    }
    if (isJwtRevoked(token, decoded)) {
        throw new Error('Token revoked');
    }
    return decoded;
}

function safePathResolve(baseDir, untrustedPath) {
    const baseResolved = path.resolve(baseDir);
    const candidate = String(untrustedPath || '');
    if (candidate.includes('\0')) return null;
    const target = path.resolve(baseResolved, candidate);
    if (target !== baseResolved && !target.startsWith(baseResolved + path.sep)) {
        return null;
    }
    return target;
}

function escapeHtml(str) {
    return String(str ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function safeJsonForScript(data) {
    return JSON.stringify(data ?? null)
        .replace(/</g, '\\u003c')
        .replace(/>/g, '\\u003e')
        .replace(/&/g, '\\u0026')
        .replace(/\u2028/g, '\\u2028')
        .replace(/\u2029/g, '\\u2029');
}

function safeJsonForHtmlAttr(data) {
    return escapeHtml(JSON.stringify(data ?? null));
}

function signQrHubToken(customerId) {
    const secret = loadOrInitSecrets().QR_HUB_SECRET;
    return crypto.createHmac('sha256', secret).update(`qr-hub:${String(customerId)}`).digest('hex').slice(0, 32);
}

function verifyQrHubToken(customerId, token) {
    if (!customerId || !token) return false;
    const expected = signQrHubToken(customerId);
    return timingSafeEqualStr(String(token), expected);
}

const SENSITIVE_KEY_PATTERN = /(password|passwd|pwd|secret|token|api_?key|private_?key|provisioning_?key|server_?key|client_?key|gemini_?key|claude_?key|wa_?otp|otp_?code|two_?factor)/i;

function redactSensitiveObject(input, depth = 0) {
    if (depth > 5 || input === null || input === undefined) return input;
    if (typeof input !== 'object') return input;
    if (Array.isArray(input)) {
        return input.map(item => redactSensitiveObject(item, depth + 1));
    }
    const out = {};
    for (const [k, v] of Object.entries(input)) {
        if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
        if (SENSITIVE_KEY_PATTERN.test(k)) {
            out[k] = v ? '[REDACTED]' : '';
        } else if (typeof v === 'object' && v !== null) {
            out[k] = redactSensitiveObject(v, depth + 1);
        } else {
            out[k] = v;
        }
    }
    return out;
}

module.exports = {
    getSessionSecret,
    getJwtSecret,
    getMikrotikWebhookSecret,
    getMikrotikBackupToken,
    timingSafeEqualStr,
    signPortalJwt,
    verifyPortalJwt,
    revokeJwt,
    safePathResolve,
    escapeHtml,
    safeJsonForScript,
    safeJsonForHtmlAttr,
    signQrHubToken,
    verifyQrHubToken,
    redactSensitiveObject
};
