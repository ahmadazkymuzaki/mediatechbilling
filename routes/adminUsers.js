const express = require('express');
const router = express.Router();
const userManagementService = require('../services/userManagementService');
const { getSettingsWithCache } = require('../config/settingsManager');
const { getVersionInfo, getVersionBadge } = require('../config/version-utils');
const logger = require('../config/logger');

function requireInteractiveAdmin(req, res, next) {
    if (req.session && req.session.isApiToken) {
        return res.status(403).json({
            success: false,
            message: 'Operasi manajemen akun wajib menggunakan sesi login Admin interaktif.'
        });
    }
    next();
}

function handleError(res, err, fallbackMsg = 'Terjadi kesalahan pada server') {
    if (err && err.name === 'ValidationError') {
        return res.status(err.statusCode || 400).json({
            success: false,
            message: err.message,
            fieldErrors: err.fieldErrors || {},
            canForceDelete: Boolean(err.canForceDelete)
        });
    }
    logger.error('[USER-MANAGEMENT] Error:', err);
    return res.status(500).json({
        success: false,
        message: err?.message || fallbackMsg
    });
}

// GET /admin/users — Centralized User Management Hub
router.get('/', async (req, res) => {
    try {
        const requestedRole = String(req.query.role || 'all').toLowerCase();
        const validInitialRole = ['all', ...userManagementService.MANAGED_ROLES].includes(requestedRole)
            ? requestedRole
            : 'all';

        const [initialData, coverageAreas, linkableAccounts] = await Promise.all([
            userManagementService.listUsers({ role: validInitialRole, page: 1, limit: 15 }),
            userManagementService.getCoverageAreas(),
            userManagementService.getLinkableAccounts()
        ]);

        res.render('admin/users/index', {
            title: 'User Management Terpusat',
            page: 'users',
            appSettings: getSettingsWithCache(),
            versionInfo: getVersionInfo(),
            versionBadge: getVersionBadge(),
            initialRole: validInitialRole,
            lockedRole: null,
            initialAction: String(req.query.action || ''),
            initialTargetId: req.query.id ? parseInt(req.query.id, 10) : null,
            initialData,
            coverageAreas,
            linkableAccounts,
            currentAdminId: req.session?.adminId || null
        });
    } catch (err) {
        logger.error('[USER-MANAGEMENT] Failed to render /admin/users:', err);
        res.status(500).send('Gagal memuat halaman User Management');
    }
});

// GET /admin/users/api/meta — Coverage Areas & Linkable Accounts for Dynamic Forms
router.get('/api/meta', async (req, res) => {
    try {
        const [coverageAreas, linkableAccounts] = await Promise.all([
            userManagementService.getCoverageAreas(),
            userManagementService.getLinkableAccounts()
        ]);
        res.json({
            success: true,
            coverageAreas,
            linkableAccounts
        });
    } catch (err) {
        handleError(res, err, 'Gagal memuat metadata User Management');
    }
});

// GET /admin/users/api/list — Paginated & Filtered Users + Live Stats
router.get('/api/list', async (req, res) => {
    try {
        const result = await userManagementService.listUsers({
            role: req.query.role || 'all',
            status: req.query.status || 'all',
            search: req.query.search || '',
            page: req.query.page || 1,
            limit: req.query.limit || 15
        });
        res.json({
            success: true,
            ...result
        });
    } catch (err) {
        handleError(res, err, 'Gagal memuat daftar pengguna');
    }
});

// GET /admin/users/api/:role/:id — Fetch Single User Detail (Never returns password hash)
router.get('/api/:role/:id', async (req, res) => {
    try {
        const user = await userManagementService.getUserByRoleAndId(req.params.role, req.params.id);
        res.json({ success: true, user });
    } catch (err) {
        handleError(res, err, 'Gagal memuat detail pengguna');
    }
});

// POST /admin/users/api/:role — Create New User
router.post('/api/:role', requireInteractiveAdmin, async (req, res) => {
    try {
        const user = await userManagementService.createUser(req.params.role, req.body || {}, req);
        res.status(201).json({
            success: true,
            message: 'Pengguna baru berhasil ditambahkan',
            user
        });
    } catch (err) {
        handleError(res, err, 'Gagal menambahkan pengguna');
    }
});

// PUT /admin/users/api/:role/:id — Edit User (No password fields accepted)
router.put('/api/:role/:id', requireInteractiveAdmin, async (req, res) => {
    try {
        const body = { ...(req.body || {}) };
        delete body.password;
        delete body.confirm_password;
        const user = await userManagementService.updateUser(req.params.role, req.params.id, body, req);
        res.json({
            success: true,
            message: 'Data pengguna berhasil diperbarui',
            user
        });
    } catch (err) {
        handleError(res, err, 'Gagal memperbarui data pengguna');
    }
});

// POST /admin/users/api/:role/:id/reset-password — Separate Reset Password Flow
const { actionLimiter } = require('../middleware/authGuard');
const adminPassResetLimiter = actionLimiter({ actionType: 'PASSWORD_RESET', portal: 'admin', targetField: 'none', maxPerTarget: 0, maxPerIp: 20, windowMinutes: 15 });
router.post('/api/:role/:id/reset-password', requireInteractiveAdmin, adminPassResetLimiter, async (req, res) => {
    try {
        await userManagementService.resetPassword(req.params.role, req.params.id, req.body || {}, req);
        res.json({
            success: true,
            message: 'Password pengguna berhasil direset dengan enkripsi bcrypt'
        });
    } catch (err) {
        handleError(res, err, 'Gagal mereset password pengguna');
    }
});

// POST /admin/users/api/:role/:id/status — Activate / Deactivate / Suspend Account
router.post('/api/:role/:id/status', requireInteractiveAdmin, async (req, res) => {
    try {
        const user = await userManagementService.setUserStatus(
            req.params.role,
            req.params.id,
            req.body?.status,
            req
        );
        res.json({
            success: true,
            message: `Status akun berhasil diubah menjadi ${user.status === 'active' ? 'Aktif' : (user.status === 'suspended' ? 'Suspended' : 'Nonaktif')}`,
            user
        });
    } catch (err) {
        handleError(res, err, 'Gagal mengubah status pengguna');
    }
});

// POST /admin/users/api/telegram/:id/revoke-session — Revoke Active Telegram Bot Session
router.post('/api/telegram/:id/revoke-session', requireInteractiveAdmin, async (req, res) => {
    try {
        await userManagementService.revokeTelegramSession(req.params.id, req);
        res.json({
            success: true,
            message: 'Sesi aktif Bot Telegram berhasil diputus'
        });
    } catch (err) {
        handleError(res, err, 'Gagal memutus sesi Telegram');
    }
});

// DELETE /admin/users/api/:role/:id — Safe Delete User (supports ?force=1 for agent cleanup)
router.delete('/api/:role/:id', requireInteractiveAdmin, async (req, res) => {
    try {
        const force = req.query.force === '1' || req.query.force === 'true' || req.body?.force === true;
        await userManagementService.deleteUser(req.params.role, req.params.id, req, { force });
        res.json({
            success: true,
            message: force ? 'Akun pengguna berhasil dihapus permanen' : 'Akun pengguna berhasil dihapus'
        });
    } catch (err) {
        handleError(res, err, 'Gagal menghapus akun pengguna');
    }
});

module.exports = router;
