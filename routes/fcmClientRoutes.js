/**
 * Unified Authenticated Multi-Device FCM Client API
 * Endpoints:
 *   POST /api/fcm/register    — Register / refresh device FCM token (role & userId strictly derived from session/JWT!)
 *   POST /api/fcm/unregister  — Unlink current device on logout without affecting sibling devices
 *   POST /api/fcm/telemetry   — Report device delivery / user open event for a notification_id
 *   GET  /api/fcm/my-devices  — List active devices linked to the currently authenticated user (masked tokens)
 */
const express = require('express');
const router = express.Router();
const db = require('../services/database');
const fcmDeviceService = require('../services/fcmDeviceService');
const { verifyPortalJwt } = require('../utils/securityConfig');
const { authManager } = require('./technicianAuth');
const logger = require('../config/logger');

function readCookie(req, name) {
    if (req.cookies && req.cookies[name]) return req.cookies[name];
    const hdr = req.headers?.cookie || '';
    const match = hdr.split(';').map(s => s.trim()).find(s => s.startsWith(`${name}=`));
    return match ? decodeURIComponent(match.slice(name.length + 1)) : null;
}

function generatePhoneVariants(input) {
    if (!input) return [];
    let s = String(input).replace(/[^0-9+]/g, '');
    if (s.startsWith('+')) s = s.slice(1);
    let norm = s;
    if (s.startsWith('0')) norm = '62' + s.slice(1);
    else if (/^8[0-9]{7,13}$/.test(s)) norm = '62' + s;
    const local = norm.startsWith('62') ? '0' + norm.slice(2) : norm;
    const plus = '+' + norm;
    return [...new Set([String(input).trim(), norm, local, plus])].filter(Boolean);
}

/**
 * Resolve authenticated user identity & role STRICTLY from server-side session or signed portal JWT.
 * NEVER trusts role or user_id from req.body (Section 4 & 11)!
 */
async function resolveAuthenticatedIdentity(req) {
    // Allow explicit portal scope hint ONLY to disambiguate when a browser has multiple portal cookies open simultaneously,
    // while still verifying that exact portal's cryptographic session/JWT!
    const portalHint = String(req.headers['x-portal-scope'] || req.query.scope || '').trim().toLowerCase();

    const tryAdmin = async () => {
        if (req.session?.isAdmin) {
            if (req.session.adminId) {
                return { userId: Number(req.session.adminId), role: 'admin' };
            }
            if (req.session.adminUser) {
                const row = await new Promise(r => db.get('SELECT id FROM admins WHERE LOWER(username) = LOWER(?)', [req.session.adminUser], (e, x) => r(x)));
                if (row) return { userId: Number(row.id), role: 'admin' };
            }
        }
        const admTok = readCookie(req, 'admin_token');
        if (admTok) {
            try {
                const dec = verifyPortalJwt(admTok, 'admin');
                if (dec?.adminId) return { userId: Number(dec.adminId), role: 'admin' };
            } catch (_) {}
        }
        return null;
    };

    const tryCollector = async () => {
        if (req.session?.isCollector && req.session?.collectorId) {
            return { userId: Number(req.session.collectorId), role: 'collector' };
        }
        const colTok = req.session?.collectorToken || readCookie(req, 'collector_token');
        if (colTok) {
            try {
                const dec = verifyPortalJwt(colTok, 'collector');
                if (dec?.id) return { userId: Number(dec.id), role: 'collector' };
            } catch (_) {}
        }
        return null;
    };

    const tryCustomer = async () => {
        if (req.session?.customer?.id) {
            return { userId: Number(req.session.customer.id), role: 'customer' };
        }
        const custTok = readCookie(req, 'customer_token');
        if (custTok) {
            try {
                const dec = verifyPortalJwt(custTok, 'customer');
                if (dec?.id) return { userId: Number(dec.id), role: 'customer' };
                if (dec?.phone) {
                    const vars = generatePhoneVariants(dec.phone);
                    const ph = vars.map(() => '?').join(',');
                    const row = await new Promise(r => db.get(`SELECT id FROM customers WHERE phone IN (${ph}) ORDER BY id DESC LIMIT 1`, vars, (e, x) => r(x)));
                    if (row) return { userId: Number(row.id), role: 'customer' };
                }
            } catch (_) {}
        }
        if (req.session?.phone) {
            const vars = generatePhoneVariants(req.session.phone);
            if (vars.length > 0) {
                const ph = vars.map(() => '?').join(',');
                const row = await new Promise(r => db.get(`SELECT id FROM customers WHERE phone IN (${ph}) ORDER BY id DESC LIMIT 1`, vars, (e, x) => r(x)));
                if (row) return { userId: Number(row.id), role: 'customer' };
            }
        }
        return null;
    };

    const tryTechnician = async () => {
        if (req.session?.isTechnician && req.session?.technicianId) {
            return { userId: Number(req.session.technicianId), role: 'technician' };
        }
        if (req.session?.technicianSessionId) {
            try {
                const s = await authManager.validateSession(req.session.technicianSessionId);
                if (s?.technician_id || s?.id) return { userId: Number(s.technician_id || s.id), role: 'technician' };
            } catch (_) {}
        }
        const techTok = readCookie(req, 'technician_token');
        if (techTok) {
            try {
                const s = await authManager.validateSession(techTok);
                if (s?.technician_id || s?.id) return { userId: Number(s.technician_id || s.id), role: 'technician' };
            } catch (_) {}
        }
        return null;
    };

    const tryAgent = async () => {
        if (req.session?.agentId) {
            return { userId: Number(req.session.agentId), role: 'agent' };
        }
        return null;
    };

    const tryNoc = async () => {
        if (req.session?.isNoc && req.session?.nocId) {
            return { userId: Number(req.session.nocId), role: 'noc' };
        }
        const nocTok = readCookie(req, 'noc_token');
        if (nocTok) {
            try {
                const dec = verifyPortalJwt(nocTok, 'noc');
                if (dec?.nocId) return { userId: Number(dec.nocId), role: 'noc' };
            } catch (_) {}
        }
        return null;
    };

    const resolversByScope = {
        admin: [tryAdmin],
        collector: [tryCollector],
        customer: [tryCustomer],
        technician: [tryTechnician],
        agent: [tryAgent],
        noc: [tryNoc]
    };

    const orderedResolvers = resolversByScope[portalHint]
        ? [...resolversByScope[portalHint]]
        : [tryAdmin, tryCollector, tryCustomer, tryTechnician, tryAgent, tryNoc];

    for (const fn of orderedResolvers) {
        const identity = await fn();
        if (identity && identity.userId) return identity;
    }
    return null;
}

function setInstallCookie(res, req, installationId) {
    if (!installationId) return;
    res.cookie('fcm_install_id', installationId, {
        maxAge: 365 * 24 * 60 * 60 * 1000,
        httpOnly: true,
        sameSite: 'lax',
        secure: Boolean(req.secure || req.headers['x-forwarded-proto'] === 'https'),
        path: '/'
    });
}

const { actionLimiter } = require('../middleware/authGuard');
const { resolveTrustedClientIp } = require('../utils/ipSecurityUtils');
const fcmApiLimiter = actionLimiter({ actionType: 'SENSITIVE_API', portal: 'fcm', targetField: 'installation_id', maxPerTarget: 15, maxPerIp: 60, windowMinutes: 10 });

router.post('/register', fcmApiLimiter, async (req, res) => {
    try {
        const identity = await resolveAuthenticatedIdentity(req);
        if (!identity) {
            return res.status(401).json({ success: false, message: 'Unauthorized: Sesi login tidak ditemukan' });
        }

        const body = req.body || {};
        const result = await fcmDeviceService.registerDeviceToken({
            userId: identity.userId,
            role: identity.role,
            token: body.token || body.fcm_token,
            installationId: body.installation_id || body.device_uuid || readCookie(req, 'fcm_install_id'),
            deviceName: body.device_name,
            deviceModel: body.device_model,
            manufacturer: body.manufacturer,
            platform: body.platform,
            appName: body.app_name,
            packageName: body.package_name,
            appVersion: body.app_version,
            notificationPermission: body.notification_permission,
            firebaseProjectId: body.firebase_project_id,
            userAgent: req.headers['user-agent'] || '',
            ipAddress: resolveTrustedClientIp(req)
        });

        setInstallCookie(res, req, result.installationId);
        return res.json(result);
    } catch (error) {
        const status = error.statusCode || 500;
        if (status >= 500) logger.error(`[FCM-REGISTER] Error: ${error.message}`);
        return res.status(status).json({ success: false, message: error.message || 'Gagal mendaftarkan perangkat FCM' });
    }
});

router.post('/unregister', fcmApiLimiter, async (req, res) => {
    try {
        const identity = await resolveAuthenticatedIdentity(req);
        if (!identity) {
            return res.status(401).json({ success: false, message: 'Unauthorized' });
        }
        const body = req.body || {};
        const installId = body.installation_id || body.device_uuid || readCookie(req, 'fcm_install_id');
        const out = await fcmDeviceService.unlinkDeviceOnLogout({
            userId: identity.userId,
            role: identity.role,
            installationId: installId,
            token: body.token || body.fcm_token,
            ipAddress: resolveTrustedClientIp(req)
        });
        return res.json({ success: true, ...out });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Gagal melepas perangkat FCM' });
    }
});

router.post('/telemetry', async (req, res) => {
    try {
        const body = req.body || {};
        if (!body.notification_id) {
            return res.status(400).json({ success: false, message: 'notification_id wajib diisi' });
        }
        const out = await fcmDeviceService.recordTelemetry({
            notificationId: body.notification_id,
            event: body.event || 'delivered',
            token: body.token || body.fcm_token || null,
            installationId: body.installation_id || readCookie(req, 'fcm_install_id')
        });
        return res.json({ success: true, ...out });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Gagal mencatat telemetri' });
    }
});

router.get('/my-devices', async (req, res) => {
    try {
        const identity = await resolveAuthenticatedIdentity(req);
        if (!identity) {
            return res.status(401).json({ success: false, message: 'Unauthorized' });
        }
        const data = await fcmDeviceService.queryDevices({
            role: identity.role,
            search: String(identity.userId),
            limit: 25
        });
        const mine = data.items.filter(d => Number(d.user_id) === Number(identity.userId));
        return res.json({ success: true, devices: mine });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Gagal mengambil daftar perangkat' });
    }
});

module.exports = {
    router,
    resolveAuthenticatedIdentity,
    setInstallCookie,
    readCookie
};
