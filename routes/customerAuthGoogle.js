const express = require('express');
const router = express.Router();
const passport = require('../config/passport');
const billingManager = require('../config/billing');
const authHistoryService = require('../services/authHistoryService');
const { regenerateSession } = require('../middleware/security');

const isGoogleConfigured = Boolean(
  process.env.GOOGLE_CLIENT_ID &&
  process.env.GOOGLE_CLIENT_SECRET &&
  process.env.GOOGLE_CLIENT_ID !== 'placeholder' &&
  process.env.GOOGLE_CLIENT_SECRET !== 'placeholder'
);

// Route to start Google OAuth
router.get('/google', (req, res, next) => {
  if (!isGoogleConfigured) {
    return res.redirect('/customer/login?error=google_not_configured');
  }
  return passport.authenticate('google', {
    scope: ['profile', 'email'],
    state: true
  })(req, res, next);
});

// Google OAuth callback route
router.get('/google/callback',
  (req, res, next) => {
    if (!isGoogleConfigured) {
      return res.redirect('/customer/login?error=google_not_configured');
    }
    return passport.authenticate('google', { failureRedirect: '/customer/login' })(req, res, next);
  },
  async (req, res) => {
    try {
      const user = req.user;
      const ip_address = req.ip || req.headers['x-forwarded-for'] || req.socket.remoteAddress;
      const user_agent = req.headers['user-agent'];

      // Handle NEW USER: Redirect to registration completion
      if (user.is_new_user) {
        await regenerateSession(req);
        req.session.googleProfile = user;
        console.log(`ℹ️ [GOOGLE_AUTH] New user identified: ${user.name}. Saving session and redirecting to register.`);
        return req.session.save(() => {
          res.redirect('/register?google=1');
        });
      }

      // Handle EXISTING USER
      const customer = user;
      await regenerateSession(req);
      req.session.phone = customer.phone;
      req.session.customer_username = customer.username;
      req.session.customer_phone = customer.phone;

      console.log(`✅ [GOOGLE_AUTH] Existing user login success: ${customer.name} (ID: ${customer.id})`);

      // Log success to auth history
      await authHistoryService.logLogin({
        user_id: customer.id,
        user_type: 'customer',
        username: customer.name,
        ip_address,
        user_agent,
        status: 'success',
        message: 'Login via Google OAuth'
      });

      // Redirect to dashboard
      res.redirect('/customer/dashboard');
    } catch (error) {
      console.error('❌ [GOOGLE_AUTH] Error in callback:', error);
      res.redirect('/customer/login?error=auth_failed');
    }
  }
);

module.exports = router;
