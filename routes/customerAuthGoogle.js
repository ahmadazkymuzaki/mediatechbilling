/**
 * Legacy Customer Google OAuth Compatibility Router (`/customer/auth/google`)
 * Delegates directly to centralized `googleOAuthService` (OpenID Connect + CSRF state + OIDC nonce).
 */
const express = require('express');
const router = express.Router();
const googleOAuthService = require('../services/googleOAuthService');

router.get('/google', async (req, res) => {
    const intent = req.query.intent === 'signup' ? 'signup' : 'login';
    const fallback = intent === 'signup' ? '/register' : '/customer/login';
    try {
        const authUrl = await googleOAuthService.beginAuthorizationFlow(req, {
            intent,
            portalHint: 'customer'
        });
        return res.redirect(authUrl);
    } catch (err) {
        const code = err.code === 'GOOGLE_NOT_CONFIGURED' ? 'google_not_configured' : 'oauth_init_failed';
        return res.redirect(`${fallback}?oauth_error=${code}`);
    }
});

router.get('/google/callback', async (req, res) => {
    return googleOAuthService.handleCallback(req, res);
});

module.exports = router;
