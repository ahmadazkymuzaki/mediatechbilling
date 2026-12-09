const crypto = require('crypto');
const { getClientIp } = require('../utils/ipSecurityUtils');
const logger = require('../config/logger');
const { dbGet } = require('./dbService');
const { generatePhoneVariants, normalizePhone } = require('../utils/phone');

const DB_QUERY_TIMEOUT_MS = 5000;
const DB_BUSY_MAX_RETRIES = 2;
const DB_BUSY_BACKOFF_MS = [150, 350];

/**
 * Mask phone/identifier so logs never expose full PII.
 */
function maskIdentifier(val) {
    const s = String(val || '').trim();
    if (!s) return 'unknown';
    if (s.length <= 4) return '****';
    return `${s.slice(0, 4)}****${s.slice(-2)}`;
}

/**
 * Emit structured diagnostic log for Customer Portal authentication.
 * Never logs passwords, full JWT tokens, cookies, NIK, or unmasked phone numbers.
 */
function logCustomerAuthEvent({
    requestId,
    endpoint,
    stage,
    httpStatus,
    dbDurationMs = null,
    verifyDurationMs = null,
    totalDurationMs = null,
    sessionStatus = null,
    tokenStatus = null,
    errorCategory = null,
    errorCode = null,
    errorMessage = null,
    maskedUser = null,
    clientIp = null
}) {
    const entry = {
        event: 'CUSTOMER_AUTH',
        request_id: requestId || crypto.randomUUID(),
        timestamp: new Date().toISOString(),
        endpoint,
        stage,
        http_status: httpStatus,
        db_duration_ms: dbDurationMs,
        verify_duration_ms: verifyDurationMs,
        total_duration_ms: totalDurationMs,
        session_status: sessionStatus,
        token_status: tokenStatus,
        error_category: errorCategory,
        error_code: errorCode,
        error_message: errorMessage,
        user_ref: maskedUser,
        client_ip: clientIp
    };

    if (errorCategory && httpStatus >= 500) {
        logger.error(`[CUSTOMER_AUTH] ${JSON.stringify(entry)}`);
    } else if (errorCategory) {
        logger.warn(`[CUSTOMER_AUTH] ${JSON.stringify(entry)}`);
    } else {
        logger.info(`[CUSTOMER_AUTH] ${JSON.stringify(entry)}`);
    }
    return entry;
}

/**
 * Promise timeout helper with clean timer disposal.
 */
function withTimeout(promise, ms, label = 'operation') {
    let timer;
    const timeoutPromise = new Promise((_, reject) => {
        timer = setTimeout(() => {
            const err = new Error(`${label} timed out after ${ms}ms`);
            err.code = 'ETIMEDOUT';
            reject(err);
        }, ms);
    });
    return Promise.race([promise, timeoutPromise]).finally(() => clearTimeout(timer));
}

function isTransientSqliteBusy(err) {
    if (!err) return false;
    const msg = String(err.message || '');
    const code = String(err.code || '');
    return code === 'SQLITE_BUSY' || code === 'SQLITE_LOCKED' ||
        msg.includes('SQLITE_BUSY') || msg.includes('SQLITE_LOCKED') ||
        msg.includes('database is locked');
}

function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Lightweight, single-query Customer lookup dedicated for Authentication.
 * Avoids the heavy 3-JOIN + 3-subquery billingManager.getCustomerByPhone() loop,
 * enforces a strict timeout, and retries boundedly on transient SQLITE_BUSY.
 */
async function findCustomerForAuth(phoneInput) {
    const start = Date.now();
    const raw = String(phoneInput || '').trim();
    const variants = Array.from(new Set([raw, ...generatePhoneVariants(raw)].filter(Boolean)));
    if (variants.length === 0) {
        return { customer: null, durationMs: Date.now() - start, attempts: 0 };
    }

    const placeholders = variants.map(() => '?').join(', ');
    const sql = `
        SELECT id, username, name, phone, pppoe_username, status
        FROM customers
        WHERE phone IN (${placeholders})
        LIMIT 1
    `;

    let lastErr = null;
    for (let attempt = 0; attempt <= DB_BUSY_MAX_RETRIES; attempt++) {
        try {
            const row = await withTimeout(dbGet(sql, variants), DB_QUERY_TIMEOUT_MS, 'customer_auth_db_lookup');
            return {
                customer: row || null,
                durationMs: Date.now() - start,
                attempts: attempt + 1
            };
        } catch (err) {
            lastErr = err;
            if (isTransientSqliteBusy(err) && attempt < DB_BUSY_MAX_RETRIES) {
                await sleep(DB_BUSY_BACKOFF_MS[attempt] || 200);
                continue;
            }
            break;
        }
    }

    const err = lastErr || new Error('Database lookup failed');
    err.dbDurationMs = Date.now() - start;
    err.errorCategory = isTransientSqliteBusy(err) ? 'DB_BUSY'
        : (err.code === 'ETIMEDOUT' ? 'DB_TIMEOUT' : 'DB_ERROR');
    throw err;
}

/**
 * Explicitly save express-session before sending JSON/redirect to prevent race conditions.
 */
function saveSession(req, timeoutMs = 3000) {
    return new Promise((resolve) => {
        if (!req || !req.session || typeof req.session.save !== 'function') {
            return resolve({ saved: false, reason: 'no_session' });
        }
        let settled = false;
        const timer = setTimeout(() => {
            if (!settled) {
                settled = true;
                resolve({ saved: false, reason: 'timeout' });
            }
        }, timeoutMs);

        req.session.save((err) => {
            clearTimeout(timer);
            if (!settled) {
                settled = true;
                if (err) resolve({ saved: false, reason: err.message });
                else resolve({ saved: true });
            }
        });
    });
}

/**
 * Customer-specific CGNAT-safe rate limiter.
 * Unlike the shared IP-only loginRateLimit (which locks out ALL ISP customers sharing a CGNAT IP
 * after 15 requests), this enforces:
 * - Per-account + IP limit (e.g., 12 attempts / 15 min per phone+IP) to stop brute-force
 * - High per-IP ceiling (e.g., 250 / 15 min per IP) so legitimate CGNAT customers never block each other
 * Does NOT touch Admin's loginRateLimit.
 */
function createCustomerRateLimiter({
    windowMs = 15 * 60 * 1000,
    maxPerAccount = 12,
    maxPerIp = 250,
    keyPrefix = 'cust_login',
    message = 'Terlalu banyak percobaan login. Silakan tunggu beberapa menit.'
} = {}) {
    const accountStore = new Map();
    const ipStore = new Map();
    const MAX_KEYS = 10000;

    function pruneIfNeeded(map, windowStart) {
        if (map.size <= MAX_KEYS) return;
        for (const [k, list] of map.entries()) {
            const active = list.filter((t) => t > windowStart);
            if (active.length === 0) map.delete(k);
            else map.set(k, active);
        }
    }

    const middleware = (req, res, next) => {
        try {
            const now = Date.now();
            const windowStart = now - windowMs;
            const clientIp = (getClientIp(req) || 'unknown');
            const rawPhone = req.body?.phone ? normalizePhone(String(req.body.phone)) : '';

            pruneIfNeeded(ipStore, windowStart);
            pruneIfNeeded(accountStore, windowStart);

            // 1. Check high per-IP ceiling (CGNAT-safe)
            const ipKey = `${keyPrefix}:ip:${clientIp}`;
            const ipHits = (ipStore.get(ipKey) || []).filter((t) => t > windowStart);
            if (ipHits.length >= maxPerIp) {
                res.setHeader('Retry-After', Math.ceil(windowMs / 1000));
                logCustomerAuthEvent({
                    requestId: req.requestId,
                    endpoint: req.originalUrl,
                    stage: 'rate_limit',
                    httpStatus: 429,
                    errorCategory: 'RATE_LIMIT_IP',
                    errorMessage: 'Per-IP ceiling exceeded',
                    maskedUser: maskIdentifier(rawPhone),
                    clientIp
                });
                return res.status(429).json({ success: false, code: 'RATE_LIMITED', message });
            }

            // 2. Check per-account + IP limit when phone is supplied
            if (rawPhone) {
                const accKey = `${keyPrefix}:acc:${clientIp}:${rawPhone}`;
                const accHits = (accountStore.get(accKey) || []).filter((t) => t > windowStart);
                if (accHits.length >= maxPerAccount) {
                    res.setHeader('Retry-After', Math.ceil(windowMs / 1000));
                    logCustomerAuthEvent({
                        requestId: req.requestId,
                        endpoint: req.originalUrl,
                        stage: 'rate_limit',
                        httpStatus: 429,
                        errorCategory: 'RATE_LIMIT_ACCOUNT',
                        errorMessage: 'Per-account login limit exceeded',
                        maskedUser: maskIdentifier(rawPhone),
                        clientIp
                    });
                    return res.status(429).json({ success: false, code: 'RATE_LIMITED', message });
                }
                accHits.push(now);
                accountStore.set(accKey, accHits);
            }

            ipHits.push(now);
            ipStore.set(ipKey, ipHits);
            next();
        } catch (_) {
            next();
        }
    };

    // Expose reset for testing/diagnostics
    middleware._clearStore = () => {
        accountStore.clear();
        ipStore.clear();
    };
    return middleware;
}

const customerLoginRateLimit = createCustomerRateLimiter({
    windowMs: 15 * 60 * 1000,
    maxPerAccount: 12,
    maxPerIp: 250,
    keyPrefix: 'cust_login',
    message: 'Terlalu banyak percobaan login untuk nomor ini. Silakan tunggu beberapa menit.'
});

const customerTokenVerifyRateLimit = createCustomerRateLimiter({
    windowMs: 15 * 60 * 1000,
    maxPerAccount: 60,
    maxPerIp: 300,
    keyPrefix: 'cust_verify',
    message: 'Terlalu banyak permintaan verifikasi sesi. Silakan muat ulang halaman.'
});

/**
 * Bounded TTL Map for OTP & Device Discovery caches (prevents memory growth over long uptime).
 */
class BoundedTtlCache {
    constructor({ maxEntries = 2000, defaultTtlMs = 30 * 60 * 1000 } = {}) {
        this.maxEntries = maxEntries;
        this.defaultTtlMs = defaultTtlMs;
        this.map = new Map();
    }

    get(key) {
        const entry = this.map.get(key);
        if (!entry) return undefined;
        if (entry.expiresAt <= Date.now()) {
            this.map.delete(key);
            return undefined;
        }
        return entry.value;
    }

    set(key, value, ttlMs = this.defaultTtlMs) {
        if (this.map.size >= this.maxEntries) {
            this.prune();
            if (this.map.size >= this.maxEntries) {
                const oldestKey = this.map.keys().next().value;
                if (oldestKey !== undefined) this.map.delete(oldestKey);
            }
        }
        this.map.set(key, { value, expiresAt: Date.now() + ttlMs });
    }

    delete(key) {
        return this.map.delete(key);
    }

    prune() {
        const now = Date.now();
        for (const [k, entry] of this.map.entries()) {
            if (entry.expiresAt <= now) this.map.delete(k);
        }
    }

    get size() {
        return this.map.size;
    }
}

module.exports = {
    maskIdentifier,
    logCustomerAuthEvent,
    withTimeout,
    isTransientSqliteBusy,
    findCustomerForAuth,
    saveSession,
    createCustomerRateLimiter,
    customerLoginRateLimit,
    customerTokenVerifyRateLimit,
    BoundedTtlCache
};
