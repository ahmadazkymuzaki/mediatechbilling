/**
 * NOC Explicit Authentication, Granular RBAC & Workspace Separation Middleware
 * - Role NOC menggunakan session eksplisit (`isNoc = true`, cookie `noc_token`), TIDAK menggunakan `isAdmin`.
 * - Akun NOC yang dinonaktifkan ditolak secara real-time di setiap request.
 * - Akun Admin biasa tanpa permission NOC ditolak (403) saat mengakses `/noc/*`.
 * - Akun NOC yang mengakses `/admin/*` ditolak dengan 403 Forbidden.
 */
const billingManager = require('../config/billing');
const { getClientIp } = require('../utils/ipSecurityUtils');
const { verifyPortalJwt } = require('../utils/securityConfig');
const {
    resolveExplicitIdentity,
    getEffectivePermissionsForIdentity,
    hasPermission,
    logNocAudit
} = require('../services/noc/nocPermissionService');

const db = () => billingManager.db;
const dbGet = (sql, params = []) => new Promise((resolve, reject) =>
    db().get(sql, params, (err, row) => (err ? reject(err) : resolve(row || null))));
const dbRun = (sql, params = []) => new Promise((resolve, reject) =>
    db().run(sql, params, function (err) { return err ? reject(err) : resolve(this); }));

function getCookie(req, name) {
    const raw = req.headers && req.headers.cookie ? req.headers.cookie.split('; ') : [];
    const hit = raw.find((c) => c.startsWith(name + '='));
    return hit ? decodeURIComponent(hit.split('=')[1]) : null;
}

function isApiRequest(req) {
    return req.originalUrl.includes('/api/')
        || (req.headers.accept && req.headers.accept.includes('application/json'))
        || Boolean(req.xhr);
}

async function tryRestoreSessionFromCookies(req, res) {
    if (!req.session) return;
    if (req.session.isNoc || req.session.isAdmin || req.session.isTechnician) return;

    // 1. Cek noc_token (khusus role NOC)
    const nocToken = getCookie(req, 'noc_token');
    if (nocToken) {
        try {
            const decoded = verifyPortalJwt(nocToken, 'noc');
            if (decoded && decoded.nocId) {
                const acct = await dbGet('SELECT id, username, name, is_active FROM noc_accounts WHERE id = ?', [decoded.nocId]);
                if (acct && Number(acct.is_active) === 1) {
                    req.session.isNoc = true;
                    req.session.isAdmin = false;
                    req.session.userRole = 'noc';
                    req.session.nocId = acct.id;
                    req.session.nocUser = acct.username;
                    req.session.nocName = acct.name || acct.username;
                    return;
                }
            }
        } catch (_) {}
        res.clearCookie('noc_token');
    }

    // 2. Cek admin_token (untuk Super Admin / Admin yang mengakses /noc)
    const adminToken = getCookie(req, 'admin_token');
    if (adminToken) {
        try {
            const decoded = verifyPortalJwt(adminToken, 'admin');
            if (decoded && decoded.adminId) {
                const adm = await dbGet('SELECT id, username, role, is_active FROM admins WHERE id = ?', [decoded.adminId]);
                if (adm && Number(adm.is_active ?? 1) === 1 && String(adm.role || '').toLowerCase() !== 'noc') {
                    req.session.isAdmin = true;
                    req.session.adminId = adm.id;
                    req.session.adminUser = adm.username;
                    req.session.adminRole = adm.role || (adm.id === 1 ? 'super_admin' : 'admin');
                    req.session.userRole = req.session.adminRole;
                }
            }
        } catch (_) {}
    }
}

async function requireNocAuth(req, res, next) {
    try {
        await tryRestoreSessionFromCookies(req, res);
        const identity = resolveExplicitIdentity(req.session);

        if (identity.role === 'guest') {
            if (isApiRequest(req)) {
                return res.status(401).json({ success: false, message: 'Autentikasi diperlukan untuk mengakses modul NOC.' });
            }
            return res.redirect('/admin/login');
        }

        // Cek status aktif real-time di database untuk akun NOC
        if (identity.role === 'noc') {
            const acct = identity.id
                ? await dbGet('SELECT id, username, name, is_active FROM noc_accounts WHERE id = ?', [identity.id])
                : null;
            if (!acct || Number(acct.is_active) !== 1) {
                res.clearCookie('noc_token');
                if (req.session) {
                    req.session.isNoc = false;
                    delete req.session.nocId;
                }
                if (isApiRequest(req)) {
                    return res.status(403).json({ success: false, code: 'ACCOUNT_DISABLED', message: 'Akun NOC Anda telah dinonaktifkan.' });
                }
                return res.status(403).render('error', {
                    message: 'Akun NOC Anda sedang dinonaktifkan. Silakan hubungi Administrator.',
                    error: { status: 403 }
                });
            }
            // Perbarui indikator kehadiran (last_active_at) maksimal 1x per menit agar ringan
            const now = Date.now();
            if (!req.session._lastNocTouch || now - req.session._lastNocTouch > 60000) {
                req.session._lastNocTouch = now;
                dbRun('UPDATE noc_accounts SET last_active_at = CURRENT_TIMESTAMP, last_ip = ? WHERE id = ?', [getClientIp(req) || null, acct.id]).catch(() => {});
            }
        }

        const perms = await getEffectivePermissionsForIdentity(identity);
        req.nocActor = identity;
        req.nocPermissions = perms;
        res.locals.nocActor = identity;
        res.locals.nocPermissions = Array.from(perms);
        return next();
    } catch (err) {
        return res.status(500).json({ success: false, message: 'Gagal memeriksa otorisasi NOC.' });
    }
}

function requireNocPermission(permissionCode) {
    return async (req, res, next) => {
        if (!req.nocActor) {
            await requireNocAuth(req, res, () => {});
            if (res.headersSent) return;
        }
        const identity = req.nocActor || resolveExplicitIdentity(req.session);
        const allowed = req.nocPermissions
            ? req.nocPermissions.has(permissionCode)
            : await hasPermission(req.session, permissionCode);

        if (!allowed) {
            try {
                await logNocAudit({
                    actorUsername: identity.username,
                    actorRole: identity.role,
                    actionType: `PERMISSION_DENIED:${permissionCode}`,
                    params: { method: req.method, url: req.originalUrl },
                    resultStatus: 'denied',
                    resultMessage: `Missing permission ${permissionCode}`,
                    sourceIp: getClientIp(req)
                });
            } catch (_) {}

            if (isApiRequest(req)) {
                return res.status(403).json({
                    success: false,
                    code: 'FORBIDDEN_PERMISSION',
                    requiredPermission: permissionCode,
                    message: `Akses ditolak. Diperlukan izin eksplisit: ${permissionCode}`
                });
            }
            return res.status(403).render('error', {
                message: `Akses ditolak (403). Akun Anda (${identity.role}) tidak memiliki permission "${permissionCode}" untuk membuka halaman NOC ini.`,
                error: { status: 403 }
            });
        }
        return next();
    };
}

/**
 * Untuk persetujuan tindakan berisiko tinggi & konfigurasi infrastruktur inti di NOC:
 * Hanya Super Admin, ATAU Admin yang memiliki akses administrasi + izin NOC.
 */
function requireNocApprover(req, res, next) {
    const actor = req.nocActor || resolveExplicitIdentity(req.session);
    if (actor.role === 'super_admin' || (actor.role === 'admin' && actor.canAccessAdmin)) {
        return next();
    }
    return res.status(403).json({
        success: false,
        code: 'APPROVAL_PRIVILEGE_REQUIRED',
        message: 'Tindakan ini memerlukan otorisasi Admin yang berwenang atau Super Admin.'
    });
}

/**
 * Isolasi ruang kerja Admin Billing dari akun NOC:
 * Jika pengguna login sebagai NOC (dan bukan Admin), akses ke `/admin/*` (selain login/logout/2fa)
 * ditolak secara eksplisit dengan HTTP 403 Forbidden.
 */
async function blockNocFromAdmin(req, res, next) {
    const url = req.originalUrl || '';
    const sharedAuthPaths = ['/admin/login', '/admin/logout', '/admin/verify-2fa', '/admin/send-wa-otp'];
    if (sharedAuthPaths.some((p) => url.startsWith(p))) {
        return next();
    }

    // Pulihkan noc_token bila session baru namun cookie NOC aktif
    if (req.session && !req.session.isAdmin && !req.session.isNoc) {
        const nocToken = getCookie(req, 'noc_token');
        if (nocToken) {
            try {
                const decoded = verifyPortalJwt(nocToken, 'noc');
                if (decoded && decoded.nocId) {
                    req.session.isNoc = true;
                    req.session.userRole = 'noc';
                    req.session.nocId = decoded.nocId;
                    req.session.nocUser = decoded.nocUser || 'noc';
                }
            } catch (_) {}
        }
    }

    const isNocOnly = Boolean(
        req.session && (
            (req.session.isNoc && !req.session.isAdmin) ||
            String(req.session.adminRole || '').toLowerCase() === 'noc'
        )
    );

    if (isNocOnly) {
        if (isApiRequest(req)) {
            return res.status(403).json({
                success: false,
                code: 'FORBIDDEN_ADMIN_WORKSPACE',
                message: 'Akses ditolak (403). Role NOC tidak memiliki izin mengakses modul Admin Billing.'
            });
        }
        return res.status(403).render('error', {
            message: 'Akses Ditolak (403): Akun NOC tidak diizinkan mengakses ruang kerja Admin Billing.',
            error: { status: 403 }
        });
    }
    return next();
}

module.exports = {
    requireNocAuth,
    requireNocPermission,
    requireNocApprover,
    requireNocAdminOrSuperAdmin: requireNocApprover,
    blockNocFromAdmin
};
