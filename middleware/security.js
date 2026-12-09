const logger = require('../config/logger');
const auditService = require('../services/auditService');
const { resolveTrustedClientIp } = require('../utils/ipSecurityUtils');

/**
 * Memory-bounded in-process rate limiter (uses spoof-proof resolveTrustedClientIp)
 */
function createRateLimiter({ windowMs = 15 * 60 * 1000, max = 20, keyPrefix = 'rl', message = 'Terlalu banyak percobaan. Silakan coba lagi nanti.' } = {}) {
    const store = new Map();
    const MAX_KEYS = 5000;

    return (req, res, next) => {
        try {
            const clientIp = resolveTrustedClientIp(req) || 'unknown';
            const key = `${keyPrefix}:${clientIp}`;
            const now = Date.now();
            const windowStart = now - windowMs;

            if (store.size > MAX_KEYS) {
                for (const [k, timestamps] of store.entries()) {
                    const active = timestamps.filter(t => t > windowStart);
                    if (active.length === 0) store.delete(k);
                    else store.set(k, active);
                }
            }

            const existing = (store.get(key) || []).filter(t => t > windowStart);
            if (existing.length >= max) {
                logger.warn(`[SECURITY][RATE_LIMIT] Blocked ${key} on ${req.method} ${req.originalUrl}`);
                auditService.logSecurityIncident({
                    req,
                    eventType: 'RATE_LIMIT_EXCEEDED',
                    severity: 'HIGH',
                    riskScore: 75,
                    targetResource: req.originalUrl,
                    description: `Rate limit exceeded (${keyPrefix}) on ${req.method} ${req.originalUrl}`,
                    details: { keyPrefix, limit: max, method: req.method },
                    status: 'BLOCKED'
                }).catch(() => {});
                res.setHeader('Retry-After', Math.ceil(windowMs / 1000));
                if (req.xhr || req.headers.accept?.includes('application/json') || req.path.startsWith('/api')) {
                    return res.status(429).json({ success: false, message });
                }
                return res.status(429).send(message);
            }

            existing.push(now);
            store.set(key, existing);
            next();
        } catch (_) {
            next();
        }
    };
}

const loginRateLimit = createRateLimiter({
    windowMs: 15 * 60 * 1000,
    max: 15,
    keyPrefix: 'auth_login',
    message: 'Terlalu banyak percobaan login. Silakan tunggu 15 menit.'
});

const otpRateLimit = createRateLimiter({
    windowMs: 15 * 60 * 1000,
    max: 8,
    keyPrefix: 'auth_otp',
    message: 'Terlalu banyak permintaan/percobaan OTP. Silakan coba lagi nanti.'
});

const publicApiRateLimit = createRateLimiter({
    windowMs: 5 * 60 * 1000,
    max: 60,
    keyPrefix: 'public_api',
    message: 'Terlalu banyak permintaan dari IP Anda. Silakan coba sebentar lagi.'
});

const CSRF_EXEMPT_PREFIXES = [
    '/payment/webhook/',
    '/voucher/payment-webhook',
    '/webhook/',
    '/api/webhook/',
    '/api/mikrotik/upload-backup'
];

/**
 * CSRF protection via Fetch Metadata + Origin/Referer same-origin validation
 * on state-changing requests authenticated with cookies.
 */
function csrfOriginGuard(req, res, next) {
    const method = (req.method || 'GET').toUpperCase();
    if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') {
        return next();
    }

    const reqPath = req.path || req.originalUrl || '';
    if (CSRF_EXEMPT_PREFIXES.some(prefix => reqPath.startsWith(prefix))) {
        return next();
    }

    // Bearer token API requests are not vulnerable to ambient cookie CSRF
    if (req.headers.authorization && req.headers.authorization.startsWith('Bearer ')) {
        return next();
    }

    // 1. Check Sec-Fetch-Site header sent by all modern browsers
    const fetchSite = (req.headers['sec-fetch-site'] || '').toLowerCase();
    if (fetchSite === 'cross-site') {
        logger.warn(`[SECURITY][CSRF] Blocked cross-site ${method} to ${req.originalUrl} from IP ${resolveTrustedClientIp(req)}`);
        auditService.logSecurityIncident({
            req,
            eventType: 'CSRF_VIOLATION',
            severity: 'HIGH',
            riskScore: 85,
            targetResource: req.originalUrl,
            description: `Blocked cross-site ${method} request (Sec-Fetch-Site: cross-site)`,
            details: { method, fetchSite },
            status: 'BLOCKED'
        }).catch(() => {});
        return res.status(403).json({ success: false, message: 'Forbidden: Cross-site request blocked (CSRF protection).' });
    }

    // 2. Validate Origin or Referer host when present
    const expectedHosts = new Set();
    if (req.headers.host) expectedHosts.add(String(req.headers.host).toLowerCase());
    if (req.headers['x-forwarded-host']) {
        expectedHosts.add(String(req.headers['x-forwarded-host']).split(',')[0].trim().toLowerCase());
    }
    if (process.env.APP_URL) {
        try {
            expectedHosts.add(new URL(process.env.APP_URL).host.toLowerCase());
        } catch (_) {}
    }

    const origin = req.headers.origin;
    if (origin && origin !== 'null') {
        try {
            const originHost = new URL(origin).host.toLowerCase();
            if (expectedHosts.size > 0 && !expectedHosts.has(originHost)) {
                logger.warn(`[SECURITY][CSRF] Origin mismatch (${originHost}) on ${method} ${req.originalUrl}`);
                auditService.logSecurityIncident({
                    req,
                    eventType: 'CSRF_VIOLATION',
                    severity: 'HIGH',
                    riskScore: 85,
                    targetResource: req.originalUrl,
                    description: `Blocked ${method} due to Origin mismatch (${originHost})`,
                    details: { method, originHost },
                    status: 'BLOCKED'
                }).catch(() => {});
                return res.status(403).json({ success: false, message: 'Forbidden: Origin mismatch (CSRF protection).' });
            }
        } catch (_) {
            auditService.logSecurityIncident({
                req,
                eventType: 'CSRF_VIOLATION',
                severity: 'HIGH',
                riskScore: 80,
                targetResource: req.originalUrl,
                description: `Blocked ${method} due to malformed Origin header`,
                status: 'BLOCKED'
            }).catch(() => {});
            return res.status(403).json({ success: false, message: 'Forbidden: Invalid Origin header.' });
        }
    } else if (!origin && req.headers.referer) {
        try {
            const refHost = new URL(req.headers.referer).host.toLowerCase();
            if (expectedHosts.size > 0 && !expectedHosts.has(refHost)) {
                logger.warn(`[SECURITY][CSRF] Referer mismatch (${refHost}) on ${method} ${req.originalUrl}`);
                auditService.logSecurityIncident({
                    req,
                    eventType: 'CSRF_VIOLATION',
                    severity: 'HIGH',
                    riskScore: 85,
                    targetResource: req.originalUrl,
                    description: `Blocked ${method} due to Referer mismatch (${refHost})`,
                    details: { method, refHost },
                    status: 'BLOCKED'
                }).catch(() => {});
                return res.status(403).json({ success: false, message: 'Forbidden: Referer mismatch (CSRF protection).' });
            }
        } catch (_) {
            auditService.logSecurityIncident({
                req,
                eventType: 'CSRF_VIOLATION',
                severity: 'HIGH',
                riskScore: 80,
                targetResource: req.originalUrl,
                description: `Blocked ${method} due to malformed Referer header`,
                status: 'BLOCKED'
            }).catch(() => {});
            return res.status(403).json({ success: false, message: 'Forbidden: Invalid Referer header.' });
        }
    }

    next();
}

/**
 * Safe session regeneration to prevent Session Fixation
 */
function regenerateSession(req) {
    return new Promise((resolve) => {
        if (!req || !req.session || typeof req.session.regenerate !== 'function') {
            return resolve();
        }
        const preservedLang = req.session.lang;
        req.session.regenerate((err) => {
            if (!err && preservedLang && req.session) {
                req.session.lang = preservedLang;
            }
            resolve();
        });
    });
}

module.exports = {
    createRateLimiter,
    loginRateLimit,
    otpRateLimit,
    publicApiRateLimit,
    csrfOriginGuard,
    regenerateSession
};
