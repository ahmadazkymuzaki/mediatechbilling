/**
 * MediaTech Billing — Admin Dashboard Router: Authentication & OAuth Management
 * Mounted at: /admin/oauth-management (System Management -> Authentication & OAuth)
 */
const express = require('express');
const router = express.Router();
const db = require('../services/database');
const googleOAuthService = require('../services/googleOAuthService');
const auditService = require('../services/auditService');
const { getSetting } = require('../config/settingsManager');
const { verifyPortalJwt } = require('../utils/securityConfig');

function readCookie(req, name) {
    if (req.cookies && req.cookies[name]) return req.cookies[name];
    const hdr = req.headers?.cookie || '';
    const match = hdr.split(';').map((s) => s.trim()).find((s) => s.startsWith(`${name}=`));
    return match ? decodeURIComponent(match.slice(name.length + 1)) : null;
}

function dbGet(sql, params = []) {
    return new Promise((resolve) => {
        db.get(sql, params, (err, row) => resolve(!err && row ? row : null));
    });
}

function jsonSafe(data) {
    return JSON.stringify(data ?? null)
        .replace(/</g, '\\u003c')
        .replace(/>/g, '\\u003e')
        .replace(/&/g, '\\u0026')
        .replace(/\u2028/g, '\\u2028')
        .replace(/\u2029/g, '\\u2029');
}

function requireOAuthAdmin() {
    return async (req, res, next) => {
        const wantsJson = req.xhr || req.headers.accept?.includes('application/json') || req.path.startsWith('/api/');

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
        }

        if (!req.session || !req.session.isAdmin || req.session.isNoc || String(req.session.adminRole || '').toLowerCase() === 'noc') {
            if (req.session && (req.session.isNoc || req.session.isCollector || req.session.customer || req.session.isTechnician || req.session.isCashier || req.session.agentId)) {
                await auditService.logSecurityIncident({
                    req,
                    eventType: 'UNAUTHORIZED_ACCESS',
                    severity: 'HIGH',
                    riskScore: 80,
                    targetResource: req.originalUrl,
                    description: 'Percobaan akses tidak sah ke OAuth Management dari portal non-Admin',
                    status: 'BLOCKED'
                }).catch(() => {});
                if (wantsJson) {
                    return res.status(403).json({ success: false, message: 'Akses ditolak (403): Hanya Super Admin yang diizinkan.' });
                }
                return res.status(403).render('error', { message: 'Akses ditolak.', error: { status: 403 } });
            }
            if (wantsJson) {
                return res.status(401).json({ success: false, message: 'Autentikasi Admin diperlukan.' });
            }
            return res.redirect('/admin/login');
        }

        if (req.session.isApiToken) {
            return res.status(403).json({ success: false, message: 'Pengaturan OAuth hanya diizinkan melalui sesi login interaktif.' });
        }

        const adminId = req.session.adminId ? Number(req.session.adminId) : null;
        const dbAdmin = adminId ? await dbGet('SELECT id, username, role, permissions FROM admins WHERE id = ?', [adminId]) : null;
        const effectiveRole = String(dbAdmin?.role || req.session.adminRole || '').toLowerCase();
        const isSuperAdmin = ['super_admin', 'superadmin', 'owner'].includes(effectiveRole) || adminId === 1;

        if (!isSuperAdmin) {
            let explicitPerms = [];
            if (dbAdmin?.permissions) {
                try {
                    const parsed = JSON.parse(dbAdmin.permissions);
                    if (Array.isArray(parsed)) explicitPerms = parsed;
                } catch (_) {}
            }
            if (!explicitPerms.includes('oauth_manage')) {
                if (wantsJson) {
                    return res.status(403).json({ success: false, message: 'Akses ditolak (403): Diperlukan role Super Admin atau permission oauth_manage.' });
                }
                return res.status(403).render('error', { message: 'Akses ditolak: Diperlukan permission oauth_manage.', error: { status: 403 } });
            }
        }

        req.oauthActor = {
            id: `admin:${adminId || 1}`,
            name: dbAdmin?.username || req.session.adminUser || 'Super Admin',
            isSuperAdmin
        };
        return next();
    };
}

// 1. Main Page (/admin/oauth-management)
router.get('/', requireOAuthAdmin(), async (req, res) => {
    try {
        const [config, connectedAccounts, loginLogs] = await Promise.all([
            Promise.resolve(googleOAuthService.getPublicConfiguration(req)),
            googleOAuthService.queryConnectedAccounts({ page: 1, limit: 20 }),
            googleOAuthService.queryLoginLogs({ page: 1, limit: 25 })
        ]);

        res.render('admin/system/oauth-management', {
            page: 'oauth_management',
            title: 'Authentication & Google OAuth',
            companyName: getSetting('company_name', 'MediaTech Digital'),
            adminUser: req.oauthActor.name,
            oauthActor: req.oauthActor,
            config,
            connectedAccounts,
            loginLogs,
            jsonSafe
        });
    } catch (error) {
        res.status(500).render('error', { message: `Gagal memuat OAuth Management: ${error.message}`, error: { status: 500 } });
    }
});

// 2. Get Public OAuth Config & Overview
router.get('/api/config', requireOAuthAdmin(), async (req, res) => {
    try {
        res.json({
            success: true,
            config: googleOAuthService.getPublicConfiguration(req)
        });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

// 3. Update OAuth Config & Role Access Policy
router.post('/api/config', requireOAuthAdmin(), async (req, res) => {
    try {
        const config = await googleOAuthService.updateConfiguration(req.body || {}, req.oauthActor, req);
        res.json({
            success: true,
            message: 'Konfigurasi Google Authentication & kebijakan akses role berhasil disimpan.',
            config
        });
    } catch (error) {
        res.status(error.statusCode || 400).json({ success: false, message: error.message });
    }
});

// 4. Paginated Connected Accounts
router.get('/api/accounts', requireOAuthAdmin(), async (req, res) => {
    try {
        const data = await googleOAuthService.queryConnectedAccounts({
            page: req.query.page,
            limit: req.query.limit,
            role: req.query.role || '',
            search: req.query.search || ''
        });
        res.json({ success: true, ...data });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

// 5. Admin Unlink Connected Account
router.delete('/api/accounts/:id', requireOAuthAdmin(), async (req, res) => {
    try {
        await googleOAuthService.adminForceUnlinkById(req.params.id, req.oauthActor, req);
        res.json({ success: true, message: 'Hubungan akun Google berhasil diputuskan.' });
    } catch (error) {
        res.status(error.statusCode || 400).json({ success: false, message: error.message });
    }
});

// 6. Paginated OAuth Login Logs
router.get('/api/logs', requireOAuthAdmin(), async (req, res) => {
    try {
        const data = await googleOAuthService.queryLoginLogs({
            page: req.query.page,
            limit: req.query.limit,
            role: req.query.role || '',
            status: req.query.status || '',
            search: req.query.search || ''
        });
        res.json({ success: true, ...data });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

module.exports = router;
