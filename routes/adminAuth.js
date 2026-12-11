const express = require('express');
const router = express.Router();
const crypto = require('crypto');
const bcrypt = require('bcrypt');
const { getSetting, getBooleanSetting } = require('../config/settingsManager');
const { validateConfiguration, getValidationSummary, checkForDefaultSettings } = require('../config/configValidator');
const authHistoryService = require('../services/authHistoryService');
const auditService = require('../services/auditService');
const db = require('../services/database');
const { generateSecret, generateURI, verifySync } = require('otplib');
const { signPortalJwt, verifyPortalJwt, timingSafeEqualStr, revokeJwt } = require('../utils/securityConfig');
const { otpRateLimit, regenerateSession } = require('../middleware/security');
const { authGate, actionLimiter, loginFailed, loginSucceeded, captchaInfo } = require('../middleware/authGuard');
const { resolveTrustedClientIp } = require('../utils/ipSecurityUtils');
const { decryptSecuritySecret, hashRecoveryCode } = require('../migrations/security_hardening_schema');

const wantsJson = (req) => Boolean(req.xhr || (req.headers.accept && req.headers.accept.includes('json')));

// Helper to parse cookies from header
const getCookie = (req, name) => {
    const cookies = req.headers.cookie ? req.headers.cookie.split('; ') : [];
    const cookie = cookies.find(c => c.startsWith(name + '='));
    return cookie ? decodeURIComponent(cookie.split('=')[1]) : null;
};

/**
 * Middleware cek login admin - Mendukung Session dan Token API
 */
const logger = require('../config/logger');

function adminAuth(req, res, next) {

  // 1. Cek Session Admin eksplisit (akun NOC TIDAK memiliki isAdmin = true)
  if (req.session && req.session.isAdmin && String(req.session.adminRole || '').toLowerCase() !== 'noc') {
    return next();
  }
  if (req.session && req.session.isNoc && !req.session.isAdmin) {
    if (req.path.startsWith('/api/') || req.headers.accept?.includes('application/json') || req.xhr) {
      return res.status(403).json({ success: false, message: 'Akses ditolak (403). Role NOC tidak diizinkan mengakses halaman Admin Billing.' });
    }
    return res.status(403).render('error', { message: 'Akses Ditolak (403): Akun NOC tidak diizinkan mengakses halaman Admin Billing.', error: { status: 403 } });
  }

  logger.warn(`🔒 [ADMIN-AUTH] Failed for ${req.method} ${req.originalUrl}. Session: ${req.session ? 'exists' : 'null'}, isAdmin: ${req.session?.isAdmin}`);

  // 2. Cek Authorization Header (Bearer Token / JWT)
  const authHeader = req.headers.authorization;
  if (authHeader && authHeader.startsWith('Bearer ')) {
    const token = authHeader.split(' ')[1];
    const { verifyPortalJwt, timingSafeEqualStr } = require('../utils/securityConfig');
    
    // Check if it's the fixed API Token
    const validApiToken = getSetting('billing_api_token');
    if (validApiToken && timingSafeEqualStr(token, validApiToken)) {
        req.session.isAdmin = true;
        req.session.isApiToken = true;
        req.session.adminId = null;
        req.session.adminUser = 'API-User';
        return next();
    }

    // Check if it's a JWT Token (for APK Auto-Login)
    try {
      const decoded = verifyPortalJwt(token, 'admin');
      if (decoded && decoded.adminId && String(decoded.adminRole || '').toLowerCase() !== 'noc') {
        req.session.isAdmin = true;
        req.session.isApiToken = false;
        req.session.adminId = decoded.adminId;
        req.session.adminUser = decoded.adminUser;
        if (decoded.adminRole) req.session.adminRole = decoded.adminRole;
        logger.info(`✅ [ADMIN-AUTH] Authorized via Bearer JWT for: ${decoded.adminUser}`);
        return next();
      }
    } catch (jwtErr) {
      // If JWT invalid, continue to cookie check
    }
  }

  // 3. Fallback: Cek Persistent Cookie (admin_token)
  if (!req.session || !req.session.isAdmin) {
    const adminToken = getCookie(req, 'admin_token');
    if (adminToken) {
      try {
        const { verifyPortalJwt } = require('../utils/securityConfig');
        const decoded = verifyPortalJwt(adminToken, 'admin');
        if (decoded && decoded.adminId && String(decoded.adminRole || '').toLowerCase() !== 'noc') {
          // Restore Session
          req.session.isAdmin = true;
          req.session.adminId = decoded.adminId;
          req.session.adminUser = decoded.adminUser;
          if (decoded.adminRole) req.session.adminRole = decoded.adminRole;
          logger.info(`✅ [ADMIN-AUTH] Session restored from persistent cookie for: ${decoded.adminUser}`);
          return next();
        }
      } catch (error) {
        logger.warn(`⚠️ [ADMIN-AUTH] Invalid persistent cookie: ${error.message}`);
        res.clearCookie('admin_token');
      }
    }
  }

  // 4. Jika gagal, kirim 401 atau redirect
  if (req.path.startsWith('/api/') || req.headers.accept?.includes('application/json') || req.xhr) {
    logger.warn(`🚫 [ADMIN-AUTH] Returning 401 for AJAX/API request to ${req.originalUrl}`);
    res.status(401).json({ success: false, message: 'Unauthorized' });
  } else {
    logger.warn(`🚫 [ADMIN-AUTH] Redirecting to login for ${req.originalUrl}`);
    res.redirect('/admin/login');
  }
}

// GET: Halaman login admin
router.get('/login', (req, res) => {
  res.render('admin/dashboard/adminLogin', { error: null });
});

// Test route untuk debugging
router.get('/test', adminAuth, (req, res) => {
  res.json({ message: 'Admin routes working!', timestamp: new Date().toISOString() });
});

// POST: Proses login admin - Optimized
router.post('/login', authGate('admin', { renderHtml: (res, gate) => res.status(gate.httpStatus || 429).render('admin/dashboard/adminLogin', { error: gate.message }) }), async (req, res) => {
  const ip_address = resolveTrustedClientIp(req);
  const user_agent = req.headers['user-agent'];
  
  try {
    const { username, password } = req.body;

    // Fast validation
    if (!username || !password) {
      await authHistoryService.logLogin({
        user_type: 'admin',
        username: username || 'unknown',
        ip_address,
        user_agent,
        status: 'failed',
        message: 'Username dan password kosong'
      });
      if (wantsJson(req)) {
        return res.status(400).json({ success: false, message: 'Username dan password harus diisi!' });
      } else {
        return res.render('admin/dashboard/adminLogin', { error: 'Username dan password harus diisi!' });
      }
    }

    // Pastikan skema noc_accounts siap, lalu cari di admins (non-NOC) atau noc_accounts
    try {
      const { runNocMigration } = require('../migrations/noc_schema');
      await runNocMigration();
    } catch (_) {}

    const adminRow = await new Promise((resolve, reject) =>
      db.get("SELECT * FROM admins WHERE LOWER(username) = LOWER(?) AND LOWER(COALESCE(role, 'admin')) != 'noc'", [username], (e, r) => (e ? reject(e) : resolve(r || null)))
    );
    const nocRow = !adminRow
      ? await new Promise((resolve) =>
          db.get("SELECT * FROM noc_accounts WHERE LOWER(username) = LOWER(?)", [username], (e, r) => resolve(r || null))
        )
      : null;

    const isNocAccount = Boolean(!adminRow && nocRow);
    const user = adminRow || nocRow;
    const accountTable = isNocAccount ? 'noc_accounts' : 'admins';
    const userTypeLabel = isNocAccount ? 'noc' : 'admin';

    (async () => {
      let isPasswordCorrect = false;
      let needsHashUpgrade = false;
      if (user) {
        if (user.password && (user.password.startsWith('$2b$') || user.password.startsWith('$2a$'))) {
          try {
            isPasswordCorrect = await bcrypt.compare(password, user.password);
          } catch (e) {
            console.error('Bcrypt compare error:', e);
            isPasswordCorrect = false;
          }
        } else if (user.password && timingSafeEqualStr(String(password), String(user.password))) {
          isPasswordCorrect = true;
          needsHashUpgrade = true;
        }
      }

      if (user && isPasswordCorrect && user.is_active !== undefined && user.is_active !== null && Number(user.is_active) === 0) {
        await authHistoryService.logLogin({
          user_id: user.username,
          user_type: userTypeLabel,
          username: user.username,
          ip_address,
          user_agent,
          status: 'failed',
          message: `Akun ${userTypeLabel.toUpperCase()} dinonaktifkan`
        });
        await auditService.logActivity({
          actorRole: userTypeLabel,
          actorId: user.id,
          actorUsername: user.username,
          actionType: 'LOGIN_FAILED',
          module: 'AUTHENTICATION',
          targetEntity: `${userTypeLabel.toUpperCase()}:${user.username}`,
          description: `Percobaan login pada akun ${userTypeLabel.toUpperCase()} nonaktif (${user.username})`,
          status: 'denied',
          req
        });
        await loginFailed(req, { portal: 'admin', rawUsername: username, reason: 'Akun nonaktif' });
        const inactiveMsg = `Akun ${isNocAccount ? 'NOC' : 'Admin'} ini sedang dinonaktifkan. Hubungi Administrator.`;
        if (wantsJson(req)) {
          return res.status(403).json({ success: false, message: inactiveMsg });
        }
        return res.render('admin/dashboard/adminLogin', { error: inactiveMsg });
      }

      if (user && isPasswordCorrect) {
        if (needsHashUpgrade) {
          try {
            const hashed = await bcrypt.hash(String(password), 10);
            db.run(`UPDATE ${accountTable} SET password = ? WHERE id = ?`, [hashed, user.id]);
          } catch (hashErr) {
            console.error('Password auto-upgrade hash error:', hashErr);
          }
        }

        // Cek 2FA (Google Authenticator / WhatsApp OTP) — berlaku untuk Admin maupun NOC
        const is2FAMasterEnabled = getBooleanSetting('security_2fa_master_enabled', true);
        if (is2FAMasterEnabled && user.is_two_factor_enabled) {
          await regenerateSession(req);
          req.session.tempAuthRole = isNocAccount ? 'noc' : 'admin';
          req.session.tempAdminId = isNocAccount ? null : user.id;
          req.session.tempNocId = isNocAccount ? user.id : null;
          req.session.tempAdminUser = user.username;
          req.session.twoFaAttempts = 0;

          if (wantsJson(req)) {
            return res.json({ success: true, redirect: '/admin/verify-2fa', message: 'Langkah verifikasi tambahan diperlukan.' });
          }
          return res.redirect('/admin/verify-2fa');
        }

        await regenerateSession(req);
        let token;
        let targetRedirect;

        if (isNocAccount) {
          // SESSION EKSPLISIT NOC — TIDAK PERNAH menyetel isAdmin = true!
          req.session.isAdmin = false;
          req.session.isNoc = true;
          req.session.isApiToken = false;
          req.session.userRole = 'noc';
          req.session.nocId = user.id;
          req.session.nocUser = user.username;
          req.session.nocName = user.name || user.username;

          db.run(
            'UPDATE noc_accounts SET last_login_at = CURRENT_TIMESTAMP, last_active_at = CURRENT_TIMESTAMP, last_ip = ? WHERE id = ?',
            [ip_address || null, user.id]
          );

          token = signPortalJwt(
            { nocId: user.id, nocUser: user.username, role: 'noc' },
            'noc',
            { expiresIn: '14d' }
          );
          res.clearCookie('admin_token');
          res.cookie('noc_token', token, {
            maxAge: 14 * 24 * 60 * 60 * 1000,
            httpOnly: true,
            secure: req.secure || req.headers['x-forwarded-proto'] === 'https',
            sameSite: 'lax',
            path: '/'
          });
          targetRedirect = '/noc/dashboard';
        } else {
          // SESSION EKSPLISIT ADMIN / SUPER ADMIN
          const effectiveAdminRole = user.role || (user.id === 1 ? 'super_admin' : 'admin');
          req.session.isAdmin = true;
          req.session.isNoc = false;
          req.session.isApiToken = false;
          req.session.adminUser = user.username;
          req.session.adminId = user.id;
          req.session.adminRole = effectiveAdminRole;
          req.session.userRole = effectiveAdminRole;

          token = signPortalJwt(
            { adminId: user.id, adminUser: user.username, adminRole: effectiveAdminRole },
            'admin',
            { expiresIn: '14d' }
          );
          res.clearCookie('noc_token');
          res.cookie('admin_token', token, {
            maxAge: 14 * 24 * 60 * 60 * 1000,
            httpOnly: true,
            secure: req.secure || req.headers['x-forwarded-proto'] === 'https',
            sameSite: 'lax',
            path: '/'
          });
          targetRedirect = '/admin/dashboard';

          setImmediate(() => {
            validateConfiguration().then(validationResults => {
              if (req.session) {
                req.session.configValidation = {
                  hasValidationRun: true,
                  results: validationResults,
                  summary: getValidationSummary(),
                  defaultSettingsWarnings: checkForDefaultSettings(),
                  lastValidationTime: Date.now()
                };
              }
            }).catch(err => console.error('Validation error:', err));
          });
        }

        await authHistoryService.logLogin({
          user_id: user.username,
          user_type: userTypeLabel,
          username: user.username,
          ip_address,
          user_agent,
          status: 'success'
        });
        await loginSucceeded(req, { portal: 'admin', rawUsername: username, method: 'password' });

        if (wantsJson(req)) {
          res.json({ success: true, message: 'Login berhasil!', token, role: userTypeLabel, redirect: targetRedirect });
        } else {
          res.redirect(targetRedirect);
        }
      } else {
        // Log failure
        await authHistoryService.logLogin({
          user_id: username,
          user_type: userTypeLabel,
          username: username,
          ip_address,
          user_agent,
          status: 'failed',
          message: 'Password atau username salah'
        });
        const fail = await loginFailed(req, { portal: 'admin', rawUsername: username, reason: 'Username atau password salah' });

        if (wantsJson(req)) {
          res.status(401).json({ success: false, message: 'Username atau password salah!', ...captchaInfo(fail) });
        } else {
          res.render('admin/dashboard/adminLogin', { error: 'Username atau password salah.' });
        }
      }
    })().catch((innerErr) => {
      console.error('Login handler error:', innerErr);
      res.status(500).render('admin/dashboard/adminLogin', { error: 'Terjadi kesalahan sistem.' });
    });
  } catch (error) {
    console.error('Login error:', error);
    await authHistoryService.logLogin({
      user_type: 'admin',
      username: req.body?.username || 'unknown',
      ip_address,
      user_agent,
      status: 'failed',
      message: 'System error during login'
    });

    if (wantsJson(req)) {
      res.status(500).json({ success: false, message: 'Terjadi kesalahan saat login!' });
    } else {
      res.render('admin/dashboard/adminLogin', { error: 'Terjadi kesalahan saat login.' });
    }
  }
});

// GET: Halaman verifikasi 2FA (mendukung Admin maupun NOC)
router.get('/verify-2fa', (req, res) => {
  if (!req.session.tempAdminId && !req.session.tempNocId) {
    return res.redirect('/admin/login');
  }
  emailSecondFactor(req).then((email) => res.render('admin/dashboard/verify-2fa', { error: null, emailOtpOn: Boolean(email) }))
    .catch(() => res.render('admin/dashboard/verify-2fa', { error: null, emailOtpOn: false }));
});

// GET: Setup 2FA - Halaman pengaturan (NEVER leaks existing encrypted two_factor_secret to frontend!)
router.get('/setup-2fa', adminAuth, (req, res) => {
  if (!req.session.adminId || req.session.isApiToken) {
    return res.status(403).render('error', { message: 'Halaman ini hanya untuk akun admin interaktif.' });
  }
  const username = req.session.adminUser;
  const wantReconfigure = req.query.reconfigure === '1';

  db.get(
    'SELECT is_two_factor_enabled, phone_number, two_factor_recovery_hashes, two_factor_updated_at FROM admins WHERE id = ?',
    [req.session.adminId],
    (dbErr, adminRow) => {
      const isEnabled = Boolean(adminRow && Number(adminRow.is_two_factor_enabled) === 1);
      let recoveryCount = 0;
      try {
        const arr = JSON.parse(adminRow?.two_factor_recovery_hashes || '[]');
        recoveryCount = Array.isArray(arr) ? arr.length : 0;
      } catch (_) {}

      if (isEnabled && !wantReconfigure) {
        delete req.session.pending2FASecret;
        return res.render('admin/settings/2fa', {
          secret: null,
          qrCode: null,
          is_enabled: true,
          phone_number: adminRow?.phone_number || '',
          recoveryCount,
          updatedAt: adminRow?.two_factor_updated_at || null,
          error: null
        });
      }

      const secret = generateSecret();
      req.session.pending2FASecret = secret;
      const otpauth = generateURI({ issuer: 'MediaTech Billing', label: username, secret });
      const QRCode = require('qrcode');
      QRCode.toDataURL(otpauth, (err, imageUrl) => {
        if (err) {
          console.error('QR Code error:', err);
          return res.status(500).send('Terjadi kesalahan saat generate QR Code.');
        }
        res.render('admin/settings/2fa', {
          secret,
          qrCode: imageUrl,
          is_enabled: false,
          phone_number: adminRow?.phone_number || '',
          recoveryCount,
          updatedAt: adminRow?.two_factor_updated_at || null,
          error: null
        });
      });
    }
  );
});

// POST: Regenerate 8 single-use 2FA Recovery Codes (requires valid TOTP code verification)
router.post('/regenerate-2fa-recovery', adminAuth, otpRateLimit, (req, res) => {
  if (!req.session.adminId || req.session.isApiToken) {
    return res.status(403).json({ success: false, message: 'Aksi ini hanya untuk sesi admin interaktif.' });
  }
  const { code } = req.body || {};
  db.get('SELECT two_factor_secret, is_two_factor_enabled FROM admins WHERE id = ?', [req.session.adminId], async (err, row) => {
    if (err || !row || !Number(row.is_two_factor_enabled)) {
      return res.status(400).json({ success: false, message: '2FA belum aktif pada akun ini.' });
    }
    const plainSecret = decryptSecuritySecret(row.two_factor_secret);
    const valid = plainSecret ? verifySync({ token: String(code || '').trim(), secret: plainSecret }).valid : false;
    if (!valid) {
      await auditService.logSecurityEvent(req, '2FA_FAILED', 'ADMIN', req.session.adminId, 'Gagal verifikasi TOTP saat regenerasi recovery code');
      return res.status(401).json({ success: false, message: 'Kode Google Authenticator tidak sesuai.' });
    }
    const { generateRecoveryCodes } = require('../migrations/security_hardening_schema');
    const recovery = generateRecoveryCodes(8);
    db.run(
      "UPDATE admins SET two_factor_recovery_hashes = ?, two_factor_updated_at = datetime('now', '+7 hours') WHERE id = ?",
      [JSON.stringify(recovery.hashes), req.session.adminId],
      async (uErr) => {
        if (uErr) return res.status(500).json({ success: false, message: 'Gagal menyimpan recovery code baru.' });
        await auditService.logSecurityEvent(req, '2FA_RECOVERY_REGENERATED', 'ADMIN', req.session.adminId, 'Regenerated 8 2FA recovery codes');
        res.json({
          success: true,
          message: '8 Kode Pemulihan baru berhasil dibuat. Kode lama otomatis hangus.',
          recoveryCodes: recovery.plainCodes
        });
      }
    );
  });
});

// POST: Setup 2FA (Verify & Enable)
router.post('/setup-2fa', adminAuth, (req, res) => {
  if (!req.session.adminId || req.session.isApiToken) {
    return res.status(403).json({ success: false, message: 'Aksi ini hanya untuk sesi admin interaktif.' });
  }
  const secret = req.session.pending2FASecret;
  if (!secret) {
    return res.status(400).json({ success: false, message: 'Sesi setup 2FA tidak ditemukan. Muat ulang halaman setup.' });
  }
  const { code } = req.body;
  const isValid = verifySync({ token: String(code || '').trim(), secret }).valid;

  if (isValid) {
    const { phone_number } = req.body;
    const { encryptSecuritySecret, generateRecoveryCodes } = require('../migrations/security_hardening_schema');
    const recovery = generateRecoveryCodes(8);
    db.run("UPDATE admins SET two_factor_secret = ?, is_two_factor_enabled = 1, phone_number = ?, two_factor_recovery_hashes = ?, two_factor_updated_at = datetime('now', '+7 hours') WHERE id = ?", [encryptSecuritySecret(secret), phone_number, JSON.stringify(recovery.hashes), req.session.adminId], async (err) => {
      if (err) {
        console.error('DB Error enabling 2FA:', err);
        return res.json({ success: false, message: 'Gagal mengaktifkan 2FA di database.' });
      }
      delete req.session.pending2FASecret;
      await auditService.logSecurityEvent(req, '2FA_ENABLED', 'ADMIN', req.session.adminId, 'Admin enabled 2FA');
      res.json({ success: true, message: 'Dual 2FA berhasil diaktifkan! Simpan kode pemulihan Anda — hanya ditampilkan sekali.', recoveryCodes: recovery.plainCodes });
    });
  } else {
    res.json({ success: false, message: 'Kode verifikasi salah. Silakan coba lagi.' });
  }
});

// POST: Kirim OTP via WhatsApp (Fallback — mendukung Admin maupun NOC)
router.post('/send-wa-otp', actionLimiter({ actionType: 'OTP_SEND', portal: 'admin', targetField: 'tempAdminUser', maxPerTarget: 4, maxPerIp: 10 }), otpRateLimit, (req, res) => {
  const isNoc = req.session.tempAuthRole === 'noc' && req.session.tempNocId;
  const targetId = isNoc ? req.session.tempNocId : req.session.tempAdminId;
  if (!targetId) return res.status(403).json({ success: false, message: 'Unauthorized' });

  const tableName = isNoc ? 'noc_accounts' : 'admins';
  const otp = crypto.randomInt(100000, 1000000).toString();
  const expires = new Date(Date.now() + 5 * 60 * 1000); // 5 menit

  db.get(`SELECT phone_number FROM ${tableName} WHERE id = ?`, [targetId], (err, acct) => {
    if (err || !acct || !acct.phone_number) {
      return res.json({ success: false, message: 'Nomor WhatsApp akun tidak ditemukan.' });
    }

    db.run(`UPDATE ${tableName} SET wa_otp_code = ?, wa_otp_expires = ? WHERE id = ?`, [otp, expires.toISOString(), targetId], async (err2) => {
      if (err2) {
        console.error('DB Error updating WA OTP:', err2);
        return res.json({ success: false, message: 'Gagal generate OTP.' });
      }

      try {
        const { toWhatsAppJid } = require('../utils/phone');
        const { sendMessage } = require('../config/sendMessage');
        const remoteJid = toWhatsAppJid(acct.phone_number);
        if (!remoteJid) {
          return res.json({ success: false, message: 'Format nomor WhatsApp tidak valid.' });
        }
        const sent = await sendMessage(
          remoteJid,
          `🔐 *KODE OTP ${isNoc ? 'NOC' : 'ADMIN'}*\n\nKode OTP Verifikasi Login Anda: *${otp}*\n\nKode ini berlaku selama 5 menit. Jangan berikan kode ini kepada siapapun.`,
          { kind: 'otp', priority: 0 }
        );
        if (sent) {
          res.json({ success: true, message: 'OTP berhasil dikirim ke WhatsApp.' });
        } else {
          res.json({ success: false, message: 'WhatsApp Gateway tidak aktif atau gagal mengirim OTP.' });
        }
      } catch (e) {
        console.error('WA OTP Send Error:', e);
        res.json({ success: false, message: 'Gagal mengirim OTP via WhatsApp.' });
      }
    });
  });
});

// Email sebagai pilihan faktor kedua: hanya akun admin yang sudah lolos password,
// punya email terverifikasi, dan portal admin diizinkan di pengaturan Email OTP.
async function emailSecondFactor(req) {
  if (req.session?.tempAuthRole !== 'admin' || !req.session.tempAdminId) return null;
  const emailOtp = require('../services/email/otp');
  if (!(await emailOtp.available('admin'))) return null;
  return (await emailOtp.getVerified('admin', req.session.tempAdminId))?.email || null;
}

router.post('/send-email-otp', actionLimiter({ actionType: 'OTP_SEND', portal: 'admin', targetField: 'tempAdminUser', maxPerTarget: 4, maxPerIp: 10 }), otpRateLimit, async (req, res) => {
  try {
    const email = await emailSecondFactor(req);
    if (!email) return res.json({ success: false, message: 'Email OTP tidak tersedia untuk akun ini.' });
    const sent = await require('../services/email/otp').emailCode({ template: 'otp_login', purpose: 'admin_2fa', role: 'admin', accountId: req.session.tempAdminId, email, ip: resolveTrustedClientIp(req), length: 6, req, background: true });
    res.json(sent.ok
      ? { success: true, message: 'Kode sedang dikirim ke email terverifikasi Anda (bisa sampai 1 menit).' }
      : { success: false, message: sent.error || 'Email OTP belum dapat dikirim. Silakan coba kembali atau gunakan WhatsApp.' });
  } catch (e) {
    console.error('Email OTP admin gagal:', e.message);
    res.json({ success: false, message: 'Email OTP belum dapat dikirim.' });
  }
});

// POST: Verifikasi 2FA (Google Auth / WhatsApp — mendukung Admin maupun NOC)
router.post('/verify-2fa', (req, res, next) => { req.body = req.body || {}; req.body.username = req.session?.tempAdminUser || ''; next(); }, authGate('admin'), otpRateLimit, (req, res) => {
  const { code, method } = req.body;
  const isNoc = req.session.tempAuthRole === 'noc' && req.session.tempNocId;
  const targetId = isNoc ? req.session.tempNocId : req.session.tempAdminId;
  const tableName = isNoc ? 'noc_accounts' : 'admins';

  if (!targetId) return res.status(403).json({ success: false, message: 'Sesi habis, silakan login kembali.' });

  req.session.twoFaAttempts = (req.session.twoFaAttempts || 0) + 1;
  if (req.session.twoFaAttempts > 5) {
    delete req.session.tempAdminId;
    delete req.session.tempNocId;
    delete req.session.tempAuthRole;
    delete req.session.tempAdminUser;
    delete req.session.twoFaAttempts;
    auditService.logSecurityEvent(req, '2FA_LOCKOUT', isNoc ? 'NOC' : 'ADMIN', targetId, 'Exceeded max 2FA verification attempts');
    return res.status(429).json({ success: false, message: 'Terlalu banyak percobaan 2FA gagal. Silakan login kembali.' });
  }

  db.get(`SELECT * FROM ${tableName} WHERE id = ?`, [targetId], async (err, user) => {
    if (err || !user) return res.json({ success: false, message: 'User tidak ditemukan.' });

    const complete2FALogin = async () => {
      await regenerateSession(req);
      if (isNoc) {
        req.session.isAdmin = false;
        req.session.isNoc = true;
        req.session.isApiToken = false;
        req.session.userRole = 'noc';
        req.session.nocId = user.id;
        req.session.nocUser = user.username;
        req.session.nocName = user.name || user.username;
        db.run('UPDATE noc_accounts SET last_login_at = CURRENT_TIMESTAMP, last_active_at = CURRENT_TIMESTAMP, last_ip = ? WHERE id = ?', [resolveTrustedClientIp(req) || null, user.id]);
        const token = signPortalJwt({ nocId: user.id, nocUser: user.username, role: 'noc' }, 'noc', { expiresIn: '14d' });
        res.clearCookie('admin_token');
        res.cookie('noc_token', token, {
          maxAge: 14 * 24 * 60 * 60 * 1000,
          httpOnly: true,
          secure: req.secure || req.headers['x-forwarded-proto'] === 'https',
          sameSite: 'lax',
          path: '/'
        });
      } else {
        const effectiveAdminRole = user.role || (user.id === 1 ? 'super_admin' : 'admin');
        req.session.isAdmin = true;
        req.session.isNoc = false;
        req.session.isApiToken = false;
        req.session.adminUser = user.username;
        req.session.adminId = user.id;
        req.session.adminRole = effectiveAdminRole;
        req.session.userRole = effectiveAdminRole;
        const token = signPortalJwt({ adminId: user.id, adminUser: user.username, adminRole: effectiveAdminRole }, 'admin', { expiresIn: '14d' });
        res.clearCookie('noc_token');
        res.cookie('admin_token', token, {
          maxAge: 14 * 24 * 60 * 60 * 1000,
          httpOnly: true,
          secure: req.secure || req.headers['x-forwarded-proto'] === 'https',
          sameSite: 'lax',
          path: '/'
        });
      }
      await authHistoryService.logLogin({
        user_id: user.username,
        user_type: isNoc ? 'noc' : 'admin',
        username: user.username,
        ip_address: resolveTrustedClientIp(req),
        user_agent: req.headers['user-agent'],
        status: 'success',
        message: `2FA verified via ${method}`
      });
      await loginSucceeded(req, { portal: 'admin', rawUsername: user.username, method: `2fa_${method}` });
    };

    const fail2fa = async (msg, reason) => {
      await auditService.logSecurityEvent(req, '2FA_FAILED', isNoc ? 'NOC' : 'ADMIN', targetId, reason);
      const f = await loginFailed(req, { portal: 'admin', rawUsername: user.username, reason: `2FA gagal: ${reason}` });
      return res.json({ success: false, message: msg, ...captchaInfo(f) });
    };

    const redirectAfter2FA = isNoc ? '/noc/dashboard' : '/admin/dashboard';

    if (method === 'email') {
      if (!(await emailSecondFactor(req))) return res.json({ success: false, message: 'Email OTP tidak tersedia untuk akun ini.' });
      const result = await require('../services/email/otp').verify({ purpose: 'admin_2fa', role: 'admin', accountId: targetId, code, req });
      if (result.ok) {
        await complete2FALogin();
        return res.json({ success: true, redirect: redirectAfter2FA });
      }
      return fail2fa('Kode email salah atau sudah kedaluwarsa.', 'Kode email salah');
    } else if (method === 'google') {
      try {
        const secretPlain = decryptSecuritySecret(user.two_factor_secret);
        const isValid = secretPlain ? verifySync({ token: String(code || '').trim(), secret: secretPlain }).valid : false;
        if (isValid) {
          await complete2FALogin();
          return res.json({ success: true, redirect: redirectAfter2FA });
        }
        return fail2fa('Kode Google Authenticator salah.', 'Kode Google Authenticator salah');
      } catch (e) {
        return res.json({ success: false, message: 'Error verifikasi Google Auth.' });
      }
    } else if (method === 'recovery') {
      // Recovery code (single-use, stored only as HMAC hash)
      let hashes = [];
      try { hashes = JSON.parse(user.two_factor_recovery_hashes || '[]'); } catch (_) { hashes = []; }
      const h = hashRecoveryCode(code);
      const idx = hashes.findIndex((x) => timingSafeEqualStr(String(x), h));
      if (idx >= 0) {
        hashes.splice(idx, 1);
        await new Promise((r) => db.run(`UPDATE ${tableName} SET two_factor_recovery_hashes = ? WHERE id = ?`, [JSON.stringify(hashes), targetId], () => r()));
        await complete2FALogin();
        return res.json({ success: true, redirect: redirectAfter2FA, recoveryCodesLeft: hashes.length });
      }
      return fail2fa('Kode pemulihan tidak valid.', 'Recovery code salah');
    } else if (method === 'whatsapp') {
      const now = new Date();
      const expires = user.wa_otp_expires ? new Date(user.wa_otp_expires) : null;
      const cleanCode = String(code || '').trim();
      
      if (user.wa_otp_code && cleanCode && timingSafeEqualStr(String(user.wa_otp_code), cleanCode) && expires && now < expires) {
        db.run(`UPDATE ${tableName} SET wa_otp_code = NULL, wa_otp_expires = NULL WHERE id = ?`, [targetId]);
        await complete2FALogin();
        return res.json({ success: true, redirect: redirectAfter2FA });
      }
      return fail2fa('Kode OTP WhatsApp salah atau sudah kadaluarsa.', 'Kode OTP WhatsApp salah atau kadaluarsa');
    }
    res.json({ success: false, message: 'Metode verifikasi tidak dikenali.' });
  });
});

/**
 * API: Simpan FCM Token dari APK Android / Portal Admin (Multi-Device Centralized FCM)
 */
router.post('/api/fcm-token', adminAuth, async (req, res) => {
  try {
    const fcmDeviceService = require('../services/fcmDeviceService');
    let adminId = req.session.adminId;
    const adminUser = req.session.adminUser;
    if (!adminId && adminUser) {
      const row = await new Promise(r => db.get('SELECT id FROM admins WHERE LOWER(username) = LOWER(?)', [adminUser], (e, x) => r(x)));
      if (row) adminId = row.id;
    }
    if (!adminId) {
      return res.status(401).json({ success: false, message: 'Session admin tidak valid' });
    }

    const body = req.body || {};
    const out = await fcmDeviceService.registerDeviceToken({
      userId: adminId,
      role: 'admin',
      token: body.token || body.fcm_token,
      installationId: body.installation_id || body.device_uuid || getCookie(req, 'fcm_install_id'),
      deviceName: body.device_name,
      deviceModel: body.device_model,
      manufacturer: body.manufacturer,
      platform: body.platform,
      appName: body.app_name || 'Admin MediaTech',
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
    return res.json({ success: true, message: 'FCM Token admin berhasil diperbarui', ...out });
  } catch (err) {
    const code = err.statusCode || 500;
    logger.error(`❌ [FCM-ADMIN] Error registering token: ${err.message}`);
    return res.status(code).json({ success: false, message: err.message || 'Gagal memperbarui token' });
  }
});


// GET: Redirect /admin to dashboard
router.get('/', (req, res) => {
  if (req.session && req.session.isAdmin) {
    res.redirect('/admin/dashboard');
  } else {
    res.redirect('/admin/login');
  }
});

// GET: Logout admin
router.get('/logout', (req, res) => {
  const actorSnapshot = req.session ? {
    actorType: 'human',
    actorRole: 'Admin',
    actorId: String(req.session.adminId || req.session.adminUser || 'admin'),
    actorName: String(req.session.adminUser || 'Admin')
  } : null;
  if (actorSnapshot) {
    auditService.logActivity({
      req,
      actor: actorSnapshot,
      action: 'LOGOUT',
      module: 'AUTH',
      resourceType: 'SESSION',
      resourceId: actorSnapshot.actorName,
      description: `Admin ${actorSnapshot.actorName} logout dari sistem`
    }).catch(() => {});
  }
  const adminToken = (req.cookies && req.cookies.admin_token) || getCookie(req, 'admin_token');
  if (adminToken) revokeJwt(adminToken);
  const fcmInstallId = (req.cookies && req.cookies.fcm_install_id) || getCookie(req, 'fcm_install_id') || req.query?.installation_id;
  if (fcmInstallId && req.session?.adminId) {
    require('../services/fcmDeviceService').unlinkDeviceOnLogout({
      userId: req.session.adminId,
      role: 'admin',
      installationId: fcmInstallId,
      ipAddress: resolveTrustedClientIp(req)
    }).catch(() => {});
  }
  const nocToken = (req.cookies && req.cookies.noc_token) || getCookie(req, 'noc_token');
  if (nocToken) revokeJwt(nocToken);
  const authHeader = req.headers.authorization;
  if (authHeader && authHeader.startsWith('Bearer ')) {
    revokeJwt(authHeader.slice(7).trim());
  }
  res.clearCookie('admin_token');
  res.clearCookie('noc_token');
  req.session.destroy(() => {
    res.redirect('/admin/login?logout=1');
  });
});

module.exports = { router, adminAuth };
