const passport = require('passport');
const GoogleStrategy = require('passport-google-oauth20').Strategy;
const billingManager = require('./billing');

const callbackPath = "/customer/auth/google/callback";
const callbackURL = process.env.APP_URL 
  ? (process.env.APP_URL.endsWith('/') ? process.env.APP_URL.slice(0, -1) : process.env.APP_URL) + callbackPath
  : callbackPath;

passport.use(new GoogleStrategy({
    clientID: process.env.GOOGLE_CLIENT_ID || 'placeholder',
    clientSecret: process.env.GOOGLE_CLIENT_SECRET || 'placeholder',
    callbackURL: callbackURL
  },
  async (accessToken, refreshToken, profile, done) => {
    try {
      const googleId = profile.id;
      const email = profile.emails && profile.emails[0] ? profile.emails[0].value : null;
      const name = profile.displayName;
      const avatarUrl = profile.photos && profile.photos[0] ? profile.photos[0].value : null;

      // 1. Search by google_id
      const queryGoogle = "SELECT * FROM customers WHERE google_id = ?";
      billingManager.db.get(queryGoogle, [googleId], async (err, customer) => {
        if (err) return done(err);
        
        if (customer) {
          // Found by Google ID, update avatar if changed
          if (customer.avatar_url !== avatarUrl) {
            billingManager.db.run("UPDATE customers SET avatar_url = ? WHERE id = ?", [avatarUrl, customer.id]);
          }
          return done(null, customer);
        }

        // 2. Not found by Google ID, try searching by email ONLY when Google marked email verified
        const emailEntry = profile.emails && profile.emails[0];
        const isEmailVerified = Boolean(
          email && (
            emailEntry?.verified === true ||
            emailEntry?.verified === 'true' ||
            profile._json?.email_verified === true ||
            profile._json?.email_verified === 'true'
          )
        );

        if (email && isEmailVerified) {
          const queryEmail = "SELECT * FROM customers WHERE email = ?";
          billingManager.db.get(queryEmail, [email], async (err, customerByEmail) => {
            if (err) return done(err);

            if (customerByEmail) {
              if (customerByEmail.status === 'suspended' || customerByEmail.status === 'inactive') {
                return done(null, false);
              }
              // Found by verified email, link Google account
              billingManager.db.run(
                "UPDATE customers SET google_id = ?, avatar_url = ? WHERE id = ?",
                [googleId, avatarUrl, customerByEmail.id],
                (err) => {
                  if (err) return done(err);
                  customerByEmail.google_id = googleId;
                  customerByEmail.avatar_url = avatarUrl;
                  return done(null, customerByEmail);
                }
              );
            } else {
              // 3. NEW USER - Defer creation to registration flow
              return done(null, {
                is_new_user: true,
                google_id: googleId,
                email: email,
                name: name,
                avatar_url: avatarUrl
              });
            }
          });
        } else {
          // Unverified email or no email in profile - do NOT auto-link existing customer accounts
          return done(null, {
            is_new_user: true,
            google_id: googleId,
            email: isEmailVerified ? email : null,
            name: name,
            avatar_url: avatarUrl
          });
        }
      });
    } catch (error) {
      return done(error);
    }
  }
));

passport.serializeUser((user, done) => {
  if (user.is_new_user) {
    // For new users, serialize the google_id with a prefix
    done(null, `new_user:${user.google_id}`);
  } else {
    done(null, user.id);
  }
});

passport.deserializeUser((id, done) => {
  if (typeof id === 'string' && id.startsWith('new_user:')) {
    const googleId = id.split(':')[1];
    done(null, { is_new_user: true, google_id: googleId });
  } else {
    billingManager.db.get("SELECT * FROM customers WHERE id = ?", [id], (err, user) => {
      done(err, user);
    });
  }
});

module.exports = passport;
