const express = require('express');
const router = express.Router();
const sqlite3 = require('sqlite3').verbose();
const path = require('path');
const crypto = require('crypto');
const bcrypt = require('bcrypt');
const { getSetting, getBooleanSetting } = require('../config/settingsManager');
const { getVersionInfo, getVersionBadge } = require('../config/version-utils');
const { normalizePhone, generatePhoneVariants } = require('../utils/phone');
const logger = require('../config/logger');
const dbService = require('../services/dbService');
const { timingSafeEqualStr } = require('../utils/securityConfig');
const { regenerateSession } = require('../middleware/security');
const { authGate, actionLimiter, loginFailed, loginSucceeded } = require('../middleware/authGuard');
const { resolveTrustedClientIp } = require('../utils/ipSecurityUtils');
const auditService = require('../services/auditService');

// Helper to parse cookies from header
const getCookie = (req, name) => {
    const cookies = req.headers.cookie ? req.headers.cookie.split('; ') : [];
    const cookie = cookies.find(c => c.startsWith(name + '='));
    return cookie ? decodeURIComponent(cookie.split('=')[1]) : null;
};

// Simple OTP store (following customer portal pattern)
const otpStore = {};

// WhatsApp integration untuk kirim OTP (following customer portal pattern)
let sendMessage;
try {
    const sendMessageModule = require('../config/sendMessage');
    sendMessage = sendMessageModule.sendMessage;
} catch (error) {
    console.log('WhatsApp not available for OTP sending');
    sendMessage = null;
}

/**
 * Technician Authentication Manager (following customer portal pattern)
 */
class TechnicianAuthManager {
    constructor() {
        this.otpLength = parseInt(getSetting('otp_length', '6'));
        this.otpExpiryMinutes = parseInt(getSetting('otp_expiry_minutes', '5'));
    }

    // Normalisasi nomor telepon
    normalizePhone(phone) {
        return normalizePhone(phone);
    }

    // Buat beberapa varian umum untuk kecocokan database
    generatePhoneVariants(phone) {
        return generatePhoneVariants(phone);
    }

    // Generate OTP code using CSPRNG
    generateOTP() {
        const min = Math.pow(10, this.otpLength - 1);
        const max = Math.pow(10, this.otpLength) - 1;
        return crypto.randomInt(min, max + 1).toString();
    }

    // Cek apakah nomor adalah teknisi yang valid
    async isValidTechnician(phone) {
        const variants = this.generatePhoneVariants(phone);
        const placeholders = variants.map(() => '?').join(',');
        const sql = `SELECT * FROM technicians WHERE is_active = 1 AND phone IN (${placeholders}) LIMIT 1`;
        
        try {
            return await dbService.dbGet(sql, variants);
        } catch (error) {
            logger.error('Error checking valid technician:', error);
            throw error;
        }
    }

    // Generate dan simpan OTP (following customer portal pattern)
    async generateAndSaveOTP(phone) {
        const otp = this.generateOTP();
        const expiryMin = this.otpExpiryMinutes;
        
        // Store OTP in memory with attempt counter
        otpStore[phone] = { 
            otp, 
            expires: Date.now() + expiryMin * 60 * 1000,
            attempts: 0
        };
        
        return { otpCode: otp };
    }

    // Kirim OTP via WhatsApp (following customer portal pattern)
    async sendOTPViaWhatsApp(phone, otpCode) {
        if (!sendMessage) {
            throw new Error('WhatsApp service not available');
        }

        const message = `🔐 *KODE OTP PORTAL TEKNISI*\n\nKode OTP Anda: *${otpCode}*\n\n⏰ Berlaku selama ${this.otpExpiryMinutes} menit\n🔒 Jangan bagikan kode ini kepada siapa pun\n\n*${getSetting('company_header', 'MEDIATECH DIGITAL TEKNISI PORTAL')}*`;

        try {
            const jid = `${phone}@s.whatsapp.net`;
            const ok = await sendMessage(jid, message, { kind: 'otp', priority: 0 });
            if (!ok) throw new Error('WhatsApp OTP delivery failed');
            logger.info(`OTP sent to technician: ${phone}`);
            return true;
        } catch (error) {
            logger.error('Failed to send OTP via WhatsApp:', error);
            throw error;
        }
    }

    // Verifikasi OTP with brute-force lockout and constant-time comparison
    async verifyOTP(phone, otpCode) {
        const data = otpStore[phone];
        const cleanCode = String(otpCode || '').trim();
        if (!data || Date.now() > data.expires) {
            if (data) delete otpStore[phone];
            return { valid: false, reason: 'invalid_or_expired' };
        }

        data.attempts = (data.attempts || 0) + 1;
        if (data.attempts > 5) {
            delete otpStore[phone];
            return { valid: false, reason: 'too_many_attempts' };
        }

        if (!cleanCode || !timingSafeEqualStr(String(data.otp), cleanCode)) {
            return { valid: false, reason: 'invalid_or_expired' };
        }
        
        // Remove OTP after successful verification
        delete otpStore[phone];
        return { valid: true };
    }

    // Cari teknisi aktif berdasarkan username ATAU nomor telepon (untuk login password)
    async findTechnicianByIdentifier(identifier) {
        const raw = String(identifier || '').trim();
        if (!raw) return null;

        try {
            const byUser = await dbService.dbGet(
                `SELECT * FROM technicians WHERE is_active = 1 AND LOWER(TRIM(COALESCE(username, ''))) = LOWER(?) LIMIT 1`,
                [raw]
            );
            if (byUser) return byUser;

            const normalized = this.normalizePhone(raw);
            if (normalized && normalized.length >= 8) {
                return await this.isValidTechnician(normalized);
            }
            return null;
        } catch (error) {
            logger.error('Error finding technician by identifier:', error);
            throw error;
        }
    }

    // Create session untuk teknisi (persistent 30 hari per perangkat)
    async createTechnicianSession(technician, req) {
        const sessionId = crypto.randomBytes(32).toString('hex');
        const expiresAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000); // 30 hari
        const ipAddress = resolveTrustedClientIp(req) || 'unknown';
        const userAgent = req.get('User-Agent') || 'unknown';

        try {
            const sql = `INSERT INTO technician_sessions (session_id, technician_id, expires_at, ip_address, user_agent) VALUES (?, ?, datetime('now', '+7 hours', '+30 days'), ?, ?)`;
            const result = await dbService.dbRun(sql, [sessionId, technician.id, ipAddress, userAgent]);
            
            // Update last login teknisi
            const updateSql = `UPDATE technicians SET last_login = datetime('now', '+7 hours') WHERE id = ?`;
            await dbService.dbRun(updateSql, [technician.id]);
            
            return { sessionId, expiresAt, sessionDbId: result.lastID };
        } catch (error) {
            logger.error('Error creating technician session:', error);
            throw error;
        }
    }

    // Validate session (sliding expiration: perpanjang 30 hari selama perangkat aktif digunakan)
    async validateSession(sessionId) {
        try {
            const sql = `
                SELECT ts.*, t.*,
                       (SELECT GROUP_CONCAT(coverage_area_id) 
                        FROM technician_coverage_areas 
                        WHERE technician_id = t.id) as area_ids
                FROM technician_sessions ts 
                JOIN technicians t ON ts.technician_id = t.id 
                WHERE ts.session_id = ? AND ts.expires_at > datetime('now', '+7 hours') AND ts.is_active = 1 AND t.is_active = 1
            `;
            
            const session = await dbService.dbGet(sql, [sessionId]);
            
            if (session) {
                // Update last activity + sliding expiration 30 hari
                const updateSql = `UPDATE technician_sessions SET last_activity = datetime('now', '+7 hours'), expires_at = datetime('now', '+7 hours', '+30 days') WHERE session_id = ?`;
                await dbService.dbRun(updateSql, [sessionId]);
            }
            
            return session;
        } catch (error) {
            logger.error('Error validating technician session:', error);
            throw error;
        }
    }

    // Log aktivitas teknisi
    async logActivity(technicianId, activityType, description, metadata = null) {
        try {
            const sql = `INSERT INTO technician_activities (technician_id, activity_type, description, metadata) VALUES (?, ?, ?, ?)`;
            const metadataStr = metadata ? JSON.stringify(metadata) : null;
            
            const result = await dbService.dbRun(sql, [technicianId, activityType, description, metadataStr]);
            if (String(activityType || '').toLowerCase() !== 'login') {
                auditService.logActivity({
                    actorType: 'human',
                    actorRole: 'Technician',
                    actorId: String(technicianId),
                    actorName: metadata?.technicianName || `Teknisi #${technicianId}`,
                    action: String(activityType || 'ACTION').toUpperCase(),
                    module: 'TECHNICIAN',
                    resourceType: 'TECHNICIAN_ACTIVITY',
                    resourceId: String(result.lastID || technicianId),
                    description,
                    ipAddress: metadata?.ip,
                    userAgent: metadata?.userAgent,
                    metadata
                }).catch(() => {});
            }
            return result.lastID;
        } catch (error) {
            logger.error('Error logging technician activity:', error);
            throw error;
        }
    }
}

// Instance manager
const authManager = new TechnicianAuthManager();

/**
 * Middleware untuk cek autentikasi teknisi
 */
function technicianAuth(req, res, next) {
    let sessionId = req.session?.technicianSessionId;
    
    if (!sessionId) {
        // Fallback: Check persistent cookie (technician_token) once without recursion
        const persistentSessionId = getCookie(req, 'technician_token');
        if (persistentSessionId) {
            sessionId = persistentSessionId;
        }
    }

    if (!sessionId) {
        const acceptsJson = req.xhr || (req.headers.accept && req.headers.accept.includes('json')) || req.headers['content-type'] === 'application/json';
        if (acceptsJson) {
            return res.status(401).json({ success: false, message: 'Unauthorized' });
        }
        return res.redirect('/technician/login');
    }

    authManager.validateSession(sessionId)
        .then(session => {
            if (!session) {
                if (req.session) req.session.technicianSessionId = null;
                res.clearCookie('technician_token');
                const acceptsJson = req.xhr || (req.headers.accept && req.headers.accept.includes('json')) || req.headers['content-type'] === 'application/json';
                if (acceptsJson) {
                    return res.status(401).json({ success: false, message: 'Unauthorized' });
                }
                return res.redirect('/technician/login');
            }
            if (req.session) req.session.technicianSessionId = sessionId;

            // Sliding cookie refresh agar sesi perangkat tetap aktif (30 hari), kecuali saat logout
            if (req.path !== '/logout') {
                res.cookie('technician_token', sessionId, {
                    maxAge: 30 * 24 * 60 * 60 * 1000,
                    httpOnly: true,
                    secure: req.secure || req.headers['x-forwarded-proto'] === 'https',
                    sameSite: 'lax',
                    path: '/'
                });
            }

            // Tambahkan info teknisi ke request
            req.technician = {
                id: session.technician_id || session.id,
                name: session.name,
                phone: session.phone,
                role: session.role,
                area_coverage: session.area_coverage,
                area_ids: session.area_ids ? session.area_ids.split(',').map(id => parseInt(id)) : []
            };

            next();
        })
        .catch(error => {
            logger.error('Error validating technician session:', error);
            res.status(500).send('Internal Server Error');
        });
}

/**
 * ROUTES
 */

function isTechnicianOtpEnabled() {
    return getBooleanSetting('technicianPortalOtp', true);
}

// Helper render halaman login teknisi
async function renderTechnicianLogin(res, overrides = {}) {
    const technicianOtpEnabled = isTechnicianOtpEnabled();
    const emailOtpOn = technicianOtpEnabled
        ? await require('../services/email/otp').available('technician').catch(() => false)
        : false;
    const settings = {
        company_header: getSetting('company_header', 'MEDIATECH DIGITAL'),
        footer_info: getSetting('footer_info', 'Portal Teknisi'),
        otp_length: authManager.otpLength,
        otp_expiry_minutes: authManager.otpExpiryMinutes,
        customerPortalOtp: technicianOtpEnabled
    };
    const requestedMode = overrides.authMode;
    const effectiveMode = !technicianOtpEnabled ? 'password' : (requestedMode === 'otp' ? 'otp' : 'password');
    return res.render('technician/auth/technicianLogin', {
        emailOtpOn,
        technicianOtpEnabled,
        error: null,
        success: null,
        step: 'phone',
        identifier: '',
        phone: null,
        captchaRequired: false,
        turnstileSiteKey: '',
        settings,
        versionInfo: getVersionInfo(),
        versionBadge: getVersionBadge(),
        ...overrides,
        authMode: effectiveMode
    });
}

// GET: Halaman login teknisi (otomatis masuk dashboard jika sesi perangkat masih aktif)
router.get('/login', async (req, res) => {
    try {
        const existingSid = req.session?.technicianSessionId || getCookie(req, 'technician_token');
        if (existingSid) {
            const validSession = await authManager.validateSession(existingSid);
            if (validSession) {
                if (req.session) req.session.technicianSessionId = existingSid;
                return res.redirect('/technician/dashboard');
            }
            res.clearCookie('technician_token');
        }
    } catch (_) {}

    return renderTechnicianLogin(res, {
        authMode: req.query.mode === 'otp' ? 'otp' : 'password'
    });
});

// POST: Login Teknisi dengan Username/Nomor HP + Password
router.post('/login-password',
    authGate('technician', {
        usernameField: 'identifier',
        renderHtml: async (res, gate) => {
            res.status(gate.httpStatus || 403);
            return renderTechnicianLogin(res, {
                authMode: 'password',
                identifier: String(res.req.body?.identifier || '').trim(),
                error: gate.message,
                captchaRequired: Boolean(gate.captchaRequired),
                turnstileSiteKey: gate.turnstileSiteKey || ''
            });
        }
    }),
    async (req, res) => {
        const ip_address = resolveTrustedClientIp(req);
        const user_agent = req.headers['user-agent'];
        const identifier = String(req.body?.identifier || '').trim();
        const password = String(req.body?.password || '');

        try {
            if (!identifier || !password) {
                return renderTechnicianLogin(res, {
                    authMode: 'password',
                    identifier,
                    error: 'Username/Nomor WhatsApp dan password wajib diisi.'
                });
            }

            const technician = await authManager.findTechnicianByIdentifier(identifier);
            if (!technician) {
                const fail = await loginFailed(req, { portal: 'technician', rawUsername: identifier, reason: 'Akun teknisi tidak ditemukan' });
                await authHistoryService.logLogin({
                    user_id: identifier,
                    user_type: 'technician',
                    username: identifier,
                    ip_address,
                    user_agent,
                    status: 'failed',
                    message: 'Akun teknisi tidak ditemukan'
                }).catch(() => {});
                return res.status(401) && renderTechnicianLogin(res, {
                    authMode: 'password',
                    identifier,
                    error: 'Username/Nomor HP atau password salah.',
                    captchaRequired: Boolean(fail && fail.captchaRequired),
                    turnstileSiteKey: (fail && fail.turnstileSiteKey) || ''
                });
            }

            if (!technician.password) {
                return renderTechnicianLogin(res, {
                    authMode: 'password',
                    identifier,
                    error: 'Akun ini belum memiliki password. Silakan masuk menggunakan tab OTP WhatsApp atau minta Admin mengatur password.'
                });
            }

            let passwordMatch = false;
            const storedPw = String(technician.password);
            if (storedPw.startsWith('$2a$') || storedPw.startsWith('$2b$') || storedPw.startsWith('$2y$')) {
                passwordMatch = await bcrypt.compare(password, storedPw);
            } else {
                passwordMatch = timingSafeEqualStr(storedPw, password);
                if (passwordMatch) {
                    const upgraded = await bcrypt.hash(password, 10);
                    await dbService.dbRun('UPDATE technicians SET password = ? WHERE id = ?', [upgraded, technician.id]).catch(() => {});
                }
            }

            if (!passwordMatch) {
                const fail = await loginFailed(req, { portal: 'technician', rawUsername: identifier, reason: 'Password teknisi salah' });
                await authHistoryService.logLogin({
                    user_id: technician.id,
                    user_type: 'technician',
                    username: technician.username || technician.name,
                    ip_address,
                    user_agent,
                    status: 'failed',
                    message: 'Password teknisi salah'
                }).catch(() => {});
                return res.status(401) && renderTechnicianLogin(res, {
                    authMode: 'password',
                    identifier,
                    error: 'Username/Nomor HP atau password salah.',
                    captchaRequired: Boolean(fail && fail.captchaRequired),
                    turnstileSiteKey: (fail && fail.turnstileSiteKey) || ''
                });
            }

            await finishTechnicianLogin(req, res, {
                technician,
                phone: technician.phone || identifier,
                method: 'password',
                ip_address,
                user_agent
            });
        } catch (error) {
            logger.error('Error technician password login:', error);
            return renderTechnicianLogin(res, {
                authMode: 'password',
                identifier,
                error: 'Terjadi kesalahan sistem. Silakan coba lagi.'
            });
        }
    }
);

const authHistoryService = require('../services/authHistoryService');

// POST: Request OTP
router.post('/request-otp',
    actionLimiter({ actionType: 'OTP_SEND', portal: 'technician', targetField: 'phone', policyKeys: { target: 'otpSendMaxPerTarget' }, maxPerIp: 15 }),
    authGate('technician', { usernameField: 'phone', renderHtml: (res, gate) => res.status(gate.httpStatus || 429).render('technician/auth/technicianLogin', { error: gate.message, success: null, step: 'phone', phone: null, settings: { company_header: getSetting('company_header', 'MEDIATECH DIGITAL') }, versionInfo: getVersionInfo(), versionBadge: getVersionBadge() }) }),
    async (req, res) => {
    const ip_address = resolveTrustedClientIp(req);
    const user_agent = req.headers['user-agent'];

    if (!isTechnicianOtpEnabled()) {
        return res.status(403) && renderTechnicianLogin(res, {
            authMode: 'password',
            error: 'Login OTP untuk Portal Teknisi sedang dinonaktifkan oleh Administrator. Silakan masuk menggunakan Password.'
        });
    }

    try {
        const { phone } = req.body;
        const { getSetting, getBooleanSetting } = require('../config/settingsManager');

        if (!phone) {
            return res.render('technician/auth/technicianLogin', { 
                error: 'Nomor telepon harus diisi',
                success: null,
                step: 'phone',
                phone: null,
                settings: { company_header: getSetting('company_header', 'MEDIATECH DIGITAL') },
                versionInfo: getVersionInfo(),
                versionBadge: getVersionBadge()
            });
        }

        // Format nomor telepon
        let formattedPhone = normalizePhone(phone);

        // Cek apakah teknisi valid
        const technician = await authManager.isValidTechnician(formattedPhone);
        if (!technician) {
            // Log failure - technician not found
            await authHistoryService.logLogin({
                user_id: formattedPhone,
                user_type: 'technician',
                username: formattedPhone,
                ip_address,
                user_agent,
                status: 'failed',
                message: 'Nomor telepon tidak terdaftar sebagai teknisi'
            });

            await loginFailed(req, { portal: 'technician', rawUsername: formattedPhone, reason: 'Nomor tidak terdaftar sebagai teknisi' });

            // Anti-enumeration: identical response as a successful OTP dispatch
            await regenerateSession(req);
            return res.render('technician/auth/technicianLogin', { 
                error: null,
                success: `Jika nomor terdaftar, kode OTP telah dikirim via WhatsApp`,
                step: 'otp',
                phone: formattedPhone,
                settings: { company_header: getSetting('company_header', 'MEDIATECH DIGITAL'), otp_length: authManager.otpLength, customerPortalOtp: true },
                versionInfo: getVersionInfo(),
                versionBadge: getVersionBadge()
            });
        }

        // Teknisi selalu wajib verifikasi OTP WhatsApp (tidak pernah bypass dengan customerPortalOtp)
        const { otpCode } = await authManager.generateAndSaveOTP(formattedPhone);

        try {
            await authManager.sendOTPViaWhatsApp(formattedPhone, otpCode);

            // Regenerate session ID dan simpan phone di session untuk step verifikasi
            await regenerateSession(req);
            req.session.pendingTechnicianPhone = formattedPhone;

            res.render('technician/auth/technicianLogin', { 
                error: null,
                success: `Kode OTP telah dikirim ke nomor ${formattedPhone} via WhatsApp`,
                step: 'otp',
                phone: formattedPhone,
                settings: { 
                    company_header: getSetting('company_header', 'MEDIATECH DIGITAL'),
                    otp_length: authManager.otpLength,
                    customerPortalOtp: true
                },
                versionInfo: getVersionInfo(),
                versionBadge: getVersionBadge()
            });
        } catch (whatsappError) {
            logger.error('Failed to send OTP:', whatsappError);
            res.render('technician/auth/technicianLogin', { 
                error: 'Gagal mengirim OTP. Pastikan WhatsApp Gateway aktif atau hubungi admin.',
                success: null,
                step: 'phone',
                phone: null,
                settings: { company_header: getSetting('company_header', 'MEDIATECH DIGITAL'), customerPortalOtp: true },
                versionInfo: getVersionInfo(),
                versionBadge: getVersionBadge()
            });
        }

    } catch (error) {
        logger.error('Error requesting OTP:', error);
        res.render('technician/auth/technicianLogin', { 
            error: 'Terjadi kesalahan sistem. Silakan coba lagi.',
            success: null,
            step: 'phone',
            phone: null,
            settings: { company_header: getSetting('company_header', 'MEDIATECH DIGITAL') },
            versionInfo: getVersionInfo(),
            versionBadge: getVersionBadge()
        });
    }
});

// POST: Verify OTP dan login
// Pembuatan sesi teknisi setelah OTP benar (WhatsApp maupun Email).
async function finishTechnicianLogin(req, res, { technician, phone, method, ip_address, user_agent }) {
    // Regenerate session ID before creating authenticated technician session
    await regenerateSession(req);
    const session = await authManager.createTechnicianSession(technician, req);
    req.session.technicianSessionId = session.sessionId;
    req.session.pendingTechnicianPhone = null;

    // --- SET PERSISTENT COOKIE (30 HARI, SLIDING) ---
    res.cookie('technician_token', session.sessionId, {
        maxAge: 30 * 24 * 60 * 60 * 1000, // 30 days
        httpOnly: true,
        secure: req.secure || req.headers['x-forwarded-proto'] === 'https',
        sameSite: 'lax',
        path: '/'
    });

    // Log success
    await loginSucceeded(req, { portal: 'technician', rawUsername: phone, method });
    await authHistoryService.logLogin({
        user_id: technician.id,
        user_type: 'technician',
        username: technician.name,
        ip_address,
        user_agent,
        status: 'success'
    });

    // Log aktivitas login
    await authManager.logActivity(technician.id, 'login', 'Login ke portal teknisi', {
        ip: resolveTrustedClientIp(req),
        userAgent: req.get('User-Agent')
    });

    logger.info(`Technician logged in: ${technician.name} (${technician.phone})`);
    
    res.redirect('/technician/dashboard');
}

// ---- Email OTP: cadangan bila OTP WhatsApp tidak bisa dipakai (services/email) ----
const emailOtp = require('../services/email/otp');

const emailPage = async (res, extra) => res.render('technician/auth/technicianLogin', {
    error: null, success: null, step: 'phone', phone: null, emailOtpOn: true,
    settings: { company_header: getSetting('company_header', 'MEDIATECH DIGITAL'), otp_length: (await require('../services/email/settings').get()).otp.length, customerPortalOtp: true },
    versionInfo: getVersionInfo(), versionBadge: getVersionBadge(), ...extra
});

async function emailTechnician(phone) {
    const technician = await authManager.isValidTechnician(phone);
    const verified = technician && await emailOtp.getVerified('technician', technician.id);
    return verified && normalizePhone(technician.phone) === verified.phone ? { technician, email: verified.email } : null;
}

router.post('/request-email-otp',
    actionLimiter({ actionType: 'OTP_SEND', portal: 'technician', targetField: 'phone', policyKeys: { target: 'otpSendMaxPerTarget' }, maxPerIp: 15 }),
    authGate('technician', { usernameField: 'phone' }),
    async (req, res) => {
    try {
        if (!isTechnicianOtpEnabled() || !(await emailOtp.available('technician'))) return res.redirect('/technician/login');
        const phone = normalizePhone(req.body.phone || '');
        if (!phone) return res.redirect('/technician/login');
        const account = await emailTechnician(phone);
        if (account) {
            // Tidak menunggu server email: halaman kode langsung tampil.
            await emailOtp.emailCode({ template: 'otp_login', purpose: 'login', role: 'technician', accountId: account.technician.id, email: account.email, ip: resolveTrustedClientIp(req), req, background: true });
        }
        await regenerateSession(req);
        req.session.pendingTechnicianPhone = phone;
        await emailPage(res, { step: 'otp', via: 'email', phone, success: 'Jika nomor ini memiliki email terverifikasi, kode sedang dikirim ke email tersebut (bisa sampai 1 menit).' });
    } catch (error) {
        logger.error('Email OTP teknisi gagal:', error.message);
        res.redirect('/technician/login');
    }
});

router.post('/verify-email-otp',
    (req, res, next) => { req.body = req.body || {}; req.body.phone = req.session?.pendingTechnicianPhone || ''; next(); },
    actionLimiter({ actionType: 'OTP_VERIFY', portal: 'technician', targetField: 'phone', maxPerTarget: 10, maxPerIp: 30 }),
    authGate('technician', { usernameField: 'phone' }),
    async (req, res) => {
    const ip_address = resolveTrustedClientIp(req);
    const user_agent = req.headers['user-agent'];
    try {
        const phone = req.session.pendingTechnicianPhone;
        if (!phone || !req.body.otp_code || !(await emailOtp.available('technician'))) return res.redirect('/technician/login');
        const account = await emailTechnician(phone);
        const result = account && await emailOtp.verify({ purpose: 'login', role: 'technician', accountId: account.technician.id, code: req.body.otp_code, req });
        if (!result?.ok) {
            await loginFailed(req, { portal: 'technician', rawUsername: phone, reason: 'Email OTP teknisi salah' });
            await authHistoryService.logLogin({ user_id: phone, user_type: 'technician', username: phone, ip_address, user_agent, status: 'failed', message: 'Email OTP salah' });
            return emailPage(res, { step: 'otp', via: 'email', phone, error: 'Kode salah atau sudah kedaluwarsa.' });
        }
        await finishTechnicianLogin(req, res, { technician: account.technician, phone, method: 'email_otp', ip_address, user_agent });
    } catch (error) {
        logger.error('Verifikasi Email OTP teknisi gagal:', error.message);
        res.redirect('/technician/login');
    }
});

router.post('/verify-otp',
    (req, res, next) => { req.body = req.body || {}; req.body.phone = req.session?.pendingTechnicianPhone || ''; next(); },
    actionLimiter({ actionType: 'OTP_VERIFY', portal: 'technician', targetField: 'phone', maxPerTarget: 10, maxPerIp: 30 }),
    authGate('technician', { usernameField: 'phone', renderHtml: (res, gate) => res.status(gate.httpStatus || 429).render('technician/auth/technicianLogin', { error: gate.message, success: null, step: 'phone', phone: null, settings: { company_header: getSetting('company_header', 'MEDIATECH DIGITAL') }, versionInfo: getVersionInfo(), versionBadge: getVersionBadge() }) }),
    async (req, res) => {
    const ip_address = resolveTrustedClientIp(req);
    const user_agent = req.headers['user-agent'];

    try {
        if (!isTechnicianOtpEnabled()) {
            return res.status(403) && renderTechnicianLogin(res, {
                authMode: 'password',
                error: 'Login OTP untuk Portal Teknisi sedang dinonaktifkan oleh Administrator. Silakan masuk menggunakan Password.'
            });
        }
        const { otp_code } = req.body;
        const phone = req.session.pendingTechnicianPhone;

        if (!phone || !otp_code) {
            return res.redirect('/technician/login');
        }

        // Verifikasi OTP
        const verification = await authManager.verifyOTP(phone, otp_code);
        
        if (!verification.valid) {
            await loginFailed(req, { portal: 'technician', rawUsername: phone, reason: verification.reason === 'too_many_attempts' ? 'Terlalu banyak OTP gagal' : 'OTP teknisi salah/kadaluarsa' });
            // Log failure - invalid OTP
            await authHistoryService.logLogin({
                user_id: phone,
                user_type: 'technician',
                username: phone,
                ip_address,
                user_agent,
                status: 'failed',
                message: verification.reason === 'too_many_attempts' ? 'Terlalu banyak percobaan OTP gagal' : 'OTP tidak valid atau kadaluarsa'
            });

            if (verification.reason === 'too_many_attempts') {
                delete req.session.pendingTechnicianPhone;
                return res.status(429).render('technician/auth/technicianLogin', {
                    error: 'Terlalu banyak percobaan OTP gagal. Silakan minta kode OTP baru.',
                    success: null,
                    step: 'phone',
                    phone: null,
                    settings: { company_header: getSetting('company_header', 'MEDIATECH DIGITAL'), customerPortalOtp: true },
                    versionInfo: getVersionInfo(),
                    versionBadge: getVersionBadge()
                });
            }

            return res.render('technician/auth/technicianLogin', { 
                error: 'Kode OTP tidak valid atau sudah kadaluarsa',
                success: null,
                step: 'otp',
                phone: phone,
                settings: { 
                    company_header: getSetting('company_header', 'MEDIATECH DIGITAL'),
                    otp_length: authManager.otpLength,
                    customerPortalOtp: true
                },
                versionInfo: getVersionInfo(),
                versionBadge: getVersionBadge()
            });
        }

        // Get technician data
        const technician = await authManager.isValidTechnician(phone);
        if (!technician) {
            return res.redirect('/technician/login');
        }

        await finishTechnicianLogin(req, res, { technician, phone, method: 'whatsapp_otp', ip_address, user_agent });

    } catch (error) {
        logger.error('Error verifying OTP:', error);
        res.render('technician/auth/technicianLogin', { 
            error: 'Terjadi kesalahan sistem. Silakan coba lagi.',
            success: null,
            step: 'phone',
            phone: null,
            settings: { company_header: getSetting('company_header', 'MEDIATECH DIGITAL') }
        });
    }
});

/**
 * API: Simpan FCM Token dari APK Android Teknisi (Multi-Device Centralized FCM)
 */
router.post('/api/fcm-token', technicianAuth, async (req, res) => {
    const technicianId = req.technician.id;
    const body = req.body || {};

    try {
        const fcmDeviceService = require('../services/fcmDeviceService');
        const out = await fcmDeviceService.registerDeviceToken({
            userId: technicianId,
            role: 'technician',
            token: body.token || body.fcm_token,
            installationId: body.installation_id || body.device_uuid || req.cookies?.fcm_install_id,
            deviceName: body.device_name,
            deviceModel: body.device_model,
            manufacturer: body.manufacturer,
            platform: body.platform,
            appName: body.app_name || 'Portal Teknisi',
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
        res.json({ success: true, message: 'FCM Token teknisi berhasil diperbarui', ...out });
    } catch (error) {
        const code = error.statusCode || 500;
        console.error('Error updating Technician FCM token:', error.message);
        res.status(code).json({ success: false, message: error.message || 'Gagal memperbarui token' });
    }
});

// GET: Logout (hapus total sesi DB, session Express, dan cookie perangkat)
router.get('/logout', async (req, res) => {
    const cookieOpts = {
        path: '/',
        httpOnly: true,
        sameSite: 'lax',
        secure: req.secure || req.headers['x-forwarded-proto'] === 'https'
    };

    try {
        const sessionIds = Array.from(new Set([
            req.session?.technicianSessionId,
            getCookie(req, 'technician_token')
        ].filter(Boolean)));

        for (const sid of sessionIds) {
            const existing = await dbService.dbGet(
                `SELECT technician_id FROM technician_sessions WHERE session_id = ? LIMIT 1`,
                [sid]
            ).catch(() => null);

            await dbService.dbRun(
                `UPDATE technician_sessions SET is_active = 0, expires_at = datetime('now', '+7 hours', '-1 second') WHERE session_id = ?`,
                [sid]
            );

            if (existing && existing.technician_id) {
                await authManager.logActivity(existing.technician_id, 'logout', 'Logout dari portal teknisi');
            }
        }
    } catch (error) {
        logger.error('Error during logout:', error);
    }

    res.clearCookie('technician_token', cookieOpts);
    if (req.session) {
        req.session.technicianSessionId = null;
        req.session.pendingTechnicianPhone = null;
    }
    res.set('Cache-Control', 'no-store');
    return res.redirect('/technician/login');
});

// GET: Redirect root to dashboard (cek session maupun persistent cookie)
router.get('/', async (req, res) => {
    try {
        const sessionId = req.session?.technicianSessionId || getCookie(req, 'technician_token');
        if (sessionId) {
            const valid = await authManager.validateSession(sessionId);
            if (valid) {
                if (req.session) req.session.technicianSessionId = sessionId;
                return res.redirect('/technician/dashboard');
            }
            res.clearCookie('technician_token');
        }
    } catch (_) {}
    return res.redirect('/technician/login');
});

module.exports = { router, technicianAuth, authManager };