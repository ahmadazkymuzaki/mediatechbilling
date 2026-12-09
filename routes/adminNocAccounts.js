/**
 * Halaman & API Khusus: Administrasi -> Akun & Permission NOC (/admin/noc-accounts)
 * Terpisah penuh dari halaman User Management administrasi (/admin/users).
 */
const express = require('express');
const { getClientIp } = require('../utils/ipSecurityUtils');
const router = express.Router();
const nocAccountService = require('../services/noc/nocAccountService');
const { getSettingsWithCache } = require('../config/settingsManager');

function getAdminActor(req) {
    const role = String(req.session?.adminRole || (req.session?.adminId === 1 ? 'super_admin' : 'admin')).toLowerCase();
    return {
        id: req.session?.adminId || null,
        username: req.session?.adminUser || 'admin',
        role
    };
}

function requireSuperAdminForAdminDelegation(req, res, next) {
    const actor = getAdminActor(req);
    if (actor.role !== 'super_admin') {
        return res.status(403).json({ success: false, message: 'Hanya Super Admin yang dapat memberikan hak akses NOC kepada akun Admin.' });
    }
    return next();
}

router.get('/', async (req, res) => {
    try {
        const [summary, accounts, matrix] = await Promise.all([
            nocAccountService.getSummaryStats(),
            nocAccountService.listAccounts(),
            nocAccountService.getPermissionsAndAdminAccessMatrix()
        ]);
        res.render('admin/noc/accounts', {
            title: 'Akun & Permission NOC',
            page: 'noc_accounts',
            appSettings: getSettingsWithCache(),
            actor: getAdminActor(req),
            summary,
            initialAccounts: accounts,
            matrix
        });
    } catch (err) {
        res.status(500).render('error', { message: 'Gagal memuat halaman Akun & Permission NOC: ' + err.message, error: err });
    }
});

router.get('/api/summary', async (req, res) => {
    try {
        const summary = await nocAccountService.getSummaryStats();
        res.json({ success: true, summary });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

router.get('/api/accounts', async (req, res) => {
    try {
        const accounts = await nocAccountService.listAccounts({
            search: req.query.search || '',
            status: req.query.status || 'all'
        });
        const summary = await nocAccountService.getSummaryStats();
        res.json({ success: true, accounts, summary });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

router.get('/api/accounts/:id', async (req, res) => {
    try {
        const detail = await nocAccountService.getAccountDetail(req.params.id);
        if (!detail) return res.status(404).json({ success: false, message: 'Akun NOC tidak ditemukan.' });
        res.json({ success: true, ...detail });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

router.post('/api/accounts', async (req, res) => {
    try {
        const account = await nocAccountService.createAccount(req.body || {}, getAdminActor(req), getClientIp(req));
        res.json({ success: true, message: 'Akun NOC berhasil dibuat.', account });
    } catch (err) {
        res.status(err.statusCode || 400).json({ success: false, message: err.message });
    }
});

router.put('/api/accounts/:id', async (req, res) => {
    try {
        const account = await nocAccountService.updateAccount(req.params.id, req.body || {}, getAdminActor(req), getClientIp(req));
        res.json({ success: true, message: 'Akun NOC berhasil diperbarui.', account });
    } catch (err) {
        res.status(400).json({ success: false, message: err.message });
    }
});

router.post('/api/accounts/:id/status', async (req, res) => {
    try {
        const isActive = Boolean(req.body && (req.body.is_active === true || req.body.is_active === 1 || req.body.status === 'active'));
        const account = await nocAccountService.setAccountStatus(req.params.id, isActive, getAdminActor(req), getClientIp(req));
        res.json({ success: true, message: `Akun NOC ${isActive ? 'diaktifkan' : 'dinonaktifkan'}.`, account });
    } catch (err) {
        res.status(400).json({ success: false, message: err.message });
    }
});

const { actionLimiter } = require('../middleware/authGuard');
const nocPassResetLimiter = actionLimiter({ actionType: 'PASSWORD_RESET', portal: 'noc', targetField: 'none', maxPerTarget: 0, maxPerIp: 20, windowMinutes: 15 });
router.post('/api/accounts/:id/reset-password', nocPassResetLimiter, async (req, res) => {
    try {
        const resObj = await nocAccountService.resetAccountPassword(req.params.id, req.body && req.body.password, getAdminActor(req), getClientIp(req));
        res.json({ success: true, message: `Password akun @${resObj.username} berhasil direset.` });
    } catch (err) {
        res.status(400).json({ success: false, message: err.message });
    }
});

router.get('/api/permissions-matrix', async (req, res) => {
    try {
        const matrix = await nocAccountService.getPermissionsAndAdminAccessMatrix();
        res.json({ success: true, ...matrix });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

router.put('/api/permissions/role-noc', async (req, res) => {
    try {
        await nocAccountService.updateNocRoleDefaults((req.body && req.body.permissions) || {}, getAdminActor(req), getClientIp(req));
        res.json({ success: true, message: 'Default permission role NOC berhasil disimpan.' });
    } catch (err) {
        res.status(400).json({ success: false, message: err.message });
    }
});

router.put('/api/permissions/admin/:adminId', requireSuperAdminForAdminDelegation, async (req, res) => {
    try {
        await nocAccountService.updateAdminExplicitNocAccess(req.params.adminId, (req.body && req.body.permissions) || {}, getAdminActor(req), getClientIp(req));
        res.json({ success: true, message: 'Hak akses NOC khusus untuk akun Admin berhasil diperbarui.' });
    } catch (err) {
        res.status(400).json({ success: false, message: err.message });
    }
});

module.exports = router;
