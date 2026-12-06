/**
 * MediaTech Billing — Admin Dashboard Router: GitHub Integration
 * Mounted at: /admin/github-integration (System Management -> GitHub Integration)
 *
 * Security Policy:
 *  - Accessible ONLY by interactive Super Admin or Admin explicitly granted 'github_manage'.
 *  - Push / Pull actions require Super Admin or explicit 'github_manage'.
 *  - Never executes arbitrary shell commands or exposes tokens/credentials.
 */
const express = require('express');
const router = express.Router();
const db = require('../services/database');
const githubIntegrationService = require('../services/githubIntegrationService');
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

function requireGithubAdminAuth() {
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
                    description: 'Percobaan akses tidak sah ke modul GitHub Integration dari portal non-Admin',
                    status: 'BLOCKED'
                }).catch(() => {});
                if (wantsJson) {
                    return res.status(403).json({ success: false, message: 'Akses ditolak (403): GitHub Integration hanya untuk Super Admin.' });
                }
                return res.status(403).render('error', { message: 'Akses ditolak: Anda tidak memiliki izin mengakses GitHub Integration.', error: { status: 403 } });
            }
            if (wantsJson) {
                return res.status(401).json({ success: false, message: 'Autentikasi Super Admin diperlukan.' });
            }
            return res.redirect('/admin/login');
        }

        if (req.session.isApiToken) {
            return res.status(403).json({ success: false, message: 'GitHub Integration hanya diizinkan melalui sesi login interaktif.' });
        }

        const adminId = req.session.adminId ? Number(req.session.adminId) : null;
        const dbAdmin = adminId ? await dbGet('SELECT id, username, role, permissions FROM admins WHERE id = ?', [adminId]) : null;
        const effectiveRole = String(dbAdmin?.role || req.session.adminRole || '').toLowerCase();
        const isSuperAdmin = ['super_admin', 'superadmin', 'owner'].includes(effectiveRole) || adminId === 1;

        if (!isSuperAdmin) {
            let explicitPerms = [];
            if (dbAdmin && dbAdmin.permissions) {
                try {
                    const parsed = JSON.parse(dbAdmin.permissions);
                    if (Array.isArray(parsed)) explicitPerms = parsed;
                } catch (_) {}
            }
            if (!explicitPerms.includes('github_manage')) {
                if (wantsJson) {
                    return res.status(403).json({
                        success: false,
                        message: 'Akses ditolak (403): Diperlukan role Super Admin atau permission khusus github_manage.'
                    });
                }
                return res.status(403).render('error', {
                    message: 'Akses ditolak: Diperlukan role Super Admin atau permission khusus github_manage.',
                    error: { status: 403 }
                });
            }
        }

        req.githubActor = {
            id: `admin:${adminId || 1}`,
            name: dbAdmin?.username || req.session.adminUser || 'Super Admin',
            role: isSuperAdmin ? 'super_admin' : 'admin',
            isSuperAdmin
        };
        return next();
    };
}

// 1. Main Page (/admin/github-integration)
router.get('/', requireGithubAdminAuth(), async (req, res) => {
    try {
        const initialStatus = await githubIntegrationService.getStatus({ fetchRemote: false });
        res.render('admin/system/github-integration', {
            page: 'github_integration',
            title: 'GitHub Repository Integration',
            companyName: getSetting('company_name', 'MediaTech Digital'),
            adminUser: req.githubActor.name,
            githubActor: req.githubActor,
            initialStatus,
            jsonSafe
        });
    } catch (error) {
        res.status(500).render('error', {
            message: `Gagal memuat GitHub Integration: ${error.message}`,
            error: { status: 500 }
        });
    }
});

// 2. Live Status API
router.get('/api/status', requireGithubAdminAuth(), async (req, res) => {
    try {
        const fetchRemote = req.query.fetch === '1' || req.query.fetch === 'true';
        const status = await githubIntegrationService.getStatus({ fetchRemote });
        res.json({ success: true, status });
    } catch (error) {
        res.status(error.statusCode || 500).json({ success: false, message: error.message });
    }
});

// 3. Commit History API
router.get('/api/commits', requireGithubAdminAuth(), async (req, res) => {
    try {
        const commits = await githubIntegrationService.getCommitHistory(req.query.limit || 30);
        res.json({ success: true, commits });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

// 4. Sync Repository (Fetch & Check Divergence)
router.post('/api/sync', requireGithubAdminAuth(), async (req, res) => {
    try {
        const result = await githubIntegrationService.syncRepository(req, req.githubActor);
        res.json({ success: true, ...result });
    } catch (error) {
        res.status(error.statusCode || 500).json({
            success: false,
            message: error.message,
            status: error.statusPayload || null
        });
    }
});

// 5. Pull Latest Changes (Fast-Forward Only)
router.post('/api/pull', requireGithubAdminAuth(), async (req, res) => {
    try {
        const result = await githubIntegrationService.pullLatestChanges(req, req.githubActor);
        res.json({ success: true, ...result });
    } catch (error) {
        res.status(error.statusCode || 500).json({ success: false, message: error.message });
    }
});

// 6. Push Changes (Secret-Checked Commit + Non-Force Push)
router.post('/api/push', requireGithubAdminAuth(), async (req, res) => {
    try {
        const result = await githubIntegrationService.pushChanges(
            req,
            { commitMessage: req.body?.commitMessage || '' },
            req.githubActor
        );
        res.json({ success: true, ...result });
    } catch (error) {
        res.status(error.statusCode || 500).json({ success: false, message: error.message });
    }
});

module.exports = router;
