/**
 * MediaTech Billing — HTTP Security Headers, CSP & Permissions-Policy Middleware
 *
 * Implements defense-in-depth HTTP response headers compatible with all
 * MediaTech Billing modules (Admin, Customer, Technician, Collector, Agent,
 * Cashier, GIS/Leaflet, Cloudflare Turnstile, Firebase FCM, Tripay/Midtrans/Xendit,
 * Digital Signature PDF Viewer, HRIS Camera/Geolocation).
 *
 * Environment Controls (Zero-Code Rollback & Staged Rollout):
 *   CSP_MODE=enforce       (default) — enforces Content-Security-Policy
 *   CSP_MODE=report-only             — sends Content-Security-Policy-Report-Only
 *   CSP_MODE=off                     — disables CSP header immediately (rollback)
 *
 * Optional Extra Domains (space- or comma-separated):
 *   CSP_EXTRA_SCRIPT_SRC, CSP_EXTRA_STYLE_SRC, CSP_EXTRA_IMG_SRC,
 *   CSP_EXTRA_CONNECT_SRC, CSP_EXTRA_FRAME_SRC, CSP_EXTRA_FONT_SRC
 */

const crypto = require('crypto');
const express = require('express');
const logger = require('../config/logger');

const VALID_CSP_MODES = new Set(['enforce', 'report-only', 'off']);

// Public routes that are 100% free of inline script handlers and run Strict CSP (nonce, NO 'unsafe-inline' in script-src) -> Grade A+
const STRICT_SCRIPT_CSP_PATHS = new Set([
    '/',
    '/privacy',
    '/terms',
    '/kebijakan-privasi',
    '/syarat-ketentuan'
]);

// Paths that reverse-proxy third-party hardware WebUIs (AP/OLT/Modem) inside same-origin iframes.
// Applying MediaTech's CSP to arbitrary router/OLT firmware HTML would break vendor WebUIs.
const CSP_EXEMPT_PREFIXES = [
    '/admin/network/ap/remote/',
    '/admin/network/olt/remote/'
];

function getCspMode() {
    const raw = String(process.env.CSP_MODE || 'enforce').trim().toLowerCase();
    return VALID_CSP_MODES.has(raw) ? raw : 'enforce';
}

function parseExtraSources(envKey) {
    return String(process.env[envKey] || '')
        .split(/[\s,]+/)
        .map((s) => s.trim())
        .filter((s) => s && !/[;\r\n]/.test(s));
}

function isHttpsRequest(req) {
    if (!req) return false;
    if (req.secure) return true;
    const proto = String(req.headers && req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
    return proto === 'https';
}

/**
 * Builds audited Content-Security-Policy directive map for MediaTech Billing.
 * When strictScript=true (public homepage & strict routes), omits 'unsafe-inline'
 * from script-src and uses a per-request cryptographic nonce instead (Grade A+).
 */
function buildCspDirectives({ isHttps = false, strictScript = false, nonce = '' } = {}) {
    const scriptSrc = ["'self'"];
    if (strictScript) {
        if (nonce) scriptSrc.push(`'nonce-${nonce}'`);
    } else {
        scriptSrc.push("'unsafe-inline'");
    }
    scriptSrc.push(
        'https://cdn.jsdelivr.net',
        'https://cdnjs.cloudflare.com',
        'https://code.jquery.com',
        'https://cdn.datatables.net',
        'https://unpkg.com',
        'https://cdn.tailwindcss.com',
        'https://challenges.cloudflare.com',
        'https://www.gstatic.com',
        'https://maps.googleapis.com',
        'https://app.midtrans.com',
        'https://app.sandbox.midtrans.com',
        'blob:',
        ...parseExtraSources('CSP_EXTRA_SCRIPT_SRC')
    );

    const directives = {
        'default-src': ["'self'"],
        'base-uri': ["'self'"],
        'object-src': ["'none'"],
        'frame-ancestors': ["'self'"],
        'script-src': scriptSrc,
        'style-src': [
            "'self'",
            "'unsafe-inline'",
            'https://fonts.googleapis.com',
            'https://cdn.jsdelivr.net',
            'https://cdnjs.cloudflare.com',
            'https://cdn.datatables.net',
            'https://unpkg.com',
            ...parseExtraSources('CSP_EXTRA_STYLE_SRC')
        ],
        'font-src': [
            "'self'",
            'data:',
            'https://fonts.gstatic.com',
            'https://cdn.jsdelivr.net',
            'https://cdnjs.cloudflare.com',
            'https://cdn.datatables.net',
            'https://code.jquery.com',
            'https://unpkg.com',
            ...parseExtraSources('CSP_EXTRA_FONT_SRC')
        ],
        'img-src': [
            "'self'",
            'data:',
            'blob:',
            'https://tile.openstreetmap.org',
            'https://*.tile.openstreetmap.org',
            'https://*.basemaps.cartocdn.com',
            'https://server.arcgisonline.com',
            'https://*.google.com',
            'https://*.googleapis.com',
            'https://*.gstatic.com',
            'https://tripay.co.id',
            'https://*.tripay.co.id',
            'https://api.qrserver.com',
            'https://raw.githubusercontent.com',
            'https://user-images.githubusercontent.com',
            'https://cdni.iconscout.com',
            'https://img.freepik.com',
            'https://unpkg.com',
            'https://cdn.jsdelivr.net',
            'https://cdnjs.cloudflare.com',
            ...parseExtraSources('CSP_EXTRA_IMG_SRC')
        ],
        'connect-src': [
            "'self'",
            'ws:',
            'wss:',
            'https://challenges.cloudflare.com',
            'https://router.project-osrm.org',
            'https://nominatim.openstreetmap.org',
            'https://maps.googleapis.com',
            'https://*.googleapis.com',
            'https://fcm.googleapis.com',
            'https://fcmregistrations.googleapis.com',
            'https://firebaseinstallations.googleapis.com',
            'https://cdn.jsdelivr.net',
            'https://cdnjs.cloudflare.com',
            'https://cdn.datatables.net',
            'https://code.jquery.com',
            'https://unpkg.com',
            ...parseExtraSources('CSP_EXTRA_CONNECT_SRC')
        ],
        'frame-src': [
            "'self'",
            'blob:',
            'https://challenges.cloudflare.com',
            'https://tripay.co.id',
            'https://*.tripay.co.id',
            'https://app.midtrans.com',
            'https://app.sandbox.midtrans.com',
            'https://checkout.xendit.co',
            'https://checkout-staging.xendit.co',
            'https://www.google.com',
            'https://maps.google.com',
            ...parseExtraSources('CSP_EXTRA_FRAME_SRC')
        ],
        'worker-src': ["'self'", 'blob:'],
        'media-src': ["'self'", 'blob:', 'data:'],
        'form-action': [
            "'self'",
            'https://tripay.co.id',
            'https://*.tripay.co.id',
            'https://app.midtrans.com',
            'https://app.sandbox.midtrans.com',
            'https://checkout.xendit.co',
            'https://accounts.google.com'
        ],
        'report-uri': ['/api/security/csp-report']
    };

    if (isHttps) {
        directives['upgrade-insecure-requests'] = [];
    }

    return directives;
}

function serializeCsp(directives) {
    return Object.entries(directives)
        .map(([key, values]) => (values && values.length > 0 ? `${key} ${values.join(' ')}` : key))
        .join('; ');
}

/**
 * Minimal Permissions-Policy aligned with audited browser API usage:
 *   - camera=(self)      : Customer photo capture, Technician PSB registration, HRIS face attendance
 *   - geolocation=(self) : GIS/ODP/Pole mapping, Technician PSB GPS, HRIS geofence attendance
 *   - fullscreen=(self)  : GIS fullscreen map, AP/OLT embedded viewer
 *   - All unused hardware/sensor/tracking APIs explicitly disabled: ()
 */
function buildPermissionsPolicy() {
    return [
        'camera=(self)',
        'geolocation=(self)',
        'fullscreen=(self)',
        'microphone=()',
        'payment=()',
        'usb=()',
        'bluetooth=()',
        'magnetometer=()',
        'gyroscope=()',
        'accelerometer=()',
        'ambient-light-sensor=()',
        'autoplay=()',
        'display-capture=()',
        'picture-in-picture=()',
        'browsing-topics=()'
    ].join(', ');
}

const PERMISSIONS_POLICY_VALUE = buildPermissionsPolicy();

function securityHeadersMiddleware(req, res, next) {
    // 1. Permissions-Policy (always applied)
    res.setHeader('Permissions-Policy', PERMISSIONS_POLICY_VALUE);

    // 2. Content-Security-Policy (enforce | report-only | off)
    const mode = getCspMode();
    const reqPath = String(req.path || req.originalUrl || '');
    const isExempt = CSP_EXEMPT_PREFIXES.some((prefix) => reqPath.startsWith(prefix));
    const https = isHttpsRequest(req);

    const applyPolicy = ({ strictScript = false, nonce = '' } = {}) => {
        if (mode === 'off' || isExempt) return;
        const policy = serializeCsp(buildCspDirectives({ isHttps: https, strictScript, nonce }));
        if (mode === 'report-only') {
            res.setHeader('Content-Security-Policy-Report-Only', policy);
        } else {
            res.setHeader('Content-Security-Policy', policy);
        }
    };

    // Allow route handlers to fall back to compat CSP if rendering a legacy theme with inline handlers
    res.useCompatCsp = () => applyPolicy({ strictScript: false });

    if (mode !== 'off' && !isExempt) {
        const isStrictRoute = STRICT_SCRIPT_CSP_PATHS.has(reqPath);
        if (isStrictRoute) {
            const nonce = crypto.randomBytes(16).toString('base64');
            res.locals.cspNonce = nonce;
            applyPolicy({ strictScript: true, nonce });
        } else {
            applyPolicy({ strictScript: false });
        }
    }

    next();
}

// Ring buffer & per-IP rate limiter for CSP violation reports
const recentViolations = [];
const MAX_VIOLATION_BUFFER = 100;
const reportRateMap = new Map();
const REPORT_WINDOW_MS = 60 * 1000;
const MAX_REPORTS_PER_MIN = 60;

function sanitizeReportField(val, maxLen = 200) {
    return String(val || '')
        .replace(/[\r\n\t]+/g, ' ')
        .trim()
        .slice(0, maxLen);
}

function createCspReportRouter() {
    const router = express.Router();
    router.post(
        '/csp-report',
        express.json({
            type: ['application/csp-report', 'application/reports+json', 'application/json'],
            limit: '16kb'
        }),
        (req, res) => {
            try {
                const ip = req.clientIp || req.ip || 'unknown';
                const now = Date.now();
                const entry = reportRateMap.get(ip);
                if (!entry || now - entry.windowStart > REPORT_WINDOW_MS) {
                    reportRateMap.set(ip, { windowStart: now, count: 1 });
                } else {
                    entry.count += 1;
                    if (entry.count > MAX_REPORTS_PER_MIN) {
                        return res.status(204).end();
                    }
                }
                if (reportRateMap.size > 1000) {
                    for (const [k, v] of reportRateMap.entries()) {
                        if (now - v.windowStart > REPORT_WINDOW_MS) reportRateMap.delete(k);
                    }
                }

                const body = req.body || {};
                const report = body['csp-report'] || (Array.isArray(body) ? (body[0] && body[0].body) : body) || {};
                const record = {
                    at: new Date(now).toISOString(),
                    documentUri: sanitizeReportField(report['document-uri'] || report.documentURL),
                    effectiveDirective: sanitizeReportField(report['effective-directive'] || report.effectiveDirective || report['violated-directive']),
                    blockedUri: sanitizeReportField(report['blocked-uri'] || report.blockedURL),
                    sourceFile: sanitizeReportField(report['source-file'] || report.sourceFile),
                    lineNumber: Number(report['line-number'] || report.lineNumber || 0) || 0,
                    disposition: sanitizeReportField(report.disposition || getCspMode(), 20)
                };

                if (record.effectiveDirective || record.blockedUri) {
                    recentViolations.unshift(record);
                    if (recentViolations.length > MAX_VIOLATION_BUFFER) recentViolations.pop();
                    logger.warn(
                        `[CSP-REPORT] directive=${record.effectiveDirective} blocked=${record.blockedUri} doc=${record.documentUri} src=${record.sourceFile}:${record.lineNumber}`
                    );
                }
            } catch (err) {
                logger.debug(`[CSP-REPORT] Parse error: ${err.message}`);
            }
            return res.status(204).end();
        }
    );
    return router;
}

function getRecentCspViolations() {
    return recentViolations.slice();
}

module.exports = {
    getCspMode,
    buildCspDirectives,
    serializeCsp,
    buildPermissionsPolicy,
    securityHeadersMiddleware,
    createCspReportRouter,
    getRecentCspViolations
};
