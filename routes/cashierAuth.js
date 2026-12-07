/**
 * Cashier Authentication Routes
 * Routes untuk login dan logout kasir kantor
 */

const express = require('express');
const router = express.Router();
const bcrypt = require('bcrypt');
const { getSetting } = require('../config/settingsManager');
const authHistoryService = require('../services/authHistoryService');
const dbService = require('../services/dbService');
const { signPortalJwt, verifyPortalJwt, revokeJwt } = require('../utils/securityConfig');
const { regenerateSession } = require('../middleware/security');
const { authGate, loginFailed, loginSucceeded, captchaInfo } = require('../middleware/authGuard');
const { resolveTrustedClientIp } = require('../utils/ipSecurityUtils');
const auditService = require('../services/auditService');

// Helper: parse cookie from header
const getCookie = (req, name) => {
    const cookies = req.headers.cookie ? req.headers.cookie.split('; ') : [];
    const cookie = cookies.find(c => c.startsWith(name + '='));
    return cookie ? decodeURIComponent(cookie.split('=')[1]) : null;
};

// Middleware: protect cashier routes
const cashierAuth = async (req, res, next) => {
    let token = req.session?.cashierToken;

    if (!token) {
        token = getCookie(req, 'cashier_token');
    }

    if (!token) {
        if (req.originalUrl.startsWith('/cashier/api/') || req.xhr || req.headers.accept?.includes('json')) {
            return res.status(401).json({ success: false, message: 'Unauthorized' });
        }
        return res.redirect('/cashier/login');
    }

    try {
        const decoded = verifyPortalJwt(token, 'cashier');
        const activeCashier = await dbService.dbGet(
            'SELECT id, username, name FROM cashiers WHERE id = ? AND status = ?',
            [decoded.id, 'active']
        );
        if (!activeCashier) {
            throw new Error('Cashier inactive or removed');
        }
        req.session.cashierToken = token;
        req.cashier = { ...decoded, ...activeCashier, role: 'cashier' };
        next();
    } catch (error) {
        if (req.session) req.session.cashierToken = null;
        res.clearCookie('cashier_token');
        if (req.originalUrl.startsWith('/cashier/api/') || req.xhr || req.headers.accept?.includes('json')) {
            return res.status(401).json({ success: false, message: 'Session tidak valid atau berakhir' });
        }
        return res.redirect('/cashier/login');
    }
};

// Helper: get app settings
async function getAppSettings() {
    try {
        return {
            companyHeader: getSetting('company_header', 'Sistem Billing'),
            companyName: getSetting('company_name', 'Sistem Billing'),
            footerInfo: getSetting('footer_info', ''),
            logoFilename: getSetting('logo_filename', 'logo.png'),
            company_slogan: getSetting('company_slogan', ''),
            company_website: getSetting('company_website', ''),
            invoice_notes: getSetting('invoice_notes', ''),
            contact_phone: getSetting('contact_phone', ''),
            contact_email: getSetting('contact_email', ''),
            contact_address: getSetting('contact_address', ''),
            contact_whatsapp: getSetting('contact_whatsapp', '')
        };
    } catch (error) {
        return { companyHeader: 'Sistem Billing', companyName: 'Sistem Billing' };
    }
}

// GET /cashier/login — Login page
router.get('/login', async (req, res) => {
    // If already logged in redirect to dashboard
    const token = req.session?.cashierToken || getCookie(req, 'cashier_token');
    if (token) {
        try {
            verifyPortalJwt(token, 'cashier');
            return res.redirect('/cashier/dashboard');
        } catch (_) {}
    }
    try {
        const appSettings = await getAppSettings();
        res.render('cashier/login', { title: 'Login Kasir', appSettings });
    } catch (error) {
        console.error('Error loading cashier login:', error);
        res.status(500).render('error', { message: 'Error loading login page', error: {} });
    }
});

// POST /cashier/login — Authenticate cashier
router.post('/login', authGate('cashier'), async (req, res) => {
    const ip_address = resolveTrustedClientIp(req);
    const user_agent = req.headers['user-agent'];
    const { username, password } = req.body;

    if (!username || !password) {
        return res.json({ success: false, message: 'Username dan password wajib diisi' });
    }

    try {
        const cashier = await dbService.dbGet(
            'SELECT * FROM cashiers WHERE username = ? AND status = ?',
            [username, 'active']
        );

        if (!cashier) {
            await authHistoryService.logLogin({
                user_id: username, user_type: 'cashier', username,
                ip_address, user_agent, status: 'failed', message: 'Username tidak ditemukan atau tidak aktif'
            });
            const f1 = await loginFailed(req, { portal: 'cashier', rawUsername: username, reason: 'Kredensial kasir tidak valid' });
            return res.status(401).json({ success: false, message: 'Username atau password salah', ...captchaInfo(f1) });
        }

        const validPassword = await bcrypt.compare(password, cashier.password);
        if (!validPassword) {
            await authHistoryService.logLogin({
                user_id: cashier.id, user_type: 'cashier', username: cashier.username,
                ip_address, user_agent, status: 'failed', message: 'Password salah'
            });
            const f2 = await loginFailed(req, { portal: 'cashier', rawUsername: username, reason: 'Kredensial kasir tidak valid' });
            return res.status(401).json({ success: false, message: 'Username atau password salah', ...captchaInfo(f2) });
        }

        const payload = { id: cashier.id, username: cashier.username, name: cashier.name, role: 'cashier' };
        const token = signPortalJwt(payload, 'cashier', { expiresIn: '14d' });

        await regenerateSession(req);
        req.session.cashierToken = token;
        res.cookie('cashier_token', token, {
            maxAge: 14 * 24 * 60 * 60 * 1000,
            httpOnly: true,
            secure: req.secure || req.headers['x-forwarded-proto'] === 'https',
            sameSite: 'lax',
            path: '/'
        });

        await authHistoryService.logLogin({
            user_id: cashier.id, user_type: 'cashier', username: cashier.username,
            ip_address, user_agent, status: 'success'
        });

        await loginSucceeded(req, { portal: 'cashier', rawUsername: username, method: 'password' });

        return res.json({ success: true, message: 'Login berhasil', cashier: payload, token });

    } catch (error) {
        console.error('Error cashier login:', error);
        await authHistoryService.logLogin({
            user_id: username, user_type: 'cashier', username,
            ip_address, user_agent, status: 'failed', message: 'System error during login'
        });
        return res.status(500).json({ success: false, message: 'Terjadi kesalahan server' });
    }
});

// POST /cashier/logout
router.post('/logout', (req, res) => {
    const token = req.session?.cashierToken || getCookie(req, 'cashier_token');
    let decodedActor = { actorType: 'human', actorRole: 'Cashier', actorId: 'cashier', actorName: 'Cashier' };
    try {
        if (token) {
            const d = verifyPortalJwt(token, 'cashier');
            decodedActor = { actorType: 'human', actorRole: 'Cashier', actorId: String(d.id || 'cashier'), actorName: String(d.username || d.name || 'Cashier') };
        }
    } catch (_) {}
    auditService.logActivity({
        req,
        actor: decodedActor,
        action: 'LOGOUT',
        module: 'AUTH',
        resourceType: 'SESSION',
        description: `Cashier ${decodedActor.actorName} logout (POST)`
    }).catch(() => {});
    if (token) revokeJwt(token);
    if (req.session) req.session.cashierToken = null;
    res.clearCookie('cashier_token');
    res.json({ success: true, message: 'Logout berhasil' });
});

// GET /cashier/logout
router.get('/logout', (req, res) => {
    const token = req.session?.cashierToken || getCookie(req, 'cashier_token');
    let decodedActor = { actorType: 'human', actorRole: 'Cashier', actorId: 'cashier', actorName: 'Cashier' };
    try {
        if (token) {
            const d = verifyPortalJwt(token, 'cashier');
            decodedActor = { actorType: 'human', actorRole: 'Cashier', actorId: String(d.id || 'cashier'), actorName: String(d.username || d.name || 'Cashier') };
        }
    } catch (_) {}
    auditService.logActivity({
        req,
        actor: decodedActor,
        action: 'LOGOUT',
        module: 'AUTH',
        resourceType: 'SESSION',
        description: `Cashier ${decodedActor.actorName} logout`
    }).catch(() => {});
    if (token) revokeJwt(token);
    if (req.session) req.session.cashierToken = null;
    res.clearCookie('cashier_token');
    res.redirect('/cashier/login');
});

module.exports = { router, cashierAuth };
