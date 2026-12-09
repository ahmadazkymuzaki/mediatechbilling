/**
 * Collector Authentication Routes
 * Routes untuk login dan logout tukang tagih
 */

const express = require('express');
const router = express.Router();
const { getSetting } = require('../config/settingsManager');
const collectorService = require('../services/collectorService');
const dbService = require('../services/dbService');
const { verifyPortalJwt, revokeJwt } = require('../utils/securityConfig');
const { regenerateSession } = require('../middleware/security');
const { authGate, actionLimiter, loginFailed, loginSucceeded, captchaInfo } = require('../middleware/authGuard');
const { resolveTrustedClientIp } = require('../utils/ipSecurityUtils');
const auditService = require('../services/auditService');

// Helper to parse cookies from header
const getCookie = (req, name) => {
    const cookies = req.headers.cookie ? req.headers.cookie.split('; ') : [];
    const cookie = cookies.find(c => c.startsWith(name + '='));
    return cookie ? decodeURIComponent(cookie.split('=')[1]) : null;
};

// Middleware untuk mengecek session tukang tagih (Updated: Support Persistent Cookie)
const collectorAuth = async (req, res, next) => {
    // 1. Check session first
    let token = req.session?.collectorToken;
    
    // 2. Fallback to persistent cookie
    if (!token) {
        token = getCookie(req, 'collector_token');
    }
    
    if (!token) {
        if (req.originalUrl.startsWith('/collector/api/') || req.xhr || req.headers.accept?.includes('json')) {
            return res.status(401).json({ success: false, message: 'Unauthorized' });
        }
        return res.redirect('/collector/login');
    }
    
    try {
        const decoded = verifyPortalJwt(token, 'collector');
        const activeCollector = await dbService.dbGet(
            'SELECT id, name, phone FROM collectors WHERE id = ? AND status = "active"',
            [decoded.id]
        );
        if (!activeCollector) {
            throw new Error('Collector inactive or removed');
        }
        req.session.collectorToken = token;
        req.collector = { ...decoded, ...activeCollector, role: 'collector' };
        next();
    } catch (error) {
        if (req.session) req.session.collectorToken = null;
        res.clearCookie('collector_token'); // Clear invalid cookie
        if (req.originalUrl.startsWith('/collector/api/') || req.xhr || req.headers.accept?.includes('json')) {
            return res.status(401).json({ success: false, message: 'Session tidak valid atau berakhir' });
        }
        return res.redirect('/collector/login');
    }
};

// Login page
router.get('/login', async (req, res) => {
    try {
        const appSettings = await getAppSettings();
        res.render('collector/login', {
            title: 'Login Tukang Tagih',
            appSettings: appSettings
        });
    } catch (error) {
        console.error('Error loading collector login:', error);
        res.status(500).render('error', { 
            message: 'Error loading login page',
            error: process.env.NODE_ENV === 'development' ? error : {}
        });
    }
});

const authHistoryService = require('../services/authHistoryService');

// Login process
router.post('/login', authGate('collector', { usernameField: 'phone' }), async (req, res) => {
    const ip_address = resolveTrustedClientIp(req);
    const user_agent = req.headers['user-agent'];

    try {
        const { phone, password } = req.body;
        
        const result = await collectorService.authenticateCollector(phone, password);

        if (!result.success) {
            await authHistoryService.logLogin({
                user_id: phone,
                user_type: 'collector',
                username: phone,
                ip_address,
                user_agent,
                status: 'failed',
                message: result.message
            });

            const fail = await loginFailed(req, { portal: 'collector', rawUsername: phone, reason: 'Kredensial kolektor tidak valid' });
            return res.status(401).json({
                success: false,
                message: 'Nomor WhatsApp atau kata sandi tidak sesuai.',
                ...captchaInfo(fail)
            });
        }
        
        // Regenerate session ID and store token in session
        await regenerateSession(req);
        req.session.collectorToken = result.token;

        // Set Persistent Cookie (14 days)
        res.cookie('collector_token', result.token, {
            maxAge: 14 * 24 * 60 * 60 * 1000,
            httpOnly: true,
            secure: req.secure || req.headers['x-forwarded-proto'] === 'https',
            sameSite: 'lax',
            path: '/'
        });
        
        // Log success
        await authHistoryService.logLogin({
            user_id: result.collector ? result.collector.id : phone,
            user_type: 'collector',
            username: result.collector ? result.collector.name : phone,
            ip_address,
            user_agent,
            status: 'success'
        });

        await loginSucceeded(req, { portal: 'collector', rawUsername: phone, method: 'password' });

        res.json({
            success: true,
            message: result.message,
            collector: result.collector,
            token: result.token // Send token back for localStorage
        });
        
    } catch (error) {
        console.error('Error in collector login:', error);
        await authHistoryService.logLogin({
            user_id: req.body?.phone,
            user_type: 'collector',
            username: req.body?.phone,
            ip_address,
            user_agent,
            status: 'failed',
            message: 'System error during login'
        });
        res.status(500).json({
            success: false,
            message: 'Terjadi kesalahan server'
        });
    }
});

// Auto-login from token (localStorage fallback)
router.post('/verify-token', actionLimiter({ actionType: 'SENSITIVE_API', portal: 'collector', targetField: 'none', maxPerTarget: 0, maxPerIp: 60 }), async (req, res) => {
    try {
        const { token } = req.body;
        if (!token) return res.json({ success: false });

        const decoded = verifyPortalJwt(token, 'collector');
        const activeCollector = await dbService.dbGet(
            'SELECT id, name, phone FROM collectors WHERE id = ? AND status = "active"',
            [decoded.id]
        );
        if (!activeCollector) {
            return res.json({ success: false, message: 'Akun kolektor tidak aktif' });
        }
        
        // Regenerate session and restore
        await regenerateSession(req);
        req.session.collectorToken = token;
        
        // Refresh persistent cookie
        res.cookie('collector_token', token, {
            maxAge: 14 * 24 * 60 * 60 * 1000,
            httpOnly: true,
            secure: req.secure || req.headers['x-forwarded-proto'] === 'https',
            sameSite: 'lax',
            path: '/'
        });

        res.json({ success: true, collector: { ...decoded, ...activeCollector, role: 'collector' } });
    } catch (error) {
        res.json({ success: false, message: 'Token expired or invalid' });
    }
});

/**
 * API: Simpan FCM Token dari APK Android Kolektor (Multi-Device Centralized FCM)
 */
router.post('/api/fcm-token', collectorAuth, async (req, res) => {
    const collectorId = req.collector.id;
    const body = req.body || {};

    try {
        const fcmDeviceService = require('../services/fcmDeviceService');
        const out = await fcmDeviceService.registerDeviceToken({
            userId: collectorId,
            role: 'collector',
            token: body.token || body.fcm_token,
            installationId: body.installation_id || body.device_uuid || getCookie(req, 'fcm_install_id'),
            deviceName: body.device_name,
            deviceModel: body.device_model,
            manufacturer: body.manufacturer,
            platform: body.platform,
            appName: body.app_name || 'Portal Kolektor',
            packageName: body.package_name,
            appVersion: body.app_version,
            notificationPermission: body.notification_permission,
            firebaseProjectId: body.firebase_project_id,
            userAgent: req.headers['user-agent'] || '',
            ipAddress: resolveTrustedClientIp(req)
        });
        res.cookie('fcm_install_id', out.installationId, {
            maxAge: 365 * 24 * 60 * 60 * 1000,
            httpOnly: true,
            sameSite: 'lax',
            secure: req.secure || req.headers['x-forwarded-proto'] === 'https',
            path: '/'
        });
        res.json({ success: true, message: 'FCM Token kolektor berhasil diperbarui', ...out });
    } catch (error) {
        const code = error.statusCode || 500;
        console.error('Error updating Collector FCM token:', error.message);
        res.status(code).json({ success: false, message: error.message || 'Gagal memperbarui token' });
    }
});

// Logout
router.post('/logout', (req, res) => {
    const token = req.session?.collectorToken || getCookie(req, 'collector_token');
    let decodedActor = { actorType: 'human', actorRole: 'Collector', actorId: 'collector', actorName: 'Collector' };
    try {
        if (token) {
            const d = verifyPortalJwt(token, 'collector');
            decodedActor = { actorType: 'human', actorRole: 'Collector', actorId: String(d.id || 'collector'), actorName: String(d.name || d.phone || 'Collector') };
        }
    } catch (_) {}
    auditService.logActivity({
        req,
        actor: decodedActor,
        action: 'LOGOUT',
        module: 'AUTH',
        resourceType: 'SESSION',
        description: `Collector ${decodedActor.actorName} logout (POST)`
    }).catch(() => {});
    const fcmInstallPost = req.body?.installation_id || getCookie(req, 'fcm_install_id');
    if (fcmInstallPost && Number(decodedActor.actorId)) {
        require('../services/fcmDeviceService').unlinkDeviceOnLogout({
            userId: Number(decodedActor.actorId),
            role: 'collector',
            installationId: fcmInstallPost,
            ipAddress: resolveTrustedClientIp(req)
        }).catch(() => {});
    }
    if (token) revokeJwt(token);
    if (req.session) req.session.collectorToken = null;
    res.clearCookie('collector_token');
    res.json({
        success: true,
        message: 'Logout berhasil'
    });
});

// Logout redirect
router.get('/logout', (req, res) => {
    const token = req.session?.collectorToken || getCookie(req, 'collector_token');
    let decodedActor = { actorType: 'human', actorRole: 'Collector', actorId: 'collector', actorName: 'Collector' };
    try {
        if (token) {
            const d = verifyPortalJwt(token, 'collector');
            decodedActor = { actorType: 'human', actorRole: 'Collector', actorId: String(d.id || 'collector'), actorName: String(d.name || d.phone || 'Collector') };
        }
    } catch (_) {}
    auditService.logActivity({
        req,
        actor: decodedActor,
        action: 'LOGOUT',
        module: 'AUTH',
        resourceType: 'SESSION',
        description: `Collector ${decodedActor.actorName} logout`
    }).catch(() => {});
    const fcmInstallPost = req.body?.installation_id || getCookie(req, 'fcm_install_id');
    if (fcmInstallPost && Number(decodedActor.actorId)) {
        require('../services/fcmDeviceService').unlinkDeviceOnLogout({
            userId: Number(decodedActor.actorId),
            role: 'collector',
            installationId: fcmInstallPost,
            ipAddress: resolveTrustedClientIp(req)
        }).catch(() => {});
    }
    if (token) revokeJwt(token);
    if (req.session) req.session.collectorToken = null;
    res.clearCookie('collector_token');
    res.redirect('/collector/login');
});

// Helper function to get app settings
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
        console.error('Error getting app settings:', error);
        return {
            companyHeader: 'Sistem Billing',
            companyName: 'Sistem Billing'
        };
    }
}

module.exports = { router, collectorAuth };
