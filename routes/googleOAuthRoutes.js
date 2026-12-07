/**
 * MediaTech Billing — Centralized Google OpenID Connect Routes
 * Mounted at: /auth/google
 *
 * Endpoints:
 *  - GET  /auth/google           -> Initiate Sign-In or Customer Sign-Up (?portal=customer|admin|collector|technician|cashier|agent|noc&intent=login|signup)
 *  - GET  /auth/google/link      -> Initiate Authenticated Account Linking (?portal=...&returnTo=...)
 *  - GET  /auth/google/callback  -> Unified OpenID Connect Callback (CSRF state + OIDC nonce + ID Token signature verified)
 *  - GET  /auth/google/status    -> JSON status of Connected Google Account for current logged-in user
 *  - POST /auth/google/unlink    -> Safe Disconnect Google Account (with lockout guard)
 *  - POST /auth/google/clear-signup -> Clear pending Google Sign-Up profile in session
 */
const express = require('express');
const router = express.Router();
const googleOAuthService = require('../services/googleOAuthService');
const { actionLimiter } = require('../middleware/authGuard');

const oauthRateLimiter = actionLimiter({
    actionType: 'OAUTH',
    portal: 'oauth',
    targetField: 'portal',
    maxPerTarget: 0,
    maxPerIp: 80,
    windowMinutes: 10
});

const LOGIN_FALLBACKS = {
    customer: '/customer/login',
    admin: '/admin/login',
    super_admin: '/admin/login',
    technician: '/technician/login',
    collector: '/collector/login',
    cashier: '/cashier/login',
    agent: '/agent/login',
    noc: '/admin/login'
};

// 1. Start Google Sign-In or Customer Sign-Up
router.get('/', oauthRateLimiter, async (req, res) => {
    const portalHint = String(req.query.portal || 'customer').toLowerCase();
    const intent = req.query.intent === 'signup' ? 'signup' : 'login';
    const fallback = intent === 'signup' ? '/register' : (LOGIN_FALLBACKS[portalHint] || '/customer/login');
    const sep = fallback.includes('?') ? '&' : '?';

    try {
        const authUrl = await googleOAuthService.beginAuthorizationFlow(req, { intent, portalHint });
        return res.redirect(authUrl);
    } catch (err) {
        const code = err.code === 'GOOGLE_NOT_CONFIGURED' ? 'google_not_configured' : 'oauth_init_failed';
        return res.redirect(`${fallback}${sep}oauth_error=${code}`);
    }
});

// 2. Start Explicit Authenticated Account Linking (`Connect Google`)
router.get('/link', oauthRateLimiter, async (req, res) => {
    const portalHint = req.query.portal ? String(req.query.portal).toLowerCase() : null;
    const returnTo = req.query.returnTo ? String(req.query.returnTo) : null;
    try {
        const authUrl = await googleOAuthService.beginAuthorizationFlow(req, {
            intent: 'link',
            portalHint: portalHint || 'customer',
            returnTo
        });
        return res.redirect(authUrl);
    } catch (err) {
        const isUnauth = err.code === 'UNAUTHENTICATED_FOR_LINK';
        const fallback = (!isUnauth && returnTo && returnTo.startsWith('/') && !returnTo.startsWith('//'))
            ? returnTo
            : (LOGIN_FALLBACKS[portalHint] || '/customer/login');
        const sep = fallback.includes('?') ? '&' : '?';
        const code = err.code === 'GOOGLE_NOT_CONFIGURED'
            ? 'google_not_configured'
            : (isUnauth ? 'auth_required' : 'oauth_init_failed');
        return res.redirect(`${fallback}${sep}oauth_error=${code}`);
    }
});

// 3. Unified OpenID Connect Callback
router.get('/callback', oauthRateLimiter, async (req, res) => {
    return googleOAuthService.handleCallback(req, res);
});

// 4. Connected Google Account Status for Authenticated User (used by Profile / Security widget)
router.get('/status', async (req, res) => {
    try {
        const preferredPortal = req.query.portal ? String(req.query.portal).toLowerCase() : null;
        const actor = await googleOAuthService.resolveAuthenticatedActor(req, preferredPortal);
        if (!actor) {
            return res.status(401).json({ success: false, message: 'Sesi pengguna tidak terautentikasi.' });
        }
        const cfg = googleOAuthService.getPublicConfiguration(req);
        const linked = await googleOAuthService.getLinkedAccountForUserKey(actor.userKey);
        return res.json({
            success: true,
            oauthConfigured: cfg.configured,
            actor: {
                userKey: actor.userKey,
                role: actor.roleType,
                displayName: actor.displayName,
                hasFallbackAuth: actor.hasFallbackAuth
            },
            connectedAccount: linked
                ? {
                    provider: 'GOOGLE',
                    email: linked.provider_email,
                    emailVerified: Boolean(linked.provider_email_verified),
                    name: linked.provider_name,
                    avatar: linked.provider_avatar,
                    linkedAt: linked.linked_at,
                    lastLoginAt: linked.last_login_at
                }
                : null
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message });
    }
});

// 5. Disconnect Google Account (`Unlink`)
router.post('/unlink', oauthRateLimiter, async (req, res) => {
    try {
        const preferredPortal = req.body?.portal ? String(req.body.portal).toLowerCase() : null;
        const actor = await googleOAuthService.resolveAuthenticatedActor(req, preferredPortal);
        if (!actor) {
            return res.status(401).json({ success: false, message: 'Silakan login kembali sebelum memutus koneksi akun Google.' });
        }
        await googleOAuthService.unlinkAccountForActor(actor, req);
        return res.json({
            success: true,
            message: 'Koneksi akun Google berhasil diputuskan. Akun MediaTech Billing Anda tetap aman.'
        });
    } catch (error) {
        return res.status(error.statusCode || 400).json({ success: false, message: error.message });
    }
});

// 6. Clear Pending Google Registration Profile in Session
router.post('/clear-signup', (req, res) => {
    if (req.session) {
        delete req.session.googleProfile;
    }
    return res.json({ success: true });
});

module.exports = router;
