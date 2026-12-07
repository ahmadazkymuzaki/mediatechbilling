/**
 * Centralized auth guard middleware (single standard for all portals + Android APIs).
 * Runs on backend BEFORE credential checks; frontend is never trusted.
 */
const { authSecurityService } = require('../services/authSecurityService');
const { getSetting } = require('../config/settingsManager');

const wantsJson = (req) =>
    Boolean(req.xhr || (req.headers.accept && req.headers.accept.includes('json')) ||
        (req.headers['content-type'] || '').includes('application/json'));

function respondBlocked(req, res, gate, renderHtml) {
    if (gate.retryAfterSec) res.setHeader('Retry-After', String(gate.retryAfterSec));
    const body = {
        success: false,
        code: gate.code,
        message: gate.message,
        captchaRequired: Boolean(gate.captchaRequired),
        turnstileSiteKey: gate.captchaRequired ? gate.turnstileSiteKey : undefined,
        retryAfterSec: gate.retryAfterSec
    };
    if (!wantsJson(req) && typeof renderHtml === 'function') {
        return renderHtml(res, gate);
    }
    return res.status(gate.httpStatus || 429).json(body);
}

/**
 * @param {string} portal admin|customer|collector|technician|cashier|agent
 * @param {object} opts { usernameField, renderHtml(res, gate) }
 */
function authGate(portal, { usernameField = 'username', renderHtml } = {}) {
    return async (req, res, next) => {
        try {
            const raw = req.body?.[usernameField] ?? req.body?.username ?? req.body?.phone ?? '';
            const gate = await authSecurityService.evaluatePreLoginGate({
                req, portal, rawUsername: String(raw || ''), endpoint: req.originalUrl
            });
            req.authSecurity = { portal, rawUsername: String(raw || ''), ipInfo: gate.ipInfo };
            if (!gate.allowed) return respondBlocked(req, res, gate, renderHtml);
            return next();
        } catch (err) {
            // Fail-open on internal error would weaken security; fail-closed only for infra errors is risky for availability.
            // We log and continue so legitimate users are not locked out by a guard bug; backend limiter above still ran if possible.
            require('../config/logger').error(`[AUTH-GUARD] ${err.message}`);
            return next();
        }
    };
}

/** Action limiter for OTP / registration / reset / oauth endpoints. */
function actionLimiter({ actionType, portal = 'all', targetField = 'phone', maxPerTarget = 5, maxPerIp = 12, windowMinutes = 10, policyKeys = {} }) {
    return async (req, res, next) => {
        try {
            const policy = authSecurityService.getPolicy();
            const target = req.body?.[targetField] || req.body?.phone || req.body?.email || req.session?.tempAdminUser || '';
            const res1 = await authSecurityService.checkActionRateLimit({
                req, actionType, portal, targetIdentifier: String(target || ''),
                maxPerTarget: policyKeys.target ? policy[policyKeys.target] : maxPerTarget,
                maxPerIp: policyKeys.ip ? policy[policyKeys.ip] : maxPerIp,
                windowMinutes
            });
            if (!res1.allowed) {
                if (res1.retryAfterSec) res.setHeader('Retry-After', String(res1.retryAfterSec));
                return res.status(res1.httpStatus || 429).json({ success: false, code: 'RATE_LIMITED', message: res1.message });
            }
            return next();
        } catch (err) {
            return next();
        }
    };
}

async function loginFailed(req, { portal, rawUsername, reason }) {
    return authSecurityService.recordLoginFailure({
        req, portal, rawUsername: rawUsername ?? req.authSecurity?.rawUsername ?? '', reason
    });
}

async function loginSucceeded(req, { portal, rawUsername, method }) {
    return authSecurityService.recordLoginSuccess({
        req, portal, rawUsername: rawUsername ?? req.authSecurity?.rawUsername ?? '', loginMethod: method
    });
}

/** Adds captcha info to a failure response body. */
function captchaInfo(fail) {
    return fail && fail.captchaRequired
        ? { captchaRequired: true, turnstileSiteKey: fail.turnstileSiteKey }
        : {};
}

module.exports = { authGate, actionLimiter, loginFailed, loginSucceeded, captchaInfo, wantsJson };
