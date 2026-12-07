const express = require('express');
const router = express.Router();
const auditService = require('../services/auditService');
const backupService = require('../services/backupService');
const { adminAuth } = require('./adminAuth');
const { getVersionInfo, getVersionBadge } = require('../config/version-utils');
const { getSetting, getBooleanSetting, parseStrictBoolean, clearSettingsCache } = require('../config/settingsManager');
const db = require('../services/database');
const bcrypt = require('bcrypt');
const SALT_ROUNDS = 10;

// Helper for app settings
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

// Security Center Main View
router.get('/', adminAuth, async (req, res) => {
    try {
        const logs = await auditService.getAuditLogs(100);
        const appSettings = await getSecuritySettings();

        res.render('admin/security/index', {
            title: 'Pusat Keamanan & Audit Log',
            logs,
            appSettings,
            versionInfo: getVersionInfo(),
            versionBadge: getVersionBadge()
        });
    } catch (error) {
        console.error('Error loading security center:', error);
        res.status(500).render('error', { message: 'Gagal memuat pusat keamanan' });
    }
});

// API: Trigger Manual Backup
router.post('/backup/manual', adminAuth, async (req, res) => {
    try {
        const result = await backupService.performBackupForTelegram(true);
        if (result.success) {
            // Log the backup action
            const auditService = require('../services/auditService');
            await auditService.logAdminAction(req, 'BACKUP', 'SECURITY', 'system', 'Manual database backup triggered');

            res.json({ success: true, message: 'Backup berhasil dikirim ke Telegram!' });
        } else {
            res.status(500).json({ success: false, message: 'Gagal melakukan backup: ' + result.error });
        }
    } catch (error) {
        console.error('Error fetching logs:', error);
        res.status(500).json({ success: false, message: 'Gagal memuat audit log' });
    }
});

// API: Toggle Master 2FA
router.post('/2fa/toggle', adminAuth, requireInteractiveAdmin, async (req, res) => {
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

// --- ADMIN MANAGEMENT ROUTES ---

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
    'github_manage',
    'backup_manage',
    'backup_restore',
    'oauth_manage'
];

function sanitizeMonitoringPermissions(raw, defaultAll = true) {
    if (raw === undefined || raw === null) {
        return defaultAll ? JSON.stringify(DEFAULT_MONITORING_PERMISSIONS) : null;
    }
    const arr = Array.isArray(raw) ? raw : String(raw).split(',').map(s => s.trim()).filter(Boolean);
    const filtered = arr.filter(p => ALLOWED_MONITORING_PERMISSIONS.includes(p));
    return JSON.stringify(filtered);
}

// View: Admin List (Standardized Light-Theme User Management View)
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

// API: Add Admin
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

        // Check if username exists
        db.get("SELECT id FROM admins WHERE username = ?", [cleanUsername], async (err, existing) => {
            if (err) return res.status(500).json({ success: false, message: 'Gagal memeriksa username' });
            if (existing) return res.status(400).json({ success: false, message: 'Username sudah digunakan' });

            // Hash password
            const hashedPassword = await bcrypt.hash(String(password), SALT_ROUNDS);
            const permsJson = sanitizeMonitoringPermissions(permissions, true);

            db.run(
                "INSERT INTO admins (username, password, phone_number, permissions, created_at, updated_at) VALUES (?, ?, ?, ?, datetime('now', '+7 hours'), datetime('now', '+7 hours'))",
                [cleanUsername, hashedPassword, phone_number || null, permsJson],
                async function(err) {
                    if (err) return res.status(500).json({ success: false, message: 'Gagal menambahkan admin' });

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

// API: Edit Admin
router.post('/admins/edit/:id', adminAuth, requireInteractiveAdmin, async (req, res) => {
    try {
        const targetId = Number(req.params.id);
        if (!Number.isInteger(targetId) || targetId <= 0) {
            return res.status(400).json({ success: false, message: 'ID admin tidak valid' });
        }
        const { username, password, phone_number, permissions } = req.body;
        const cleanUsername = typeof username === 'string' ? username.trim() : '';

        if (!cleanUsername) return res.status(400).json({ success: false, message: 'Username wajib diisi' });

        // Build query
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

        db.run(query, params, async function(err) {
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

// API: Delete Admin
router.post('/admins/delete/:id', adminAuth, requireInteractiveAdmin, async (req, res) => {
    try {
        const targetId = Number(req.params.id);
        if (!Number.isInteger(targetId) || targetId <= 0) {
            return res.status(400).json({ success: false, message: 'ID admin tidak valid' });
        }

        // Prevent self-deletion
        if (targetId === Number(req.session.adminId)) {
            return res.status(400).json({ success: false, message: 'Anda tidak dapat menghapus akun Anda sendiri' });
        }

        db.get("SELECT COUNT(*) AS total FROM admins WHERE LOWER(COALESCE(role, 'admin')) != 'noc'", [], (countErr, row) => {
            if (countErr) return res.status(500).json({ success: false, message: 'Gagal memverifikasi jumlah admin' });
            if (!row || Number(row.total) <= 1) {
                return res.status(400).json({ success: false, message: 'Tidak dapat menghapus admin terakhir' });
            }

            db.run("DELETE FROM admins WHERE id = ?", [targetId], async function(err) {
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

module.exports = router;
