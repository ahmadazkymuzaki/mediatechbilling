/**
 * MediaTech Billing — Admin Dashboard: Firebase FCM Management Center
 * Mounted under:
 *   /admin/monitoring-center/fcm  (System Monitoring -> Firebase FCM Management)
 *   /admin/fcm-management         (Direct alias supporting explicit NOC FCM permissions)
 */
const { localDate } = require('../utils/billingPeriod');
const express = require('express');
const { getClientIp } = require('../utils/ipSecurityUtils');
const router = express.Router();
const db = require('../services/database');
const fcmService = require('../services/fcmService');
const fcmDeviceService = require('../services/fcmDeviceService');
const monitoringService = require('../services/monitoringService');
const auditService = require('../services/auditService');
const { getSetting } = require('../config/settingsManager');
const { verifyPortalJwt } = require('../utils/securityConfig');

function readCookie(req, name) {
    if (req.cookies && req.cookies[name]) return req.cookies[name];
    const hdr = req.headers?.cookie || '';
    const match = hdr.split(';').map(s => s.trim()).find(s => s.startsWith(`${name}=`));
    return match ? decodeURIComponent(match.slice(name.length + 1)) : null;
}

function dbGet(sql, params = []) {
    return new Promise((resolve) => {
        db.get(sql, params, (err, row) => resolve(!err && row ? row : null));
    });
}

function dbAll(sql, params = []) {
    return new Promise((resolve) => {
        db.all(sql, params, (err, rows) => resolve(!err && rows ? rows : []));
    });
}

/**
 * Check whether an authenticated NOC account was explicitly granted noc.fcm.view or noc.fcm.manage.
 */
async function checkNocFcmPermission(nocId, requiredLevel = 'view') {
    if (!nocId) return false;
    const needed = requiredLevel === 'manage'
        ? ['noc.fcm.manage']
        : ['noc.fcm.view', 'noc.fcm.manage'];

    const placeholders = needed.map(() => '?').join(',');
    const row = await dbGet(
        `SELECT 1 AS allowed
         FROM noc_user_permissions
         WHERE noc_id = ? AND permission_key IN (${placeholders}) AND granted = 1
         LIMIT 1`,
        [Number(nocId), ...needed]
    );
    return Boolean(row && row.allowed);
}

/**
 * Granular RBAC middleware for Firebase FCM Management (Section 11):
 *  - Super Admin: full view & manage access
 *  - Admin: checks fcm_view / fcm_manage (or monitoring_view if default NULL permissions)
 *  - NOC: allowed ONLY when explicitly granted noc.fcm.view / noc.fcm.manage
 *  - Collector, Customer, Technician, Agent, Unauthenticated: strictly blocked (401/403)
 */
function requireFcmPermission(level = 'view') {
    return async (req, res, next) => {
        const wantsJson = req.xhr || req.headers.accept?.includes('application/json') || req.path.startsWith('/api/');

        // Restore Admin or NOC session from cookie if session not hydrated yet
        if (!req.session?.isAdmin && !req.session?.isNoc) {
            const adminToken = readCookie(req, 'admin_token');
            if (adminToken) {
                try {
                    const dec = verifyPortalJwt(adminToken, 'admin');
                    if (dec?.adminId && String(dec.adminRole || '').toLowerCase() !== 'noc') {
                        req.session.isAdmin = true;
                        req.session.adminId = dec.adminId;
                        req.session.adminUser = dec.adminUser;
                        req.session.adminRole = dec.adminRole || 'admin';
                    }
                } catch (_) {}
            }
            const nocToken = readCookie(req, 'noc_token');
            if (!req.session?.isAdmin && nocToken) {
                try {
                    const dec = verifyPortalJwt(nocToken, 'noc');
                    if (dec?.nocId) {
                        req.session.isNoc = true;
                        req.session.nocId = dec.nocId;
                        req.session.nocUser = dec.nocUser;
                    }
                } catch (_) {}
            }
        }

        // Explicitly reject Customer / Collector / Technician / Agent / Unauthenticated
        if (!req.session || (!req.session.isAdmin && !req.session.isNoc)) {
            if (wantsJson) {
                return res.status(401).json({ success: false, message: 'Autentikasi Admin diperlukan untuk mengakses FCM Management.' });
            }
            return res.redirect('/admin/login');
        }

        // NOC access check (strictly opt-in via noc_user_permissions)
        if (req.session.isNoc && !req.session.isAdmin) {
            const nocAllowed = await checkNocFcmPermission(req.session.nocId, level);
            if (!nocAllowed) {
                await auditService.logSecurityIncident({
                    req,
                    eventType: 'UNAUTHORIZED_ACCESS',
                    severity: 'MEDIUM',
                    riskScore: 65,
                    targetResource: req.originalUrl,
                    description: `NOC ${req.session.nocUser || req.session.nocId} ditolak mengakses FCM Management (${level})`,
                    status: 'BLOCKED'
                }).catch(() => {});
                if (wantsJson) {
                    return res.status(403).json({ success: false, message: 'Akses ditolak (403): Akun NOC tidak memiliki permission khusus FCM Management.' });
                }
                return res.status(403).render('error', { message: 'Akses ditolak: Permission khusus FCM belum diberikan untuk akun NOC ini.', error: { status: 403 } });
            }
            req.fcmActor = {
                id: `noc:${req.session.nocId}`,
                name: req.session.nocName || req.session.nocUser || 'NOC',
                role: 'noc',
                canManage: await checkNocFcmPermission(req.session.nocId, 'manage')
            };
            return next();
        }

        // Reject non-interactive static API tokens on state-changing actions
        if (level === 'manage' && req.session.isApiToken) {
            return res.status(403).json({ success: false, message: 'Aksi manajemen FCM hanya diizinkan melalui sesi interaktif.' });
        }

        const adminRole = String(req.session.adminRole || '').toLowerCase();
        const isSuperAdmin = ['super_admin', 'superadmin', 'owner'].includes(adminRole) || Number(req.session.adminId) === 1;

        if (!isSuperAdmin && req.session.adminId) {
            const perms = await monitoringService.getAdminPermissions(req.session.adminId);
            const neededPerm = level === 'manage' ? 'fcm_manage' : 'fcm_view';
            const allowed = perms.includes(neededPerm) || (level === 'view' && perms.includes('fcm_manage'));
            if (!allowed) {
                if (wantsJson) {
                    return res.status(403).json({ success: false, message: `Forbidden: Diperlukan permission ${neededPerm}` });
                }
                return res.status(403).render('error', { message: `Akses ditolak: Diperlukan permission ${neededPerm}`, error: { status: 403 } });
            }
        }

        let canManage = isSuperAdmin;
        if (!canManage && req.session.adminId) {
            const perms = await monitoringService.getAdminPermissions(req.session.adminId);
            canManage = perms.includes('fcm_manage');
        }

        req.fcmActor = {
            id: `admin:${req.session.adminId || req.session.adminUser || 1}`,
            name: req.session.adminUser || 'Admin',
            role: isSuperAdmin ? 'super_admin' : 'admin',
            canManage
        };
        return next();
    };
}

function jsonSafe(data) {
    return JSON.stringify(data ?? null)
        .replace(/</g, '\\u003c')
        .replace(/>/g, '\\u003e')
        .replace(/&/g, '\\u0026')
        .replace(/\u2028/g, '\\u2028')
        .replace(/\u2029/g, '\\u2029');
}

// =============================================================================
// MAIN DASHBOARD PAGE (Server-Rendered Initial State + Dynamic Sub-Tabs)
// =============================================================================

router.get('/', requireFcmPermission('view'), async (req, res) => {
    try {
        const range = monitoringService.resolveDateRange(req.query);
        const activeTab = ['overview', 'devices', 'logs', 'batches', 'diagnostics', 'maintenance'].includes(req.query.tab)
            ? req.query.tab
            : 'overview';

        const [overview, initialDevices, maintenance] = await Promise.all([
            fcmDeviceService.getOverviewAnalytics(14),
            fcmDeviceService.queryDevices({ page: 1, limit: 20 }),
            fcmDeviceService.getMaintenanceSummary()
        ]);

        res.render('admin/monitoring-center/fcm-management', {
            page: 'mc_fcm_management',
            title: 'Firebase FCM Management',
            companyName: getSetting('company_name', 'MediaTech Digital'),
            adminUser: req.fcmActor?.name || 'Admin',
            fcmActor: req.fcmActor,
            activeTab,
            range,
            overview,
            initialDevices,
            maintenance,
            jsonSafe
        });
    } catch (error) {
        res.status(500).render('error', { message: `Gagal memuat Firebase FCM Management: ${error.message}`, error: { status: 500 } });
    }
});

// =============================================================================
// JSON API ENDPOINTS (Server-Side Paginated & Audited)
// =============================================================================

router.get('/api/overview', requireFcmPermission('view'), async (req, res) => {
    try {
        const data = await fcmDeviceService.getOverviewAnalytics(req.query.days || 14);
        res.json({ success: true, data });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

router.post('/api/verify-sdk', requireFcmPermission('manage'), async (req, res) => {
    try {
        const dryRes = await fcmService.dryRunSend();
        res.json({ success: dryRes.success, result: dryRes, sdkStatus: fcmService.getStatus() });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

router.get('/api/devices', requireFcmPermission('view'), async (req, res) => {
    try {
        const data = await fcmDeviceService.queryDevices({
            search: req.query.search || '',
            role: req.query.role || '',
            appName: req.query.app_name || '',
            tokenStatus: req.query.token_status || '',
            platform: req.query.platform || '',
            sortBy: req.query.sort_by || 'updated_at',
            sortDir: req.query.sort_dir || 'DESC',
            page: req.query.page || 1,
            limit: req.query.limit || 20
        });
        res.json({ success: true, ...data });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

router.get('/api/devices/:id', requireFcmPermission('view'), async (req, res) => {
    try {
        const detail = await fcmDeviceService.getDeviceDetail(req.params.id);
        if (!detail) return res.status(404).json({ success: false, message: 'Perangkat tidak ditemukan' });
        res.json({ success: true, device: detail });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

router.post('/api/devices/:id/action', requireFcmPermission('manage'), async (req, res) => {
    try {
        const action = String(req.body?.action || '').trim();
        const out = await fcmDeviceService.updateDeviceStatusByAdmin({
            deviceId: req.params.id,
            action,
            actor: req.fcmActor,
            ipAddress: getClientIp(req)
        });
        res.json(out);
    } catch (err) {
        res.status(err.statusCode || 500).json({ success: false, message: err.message });
    }
});

router.get('/api/logs', requireFcmPermission('view'), async (req, res) => {
    try {
        const data = await fcmDeviceService.queryNotificationLogs({
            fromDate: req.query.from || '',
            toDate: req.query.to || '',
            role: req.query.role || '',
            notificationType: req.query.notification_type || '',
            status: req.query.status || '',
            search: req.query.search || '',
            page: req.query.page || 1,
            limit: req.query.limit || 25
        });
        res.json({ success: true, ...data });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

router.get('/api/batches', requireFcmPermission('view'), async (req, res) => {
    try {
        const data = await fcmDeviceService.queryBatches({
            role: req.query.role || '',
            status: req.query.status || '',
            page: req.query.page || 1,
            limit: req.query.limit || 20
        });
        res.json({ success: true, ...data });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

router.get('/api/batches/:batchId', requireFcmPermission('view'), async (req, res) => {
    try {
        const detail = await fcmDeviceService.getBatchDetail(req.params.batchId);
        if (!detail) return res.status(404).json({ success: false, message: 'Batch tidak ditemukan' });
        res.json({ success: true, ...detail });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

router.get('/api/diagnostics', requireFcmPermission('view'), async (req, res) => {
    try {
        const result = await fcmDeviceService.runDiagnostics({
            deviceId: req.query.device_id || null,
            role: req.query.role || '',
            userId: req.query.user_id || null
        });
        res.json({ success: true, diagnostics: result });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

router.get('/api/users-lookup', requireFcmPermission('view'), async (req, res) => {
    try {
        const role = fcmDeviceService.normalizeRole(req.query.role || 'customer');
        const q = `%${String(req.query.q || '').trim()}%`;

        let sql = '';
        let params = [q, q];
        if (role === 'admin') {
            sql = `SELECT id, COALESCE(name, username) AS label, username AS sub FROM admins WHERE COALESCE(name, '') LIKE ? OR COALESCE(username, '') LIKE ? ORDER BY id ASC LIMIT 25`;
        } else if (role === 'collector') {
            sql = `SELECT id, name AS label, COALESCE(phone, '') AS sub FROM collectors WHERE COALESCE(name, '') LIKE ? OR COALESCE(phone, '') LIKE ? ORDER BY name ASC LIMIT 25`;
        } else if (role === 'technician') {
            sql = `SELECT id, name AS label, COALESCE(phone, '') AS sub FROM technicians WHERE COALESCE(name, '') LIKE ? OR COALESCE(phone, '') LIKE ? ORDER BY name ASC LIMIT 25`;
        } else if (role === 'agent') {
            sql = `SELECT id, COALESCE(name, username) AS label, COALESCE(phone, username, '') AS sub FROM agents WHERE COALESCE(name, '') LIKE ? OR COALESCE(username, '') LIKE ? ORDER BY id ASC LIMIT 25`;
        } else {
            sql = `SELECT id, COALESCE(name, username) AS label, COALESCE(phone, username, '') AS sub FROM customers WHERE COALESCE(name, '') LIKE ? OR COALESCE(phone, '') LIKE ? OR COALESCE(username, '') LIKE ? ORDER BY name ASC LIMIT 25`;
            params = [q, q, q];
        }

        const users = await dbAll(sql, params);
        res.json({ success: true, role, users });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

router.post('/api/test-notification', requireFcmPermission('manage'), async (req, res) => {
    try {
        const body = req.body || {};
        const out = await fcmDeviceService.sendAdminTestNotification({
            targetType: body.target_type,
            deviceId: body.device_id || null,
            userId: body.user_id || null,
            role: body.role || null,
            title: body.title || '',
            body: body.body || '',
            actor: req.fcmActor,
            ipAddress: getClientIp(req)
        });
        res.json({ success: true, dispatch: out });
    } catch (err) {
        res.status(400).json({ success: false, message: err.message });
    }
});

router.get('/api/maintenance', requireFcmPermission('view'), async (req, res) => {
    try {
        const summary = await fcmDeviceService.getMaintenanceSummary({
            fromDate: req.query.from || '',
            toDate: req.query.to || ''
        });
        res.json({ success: true, summary });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

router.post('/api/maintenance/retention', requireFcmPermission('manage'), async (req, res) => {
    try {
        const out = await fcmDeviceService.updateRetentionPolicy({
            retentionDays: req.body?.retention_days,
            actor: req.fcmActor,
            ipAddress: getClientIp(req)
        });
        res.json(out);
    } catch (err) {
        res.status(400).json({ success: false, message: err.message });
    }
});

router.post('/api/maintenance/cleanup-logs', requireFcmPermission('manage'), async (req, res) => {
    try {
        const out = await fcmDeviceService.cleanupOldLogs({
            retentionDays: req.body?.retention_days ?? null,
            actor: req.fcmActor,
            ipAddress: getClientIp(req)
        });
        res.json(out);
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

router.post('/api/maintenance/purge-invalid', requireFcmPermission('manage'), async (req, res) => {
    try {
        const out = await fcmDeviceService.purgeInvalidTokens({
            actor: req.fcmActor,
            ipAddress: getClientIp(req)
        });
        res.json(out);
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

router.get('/api/export/:dataset', requireFcmPermission('manage'), async (req, res) => {
    try {
        const dataset = ['devices', 'logs', 'batches'].includes(req.params.dataset)
            ? req.params.dataset
            : 'devices';
        const csv = await fcmDeviceService.exportCsv({
            dataset,
            filters: {
                fromDate: req.query.from || '',
                toDate: req.query.to || '',
                role: req.query.role || '',
                status: req.query.status || ''
            },
            actor: req.fcmActor,
            ipAddress: getClientIp(req)
        });

        const filename = `mediatech-fcm-${dataset}-${localDate(new Date())}.csv`;
        res.setHeader('Content-Type', 'text/csv; charset=utf-8');
        res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
        res.send(csv);
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

module.exports = router;
