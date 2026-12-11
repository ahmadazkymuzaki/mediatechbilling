const express = require('express');
const router = express.Router();
const os = require('os');
const auditService = require('../services/auditService');
const backupService = require('../services/backupService');
const { authSecurityService, CANONICAL_EVENTS, WHITELIST_CATEGORIES } = require('../services/authSecurityService');
const { adminAuth } = require('./adminAuth');
const { getVersionInfo, getVersionBadge } = require('../config/version-utils');
const { getSetting, getBooleanSetting, parseStrictBoolean, clearSettingsCache } = require('../config/settingsManager');
const db = require('../services/database');
const bcrypt = require('bcrypt');
const SALT_ROUNDS = 10;

async function getSecuritySettings() {
    return {
        companyName: getSetting('company_name', 'MediaTech Digital'),
        logoFilename: getSetting('logo_filename', 'logo.png'),
        is2FAMasterEnabled: getBooleanSetting('security_2fa_master_enabled', true)
    };
}

// Require interactive admin session (block fixed API token sessions from security/admin management)
async function requireInteractiveAdmin(req, res, next) {
    if (!req.session || !req.session.isAdmin || req.session.isApiToken || !req.session.adminId) {
        await auditService.logSecurityEvent(req, 'BLOCKED_PRIVILEGED_ACTION', 'SECURITY', req.originalUrl, 'Rejected non-interactive/API-token access to security management');
        return res.status(403).json({ success: false, message: 'Aksi keamanan hanya diizinkan melalui sesi login admin interaktif.' });
    }
    next();
}

function checkCanManageSecurity(req) {
    return new Promise((resolve) => {
        if (!req.session || !req.session.isAdmin || req.session.isApiToken || !req.session.adminId) {
            return resolve(false);
        }
        const adminId = Number(req.session.adminId);
        const sessionRole = String(req.session.adminRole || '').toLowerCase();
        if (adminId === 1 || ['super_admin', 'superadmin', 'owner'].includes(sessionRole)) {
            return resolve(true);
        }
        db.get('SELECT role, permissions FROM admins WHERE id = ?', [adminId], (err, row) => {
            if (err || !row) return resolve(false);
            const dbRole = String(row.role || '').toLowerCase();
            if (['super_admin', 'superadmin', 'owner'].includes(dbRole)) return resolve(true);
            try {
                const perms = JSON.parse(row.permissions || '[]');
                return resolve(Array.isArray(perms) && perms.includes('security_manage'));
            } catch (_) {
                return resolve(false);
            }
        });
    });
}

async function requireSecurityManagePermission(req, res, next) {
    const allowed = await checkCanManageSecurity(req);
    if (!allowed) {
        await auditService.logSecurityEvent(req, 'BLOCKED_PRIVILEGED_ACTION', 'SECURITY', req.originalUrl, 'Rejected security config mutation without security_manage / super_admin permission');
        return res.status(403).json({
            success: false,
            message: 'Akses ditolak: Hanya Super Admin atau akun dengan izin "security_manage" yang dapat mengubah pengaturan keamanan.'
        });
    }
    next();
}

// =============================================================================
// SECURITY MANAGEMENT CENTER MAIN VIEW (/admin/security)
// =============================================================================
router.get('/', adminAuth, async (req, res) => {
    try {
        const [logs, appSettings, analytics, whitelistHistory, canManageSecurity] = await Promise.all([
            auditService.getAuditLogs(100),
            getSecuritySettings(),
            authSecurityService.getDashboardAnalytics({ hours: Number(req.query.hours) || 24 }),
            authSecurityService.getWhitelistHistory(40),
            checkCanManageSecurity(req)
        ]);

        const currentIpInfo = authSecurityService.getTrustedIpInfo(req);

        res.render('admin/security/index', {
            title: 'Security Management & Anti-Brute Force Center',
            logs,
            appSettings,
            analytics,
            whitelistHistory,
            canManageSecurity,
            currentIpInfo,
            canonicalEvents: Object.values(CANONICAL_EVENTS),
            whitelistCategories: Array.from(WHITELIST_CATEGORIES),
            serverInfo: {
                platform: `${os.type()} ${os.release()} (${os.arch()})`,
                nodeVersion: process.version,
                trustProxyMode: process.env.TRUSTED_PROXY_IPS ? `loopback + ${process.env.TRUSTED_PROXY_IPS}` : 'loopback (Direct Public IP / aaPanel Local Reverse Proxy)'
            },
            versionInfo: getVersionInfo(),
            versionBadge: getVersionBadge()
        });
    } catch (error) {
        console.error('Error loading security center:', error);
        res.status(500).render('error', { message: 'Gagal memuat pusat keamanan' });
    }
});

// =============================================================================
// SECURITY DASHBOARD REST APIs
// =============================================================================

// GET: Live Overview & Analytics
router.get('/api/overview', adminAuth, async (req, res) => {
    try {
        const analytics = await authSecurityService.getDashboardAnalytics({ hours: Number(req.query.hours) || 24 });
        const whitelistHistory = await authSecurityService.getWhitelistHistory(40);
        res.json({
            success: true,
            analytics,
            whitelistHistory,
            currentIpInfo: authSecurityService.getTrustedIpInfo(req)
        });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

// GET: Query Security Event Logs
router.get('/api/events', adminAuth, async (req, res) => {
    try {
        const events = await authSecurityService.querySecurityEvents({
            eventType: req.query.event_type || '',
            portal: req.query.portal || '',
            severity: req.query.severity || '',
            ip: req.query.ip || '',
            username: req.query.username || '',
            limit: Number(req.query.limit) || 150
        });
        res.json({ success: true, events });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

// GET: Security Event Detail by ID
router.get('/api/events/:id', adminAuth, async (req, res) => {
    try {
        const event = await authSecurityService.getEventById(req.params.id);
        if (!event) return res.status(404).json({ success: false, message: 'Security event tidak ditemukan.' });
        res.json({ success: true, event });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

// GET: List IP Whitelist & History
router.get('/api/whitelist', adminAuth, async (req, res) => {
    try {
        const [whitelists, history] = await Promise.all([
            authSecurityService.listWhitelists(),
            authSecurityService.getWhitelistHistory(50)
        ]);
        res.json({ success: true, whitelists, history });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

// POST: Add IP / CIDR / Local Subnet Whitelist
router.post('/api/whitelist', adminAuth, requireInteractiveAdmin, requireSecurityManagePermission, async (req, res) => {
    try {
        const created = await authSecurityService.addWhitelist(req.body || {}, req);
        res.json({ success: true, message: `IP/CIDR ${created.ip_or_cidr} berhasil ditambahkan ke Whitelist.`, entry: created });
    } catch (error) {
        res.status(error.statusCode || 500).json({ success: false, message: error.message });
    }
});

// PUT / POST: Update Whitelist Entry
router.put('/api/whitelist/:id', adminAuth, requireInteractiveAdmin, requireSecurityManagePermission, async (req, res) => {
    try {
        const updated = await authSecurityService.updateWhitelist(req.params.id, req.body || {}, req);
        res.json({ success: true, message: `Whitelist ${updated.ip_or_cidr} berhasil diperbarui.`, entry: updated });
    } catch (error) {
        res.status(error.statusCode || 500).json({ success: false, message: error.message });
    }
});

router.post('/api/whitelist/:id/update', adminAuth, requireInteractiveAdmin, requireSecurityManagePermission, async (req, res) => {
    try {
        const updated = await authSecurityService.updateWhitelist(req.params.id, req.body || {}, req);
        res.json({ success: true, message: `Whitelist ${updated.ip_or_cidr} berhasil diperbarui.`, entry: updated });
    } catch (error) {
        res.status(error.statusCode || 500).json({ success: false, message: error.message });
    }
});

// POST: Enable / Disable Whitelist Entry
router.post('/api/whitelist/:id/toggle', adminAuth, requireInteractiveAdmin, requireSecurityManagePermission, async (req, res) => {
    try {
        const updated = await authSecurityService.updateWhitelist(req.params.id, { is_active: req.body?.is_active }, req);
        const stateText = Number(updated.is_active) === 1 ? 'diaktifkan' : 'dinonaktifkan';
        res.json({ success: true, message: `Whitelist ${updated.ip_or_cidr} berhasil ${stateText}.`, entry: updated });
    } catch (error) {
        res.status(error.statusCode || 500).json({ success: false, message: error.message });
    }
});

// DELETE / POST: Delete Whitelist Entry
router.delete('/api/whitelist/:id', adminAuth, requireInteractiveAdmin, requireSecurityManagePermission, async (req, res) => {
    try {
        const out = await authSecurityService.removeWhitelist(req.params.id, req);
        res.json({ success: true, message: `Whitelist ${out.entry.ip_or_cidr} berhasil dihapus.`, ...out });
    } catch (error) {
        res.status(error.statusCode || 500).json({ success: false, message: error.message });
    }
});

router.post('/api/whitelist/:id/delete', adminAuth, requireInteractiveAdmin, requireSecurityManagePermission, async (req, res) => {
    try {
        const out = await authSecurityService.removeWhitelist(req.params.id, req);
        res.json({ success: true, message: `Whitelist ${out.entry.ip_or_cidr} berhasil dihapus.`, ...out });
    } catch (error) {
        res.status(error.statusCode || 500).json({ success: false, message: error.message });
    }
});

// POST: Update Rate Limiting, Lockout & Turnstile Configuration
router.post('/api/config', adminAuth, requireInteractiveAdmin, requireSecurityManagePermission, async (req, res) => {
    try {
        const out = await authSecurityService.updateSecurityConfiguration(req.body || {}, req);
        res.json({
            success: true,
            message: 'Pengaturan Global Rate Limiting & CAPTCHA berhasil disimpan.',
            ...out
        });
    } catch (error) {
        res.status(error.statusCode || 500).json({ success: false, message: error.message });
    }
});

// POST: Unlock Temporary Account Lockout or IP Block
router.post('/api/lockouts/:id/unlock', adminAuth, requireInteractiveAdmin, requireSecurityManagePermission, async (req, res) => {
    try {
        const out = await authSecurityService.unlockAccountOrLockout(req.params.id, req);
        res.json({
            success: true,
            message: `Kunci/blokir pada "${out.row.target_value}" berhasil dibuka.`,
            ...out
        });
    } catch (error) {
        res.status(error.statusCode || 500).json({ success: false, message: error.message });
    }
});

// POST: Manual Emergency IP / CIDR Block
router.post('/api/ip-block', adminAuth, requireInteractiveAdmin, requireSecurityManagePermission, async (req, res) => {
    try {
        const entry = await authSecurityService.manualBlockIp({
            ipOrCidr: req.body?.ip_or_cidr || req.body?.ipOrCidr,
            reason: req.body?.reason,
            durationMinutes: req.body?.duration_minutes ?? req.body?.durationMinutes ?? 0
        }, req);
        res.json({
            success: true,
            message: `Alamat IP/CIDR ${entry.targetValue} berhasil diblokir.`,
            entry
        });
    } catch (error) {
        res.status(error.statusCode || 500).json({ success: false, message: error.message });
    }
});

// =============================================================================
// EXISTING BACKUP, 2FA MASTER TOGGLE & ADMIN ACCOUNT ROUTES (100% PRESERVED)
// =============================================================================

// API: Trigger Manual Backup
router.post('/backup/manual', adminAuth, async (req, res) => {
    try {
        const result = await backupService.performBackupForTelegram(true);
        if (result.success) {
            await auditService.logAdminAction(req, 'BACKUP', 'SECURITY', 'system', 'Manual database backup triggered');
            res.json({ success: true, message: 'Backup berhasil dikirim ke Telegram!' });
        } else {
            res.status(500).json({ success: false, message: 'Gagal melakukan backup: ' + result.error });
        }
    } catch (error) {
        console.error('Error manual backup:', error);
        res.status(500).json({ success: false, message: 'Gagal melakukan backup manual' });
    }
});

// API: Toggle Master 2FA
router.post('/2fa/toggle', adminAuth, requireInteractiveAdmin, requireSecurityManagePermission, async (req, res) => {
    try {
        const { enabled } = req.body;
        const { setSetting } = require('../config/settingsManager');
        const nextVal = parseStrictBoolean(enabled, false);

        const success = setSetting('security_2fa_master_enabled', nextVal);
        clearSettingsCache();

        if (success) {
            await auditService.logAdminAction(req, 'UPDATE', 'SECURITY', '2FA', `Global 2FA Master Toggle set to ${nextVal}`);
            res.json({ success: true, message: `Opsi 2FA global berhasil ${nextVal ? 'diaktifkan' : 'dimatikan'}.` });
        } else {
            res.status(500).json({ success: false, message: 'Gagal menyimpan pengaturan.' });
        }
    } catch (error) {
        console.error('Error toggling global 2FA:', error);
        res.status(500).json({ success: false, message: 'Terjadi kesalahan saat mengubah opsi 2FA.' });
    }
});

const DEFAULT_MONITORING_PERMISSIONS = [
    'monitoring_view',
    'monitoring_export',
    'monitoring_verify',
    'monitoring_alerts_config'
];

const ALLOWED_MONITORING_PERMISSIONS = [
    ...DEFAULT_MONITORING_PERMISSIONS,
    'fcm_view',
    'fcm_manage',
    'apk_builder_manage',
    'backup_manage',
    'backup_restore',
    'oauth_manage',
    'security_manage'
];

function sanitizeMonitoringPermissions(raw, defaultAll = true) {
    if (raw === undefined || raw === null) {
        return defaultAll ? JSON.stringify(DEFAULT_MONITORING_PERMISSIONS) : null;
    }
    const arr = Array.isArray(raw) ? raw : String(raw).split(',').map(s => s.trim()).filter(Boolean);
    const filtered = arr.filter(p => ALLOWED_MONITORING_PERMISSIONS.includes(p));
    return JSON.stringify(filtered);
}

router.get('/admins', adminAuth, requireInteractiveAdmin, async (req, res) => {
    try {
        const userManagementService = require('../services/userManagementService');
        const initialData = await userManagementService.listUsers({ role: 'admin', page: 1, limit: 15 });
        res.render('admin/security/admins', {
            title: 'Kelola Akun Admin',
            page: 'admins',
            initialData,
            currentAdminId: req.session.adminId,
            versionInfo: getVersionInfo(),
            versionBadge: getVersionBadge()
        });
    } catch (error) {
        console.error('Error loading admins:', error);
        res.status(500).render('error', { message: 'Gagal memuat daftar admin' });
    }
});

router.post('/admins/add', adminAuth, requireInteractiveAdmin, async (req, res) => {
    try {
        const { username, password, phone_number, permissions } = req.body;
        const cleanUsername = typeof username === 'string' ? username.trim() : '';

        if (!cleanUsername || !password) {
            return res.status(400).json({ success: false, message: 'Username dan password wajib diisi' });
        }
        if (String(password).length < 8) {
            return res.status(400).json({ success: false, message: 'Password minimal 8 karakter' });
        }

        db.get("SELECT id FROM admins WHERE username = ?", [cleanUsername], async (err, existing) => {
            if (err) return res.status(500).json({ success: false, message: 'Gagal memeriksa username' });
            if (existing) return res.status(400).json({ success: false, message: 'Username sudah digunakan' });

            const hashedPassword = await bcrypt.hash(String(password), SALT_ROUNDS);
            const permsJson = sanitizeMonitoringPermissions(permissions, true);

            db.run(
                "INSERT INTO admins (username, password, phone_number, permissions, created_at, updated_at) VALUES (?, ?, ?, ?, datetime('now', '+7 hours'), datetime('now', '+7 hours'))",
                [cleanUsername, hashedPassword, phone_number || null, permsJson],
                async function (err2) {
                    if (err2) return res.status(500).json({ success: false, message: 'Gagal menambahkan admin' });

                    await auditService.logAdminAction(req, 'CREATE', 'SECURITY', 'ADMIN', `Created new admin: ${cleanUsername}`, {
                        afterData: { username: cleanUsername, permissions: JSON.parse(permsJson) }
                    });
                    res.json({ success: true, message: 'Admin berhasil ditambahkan' });
                }
            );
        });
    } catch (error) {
        console.error('Error adding admin:', error);
        res.status(500).json({ success: false, message: 'Terjadi kesalahan saat menambahkan admin' });
    }
});

router.post('/admins/edit/:id', adminAuth, requireInteractiveAdmin, async (req, res) => {
    try {
        const targetId = Number(req.params.id);
        if (!Number.isInteger(targetId) || targetId <= 0) {
            return res.status(400).json({ success: false, message: 'ID admin tidak valid' });
        }
        const { username, password, phone_number, permissions } = req.body;
        const cleanUsername = typeof username === 'string' ? username.trim() : '';

        if (!cleanUsername) return res.status(400).json({ success: false, message: 'Username wajib diisi' });

        let query = "UPDATE admins SET username = ?, phone_number = ?, updated_at = datetime('now', '+7 hours')";
        let params = [cleanUsername, phone_number || null];

        if (permissions !== undefined) {
            query += ", permissions = ?";
            params.push(sanitizeMonitoringPermissions(permissions, false));
        }

        if (password && password.trim() !== '') {
            if (String(password).length < 8) {
                return res.status(400).json({ success: false, message: 'Password baru minimal 8 karakter' });
            }
            const hashedPassword = await bcrypt.hash(String(password), SALT_ROUNDS);
            query += ", password = ?";
            params.push(hashedPassword);
        }

        query += " WHERE id = ?";
        params.push(targetId);

        db.run(query, params, async function (err) {
            if (err) {
                if (err.message.includes('UNIQUE')) {
                    return res.status(400).json({ success: false, message: 'Username sudah digunakan' });
                }
                return res.status(500).json({ success: false, message: 'Gagal memperbarui admin' });
            }

            await auditService.logAdminAction(req, 'UPDATE', 'SECURITY', 'ADMIN', `Updated admin ID: ${targetId} (${cleanUsername})`);
            res.json({ success: true, message: 'Admin berhasil diperbarui' });
        });
    } catch (error) {
        console.error('Error updating admin:', error);
        res.status(500).json({ success: false, message: 'Terjadi kesalahan saat memperbarui admin' });
    }
});

router.post('/admins/delete/:id', adminAuth, requireInteractiveAdmin, async (req, res) => {
    try {
        const targetId = Number(req.params.id);
        if (!Number.isInteger(targetId) || targetId <= 0) {
            return res.status(400).json({ success: false, message: 'ID admin tidak valid' });
        }

        if (targetId === Number(req.session.adminId)) {
            return res.status(400).json({ success: false, message: 'Anda tidak dapat menghapus akun Anda sendiri' });
        }

        db.get("SELECT COUNT(*) AS total FROM admins WHERE LOWER(COALESCE(role, 'admin')) != 'noc'", [], (countErr, row) => {
            if (countErr) return res.status(500).json({ success: false, message: 'Gagal memverifikasi jumlah admin' });
            if (!row || Number(row.total) <= 1) {
                return res.status(400).json({ success: false, message: 'Tidak dapat menghapus admin terakhir' });
            }

            db.run("DELETE FROM admins WHERE id = ?", [targetId], async function (err) {
                if (err) return res.status(500).json({ success: false, message: 'Gagal menghapus admin' });

                await auditService.logAdminAction(req, 'DELETE', 'SECURITY', 'ADMIN', `Deleted admin ID: ${targetId}`);
                res.json({ success: true, message: 'Admin berhasil dihapus' });
            });
        });
    } catch (error) {
        console.error('Error deleting admin:', error);
        res.status(500).json({ success: false, message: 'Terjadi kesalahan saat menghapus admin' });
    }
});

router.requireInteractiveAdmin = requireInteractiveAdmin;
router.requireSecurityManagePermission = requireSecurityManagePermission;
module.exports = router;
