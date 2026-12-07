/**
 * MediaTech Billing — Centralized Google Identity & OpenID Connect Authentication Service
 *
 * Security Guarantees (Sections 3–12):
 *  - Official `google-auth-library` OAuth2Client Authorization Code + OIDC `id_token` verification
 *    (RSA signature, `iss`, `aud`, `exp`, `sub`, `email_verified`, and CSPRNG `nonce`)
 *  - Strict one-time `state` + `nonce` validation (replay-proof, 10-minute TTL)
 *  - Scopes strictly limited to `['openid', 'email', 'profile']`
 *  - Primary Google identity key is immutable Google `sub` (`provider_user_id`), NEVER email
 *  - NEVER auto-links existing accounts by email; linking requires active authenticated session & owner consent
 *  - Role & permissions ALWAYS resolved from MediaTech Billing database; never creates internal accounts automatically
 *  - Preserves Admin/NOC 2FA policy, blocks suspended/inactive accounts, rotates session ID on login, and enforces lockout guard on unlink
 */
const crypto = require('crypto');
const { OAuth2Client } = require('google-auth-library');
const db = require('./database');
const authHistoryService = require('./authHistoryService');
const auditService = require('./auditService');
const logger = require('../config/logger');
const { getSetting, setSetting, getBooleanSetting, clearSettingsCache } = require('../config/settingsManager');
const { signPortalJwt, verifyPortalJwt, timingSafeEqualStr } = require('../utils/securityConfig');
const { regenerateSession } = require('../middleware/security');
const { normalizePhone } = require('../utils/phone');
const {
    nowJakartaSql,
    encryptOAuthSecret,
    decryptOAuthSecret,
    runGoogleOAuthMigration
} = require('../migrations/google_oauth_schema');

const OIDC_SCOPES = ['openid', 'email', 'profile'];
const VALID_ISSUERS = new Set(['https://accounts.google.com', 'accounts.google.com']);

const PORTAL_META = {
    customer: { loginUrl: '/customer/login', dashboardUrl: '/customer/dashboard', profileUrl: '/customer/billing/profile', label: 'Customer' },
    admin: { loginUrl: '/admin/login', dashboardUrl: '/admin/dashboard', profileUrl: '/admin/settings', label: 'Admin' },
    super_admin: { loginUrl: '/admin/login', dashboardUrl: '/admin/dashboard', profileUrl: '/admin/settings', label: 'Super Admin' },
    technician: { loginUrl: '/technician/login', dashboardUrl: '/technician/dashboard', profileUrl: '/technician/settings', label: 'Teknisi' },
    collector: { loginUrl: '/collector/login', dashboardUrl: '/collector/dashboard', profileUrl: '/collector/profile', label: 'Kolektor' },
    cashier: { loginUrl: '/cashier/login', dashboardUrl: '/cashier/dashboard', profileUrl: '/cashier/profile', label: 'Kasir' },
    agent: { loginUrl: '/agent/login', dashboardUrl: '/agent/dashboard', profileUrl: '/agent/profile', label: 'Agen' },
    noc: { loginUrl: '/admin/login', dashboardUrl: '/noc/dashboard', profileUrl: '/noc/dashboard', label: 'NOC' }
};

function dbGet(sql, params = []) {
    return new Promise((resolve, reject) => {
        db.get(sql, params, (err, row) => (err ? reject(err) : resolve(row || null)));
    });
}

function dbAll(sql, params = []) {
    return new Promise((resolve, reject) => {
        db.all(sql, params, (err, rows) => (err ? reject(err) : resolve(rows || [])));
    });
}

function dbRun(sql, params = []) {
    return new Promise((resolve, reject) => {
        db.run(sql, params, function (err) {
            return err ? reject(err) : resolve(this);
        });
    });
}

function readCookie(req, name) {
    if (req.cookies && req.cookies[name]) return req.cookies[name];
    const hdr = req.headers?.cookie || '';
    const match = hdr.split(';').map((s) => s.trim()).find((s) => s.startsWith(`${name}=`));
    return match ? decodeURIComponent(match.slice(name.length + 1)) : null;
}

function getClientIp(req) {
    const { resolveTrustedClientIp } = require('../utils/ipSecurityUtils');
    return resolveTrustedClientIp(req) || 'unknown';
}

function isPlaceholder(val) {
    if (!val) return true;
    const s = String(val).trim();
    return !s || s === 'placeholder' || s.startsWith('your_google_');
}

class GoogleOAuthService {
    async ensureReady() {
        await runGoogleOAuthMigration();
    }

    /**
     * Resolve effective OAuth configuration (Admin settings override `.env` fallback; Client Secret decrypted only in memory).
     */
    _resolveInternalConfig(req = null) {
        const envEnabledRaw = process.env.GOOGLE_OAUTH_ENABLED;
        const defaultEnabled = envEnabledRaw !== undefined ? String(envEnabledRaw).toLowerCase() !== 'false' : true;
        const enabled = getSetting('oauth.google_enabled', defaultEnabled) !== false &&
            String(getSetting('oauth.google_enabled', defaultEnabled)) !== 'false';

        const storedClientId = String(getSetting('oauth.google_client_id', '') || '').trim();
        const envClientId = String(process.env.GOOGLE_CLIENT_ID || '').trim();
        const clientId = !isPlaceholder(storedClientId) ? storedClientId : (!isPlaceholder(envClientId) ? envClientId : '');

        const storedSecretEnc = getSetting('oauth.google_client_secret_enc', '');
        const decryptedSecret = storedSecretEnc ? decryptOAuthSecret(storedSecretEnc) : '';
        const envSecret = String(process.env.GOOGLE_CLIENT_SECRET || '').trim();
        const clientSecret = !isPlaceholder(decryptedSecret) ? decryptedSecret : (!isPlaceholder(envSecret) ? envSecret : '');

        const configuredRedirect = String(getSetting('oauth.google_redirect_uri', '') || process.env.GOOGLE_REDIRECT_URI || '').trim();
        let redirectUri = configuredRedirect;
        if (!redirectUri) {
            const appUrl = String(process.env.APP_URL || '').trim().replace(/\/+$/, '');
            if (appUrl && !appUrl.includes('yourdomain.com')) {
                redirectUri = `${appUrl}/auth/google/callback`;
            } else if (req) {
                const proto = (req.headers['x-forwarded-proto'] || (req.secure ? 'https' : 'http')).split(',')[0].trim();
                const host = req.headers['x-forwarded-host'] || req.headers.host || 'localhost:3000';
                redirectUri = `${proto}://${host}/auth/google/callback`;
            } else {
                redirectUri = '/auth/google/callback';
            }
        }

        const roleAccess = {
            customer_signup: getSetting('oauth.role_customer_signup', true) !== false,
            customer_login: getSetting('oauth.role_customer_login', true) !== false,
            admin_login: getSetting('oauth.role_admin_login', true) !== false,
            technician_login: getSetting('oauth.role_technician_login', true) !== false,
            collector_login: getSetting('oauth.role_collector_login', true) !== false,
            cashier_login: getSetting('oauth.role_cashier_login', true) !== false,
            agent_login: getSetting('oauth.role_agent_login', true) !== false,
            noc_login: getSetting('oauth.role_noc_login', true) !== false
        };

        const configured = Boolean(enabled && clientId && clientSecret);
        return {
            enabled,
            configured,
            clientId,
            clientSecret,
            hasClientSecret: Boolean(clientSecret),
            redirectUri,
            updatedAt: getSetting('oauth.updated_at', null),
            roleAccess
        };
    }

    /**
     * Publicly safe configuration summary (NEVER exposes clientSecret!).
     */
    getPublicConfiguration(req = null) {
        const cfg = this._resolveInternalConfig(req);
        return {
            enabled: cfg.enabled,
            configured: cfg.configured,
            clientId: cfg.clientId || '',
            hasClientSecret: cfg.hasClientSecret,
            redirectUri: cfg.redirectUri,
            legacyCustomerCallbackUri: cfg.redirectUri.replace(/\/auth\/google\/callback$/, '/customer/auth/google/callback'),
            updatedAt: cfg.updatedAt,
            roleAccess: cfg.roleAccess
        };
    }

    /**
     * Update OAuth configuration & Role Access toggles from Admin Dashboard (Section 10).
     */
    async updateConfiguration(payload = {}, actor = {}, req = null) {
        await this.ensureReady();
        if (payload.enabled !== undefined) setSetting('oauth.google_enabled', Boolean(payload.enabled));
        if (payload.clientId !== undefined) setSetting('oauth.google_client_id', String(payload.clientId || '').trim());
        if (payload.redirectUri !== undefined) {
            const cleanUri = String(payload.redirectUri || '').trim();
            if (cleanUri && !/^https?:\/\/[^\s]+$/i.test(cleanUri)) {
                const err = new Error('Redirect URI harus berupa URL lengkap (contoh: https://mediatechdigital.net/auth/google/callback).');
                err.statusCode = 400;
                throw err;
            }
            setSetting('oauth.google_redirect_uri', cleanUri);
        }

        if (payload.clientSecret && String(payload.clientSecret).trim() && payload.clientSecret !== '********') {
            setSetting('oauth.google_client_secret_enc', encryptOAuthSecret(String(payload.clientSecret).trim()));
        }

        const ra = payload.roleAccess;
        if (ra && typeof ra === 'object') {
            if (ra.customer_signup !== undefined) setSetting('oauth.role_customer_signup', Boolean(ra.customer_signup));
            if (ra.customer_login !== undefined) setSetting('oauth.role_customer_login', Boolean(ra.customer_login));
            if (ra.admin_login !== undefined) setSetting('oauth.role_admin_login', Boolean(ra.admin_login));
            if (ra.technician_login !== undefined) setSetting('oauth.role_technician_login', Boolean(ra.technician_login));
            if (ra.collector_login !== undefined) setSetting('oauth.role_collector_login', Boolean(ra.collector_login));
            if (ra.cashier_login !== undefined) setSetting('oauth.role_cashier_login', Boolean(ra.cashier_login));
            if (ra.agent_login !== undefined) setSetting('oauth.role_agent_login', Boolean(ra.agent_login));
            if (ra.noc_login !== undefined) setSetting('oauth.role_noc_login', Boolean(ra.noc_login));
        }

        setSetting('oauth.updated_at', nowJakartaSql());
        clearSettingsCache();

        if (req) {
            await auditService.logAdminAction(
                req,
                'UPDATE',
                'OAUTH_CONFIG',
                'GOOGLE',
                `Memperbarui konfigurasi Google Authentication & Role Access oleh ${actor.name || 'Super Admin'}`
            ).catch(() => {});
        }

        return this.getPublicConfiguration(req);
    }

    /**
     * Audit log writer into `oauth_login_logs` (zero secrets/tokens ever logged!).
     */
    async logOAuthEvent({ userId = null, username = null, role = 'unknown', action = 'login', status = 'failed', failureReason = null, req = null }) {
        try {
            await this.ensureReady();
            await dbRun(
                `INSERT INTO oauth_login_logs (
                    user_id, username, provider, role, action, login_status,
                    failure_reason, ip_address, user_agent, created_at
                ) VALUES (?, ?, 'GOOGLE', ?, ?, ?, ?, ?, ?, ?)`,
                [
                    userId ? String(userId) : null,
                    username ? String(username).slice(0, 120) : null,
                    String(role || 'unknown'),
                    String(action || 'login'),
                    status === 'success' ? 'success' : 'failed',
                    failureReason ? String(failureReason).slice(0, 300) : null,
                    req ? getClientIp(req) : null,
                    req ? String(req.headers?.['user-agent'] || '').slice(0, 250) : null,
                    nowJakartaSql()
                ]
            );
            if (action === 'login') {
                try {
                    const { authSecurityService } = require('./authSecurityService');
                    const ok = status === 'success';
                    authSecurityService.recordSecurityEvent({
                        req,
                        eventType: ok ? 'LOGIN_SUCCESS' : 'LOGIN_FAILED',
                        username,
                        role: String(role || 'unknown'),
                        portal: String(role || 'oauth').toLowerCase().replace('super_admin', 'admin'),
                        severity: ok ? 'INFO' : 'WARNING',
                        authStatus: ok ? 'SUCCESS' : 'FAILED',
                        reason: ok ? 'Autentikasi berhasil (Google OIDC)' : `Google OIDC gagal: ${failureReason || 'unknown'}`,
                        skipIncidentMirror: ok
                    }).catch(() => {});
                } catch (_) {}
            }
        } catch (err) {
            logger.warn(`[OAUTH-LOG] Non-fatal log error: ${err.message}`);
        }
    }

    /**
     * Resolve currently authenticated user across ALL portals (for Account Linking / Unlinking / Profile display).
     */
    async resolveAuthenticatedActor(req, preferredPortal = null) {
        await this.ensureReady();
        const checkOrder = preferredPortal
            ? [preferredPortal, 'admin', 'customer', 'collector', 'technician', 'cashier', 'agent', 'noc']
            : ['admin', 'customer', 'collector', 'technician', 'cashier', 'agent', 'noc'];

        const seen = new Set();
        for (const p of checkOrder) {
            if (seen.has(p)) continue;
            seen.add(p);

            if (p === 'admin') {
                let adminId = (req.session?.isAdmin && !req.session?.isNoc) ? req.session.adminId : null;
                if (!adminId) {
                    const tok = readCookie(req, 'admin_token');
                    if (tok) {
                        try {
                            const dec = verifyPortalJwt(tok, 'admin');
                            if (dec?.adminId && String(dec.adminRole || '').toLowerCase() !== 'noc') adminId = dec.adminId;
                        } catch (_) {}
                    }
                }
                if (adminId) {
                    const row = await dbGet('SELECT id, username, role, password FROM admins WHERE id = ?', [Number(adminId)]);
                    if (row) {
                        const effRole = ['super_admin', 'superadmin', 'owner'].includes(String(row.role || '').toLowerCase()) || row.id === 1
                            ? 'super_admin'
                            : 'admin';
                        return {
                            userKey: `admin:${row.id}`,
                            roleType: effRole,
                            entityId: row.id,
                            displayName: row.username,
                            hasFallbackAuth: Boolean(row.password && String(row.password).length >= 10),
                            returnUrl: '/admin/settings'
                        };
                    }
                }
            }

            if (p === 'customer') {
                let phone = req.session?.customer_phone || req.session?.phone || null;
                if (!phone) {
                    const tok = readCookie(req, 'customer_token');
                    if (tok) {
                        try {
                            const dec = verifyPortalJwt(tok, 'customer');
                            if (dec?.phone) phone = dec.phone;
                        } catch (_) {}
                    }
                }
                if (phone) {
                    const norm = normalizePhone(phone);
                    const row = await dbGet('SELECT id, name, username, phone FROM customers WHERE phone = ? OR phone = ? LIMIT 1', [phone, norm]);
                    if (row) {
                        return {
                            userKey: `customer:${row.id}`,
                            roleType: 'customer',
                            entityId: row.id,
                            displayName: row.name || row.username || row.phone,
                            hasFallbackAuth: Boolean(row.phone && String(row.phone).replace(/\D/g, '').length >= 8),
                            returnUrl: '/customer/billing/profile'
                        };
                    }
                }
            }

            if (p === 'collector') {
                let colId = req.session?.isCollector ? req.session.collectorId : null;
                if (!colId) {
                    const tok = req.session?.collectorToken || readCookie(req, 'collector_token');
                    if (tok) {
                        try {
                            const dec = verifyPortalJwt(tok, 'collector');
                            if (dec?.id) colId = dec.id;
                        } catch (_) {}
                    }
                }
                if (colId) {
                    const row = await dbGet('SELECT id, name, phone, password FROM collectors WHERE id = ?', [Number(colId)]);
                    if (row) {
                        return {
                            userKey: `collector:${row.id}`,
                            roleType: 'collector',
                            entityId: row.id,
                            displayName: row.name,
                            hasFallbackAuth: Boolean(row.password && row.phone),
                            returnUrl: '/collector/profile'
                        };
                    }
                }
            }

            if (p === 'technician') {
                const techIdDirect = req.session?.isTechnician ? req.session.technicianId : null;
                const techSessionTok = req.session?.technicianSessionId || readCookie(req, 'technician_token');
                let row = null;
                if (techIdDirect) {
                    row = await dbGet('SELECT id, name, phone FROM technicians WHERE id = ? AND is_active = 1', [Number(techIdDirect)]);
                } else if (techSessionTok) {
                    row = await dbGet(
                        `SELECT t.id, t.name, t.phone
                         FROM technician_sessions ts
                         JOIN technicians t ON ts.technician_id = t.id
                         WHERE ts.session_id = ? AND ts.is_active = 1 AND t.is_active = 1`,
                        [String(techSessionTok)]
                    );
                }
                if (row) {
                    return {
                        userKey: `technician:${row.id}`,
                        roleType: 'technician',
                        entityId: row.id,
                        displayName: row.name,
                        hasFallbackAuth: Boolean(row.phone && String(row.phone).replace(/\D/g, '').length >= 8),
                        returnUrl: '/technician/settings'
                    };
                }
            }

            if (p === 'cashier') {
                let cashId = req.session?.isCashier ? req.session.cashierId : null;
                if (!cashId) {
                    const tok = req.session?.cashierToken || readCookie(req, 'cashier_token');
                    if (tok) {
                        try {
                            const dec = verifyPortalJwt(tok, 'cashier');
                            if (dec?.id) cashId = dec.id;
                        } catch (_) {}
                    }
                }
                if (cashId) {
                    const row = await dbGet('SELECT id, username, name, password FROM cashiers WHERE id = ?', [Number(cashId)]);
                    if (row) {
                        return {
                            userKey: `cashier:${row.id}`,
                            roleType: 'cashier',
                            entityId: row.id,
                            displayName: row.name || row.username,
                            hasFallbackAuth: Boolean(row.password),
                            returnUrl: '/cashier/profile'
                        };
                    }
                }
            }

            if (p === 'agent') {
                if (req.session?.agentId) {
                    const row = await dbGet('SELECT id, username, name, password FROM agents WHERE id = ?', [Number(req.session.agentId)]);
                    if (row) {
                        return {
                            userKey: `agent:${row.id}`,
                            roleType: 'agent',
                            entityId: row.id,
                            displayName: row.name || row.username,
                            hasFallbackAuth: Boolean(row.password),
                            returnUrl: '/agent/profile'
                        };
                    }
                }
            }

            if (p === 'noc') {
                let nocId = req.session?.isNoc ? req.session.nocId : null;
                if (!nocId) {
                    const tok = readCookie(req, 'noc_token');
                    if (tok) {
                        try {
                            const dec = verifyPortalJwt(tok, 'noc');
                            if (dec?.nocId) nocId = dec.nocId;
                        } catch (_) {}
                    }
                }
                if (nocId) {
                    const row = await dbGet('SELECT id, username, full_name, password_hash FROM noc_accounts WHERE id = ?', [Number(nocId)]);
                    if (row) {
                        return {
                            userKey: `noc:${row.id}`,
                            roleType: 'noc',
                            entityId: row.id,
                            displayName: row.full_name || row.username,
                            hasFallbackAuth: Boolean(row.password_hash),
                            returnUrl: '/noc/dashboard'
                        };
                    }
                }
            }
        }
        return null;
    }

    /**
     * Get Connected Google Account metadata for an authenticated actor.
     */
    async getLinkedAccountForUserKey(userKey) {
        await this.ensureReady();
        if (!userKey) return null;
        const row = await dbGet(
            `SELECT id, user_id, role_type, provider, provider_email, provider_email_verified,
                    provider_name, provider_avatar, linked_at, last_login_at, updated_at
             FROM user_oauth_accounts
             WHERE provider = 'GOOGLE' AND user_id = ?`,
            [String(userKey)]
        );
        return row;
    }

    /**
     * Build OIDC Authorization Request URL with CSPRNG `state` + `nonce` stored in server session.
     */
    async beginAuthorizationFlow(req, { intent = 'login', portalHint = 'customer', returnTo = null, callbackOverride = null } = {}) {
        await this.ensureReady();
        const cfg = this._resolveInternalConfig(req);
        if (!cfg.configured) {
            const err = new Error('GOOGLE_NOT_CONFIGURED');
            err.code = 'GOOGLE_NOT_CONFIGURED';
            throw err;
        }

        const safePortal = PORTAL_META[portalHint] ? portalHint : 'customer';
        const state = crypto.randomBytes(32).toString('hex');
        const nonce = crypto.randomBytes(24).toString('hex');
        const redirectUri = callbackOverride || cfg.redirectUri;

        let linkTarget = null;
        if (intent === 'link') {
            const actor = await this.resolveAuthenticatedActor(req, safePortal);
            if (!actor) {
                const err = new Error('UNAUTHENTICATED_FOR_LINK');
                err.code = 'UNAUTHENTICATED_FOR_LINK';
                throw err;
            }
            linkTarget = {
                userKey: actor.userKey,
                roleType: actor.roleType,
                entityId: actor.entityId,
                displayName: actor.displayName,
                returnUrl: (returnTo && returnTo.startsWith('/') && !returnTo.startsWith('//')) ? returnTo : actor.returnUrl
            };
        }

        req.session.oauthPendingFlow = {
            state,
            nonce,
            intent: ['login', 'signup', 'link'].includes(intent) ? intent : 'login',
            portalHint: safePortal,
            redirectUri,
            linkTarget,
            createdAt: Date.now()
        };

        await new Promise((resolve) => req.session.save(() => resolve()));

        const oauth2Client = new OAuth2Client(cfg.clientId, cfg.clientSecret, redirectUri);
        const authUrl = oauth2Client.generateAuthUrl({
            access_type: 'online',
            response_type: 'code',
            scope: OIDC_SCOPES,
            state,
            nonce,
            prompt: 'select_account'
        });

        return authUrl;
    }

    /**
     * Exchange Authorization Code & Perform Full Cryptographic OpenID Connect ID Token Verification (Section 5 & 12).
     * Overrideable `_exchangeAndVerifyIdToken` facilitates deterministic unit/E2E testing without external network calls.
     */
    async _exchangeAndVerifyIdToken({ code, redirectUri, expectedNonce, clientId, clientSecret }) {
        const oauth2Client = new OAuth2Client(clientId, clientSecret, redirectUri);
        const { tokens } = await oauth2Client.getToken(code);
        if (!tokens || !tokens.id_token) {
            throw new Error('Google tidak mengembalikan OpenID Connect ID Token.');
        }

        const ticket = await oauth2Client.verifyIdToken({
            idToken: tokens.id_token,
            audience: clientId
        });
        const payload = ticket.getPayload();
        if (!payload) {
            throw new Error('Payload ID Token Google kosong.');
        }
        if (!VALID_ISSUERS.has(payload.iss)) {
            throw new Error(`Issuer ID Token tidak valid: ${payload.iss}`);
        }
        if (payload.aud !== clientId) {
            throw new Error('Audience ID Token tidak cocok dengan Client ID aplikasi.');
        }
        const nowSec = Math.floor(Date.now() / 1000);
        if (!payload.exp || payload.exp < nowSec - 30) {
            throw new Error('ID Token Google telah kadaluarsa.');
        }
        if (!payload.sub || typeof payload.sub !== 'string') {
            throw new Error('Subject (sub) Google Account tidak ditemukan.');
        }
        if (expectedNonce && (!payload.nonce || !timingSafeEqualStr(String(payload.nonce), String(expectedNonce)))) {
            throw new Error('Validasi OIDC Nonce gagal (potensi replay attack).');
        }
        if (!payload.email || payload.email_verified !== true) {
            throw new Error('Alamat email pada akun Google ini belum terverifikasi oleh Google.');
        }

        return {
            sub: String(payload.sub).trim(),
            email: String(payload.email).trim().toLowerCase(),
            emailVerified: true,
            name: String(payload.name || payload.given_name || payload.email.split('@')[0]).trim(),
            avatar: payload.picture ? String(payload.picture) : null
        };
    }

    _portalFallbackLoginUrl(portalHint = 'customer') {
        return PORTAL_META[portalHint]?.loginUrl || '/customer/login';
    }

    /**
     * Handle OAuth Callback for ALL intents (`login`, `signup`, `link`) and ALL roles!
     */
    async handleCallback(req, res) {
        await this.ensureReady();
        const pending = req.session?.oauthPendingFlow || null;
        // Consume immediately on first touch so callback can NEVER be replayed!
        if (req.session) {
            delete req.session.oauthPendingFlow;
        }

        const fallbackPortal = pending?.portalHint || 'customer';
        const fallbackUrl = pending?.intent === 'link' && pending?.linkTarget?.returnUrl
            ? pending.linkTarget.returnUrl
            : (pending?.intent === 'signup' ? '/register' : this._portalFallbackLoginUrl(fallbackPortal));
        const sep = fallbackUrl.includes('?') ? '&' : '?';

        // 1. Handle user cancellation on Google Consent Screen
        if (req.query.error) {
            const reason = req.query.error === 'access_denied' ? 'oauth_cancelled' : 'oauth_provider_error';
            await this.logOAuthEvent({
                role: fallbackPortal,
                action: pending?.intent || 'login',
                status: 'failed',
                failureReason: `Google returned error: ${req.query.error}`,
                req
            });
            return res.redirect(`${fallbackUrl}${sep}oauth_error=${reason}`);
        }

        // 2. Validate CSRF `state` & TTL (10 minutes max)
        const queryState = String(req.query.state || '');
        const queryCode = String(req.query.code || '');
        if (
            !pending ||
            !queryState ||
            !queryCode ||
            (Date.now() - Number(pending.createdAt || 0) > 10 * 60 * 1000) ||
            !timingSafeEqualStr(queryState, String(pending.state || ''))
        ) {
            await this.logOAuthEvent({
                role: fallbackPortal,
                action: pending?.intent || 'login',
                status: 'failed',
                failureReason: 'Invalid, expired, or replayed OAuth CSRF state',
                req
            });
            return res.redirect(`${fallbackUrl}${sep}oauth_error=invalid_state`);
        }

        const cfg = this._resolveInternalConfig(req);
        if (!cfg.configured) {
            return res.redirect(`${fallbackUrl}${sep}oauth_error=google_not_configured`);
        }

        // 3. Exchange Code & Cryptographically Verify Google OIDC `id_token`
        let claims;
        try {
            claims = await this._exchangeAndVerifyIdToken({
                code: queryCode,
                redirectUri: pending.redirectUri || cfg.redirectUri,
                expectedNonce: pending.nonce,
                clientId: cfg.clientId,
                clientSecret: cfg.clientSecret
            });
        } catch (tokenErr) {
            await this.logOAuthEvent({
                role: fallbackPortal,
                action: pending.intent,
                status: 'failed',
                failureReason: tokenErr.message,
                req
            });
            return res.redirect(`${fallbackUrl}${sep}oauth_error=token_validation_failed`);
        }

        // =====================================================================
        // FLOW A: EXPLICIT AUTHENTICATED ACCOUNT LINKING (Section 4)
        // =====================================================================
        if (pending.intent === 'link') {
            return this._completeAccountLinking(req, res, pending.linkTarget, claims);
        }

        // =====================================================================
        // FLOW B: SIGN-IN OR CUSTOMER SIGN-UP RESOLUTION BY GOOGLE `sub`
        // =====================================================================
        let linkRow = await dbGet(
            `SELECT * FROM user_oauth_accounts WHERE provider = 'GOOGLE' AND provider_user_id = ?`,
            [claims.sub]
        );

        // Legacy fallback check if customer had `customers.google_id` not yet synced
        if (!linkRow) {
            const legacyCust = await dbGet('SELECT id, name, email, avatar_url FROM customers WHERE google_id = ?', [claims.sub]);
            if (legacyCust) {
                const now = nowJakartaSql();
                await dbRun(
                    `INSERT OR IGNORE INTO user_oauth_accounts (
                        user_id, role_type, entity_id, provider, provider_user_id,
                        provider_email, provider_email_verified, provider_name, provider_avatar,
                        linked_at, created_at, updated_at
                    ) VALUES (?, 'customer', ?, 'GOOGLE', ?, ?, 1, ?, ?, ?, ?, ?)`,
                    [`customer:${legacyCust.id}`, legacyCust.id, claims.sub, claims.email, claims.name, claims.avatar, now, now, now]
                );
                linkRow = await dbGet(`SELECT * FROM user_oauth_accounts WHERE provider = 'GOOGLE' AND provider_user_id = ?`, [claims.sub]);
            }
        }

        // CASE B1: Google `sub` IS linked -> Resolve Authoritative User & Role from DB!
        if (linkRow) {
            return this._completeLinkedUserLogin(req, res, linkRow, claims, cfg, fallbackUrl);
        }

        // CASE B2: Google `sub` is NOT linked yet!
        // Strictly FORBID automatic account creation or email auto-linking for ALL internal roles!
        if (fallbackPortal !== 'customer' && pending.intent !== 'signup') {
            await this.logOAuthEvent({
                username: claims.email,
                role: fallbackPortal,
                action: 'login',
                status: 'failed',
                failureReason: `Unlinked Google account (${claims.email}) attempted login on ${fallbackPortal} portal`,
                req
            });
            return res.redirect(`${fallbackUrl}${sep}oauth_error=account_not_linked`);
        }

        // Customer Portal: if they clicked "Continue with Google" on /customer/login vs /register:
        // Check if an existing Customer already uses this email (NEVER auto-link without login consent!)
        const existingEmailCustomer = await dbGet(
            `SELECT id, status FROM customers WHERE LOWER(TRIM(email)) = ? LIMIT 1`,
            [claims.email]
        );
        if (existingEmailCustomer) {
            await this.logOAuthEvent({
                userId: `customer:${existingEmailCustomer.id}`,
                username: claims.email,
                role: 'customer',
                action: pending.intent,
                status: 'failed',
                failureReason: 'Email matches existing unlinked customer; manual login + Connect Google required',
                req
            });
            return res.redirect(`/customer/login?oauth_error=email_already_registered`);
        }

        // New Customer Google Sign-Up (only if enabled in Role Access Policy!)
        if (!cfg.roleAccess.customer_signup) {
            await this.logOAuthEvent({
                username: claims.email,
                role: 'customer',
                action: 'signup',
                status: 'failed',
                failureReason: 'Customer Google Registration is disabled by policy',
                req
            });
            return res.redirect(`${fallbackUrl}${sep}oauth_error=signup_disabled`);
        }

        await regenerateSession(req);
        req.session.googleProfile = {
            is_new_user: true,
            google_id: claims.sub,
            sub: claims.sub,
            email: claims.email,
            email_verified: true,
            name: claims.name,
            avatar_url: claims.avatar
        };
        await new Promise((resolve) => req.session.save(() => resolve()));

        await this.logOAuthEvent({
            username: claims.email,
            role: 'customer',
            action: 'signup',
            status: 'success',
            failureReason: 'Redirected to /register to complete mandatory customer fields',
            req
        });

        return res.redirect('/register?google=1');
    }

    /**
     * Complete explicit authenticated Account Linking (`Connect Google`).
     */
    async _completeAccountLinking(req, res, linkTarget, claims) {
        const retUrl = linkTarget?.returnUrl || '/customer/billing/profile';
        const sep = retUrl.includes('?') ? '&' : '?';

        // Re-verify active session matches the initiator of the link flow!
        const liveActor = await this.resolveAuthenticatedActor(req);
        if (!liveActor || !linkTarget || liveActor.userKey !== linkTarget.userKey) {
            return res.redirect(`${retUrl}${sep}oauth_error=session_mismatch`);
        }

        // Ensure this Google `sub` is NOT already linked to any other MediaTech Billing account!
        const existingSub = await dbGet(
            `SELECT user_id, role_type, provider_email FROM user_oauth_accounts WHERE provider = 'GOOGLE' AND provider_user_id = ?`,
            [claims.sub]
        );
        if (existingSub && existingSub.user_id !== liveActor.userKey) {
            await this.logOAuthEvent({
                userId: liveActor.userKey,
                username: liveActor.displayName,
                role: liveActor.roleType,
                action: 'link',
                status: 'failed',
                failureReason: `Conflict: Google sub already linked to ${existingSub.user_id}`,
                req
            });
            return res.redirect(`${retUrl}${sep}oauth_error=google_already_linked`);
        }

        // Also check if another user in `user_oauth_accounts` already linked the same Google email
        const existingEmailLink = await dbGet(
            `SELECT user_id FROM user_oauth_accounts WHERE provider = 'GOOGLE' AND LOWER(provider_email) = ? AND user_id != ?`,
            [claims.email, liveActor.userKey]
        );
        if (existingEmailLink) {
            return res.redirect(`${retUrl}${sep}oauth_error=google_already_linked`);
        }

        const now = nowJakartaSql();
        await dbRun(
            `INSERT INTO user_oauth_accounts (
                user_id, role_type, entity_id, provider, provider_user_id,
                provider_email, provider_email_verified, provider_name, provider_avatar,
                linked_at, created_at, updated_at
            ) VALUES (?, ?, ?, 'GOOGLE', ?, ?, 1, ?, ?, ?, ?, ?)
            ON CONFLICT(provider, user_id) DO UPDATE SET
                provider_user_id = excluded.provider_user_id,
                provider_email = excluded.provider_email,
                provider_email_verified = 1,
                provider_name = excluded.provider_name,
                provider_avatar = excluded.provider_avatar,
                linked_at = excluded.linked_at,
                updated_at = excluded.updated_at`,
            [
                liveActor.userKey,
                liveActor.roleType,
                Number(liveActor.entityId),
                claims.sub,
                claims.email,
                claims.name,
                claims.avatar,
                now,
                now,
                now
            ]
        );

        if (liveActor.roleType === 'customer') {
            await dbRun(
                `UPDATE customers SET google_id = ?, avatar_url = COALESCE(?, avatar_url), email = CASE WHEN email IS NULL OR TRIM(email) = '' THEN ? ELSE email END WHERE id = ?`,
                [claims.sub, claims.avatar, claims.email, Number(liveActor.entityId)]
            ).catch(() => {});
        }

        await this.logOAuthEvent({
            userId: liveActor.userKey,
            username: liveActor.displayName,
            role: liveActor.roleType,
            action: 'link',
            status: 'success',
            req
        });

        return res.redirect(`${retUrl}${sep}oauth_linked=1`);
    }

    /**
     * Resolve authoritative DB account, enforce Role Access Policy + Account Status + 2FA, rotate session, and issue portal cookies.
     */
    async _completeLinkedUserLogin(req, res, linkRow, claims, cfg, fallbackUrl) {
        const sep = fallbackUrl.includes('?') ? '&' : '?';
        const roleCategory = linkRow.role_type;
        const entityId = Number(linkRow.entity_id);
        const now = nowJakartaSql();
        const ip_address = getClientIp(req);
        const user_agent = req.headers?.['user-agent'] || 'unknown';
        const secureCookie = Boolean(req.secure || req.headers?.['x-forwarded-proto'] === 'https');

        // 1. Check Role Access Policy in Admin OAuth Management
        const policyKeyMap = {
            customer: 'customer_login',
            admin: 'admin_login',
            super_admin: 'admin_login',
            technician: 'technician_login',
            collector: 'collector_login',
            cashier: 'cashier_login',
            agent: 'agent_login',
            noc: 'noc_login'
        };
        const pKey = policyKeyMap[roleCategory];
        if (pKey && cfg.roleAccess[pKey] === false) {
            await this.logOAuthEvent({
                userId: linkRow.user_id,
                username: claims.email,
                role: roleCategory,
                action: 'login',
                status: 'failed',
                failureReason: `Google login disabled for role ${roleCategory} by policy`,
                req
            });
            return res.redirect(`${fallbackUrl}${sep}oauth_error=role_login_disabled`);
        }

        // 2. Authoritative Database Lookup & Active Status Validation per Role
        if (roleCategory === 'customer') {
            const customer = await dbGet('SELECT * FROM customers WHERE id = ?', [entityId]);
            if (!customer) {
                return res.redirect(`${fallbackUrl}${sep}oauth_error=account_not_found`);
            }
            const badStatuses = new Set(['suspended', 'inactive', 'blocked', 'terminated', 'rejected', 'pending_verification']);
            if (badStatuses.has(String(customer.status || '').toLowerCase())) {
                await this.logOAuthEvent({
                    userId: linkRow.user_id,
                    username: customer.name || customer.phone,
                    role: 'customer',
                    action: 'login',
                    status: 'failed',
                    failureReason: `Customer status is ${customer.status}`,
                    req
                });
                return res.redirect(`/customer/login?oauth_error=account_inactive`);
            }

            const normPhone = normalizePhone(customer.phone);
            await regenerateSession(req);
            req.session.phone = normPhone;
            req.session.customer_phone = normPhone;
            req.session.customer_username = customer.username || `cust_${customer.id}`;

            const token = signPortalJwt({ phone: normPhone }, 'customer', { expiresIn: '14d' });
            res.cookie('customer_token', token, {
                maxAge: 14 * 24 * 60 * 60 * 1000,
                httpOnly: true,
                secure: secureCookie,
                sameSite: 'lax',
                path: '/'
            });

            await dbRun(
                `UPDATE user_oauth_accounts SET last_login_at = ?, provider_avatar = COALESCE(?, provider_avatar), updated_at = ? WHERE id = ?`,
                [now, claims.avatar, now, linkRow.id]
            );
            await new Promise((r) => req.session.save(() => r()));

            authHistoryService.logLogin({
                user_id: customer.id,
                user_type: 'customer',
                username: customer.name || normPhone,
                ip_address,
                user_agent,
                status: 'success',
                message: 'Login via Google OpenID Connect'
            }).catch(() => {});
            await this.logOAuthEvent({ userId: linkRow.user_id, username: customer.name, role: 'customer', action: 'login', status: 'success', req });
            return res.redirect('/customer/dashboard');
        }

        if (roleCategory === 'admin' || roleCategory === 'super_admin') {
            const admin = await dbGet('SELECT * FROM admins WHERE id = ?', [entityId]);
            if (!admin || String(admin.status || 'active').toLowerCase() === 'inactive' || admin.is_active === 0) {
                await this.logOAuthEvent({ userId: linkRow.user_id, username: claims.email, role: roleCategory, action: 'login', status: 'failed', failureReason: 'Admin inactive or missing', req });
                return res.redirect(`/admin/login?oauth_error=account_inactive`);
            }

            const effectiveAdminRole = ['super_admin', 'superadmin', 'owner'].includes(String(admin.role || '').toLowerCase()) || admin.id === 1
                ? 'super_admin'
                : 'admin';

            // Preserve internal 2FA policy if enabled on this Admin account!
            const is2FAMasterEnabled = getBooleanSetting('security_2fa_master_enabled', true);
            if (is2FAMasterEnabled && admin.is_two_factor_enabled) {
                await regenerateSession(req);
                req.session.tempAuthRole = 'admin';
                req.session.tempAdminId = admin.id;
                req.session.tempNocId = null;
                req.session.tempAdminUser = admin.username;
                req.session.twoFaAttempts = 0;
                await new Promise((r) => req.session.save(() => r()));
                return res.redirect('/admin/verify-2fa');
            }

            await regenerateSession(req);
            req.session.isAdmin = true;
            req.session.isNoc = false;
            req.session.isApiToken = false;
            req.session.adminUser = admin.username;
            req.session.adminId = admin.id;
            req.session.adminRole = effectiveAdminRole;
            req.session.userRole = effectiveAdminRole;

            const token = signPortalJwt(
                { adminId: admin.id, adminUser: admin.username, adminRole: effectiveAdminRole },
                'admin',
                { expiresIn: '14d' }
            );
            res.clearCookie('noc_token');
            res.cookie('admin_token', token, {
                maxAge: 14 * 24 * 60 * 60 * 1000,
                httpOnly: true,
                secure: secureCookie,
                sameSite: 'lax',
                path: '/'
            });

            await dbRun(`UPDATE user_oauth_accounts SET role_type = ?, last_login_at = ?, updated_at = ? WHERE id = ?`, [effectiveAdminRole, now, now, linkRow.id]);
            await new Promise((r) => req.session.save(() => r()));

            authHistoryService.logLogin({ user_id: admin.id, user_type: 'admin', username: admin.username, ip_address, user_agent, status: 'success', message: 'Login via Google OIDC' }).catch(() => {});
            await this.logOAuthEvent({ userId: linkRow.user_id, username: admin.username, role: effectiveAdminRole, action: 'login', status: 'success', req });
            return res.redirect('/admin/dashboard');
        }

        if (roleCategory === 'collector') {
            const collector = await dbGet('SELECT * FROM collectors WHERE id = ?', [entityId]);
            if (!collector || String(collector.status || '').toLowerCase() !== 'active') {
                await this.logOAuthEvent({ userId: linkRow.user_id, username: claims.email, role: 'collector', action: 'login', status: 'failed', failureReason: 'Collector inactive or missing', req });
                return res.redirect(`/collector/login?oauth_error=account_inactive`);
            }

            const token = signPortalJwt(
                { id: collector.id, name: collector.name, phone: collector.phone, role: 'collector' },
                'collector',
                { expiresIn: '24h' }
            );
            await regenerateSession(req);
            req.session.collectorToken = token;
            req.session.isCollector = true;
            req.session.collectorId = collector.id;
            req.session.collectorName = collector.name;
            req.session.collectorPhone = collector.phone;

            res.cookie('collector_token', token, {
                maxAge: 14 * 24 * 60 * 60 * 1000,
                httpOnly: true,
                secure: secureCookie,
                sameSite: 'lax',
                path: '/'
            });

            await dbRun(`UPDATE user_oauth_accounts SET last_login_at = ?, updated_at = ? WHERE id = ?`, [now, now, linkRow.id]);
            await new Promise((r) => req.session.save(() => r()));

            authHistoryService.logLogin({ user_id: collector.id, user_type: 'collector', username: collector.name, ip_address, user_agent, status: 'success', message: 'Login via Google OIDC' }).catch(() => {});
            await this.logOAuthEvent({ userId: linkRow.user_id, username: collector.name, role: 'collector', action: 'login', status: 'success', req });
            return res.redirect('/collector/dashboard');
        }

        if (roleCategory === 'technician') {
            const tech = await dbGet('SELECT * FROM technicians WHERE id = ?', [entityId]);
            if (!tech || Number(tech.is_active) !== 1) {
                await this.logOAuthEvent({ userId: linkRow.user_id, username: claims.email, role: 'technician', action: 'login', status: 'failed', failureReason: 'Technician inactive or missing', req });
                return res.redirect(`/technician/login?oauth_error=account_inactive`);
            }

            const sessionId = crypto.randomBytes(32).toString('hex');
            await dbRun(
                `INSERT INTO technician_sessions (session_id, technician_id, expires_at, ip_address, user_agent)
                 VALUES (?, ?, datetime('now', '+7 hours', '+24 hours'), ?, ?)`,
                [sessionId, tech.id, ip_address, user_agent]
            );
            await dbRun(`UPDATE technicians SET last_login = datetime('now', '+7 hours') WHERE id = ?`, [tech.id]);

            await regenerateSession(req);
            req.session.technicianSessionId = sessionId;
            res.cookie('technician_token', sessionId, {
                maxAge: 14 * 24 * 60 * 60 * 1000,
                httpOnly: true,
                secure: secureCookie,
                sameSite: 'lax',
                path: '/'
            });

            await dbRun(`UPDATE user_oauth_accounts SET last_login_at = ?, updated_at = ? WHERE id = ?`, [now, now, linkRow.id]);
            await new Promise((r) => req.session.save(() => r()));

            authHistoryService.logLogin({ user_id: tech.id, user_type: 'technician', username: tech.name, ip_address, user_agent, status: 'success', message: 'Login via Google OIDC' }).catch(() => {});
            await this.logOAuthEvent({ userId: linkRow.user_id, username: tech.name, role: 'technician', action: 'login', status: 'success', req });
            return res.redirect('/technician/dashboard');
        }

        if (roleCategory === 'cashier') {
            const cashier = await dbGet('SELECT * FROM cashiers WHERE id = ?', [entityId]);
            if (!cashier || (cashier.status && String(cashier.status).toLowerCase() !== 'active')) {
                await this.logOAuthEvent({ userId: linkRow.user_id, username: claims.email, role: 'cashier', action: 'login', status: 'failed', failureReason: 'Cashier inactive or missing', req });
                return res.redirect(`/cashier/login?oauth_error=account_inactive`);
            }
            const payload = { id: cashier.id, username: cashier.username, name: cashier.name, role: 'cashier' };
            const token = signPortalJwt(payload, 'cashier', { expiresIn: '14d' });
            await regenerateSession(req);
            req.session.cashierToken = token;
            res.cookie('cashier_token', token, { maxAge: 14 * 24 * 60 * 60 * 1000, httpOnly: true, secure: secureCookie, sameSite: 'lax', path: '/' });
            await dbRun(`UPDATE user_oauth_accounts SET last_login_at = ?, updated_at = ? WHERE id = ?`, [now, now, linkRow.id]);
            await new Promise((r) => req.session.save(() => r()));
            await this.logOAuthEvent({ userId: linkRow.user_id, username: cashier.username, role: 'cashier', action: 'login', status: 'success', req });
            return res.redirect('/cashier/dashboard');
        }

        if (roleCategory === 'agent') {
            const agent = await dbGet('SELECT * FROM agents WHERE id = ?', [entityId]);
            if (!agent || String(agent.status || 'active').toLowerCase() !== 'active') {
                await this.logOAuthEvent({ userId: linkRow.user_id, username: claims.email, role: 'agent', action: 'login', status: 'failed', failureReason: 'Agent inactive or missing', req });
                return res.redirect(`/agent/login?oauth_error=account_inactive`);
            }
            await regenerateSession(req);
            req.session.agentId = agent.id;
            req.session.agentName = agent.name;
            req.session.agentUsername = agent.username;
            await dbRun(`UPDATE user_oauth_accounts SET last_login_at = ?, updated_at = ? WHERE id = ?`, [now, now, linkRow.id]);
            await new Promise((r) => req.session.save(() => r()));
            await this.logOAuthEvent({ userId: linkRow.user_id, username: agent.username, role: 'agent', action: 'login', status: 'success', req });
            return res.redirect('/agent/dashboard');
        }

        if (roleCategory === 'noc') {
            const noc = await dbGet('SELECT * FROM noc_accounts WHERE id = ?', [entityId]);
            if (!noc || String(noc.status || 'active').toLowerCase() !== 'active') {
                await this.logOAuthEvent({ userId: linkRow.user_id, username: claims.email, role: 'noc', action: 'login', status: 'failed', failureReason: 'NOC inactive or missing', req });
                return res.redirect(`/admin/login?oauth_error=account_inactive`);
            }
            await regenerateSession(req);
            req.session.isAdmin = false;
            req.session.isNoc = true;
            req.session.userRole = 'noc';
            req.session.nocId = noc.id;
            req.session.nocUser = noc.username;
            const token = signPortalJwt({ nocId: noc.id, nocUser: noc.username, role: 'noc' }, 'noc', { expiresIn: '14d' });
            res.clearCookie('admin_token');
            res.cookie('noc_token', token, { maxAge: 14 * 24 * 60 * 60 * 1000, httpOnly: true, secure: secureCookie, sameSite: 'lax', path: '/' });
            await dbRun(`UPDATE user_oauth_accounts SET last_login_at = ?, updated_at = ? WHERE id = ?`, [now, now, linkRow.id]);
            await new Promise((r) => req.session.save(() => r()));
            await this.logOAuthEvent({ userId: linkRow.user_id, username: noc.username, role: 'noc', action: 'login', status: 'success', req });
            return res.redirect('/noc/dashboard');
        }

        return res.redirect(`${fallbackUrl}${sep}oauth_error=unsupported_role`);
    }

    /**
     * Link newly registered Customer into `user_oauth_accounts` right after WhatsApp OTP verification completes.
     */
    async linkNewCustomerAfterRegistration(customerId, googleProfile, req = null) {
        if (!customerId || !googleProfile) return false;
        const sub = String(googleProfile.sub || googleProfile.google_id || '').trim();
        if (!sub) return false;

        await this.ensureReady();
        const existing = await dbGet(`SELECT user_id FROM user_oauth_accounts WHERE provider = 'GOOGLE' AND provider_user_id = ?`, [sub]);
        if (existing && existing.user_id !== `customer:${customerId}`) {
            return false;
        }

        const now = nowJakartaSql();
        await dbRun(
            `INSERT OR IGNORE INTO user_oauth_accounts (
                user_id, role_type, entity_id, provider, provider_user_id,
                provider_email, provider_email_verified, provider_name, provider_avatar,
                linked_at, created_at, updated_at
            ) VALUES (?, 'customer', ?, 'GOOGLE', ?, ?, 1, ?, ?, ?, ?, ?)`,
            [
                `customer:${customerId}`,
                Number(customerId),
                sub,
                googleProfile.email || null,
                googleProfile.name || null,
                googleProfile.avatar_url || null,
                now,
                now,
                now
            ]
        );

        await this.logOAuthEvent({
            userId: `customer:${customerId}`,
            username: googleProfile.name || googleProfile.email,
            role: 'customer',
            action: 'link',
            status: 'success',
            failureReason: 'Linked upon new Customer registration completion',
            req
        });
        return true;
    }

    /**
     * Safe Account Unlinking (`Disconnect Google` — Section 9):
     * Enforces lockout guard so user always retains a valid password or verified phone login method!
     */
    async unlinkAccountForActor(actor, req = null) {
        await this.ensureReady();
        if (!actor || !actor.userKey) {
            const err = new Error('Sesi autentikasi tidak ditemukan.');
            err.statusCode = 401;
            throw err;
        }

        if (!actor.hasFallbackAuth) {
            const err = new Error('Tidak dapat memutuskan Google Account karena akun Anda belum memiliki metode login cadangan (password / nomor WhatsApp aktif).');
            err.statusCode = 400;
            throw err;
        }

        const linked = await this.getLinkedAccountForUserKey(actor.userKey);
        if (!linked) {
            const err = new Error('Akun Google belum terhubung pada akun ini.');
            err.statusCode = 404;
            throw err;
        }

        await dbRun(`DELETE FROM user_oauth_accounts WHERE provider = 'GOOGLE' AND user_id = ?`, [actor.userKey]);
        if (actor.roleType === 'customer') {
            await dbRun(`UPDATE customers SET google_id = NULL WHERE id = ?`, [Number(actor.entityId)]).catch(() => {});
        }

        await this.logOAuthEvent({
            userId: actor.userKey,
            username: actor.displayName,
            role: actor.roleType,
            action: 'unlink',
            status: 'success',
            req
        });

        return { success: true };
    }

    // =========================================================================
    // ADMIN DASHBOARD QUERIES (Connected Accounts & OAuth Login Logs — Section 10)
    // =========================================================================

    async queryConnectedAccounts({ page = 1, limit = 20, role = '', search = '' } = {}) {
        await this.ensureReady();
        const p = Math.max(1, parseInt(page, 10) || 1);
        const l = Math.min(100, Math.max(5, parseInt(limit, 10) || 20));
        const offset = (p - 1) * l;

        const clauses = ['1=1'];
        const params = [];
        if (role) {
            clauses.push('role_type = ?');
            params.push(String(role));
        }
        if (search) {
            clauses.push('(LOWER(provider_email) LIKE ? OR LOWER(provider_name) LIKE ? OR LOWER(user_id) LIKE ?)');
            const q = `%${String(search).trim().toLowerCase()}%`;
            params.push(q, q, q);
        }

        const whereSql = clauses.join(' AND ');
        const [cntRow, rows] = await Promise.all([
            dbGet(`SELECT COUNT(*) as total FROM user_oauth_accounts WHERE ${whereSql}`, params),
            dbAll(
                `SELECT id, user_id, role_type, entity_id, provider, provider_email,
                        provider_email_verified, provider_name, provider_avatar,
                        linked_at, last_login_at, created_at
                 FROM user_oauth_accounts
                 WHERE ${whereSql}
                 ORDER BY id DESC LIMIT ? OFFSET ?`,
                [...params, l, offset]
            )
        ]);

        return {
            page: p,
            limit: l,
            total: Number(cntRow?.total || 0),
            totalPages: Math.max(1, Math.ceil(Number(cntRow?.total || 0) / l)),
            items: rows
        };
    }

    async queryLoginLogs({ page = 1, limit = 25, role = '', status = '', search = '' } = {}) {
        await this.ensureReady();
        const p = Math.max(1, parseInt(page, 10) || 1);
        const l = Math.min(100, Math.max(5, parseInt(limit, 10) || 25));
        const offset = (p - 1) * l;

        const clauses = ['1=1'];
        const params = [];
        if (role) {
            clauses.push('role = ?');
            params.push(String(role));
        }
        if (status) {
            clauses.push('login_status = ?');
            params.push(String(status));
        }
        if (search) {
            clauses.push('(LOWER(username) LIKE ? OR LOWER(user_id) LIKE ? OR LOWER(failure_reason) LIKE ?)');
            const q = `%${String(search).trim().toLowerCase()}%`;
            params.push(q, q, q);
        }

        const whereSql = clauses.join(' AND ');
        const [cntRow, rows] = await Promise.all([
            dbGet(`SELECT COUNT(*) as total FROM oauth_login_logs WHERE ${whereSql}`, params),
            dbAll(
                `SELECT id, user_id, username, provider, role, action, login_status,
                        failure_reason, ip_address, created_at
                 FROM oauth_login_logs
                 WHERE ${whereSql}
                 ORDER BY id DESC LIMIT ? OFFSET ?`,
                [...params, l, offset]
            )
        ]);

        return {
            page: p,
            limit: l,
            total: Number(cntRow?.total || 0),
            totalPages: Math.max(1, Math.ceil(Number(cntRow?.total || 0) / l)),
            items: rows
        };
    }

    async adminForceUnlinkById(linkId, adminActor = {}, req = null) {
        await this.ensureReady();
        const row = await dbGet('SELECT * FROM user_oauth_accounts WHERE id = ?', [Number(linkId)]);
        if (!row) {
            const err = new Error('Data hubungan akun tidak ditemukan.');
            err.statusCode = 404;
            throw err;
        }
        await dbRun('DELETE FROM user_oauth_accounts WHERE id = ?', [row.id]);
        if (row.role_type === 'customer') {
            await dbRun('UPDATE customers SET google_id = NULL WHERE id = ?', [Number(row.entity_id)]).catch(() => {});
        }
        await this.logOAuthEvent({
            userId: row.user_id,
            username: row.provider_email,
            role: row.role_type,
            action: 'unlink',
            status: 'success',
            failureReason: `Unlinked by Super Admin (${adminActor.name || 'Admin'})`,
            req
        });
        return { success: true };
    }
}

module.exports = new GoogleOAuthService();
