const express = require('express');
const router = express.Router();
const crypto = require('crypto');
const billingManager = require('../config/billing');
const { sendMessage } = require('../config/sendMessage');
const { getSettingsWithCache } = require('../config/settingsManager');
const adminNotificationService = require('../services/adminNotificationService');
const userNotificationService = require('../services/userNotificationService');
const db = require('../config/billing').db;
const { normalizePhone, validatePhone, toE164 } = require('../utils/phone');
const { timingSafeEqualStr, signPortalJwt } = require('../utils/securityConfig');
const { regenerateSession } = require('../middleware/security');
const { actionLimiter } = require('../middleware/authGuard');

const regRequestLimiter = [
    actionLimiter({ actionType: 'REGISTRATION', portal: 'customer', targetField: 'phone', maxPerTarget: 4, policyKeys: { ip: 'registrationMaxPerIp' }, windowMinutes: 30 }),
    actionLimiter({ actionType: 'OTP_SEND', portal: 'customer-register', targetField: 'phone', policyKeys: { target: 'otpSendMaxPerTarget' }, maxPerIp: 15 })
];
const regVerifyLimiter = actionLimiter({ actionType: 'OTP_VERIFY', portal: 'customer-register', targetField: 'phone', maxPerTarget: 10, maxPerIp: 30 });
const googleOAuthService = require('../services/googleOAuthService');

// Helper: Normalize phone number (imported from utils/phone)

/**
 * GET /register - Halaman Registrasi Mandiri
 */
router.get('/register', async (req, res) => {
    try {
        const selectedPackageId = req.query.package_id;
        // Hanya paket aktif DAN publik; paket privat tidak boleh tampil di pendaftaran mandiri
        const packages = await billingManager.getPublicPackages();
        const settings = getSettingsWithCache();
        const googleProfile = req.session.googleProfile || null;
        
        res.render('customer/auth/register', { 
            packages, 
            settings,
            selectedPackageId,
            googleProfile,
            title: 'Registrasi Pelanggan | MediaTech Digital'
        });
    } catch (error) {
        console.error('Error loading registration page:', error);
        res.status(500).send('Internal Server Error');
    }
});

/**
 * POST /api/register/request-otp - Request OTP untuk Registrasi
 */
router.post('/api/register/request-otp', regRequestLimiter, async (req, res) => {
    const { name, email, phone, address, package_id, latitude, longitude } = req.body;
    
    if (!name || !phone || !package_id) {
        return res.status(400).json({ success: false, message: 'Nama, WhatsApp, dan Paket wajib diisi.' });
    }

    // Validasi di server: paket harus aktif dan publik (mencegah memilih paket privat lewat request manual)
    try {
        const pkg = await billingManager.getPackageById(package_id);
        if (!pkg || Number(pkg.is_active) !== 1 || Number(pkg.is_public) !== 1) {
            return res.status(400).json({ success: false, message: 'Paket yang dipilih tidak tersedia.' });
        }
    } catch (e) {
        return res.status(500).json({ success: false, message: 'Terjadi kesalahan, coba lagi.' });
    }

    const phoneCheck = validatePhone(phone, req.body.phone_country_code || 'ID');
    if (!phoneCheck.valid) {
        return res.status(400).json({ success: false, message: phoneCheck.message || 'Format nomor WhatsApp tidak valid.' });
    }
    const normalizedPhone = phoneCheck.e164;
    const otp = crypto.randomInt(100000, 1000000).toString(); // 6-digit OTP via CSPRNG
    const expiresAt = new Date(Date.now() + 5 * 60 * 1000); // 5 minutes expiry

    try {
        // Cek apakah pelanggan sudah terdaftar
        const existingCustomer = await billingManager.getCustomerByPhone(normalizedPhone);
        
        if (existingCustomer) {
            if (existingCustomer.status === 'active' || existingCustomer.status === 'suspended' || existingCustomer.status === 'inactive') {
                return res.status(400).json({ success: false, message: 'Nomor ini sudah terdaftar pada sistem. Silakan login atau hubungi admin.' });
            }
            if (existingCustomer.status === 'pending_approval') {
                return res.status(400).json({ success: false, message: 'Pendaftaran Anda sedang menunggu persetujuan admin.' });
            }
            if (existingCustomer.status !== 'pending_verification') {
                return res.status(400).json({ success: false, message: 'Nomor tidak dapat didaftarkan ulang.' });
            }
        }

        // Simpan atau update data pelanggan dengan status pending_verification
        if (existingCustomer) {
            await new Promise((resolve, reject) => {
                const googleProfile = req.session.googleProfile;
                const updateSql = googleProfile 
                    ? `UPDATE customers SET name = ?, address = ?, package_id = ?, otp_code = ?, otp_expires_at = ?, status = 'pending_verification', google_id = ?, avatar_url = ?, email = ?, latitude = ?, longitude = ?, registration_source = 'self' WHERE id = ?`
                    : `UPDATE customers SET name = ?, address = ?, package_id = ?, otp_code = ?, otp_expires_at = ?, status = 'pending_verification', latitude = ?, longitude = ?, email = ?, registration_source = 'self' WHERE id = ?`;
                
                const params = googleProfile 
                    ? [name, address || '', package_id, otp, expiresAt.toISOString(), googleProfile.google_id, googleProfile.avatar_url, googleProfile.email, latitude || 0, longitude || 0, existingCustomer.id]
                    : [name, address || '', package_id, otp, expiresAt.toISOString(), latitude || 0, longitude || 0, email || '', existingCustomer.id];

                db.run(updateSql, params, (err) => {
                    if (err) reject(err);
                    else resolve();
                });
            });
        } else {
            const cleanDigits = normalizedPhone.replace(/\D/g, '');
            const username = `cust_${cleanDigits.slice(-8)}_${crypto.randomInt(100, 1000)}`;
            const googleProfile = req.session.googleProfile;
            
            await new Promise((resolve, reject) => {
                const insertSql = googleProfile
                    ? `INSERT INTO customers (name, phone, username, address, package_id, otp_code, otp_expires_at, status, is_verified, join_date, google_id, avatar_url, email, latitude, longitude, registration_source) 
                       VALUES (?, ?, ?, ?, ?, ?, ?, 'pending_verification', 0, datetime('now', '+7 hours'), ?, ?, ?, ?, ?, 'self')`
                    : `INSERT INTO customers (name, phone, username, address, package_id, otp_code, otp_expires_at, status, is_verified, join_date, latitude, longitude, email, registration_source) 
                       VALUES (?, ?, ?, ?, ?, ?, ?, 'pending_verification', 0, datetime('now', '+7 hours'), ?, ?, ?, 'self')`;
                
                const params = googleProfile
                    ? [name, normalizedPhone, username, address || '', package_id, otp, expiresAt.toISOString(), googleProfile.google_id, googleProfile.avatar_url, googleProfile.email, latitude || 0, longitude || 0]
                    : [name, normalizedPhone, username, address || '', package_id, otp, expiresAt.toISOString(), latitude || 0, longitude || 0, email || ''];

                db.run(insertSql, params, (err) => {
                    if (err) reject(err);
                    else resolve();
                });
            });
        }

        // Kirim OTP via WhatsApp
        const waMsg = `🔐 *KODE OTP REGISTRASI*\n\n` +
                      `Halo *${name}*,\n` +
                      `Kode OTP pendaftaran Anda adalah: *${otp}*\n\n` +
                      `⏰ Kode ini berlaku selama 5 menit.\n` +
                      `🔒 Mohon tidak memberikan kode ini kepada siapapun.`;
        
        const sent = await sendMessage(normalizedPhone, waMsg);
        
        if (!sent) {
            return res.status(500).json({ success: false, message: 'Gagal mengirim OTP ke WhatsApp. Pastikan nomor Anda benar.' });
        }

        res.json({ success: true, message: 'OTP telah dikirim ke WhatsApp Anda.' });

    } catch (error) {
        console.error('Request OTP Error:', error);
        res.status(500).json({ success: false, message: 'Terjadi kesalahan sistem.' });
    }
});

/**
 * POST /api/register/verify-otp - Verifikasi OTP Registrasi
 */
router.post('/api/register/verify-otp', regVerifyLimiter, async (req, res) => {
    const { phone, otp } = req.body;
    const phoneCheck = validatePhone(phone, req.body.phone_country_code || 'ID');
    if (!phoneCheck.valid) {
        return res.status(400).json({ success: false, message: phoneCheck.message || 'Format nomor WhatsApp tidak valid.' });
    }
    const normalizedPhone = phoneCheck.e164;

    try {
        const customer = await billingManager.getCustomerByPhone(normalizedPhone);
        
        if (!customer || !customer.otp_code || customer.status !== 'pending_verification') {
            return res.status(400).json({ success: false, message: 'Data pendaftaran tidak ditemukan.' });
        }

        req.session.regOtpAttempts = req.session.regOtpAttempts || {};
        const attemptCount = (req.session.regOtpAttempts[normalizedPhone] || 0) + 1;
        req.session.regOtpAttempts[normalizedPhone] = attemptCount;
        if (attemptCount > 5) {
            await new Promise((resolve) => db.run(`UPDATE customers SET otp_code = NULL, otp_expires_at = NULL WHERE id = ?`, [customer.id], () => resolve()));
            return res.status(429).json({ success: false, message: 'Terlalu banyak percobaan OTP gagal. Silakan minta kode baru.' });
        }

        const now = new Date();
        const expiresAt = new Date(customer.otp_expires_at);
        const cleanOtp = String(otp || '').trim();

        if (!cleanOtp || !timingSafeEqualStr(String(customer.otp_code), cleanOtp)) {
            return res.status(400).json({ success: false, message: 'Kode OTP salah.' });
        }

        if (now > expiresAt) {
            return res.status(400).json({ success: false, message: 'Kode OTP sudah kadaluarsa.' });
        }

        // Update status ke pending_approval
        await new Promise((resolve, reject) => {
            db.run(
                `UPDATE customers SET is_verified = 1, status = 'pending_approval', otp_code = NULL WHERE id = ?`,
                [customer.id],
                (err) => {
                    if (err) reject(err);
                    else resolve();
                }
            );
        });

        // Formulir Pendaftaran PDF otomatis (non-blocking)
        require('../services/registrationFormService')
            .generateOnRegistration(customer.id, `customer:${customer.username}`)
            .catch(() => {});

        // Simpan referensi Google profile sebelum session ID dirotasi
        const pendingGoogleProfile = req.session ? req.session.googleProfile : null;
        if (pendingGoogleProfile) {
            await googleOAuthService.linkNewCustomerAfterRegistration(customer.id, pendingGoogleProfile, req).catch(() => {});
        }

        // Regenerate session ID, set Session Login & persistent HttpOnly cookie
        await regenerateSession(req);
        req.session.phone = normalizedPhone;
        req.session.customer_username = customer.username;
        req.session.customer_phone = normalizedPhone;

        const customerJwt = signPortalJwt({ phone: normalizedPhone }, 'customer', { expiresIn: '14d' });
        res.cookie('customer_token', customerJwt, {
            maxAge: 14 * 24 * 60 * 60 * 1000,
            httpOnly: true,
            secure: Boolean(req.secure || req.headers['x-forwarded-proto'] === 'https'),
            sameSite: 'lax',
            path: '/'
        });

        // Trigger admin notification
        try {
            await adminNotificationService.addNotification(
                'registration',
                `Pendaftaran Mandiri: ${customer.name}`,
                `Pelanggan baru ${customer.name} (${customer.username}) telah mendaftar secara mandiri dan menunggu persetujuan.`
            );

            // Send Push to Admin
            await userNotificationService.sendSystemNotification(
                null,
                'Admin',
                'system_new_registration',
                { name: customer.name }
            );
        } catch (notifErr) {
            console.error('[NOTIF] Error triggering registration notification:', notifErr);
        }

        res.json({ 
            success: true, 
            message: 'Verifikasi berhasil!', 
            redirect: '/customer/dashboard' 
        });

    } catch (error) {
        console.error('Verify OTP Error:', error);
        res.status(500).json({ success: false, message: 'Terjadi kesalahan sistem.' });
    }
});

module.exports = router;
