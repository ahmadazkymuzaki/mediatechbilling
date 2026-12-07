/**
 * End-to-End & Security Verification Suite — Google OpenID Connect (OIDC) Authentication
 * MediaTech Billing — Customer Sign-Up, Multi-Role Sign-In, Account Linking & Admin OAuth Management
 *
 * Runs deterministically offline without touching any personal Google account.
 * Cleans up all temporary test records and restores settings.json upon exit.
 */
require('dotenv').config();
process.env.NODE_ENV = 'test';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const ejs = require('ejs');
const express = require('express');
const session = require('express-session');
const request = require('supertest');
const bcrypt = require('bcrypt');
const { OAuth2Client } = require('google-auth-library');

const ROOT_DIR = path.resolve(__dirname, '..');
const SETTINGS_PATH = path.join(ROOT_DIR, 'settings.json');
const billingManager = require('../config/billing');
const { clearSettingsCache, setSetting } = require('../config/settingsManager');
const { runGoogleOAuthMigration } = require('../migrations/google_oauth_schema');
const googleOAuthService = require('../services/googleOAuthService');
const { verifyPortalJwt } = require('../utils/securityConfig');

const dbGet = (sql, params = []) => new Promise((resolve, reject) => {
    billingManager.db.get(sql, params, (err, row) => (err ? reject(err) : resolve(row || null)));
});
const dbAll = (sql, params = []) => new Promise((resolve, reject) => {
    billingManager.db.all(sql, params, (err, rows) => (err ? reject(err) : resolve(rows || [])));
});
const dbRun = (sql, params = []) => new Promise((resolve, reject) => {
    billingManager.db.run(sql, params, function (err) {
        if (err) reject(err);
        else resolve({ lastID: this.lastID, changes: this.changes });
    });
});

function buildTestApp() {
    const i18n = require('../middleware/i18n');
    const { responseFormatter, errorHandler } = require('../middleware/errorHandler');
    const { blockTechnicianAccess } = require('../middleware/technicianAccessControl');
    const { router: adminAuthRouter } = require('../routes/adminAuth');

    const app = express();
    app.disable('x-powered-by');
    app.set('view engine', 'ejs');
    app.set('views', path.join(ROOT_DIR, 'views'));
    app.use(express.json());
    app.use(express.urlencoded({ extended: true }));
    app.use(session({
        secret: 'oauth-e2e-test-session-secret-2026',
        resave: false,
        saveUninitialized: false,
        name: 'oauth_qa_sid'
    }));
    app.use(i18n);
    app.use(responseFormatter);

    // Helper endpoint ONLY in test harness to establish existing internal sessions for linking/RBAC tests
    app.post('/__test_login', (req, res) => {
        Object.keys(req.session).forEach((k) => {
            if (k !== 'cookie') delete req.session[k];
        });
        Object.assign(req.session, req.body.sessionData || {});
        req.session.save(() => res.json({ success: true, ok: true }));
    });

    app.get('/__test_session', (req, res) => {
        res.json({ success: true, session: req.session });
    });

    app.use('/auth/google', require('../routes/googleOAuthRoutes'));
    app.use('/customer/auth', require('../routes/customerAuthGoogle'));
    app.use('/', require('../routes/publicRegistration'));
    app.use('/admin', adminAuthRouter);
    app.use('/admin/oauth-management', blockTechnicianAccess, require('../routes/adminOAuthManagement'));
    app.use(errorHandler);
    return app;
}

function parseStateAndNonceFromAuthUrl(locationHeader) {
    const u = new URL(locationHeader);
    return {
        origin: u.origin,
        pathname: u.pathname,
        clientId: u.searchParams.get('client_id'),
        redirectUri: u.searchParams.get('redirect_uri'),
        scope: u.searchParams.get('scope'),
        state: u.searchParams.get('state'),
        nonce: u.searchParams.get('nonce'),
        responseType: u.searchParams.get('response_type')
    };
}

async function main() {
    console.log('======================================================================');
    console.log('🔐 GOOGLE OAUTH (OIDC) E2E & SECURITY VERIFICATION SUITE');
    console.log('======================================================================');

    const originalSettingsRaw = fs.existsSync(SETTINGS_PATH) ? fs.readFileSync(SETTINGS_PATH, 'utf8') : null;
    const origExchange = googleOAuthService._exchangeAndVerifyIdToken.bind(googleOAuthService);
    const origGetToken = OAuth2Client.prototype.getToken;
    const origVerifyIdToken = OAuth2Client.prototype.verifyIdToken;

    const createdIds = {
        customers: [],
        admins: [],
        collectors: [],
        technicians: []
    };
    const TEST_TAG = `oauth_e2e_${Date.now()}`;

    try {
        // ------------------------------------------------------------------
        // TEST 1: Migration & SQLite UNIQUE Constraints
        // ------------------------------------------------------------------
        await runGoogleOAuthMigration();
        const tblAccounts = await dbGet("SELECT name FROM sqlite_master WHERE type='table' AND name='user_oauth_accounts'");
        const tblLogs = await dbGet("SELECT name FROM sqlite_master WHERE type='table' AND name='oauth_login_logs'");
        assert.ok(tblAccounts, 'user_oauth_accounts table must exist');
        assert.ok(tblLogs, 'oauth_login_logs table must exist');

        const nowStr = new Date().toISOString();
        await dbRun(
            `INSERT INTO user_oauth_accounts (user_id, role_type, entity_id, provider, provider_user_id, provider_email, provider_email_verified, linked_at, created_at, updated_at)
             VALUES (?, 'customer', 999991, 'GOOGLE', ?, 'u1@example.test', 1, ?, ?, ?)`,
            [`customer:999991_${TEST_TAG}`, `sub_unique_${TEST_TAG}`, nowStr, nowStr, nowStr]
        );
        let duplicateRejected = false;
        try {
            await dbRun(
                `INSERT INTO user_oauth_accounts (user_id, role_type, entity_id, provider, provider_user_id, provider_email, provider_email_verified, linked_at, created_at, updated_at)
                 VALUES (?, 'admin', 999992, 'GOOGLE', ?, 'u1@example.test', 1, ?, ?, ?)`,
                [`admin:999992_${TEST_TAG}`, `sub_unique_${TEST_TAG}`, nowStr, nowStr, nowStr]
            );
        } catch (dupErr) {
            duplicateRejected = /UNIQUE constraint failed/i.test(dupErr.message);
        }
        assert.strictEqual(duplicateRejected, true, 'Duplicate (provider, provider_user_id) MUST be rejected by DB constraint');
        await dbRun('DELETE FROM user_oauth_accounts WHERE provider_user_id = ?', [`sub_unique_${TEST_TAG}`]);
        console.log('  [PASS] 1/8 Database schema & UNIQUE(provider, provider_user_id) integrity verified');

        // ------------------------------------------------------------------
        // Configure test OAuth credentials via Admin Service (AES-256-GCM encrypted secret)
        // ------------------------------------------------------------------
        const TEST_CLIENT_ID = '999888777-testclient.apps.googleusercontent.com';
        const TEST_CLIENT_SECRET = 'GOCSPX-SuperSecretTestKey_DoNotLeak_999';
        const TEST_REDIRECT_URI = 'https://mediatechdigital.net/auth/google/callback';

        await googleOAuthService.updateConfiguration({
            enabled: true,
            clientId: TEST_CLIENT_ID,
            clientSecret: TEST_CLIENT_SECRET,
            redirectUri: TEST_REDIRECT_URI,
            roleAccess: {
                customer_signup: true,
                customer_login: true,
                admin_login: true,
                technician_login: true,
                collector_login: true,
                cashier_login: true,
                agent_login: true,
                noc_login: true
            }
        }, { id: 1, name: 'QA SuperAdmin' });

        // Verify Client Secret is encrypted at rest in settings.json and masked in public config
        const diskSettings = JSON.parse(fs.readFileSync(SETTINGS_PATH, 'utf8'));
        assert.ok(String(diskSettings.oauth?.google_client_secret_enc || '').startsWith('v1:'), 'Client secret must be AES-256-GCM encrypted on disk');
        assert.ok(!JSON.stringify(diskSettings).includes(TEST_CLIENT_SECRET), 'Plaintext Client Secret MUST NOT appear in settings.json');
        const pubCfg = googleOAuthService.getPublicConfiguration();
        assert.strictEqual(pubCfg.hasClientSecret, true);
        assert.ok(!JSON.stringify(pubCfg).includes(TEST_CLIENT_SECRET), 'Public config MUST NOT expose plaintext Client Secret');

        // ------------------------------------------------------------------
        // TEST 2: Real OIDC `_exchangeAndVerifyIdToken` Validation Checks (iss, aud, exp, nonce, email_verified)
        // ------------------------------------------------------------------
        let fakeTokenPayload = null;
        OAuth2Client.prototype.getToken = async () => ({ tokens: { id_token: 'mock.jwt.id_token' } });
        OAuth2Client.prototype.verifyIdToken = async () => ({ getPayload: () => fakeTokenPayload });

        // 2a. Reject unverified email
        fakeTokenPayload = {
            iss: 'https://accounts.google.com',
            aud: TEST_CLIENT_ID,
            exp: Math.floor(Date.now() / 1000) + 3600,
            sub: 'sub_unverified_1',
            nonce: 'nonce_abc',
            email: 'unverified@example.test',
            email_verified: false
        };
        await assert.rejects(
            () => origExchange({ code: 'c1', redirectUri: TEST_REDIRECT_URI, expectedNonce: 'nonce_abc', clientId: TEST_CLIENT_ID, clientSecret: TEST_CLIENT_SECRET }),
            /belum terverifikasi/i,
            'Unverified Google email must be rejected'
        );

        // 2b. Reject wrong nonce (replay attack)
        fakeTokenPayload = { ...fakeTokenPayload, email_verified: true, nonce: 'wrong_nonce' };
        await assert.rejects(
            () => origExchange({ code: 'c2', redirectUri: TEST_REDIRECT_URI, expectedNonce: 'nonce_abc', clientId: TEST_CLIENT_ID, clientSecret: TEST_CLIENT_SECRET }),
            /Nonce gagal/i,
            'Mismatched OIDC nonce must be rejected'
        );

        // 2c. Reject expired ID token
        fakeTokenPayload = { ...fakeTokenPayload, nonce: 'nonce_abc', exp: Math.floor(Date.now() / 1000) - 120 };
        await assert.rejects(
            () => origExchange({ code: 'c3', redirectUri: TEST_REDIRECT_URI, expectedNonce: 'nonce_abc', clientId: TEST_CLIENT_ID, clientSecret: TEST_CLIENT_SECRET }),
            /kadaluarsa/i,
            'Expired ID token must be rejected'
        );

        // 2d. Reject wrong issuer
        fakeTokenPayload = { ...fakeTokenPayload, exp: Math.floor(Date.now() / 1000) + 3600, iss: 'https://evil.example.com' };
        await assert.rejects(
            () => origExchange({ code: 'c4', redirectUri: TEST_REDIRECT_URI, expectedNonce: 'nonce_abc', clientId: TEST_CLIENT_ID, clientSecret: TEST_CLIENT_SECRET }),
            /Issuer ID Token tidak valid/i,
            'Invalid issuer must be rejected'
        );

        // 2e. Accept valid cryptographic payload
        fakeTokenPayload = {
            iss: 'https://accounts.google.com',
            aud: TEST_CLIENT_ID,
            exp: Math.floor(Date.now() / 1000) + 3600,
            sub: 'sub_valid_123',
            nonce: 'nonce_abc',
            email: 'Valid.User@Example.Test',
            email_verified: true,
            name: 'Valid User',
            picture: 'https://lh3.googleusercontent.com/a/default-user'
        };
        const verifiedClaims = await origExchange({
            code: 'c5',
            redirectUri: TEST_REDIRECT_URI,
            expectedNonce: 'nonce_abc',
            clientId: TEST_CLIENT_ID,
            clientSecret: TEST_CLIENT_SECRET
        });
        assert.strictEqual(verifiedClaims.sub, 'sub_valid_123');
        assert.strictEqual(verifiedClaims.email, 'valid.user@example.test');
        assert.strictEqual(verifiedClaims.emailVerified, true);
        console.log('  [PASS] 2/8 OIDC ID Token validation (iss, aud, exp, sub, nonce, email_verified) & AES-256-GCM secret encryption verified');

        // Restore prototype & stub `_exchangeAndVerifyIdToken` cleanly per HTTP flow
        OAuth2Client.prototype.getToken = origGetToken;
        OAuth2Client.prototype.verifyIdToken = origVerifyIdToken;

        let mockClaimsQueue = null;
        googleOAuthService._exchangeAndVerifyIdToken = async ({ expectedNonce }) => {
            if (!mockClaimsQueue) throw new Error('Mock token exchange error');
            if (mockClaimsQueue.forceNonceMismatch) {
                throw new Error('Validasi OIDC Nonce gagal (potensi replay attack).');
            }
            assert.ok(expectedNonce && expectedNonce.length >= 32, 'Session nonce must be passed to token verifier');
            return { ...mockClaimsQueue };
        };

        const app = buildTestApp();

        // ------------------------------------------------------------------
        // TEST 3: Authorization URL Scopes, CSRF `state` Tampering & Callback Replay Protection
        // ------------------------------------------------------------------
        const agentCsrf = request.agent(app);
        const startRes = await agentCsrf.get('/auth/google?portal=customer&intent=login');
        assert.strictEqual(startRes.status, 302);
        const parsedAuth = parseStateAndNonceFromAuthUrl(startRes.headers.location);
        assert.strictEqual(parsedAuth.origin, 'https://accounts.google.com');
        assert.strictEqual(parsedAuth.clientId, TEST_CLIENT_ID);
        assert.strictEqual(parsedAuth.redirectUri, TEST_REDIRECT_URI);
        assert.strictEqual(parsedAuth.responseType, 'code');
        assert.ok(parsedAuth.state && parsedAuth.state.length === 64, '64-hex CSPRNG state required');
        assert.ok(parsedAuth.nonce && parsedAuth.nonce.length === 48, '48-hex CSPRNG nonce required');
        const scopesRequested = parsedAuth.scope.split(/\s+/).sort();
        assert.deepStrictEqual(scopesRequested, ['email', 'openid', 'profile'], 'Minimal OIDC scopes ONLY (openid, email, profile)');

        // Tampered state must fail AND consume pending flow (preventing replay)
        const badStateRes = await agentCsrf.get(`/auth/google/callback?code=authcode1&state=tampered_state_000`);
        assert.strictEqual(badStateRes.status, 302);
        assert.ok(badStateRes.headers.location.includes('oauth_error=invalid_state'), 'Tampered state must redirect with invalid_state');

        // Replay with original valid state after consumption must ALSO fail!
        const replayRes = await agentCsrf.get(`/auth/google/callback?code=authcode1&state=${parsedAuth.state}`);
        assert.strictEqual(replayRes.status, 302);
        assert.ok(replayRes.headers.location.includes('oauth_error=invalid_state'), 'Replayed callback must be rejected');
        console.log('  [PASS] 3/8 Authorization URL minimal scopes, CSRF state validation & one-time callback replay protection verified');

        // ------------------------------------------------------------------
        // TEST 4: Unlinked Google Accounts Blocked Across Internal Roles (Never Auto-Create / Never Grant Role)
        // ------------------------------------------------------------------
        for (const portal of ['admin', 'collector', 'technician', 'cashier', 'agent']) {
            const ag = request.agent(app);
            const r1 = await ag.get(`/auth/google?portal=${portal}&intent=login`);
            const { state } = parseStateAndNonceFromAuthUrl(r1.headers.location);
            mockClaimsQueue = {
                sub: `sub_stranger_${portal}_${TEST_TAG}`,
                email: `stranger.${portal}@example.test`,
                emailVerified: true,
                name: 'Stranger External',
                avatar: null
            };
            const r2 = await ag.get(`/auth/google/callback?code=valid_code&state=${state}`);
            assert.strictEqual(r2.status, 302);
            assert.ok(
                r2.headers.location.includes('oauth_error=account_not_linked'),
                `Unlinked Google login on ${portal} MUST be rejected with account_not_linked (got ${r2.headers.location})`
            );
            const sessCheck = await ag.get('/__test_session');
            assert.ok(!sessCheck.body.session.isAdmin && !sessCheck.body.session.isCollector && !sessCheck.body.session.isTechnician, `No session privilege granted on ${portal}`);
        }
        console.log('  [PASS] 4/8 Unlinked Google accounts strictly blocked across Admin, Collector, Technician, Cashier & Agent (zero auto-provisioning)');

        // ------------------------------------------------------------------
        // TEST 5: Anti-Silent-Takeover on Existing Customer Email + Customer Google Sign-Up Flow
        // ------------------------------------------------------------------
        const existingCustRes = await dbRun(
            `INSERT INTO customers (name, username, phone, email, address, status)
             VALUES (?, ?, ?, ?, 'Jl. Lama No. 1', 'active')`,
            ['Pelanggan Lama', `cust_old_${Date.now()}`, `6281991${String(Date.now()).slice(-5)}`, `lama.${TEST_TAG}@example.test`]
        );
        createdIds.customers.push(existingCustRes.lastID);

        // 5a. Attempting Google Sign-Up with an email that already belongs to an existing unlinked Customer MUST NOT auto-link!
        const agEmailConflict = request.agent(app);
        const sConflict = parseStateAndNonceFromAuthUrl((await agEmailConflict.get('/auth/google?portal=customer&intent=signup')).headers.location);
        mockClaimsQueue = {
            sub: `sub_attacker_${TEST_TAG}`,
            email: `lama.${TEST_TAG}@example.test`,
            emailVerified: true,
            name: 'Attacker Same Email',
            avatar: null
        };
        const rConflict = await agEmailConflict.get(`/auth/google/callback?code=c_conflict&state=${sConflict.state}`);
        assert.strictEqual(rConflict.status, 302);
        assert.ok(
            rConflict.headers.location.includes('/customer/login?oauth_error=email_already_registered'),
            'Matching email on unlinked customer MUST NOT auto-link; must require explicit login first'
        );
        const checkNotLinked = await googleOAuthService.getLinkedAccountForUserKey(`customer:${existingCustRes.lastID}`);
        assert.strictEqual(checkNotLinked, null, 'Existing customer must remain unlinked');

        // 5b. Brand-new Customer Google Sign-Up prefill + post-OTP account link
        const agSignup = request.agent(app);
        const sSignup = parseStateAndNonceFromAuthUrl((await agSignup.get('/auth/google?portal=customer&intent=signup')).headers.location);
        const newSub = `sub_newcust_${TEST_TAG}`;
        const newEmail = `newcust.${TEST_TAG}@example.test`;
        mockClaimsQueue = {
            sub: newSub,
            email: newEmail,
            emailVerified: true,
            name: 'Budi Calon Pelanggan',
            avatar: 'https://lh3.googleusercontent.com/a/budi'
        };
        const rSignupCb = await agSignup.get(`/auth/google/callback?code=c_signup&state=${sSignup.state}`);
        assert.strictEqual(rSignupCb.status, 302);
        assert.strictEqual(rSignupCb.headers.location, '/register?google=1');

        const regPage = await agSignup.get('/register?google=1');
        assert.strictEqual(regPage.status, 200);
        assert.ok(regPage.text.includes('Budi Calon Pelanggan'), 'Register page must prefill Google name');
        assert.ok(regPage.text.includes(newEmail), 'Register page must prefill verified Google email');

        // Test REAL HTTP POST /api/register/verify-otp on agSignup (which holds req.session.googleProfile)
        const newCustPhone = `6281992${String(Date.now()).slice(-5)}`;
        const otpExpires = new Date(Date.now() + 5 * 60 * 1000).toISOString();
        const newCustInsert = await dbRun(
            `INSERT INTO customers (name, username, phone, email, address, status, otp_code, otp_expires_at, google_id, avatar_url)
             VALUES (?, ?, ?, ?, 'Jl. Pemasangan Baru No. 8', 'pending_verification', '654321', ?, ?, ?)`,
            ['Budi Sesuai KTP', `cust_new_${Date.now()}`, newCustPhone, newEmail, otpExpires, newSub, 'https://lh3.googleusercontent.com/a/budi']
        );
        createdIds.customers.push(newCustInsert.lastID);

        const otpVerifyRes = await agSignup.post('/api/register/verify-otp').send({
            phone: newCustPhone,
            otp: '654321'
        });
        assert.strictEqual(otpVerifyRes.status, 200);
        assert.strictEqual(otpVerifyRes.body.success, true);
        assert.ok((otpVerifyRes.headers['set-cookie'] || []).join('; ').includes('customer_token='), 'Registration OTP verification MUST issue customer_token cookie');

        const linkedNewCust = await googleOAuthService.getLinkedAccountForUserKey(`customer:${newCustInsert.lastID}`);
        assert.ok(linkedNewCust, 'Newly registered customer must be linked in user_oauth_accounts');
        assert.strictEqual(linkedNewCust.provider_email, newEmail);
        console.log('  [PASS] 5/8 Anti-silent-takeover guard & Customer Google Sign-Up prefill + post-registration linking verified');

        // ------------------------------------------------------------------
        // TEST 6: Explicit Account Linking, Duplicate `sub` Conflict, Multi-Role Sign-In (Customer, Admin, Admin+2FA, Collector, Technician), Suspended Block & Unlink
        // ------------------------------------------------------------------
        const pwdHash = await bcrypt.hash('TestPass#2026!', 10);

        const testAdmin = await dbRun(
            `INSERT INTO admins (username, password, role, is_two_factor_enabled)
             VALUES (?, ?, 'admin', 0)`,
            [`adm_${TEST_TAG}`, pwdHash]
        );
        createdIds.admins.push(testAdmin.lastID);

        const testAdmin2FA = await dbRun(
            `INSERT INTO admins (username, password, role, is_two_factor_enabled, two_factor_secret)
             VALUES (?, ?, 'super_admin', 1, 'JBSWY3DPEHPK3PXP')`,
            [`adm2fa_${TEST_TAG}`, pwdHash]
        );
        createdIds.admins.push(testAdmin2FA.lastID);

        const testCollector = await dbRun(
            `INSERT INTO collectors (name, phone, email, password, status, commission_rate)
             VALUES (?, ?, ?, ?, 'active', 5)`,
            ['Kolektor Uji OAuth', `6281993${String(Date.now()).slice(-5)}`, `col.${TEST_TAG}@example.test`, pwdHash]
        );
        createdIds.collectors.push(testCollector.lastID);

        const testTechPhone = `6281994${String(Date.now()).slice(-5)}`;
        const testTechnician = await dbRun(
            `INSERT INTO technicians (name, phone, role, email, password, is_active)
             VALUES (?, ?, 'technician', ?, ?, 1)`,
            ['Teknisi Uji OAuth', testTechPhone, `tech.${TEST_TAG}@example.test`, pwdHash]
        );
        createdIds.technicians.push(testTechnician.lastID);

        // 6a. Unauthenticated link attempt must be rejected
        const unauthLinkRes = await request(app).get('/auth/google/link?portal=admin&returnTo=/admin/security');
        assert.strictEqual(unauthLinkRes.status, 302);
        assert.ok(unauthLinkRes.headers.location.startsWith('/admin/login'), 'Unauthenticated /auth/google/link must redirect to login');

        // Helper to link an authenticated actor
        async function linkActorSession(sessionData, portal, returnTo, claims) {
            const ag = request.agent(app);
            await ag.post('/__test_login').send({ sessionData });
            const linkStart = await ag.get(`/auth/google/link?portal=${portal}&returnTo=${encodeURIComponent(returnTo)}`);
            assert.strictEqual(linkStart.status, 302);
            const { state } = parseStateAndNonceFromAuthUrl(linkStart.headers.location);
            mockClaimsQueue = claims;
            const cbRes = await ag.get(`/auth/google/callback?code=link_code&state=${state}`);
            return { ag, cbRes };
        }

        // Link Admin 1
        const subAdmin = `sub_adm_${TEST_TAG}`;
        const { ag: agAdmLink, cbRes: cbAdmLink } = await linkActorSession(
            { isAdmin: true, adminId: testAdmin.lastID, adminUser: `adm_${TEST_TAG}`, adminRole: 'admin' },
            'admin',
            '/admin/security',
            { sub: subAdmin, email: `adm.${TEST_TAG}@example.test`, emailVerified: true, name: 'Admin Satu', avatar: null }
        );
        assert.strictEqual(cbAdmLink.headers.location, '/admin/security?oauth_linked=1');

        // Verify /auth/google/status returns connected state without leaking sub/tokens
        const stAdm = await agAdmLink.get('/auth/google/status?portal=admin');
        assert.strictEqual(stAdm.status, 200);
        assert.strictEqual(stAdm.body.connectedAccount.email, `adm.${TEST_TAG}@example.test`);
        assert.ok(!JSON.stringify(stAdm.body).includes(subAdmin), 'Provider sub ID should not be exposed unnecessarily in status payload');

        // Conflict Guard: Try linking the EXACT SAME `subAdmin` to Collector -> MUST FAIL with `google_already_linked`!
        const { cbRes: cbDupSub } = await linkActorSession(
            { isCollector: true, collectorId: testCollector.lastID },
            'collector',
            '/collector/profile',
            { sub: subAdmin, email: `adm.${TEST_TAG}@example.test`, emailVerified: true, name: 'Admin Satu', avatar: null }
        );
        assert.strictEqual(cbDupSub.headers.location, '/collector/profile?oauth_error=google_already_linked');

        // Link Admin 2FA, Collector, Technician, and Existing Customer with their own distinct Google identities
        const subAdmin2FA = `sub_adm2fa_${TEST_TAG}`;
        await linkActorSession(
            { isAdmin: true, adminId: testAdmin2FA.lastID, adminUser: `adm2fa_${TEST_TAG}`, adminRole: 'super_admin' },
            'admin',
            '/admin/setup-2fa',
            { sub: subAdmin2FA, email: `adm2fa.${TEST_TAG}@example.test`, emailVerified: true, name: 'SuperAdmin 2FA', avatar: null }
        );

        const subCollector = `sub_col_${TEST_TAG}`;
        await linkActorSession(
            { isCollector: true, collectorId: testCollector.lastID },
            'collector',
            '/collector/profile',
            { sub: subCollector, email: `col.${TEST_TAG}@example.test`, emailVerified: true, name: 'Kolektor Uji', avatar: null }
        );

        const subTech = `sub_tech_${TEST_TAG}`;
        const { ag: agTechLinked } = await linkActorSession(
            { isTechnician: true, technicianId: testTechnician.lastID, technician: { id: testTechnician.lastID, name: 'Teknisi Uji OAuth', phone: testTechPhone, role: 'technician' } },
            'technician',
            '/technician/settings',
            { sub: subTech, email: `tech.${TEST_TAG}@example.test`, emailVerified: true, name: 'Teknisi Uji', avatar: null }
        );

        // Multi-Role Google Login Verification:
        async function performGoogleLogin(portal, sub, email) {
            const ag = request.agent(app);
            const r1 = await ag.get(`/auth/google?portal=${portal}&intent=login`);
            const { state } = parseStateAndNonceFromAuthUrl(r1.headers.location);
            mockClaimsQueue = { sub, email, emailVerified: true, name: 'Verified User', avatar: null };
            const r2 = await ag.get(`/auth/google/callback?code=login_code&state=${state}`);
            return { ag, res: r2 };
        }

        // 1) Customer Google Login -> /customer/dashboard + customer_token JWT cookie
        const custLogin = await performGoogleLogin('customer', newSub, newEmail);
        assert.strictEqual(custLogin.res.headers.location, '/customer/dashboard');
        const custCookies = (custLogin.res.headers['set-cookie'] || []).join('; ');
        assert.ok(custCookies.includes('customer_token='), 'Customer Google Login MUST issue HttpOnly customer_token cookie');

        // 2) Admin (no 2FA) Google Login -> /admin/dashboard + admin_token JWT cookie + DB-derived role
        const admLogin = await performGoogleLogin('admin', subAdmin, `adm.${TEST_TAG}@example.test`);
        assert.strictEqual(admLogin.res.headers.location, '/admin/dashboard');
        const admCookies = (admLogin.res.headers['set-cookie'] || []).join('; ');
        assert.ok(admCookies.includes('admin_token='), 'Admin Google Login MUST issue HttpOnly admin_token cookie');
        const admSess = (await admLogin.ag.get('/__test_session')).body.session;
        assert.strictEqual(admSess.adminRole, 'admin', 'Role must come strictly from MediaTech Billing DB');

        // 3) Admin WITH 2FA enabled -> MUST NOT bypass 2FA! Must redirect to /admin/verify-2fa when master 2FA is active
        setSetting('security_2fa_master_enabled', true);
        clearSettingsCache();
        const adm2faLogin = await performGoogleLogin('admin', subAdmin2FA, `adm2fa.${TEST_TAG}@example.test`);
        assert.strictEqual(adm2faLogin.res.headers.location, '/admin/verify-2fa', 'Admin with 2FA enabled MUST be routed to /admin/verify-2fa');
        const adm2faSess = (await adm2faLogin.ag.get('/__test_session')).body.session;
        assert.ok(!adm2faSess.isAdmin && adm2faSess.tempAdminId === testAdmin2FA.lastID, 'isAdmin must remain false until 2FA code is verified');

        // 4) Collector Google Login -> /collector/dashboard + collector_token cookie
        const colLogin = await performGoogleLogin('collector', subCollector, `col.${TEST_TAG}@example.test`);
        assert.strictEqual(colLogin.res.headers.location, '/collector/dashboard');
        assert.ok((colLogin.res.headers['set-cookie'] || []).join('; ').includes('collector_token='));

        // 5) Technician Google Login -> /technician/dashboard + technician_token cookie
        const techLogin = await performGoogleLogin('technician', subTech, `tech.${TEST_TAG}@example.test`);
        assert.strictEqual(techLogin.res.headers.location, '/technician/dashboard');
        assert.ok((techLogin.res.headers['set-cookie'] || []).join('; ').includes('technician_token='));

        // 6) Suspended / Inactive Account Blocking
        await dbRun(`UPDATE customers SET status = 'suspended' WHERE id = ?`, [newCustInsert.lastID]);
        const suspendedCustLogin = await performGoogleLogin('customer', newSub, newEmail);
        assert.strictEqual(suspendedCustLogin.res.headers.location, '/customer/login?oauth_error=account_inactive', 'Suspended customer MUST be blocked from Google login');

        await dbRun(`UPDATE collectors SET status = 'inactive' WHERE id = ?`, [testCollector.lastID]);
        const inactiveColLogin = await performGoogleLogin('collector', subCollector, `col.${TEST_TAG}@example.test`);
        assert.strictEqual(inactiveColLogin.res.headers.location, '/collector/login?oauth_error=account_inactive', 'Inactive collector MUST be blocked from Google login');

        // 7) Self-Service Unlink (`Disconnect Google`) + Lockout Guard
        const unlinkRes = await agTechLinked.post('/auth/google/unlink').send({ portal: 'technician' });
        assert.strictEqual(unlinkRes.status, 200);
        assert.strictEqual(unlinkRes.body.success, true);
        const techStillExists = await dbGet('SELECT id, name FROM technicians WHERE id = ?', [testTechnician.lastID]);
        assert.ok(techStillExists, 'Unlinking Google MUST NOT delete the internal Technician account');
        const techAfterUnlink = await performGoogleLogin('technician', subTech, `tech.${TEST_TAG}@example.test`);
        assert.ok(techAfterUnlink.res.headers.location.includes('oauth_error=account_not_linked'), 'Unlinked account must no longer log in via Google');

        // Lockout Guard check: Admin with empty password cannot unlink their sole login method
        await dbRun(`UPDATE admins SET password = '' WHERE id = ?`, [testAdmin.lastID]);
        const lockoutRes = await agAdmLink.post('/auth/google/unlink').send({ portal: 'admin' });
        assert.strictEqual(lockoutRes.status, 400, 'Lockout guard must block unlinking when user has no fallback password');
        await dbRun(`UPDATE admins SET password = ? WHERE id = ?`, [pwdHash, testAdmin.lastID]);

        console.log('  [PASS] 6/8 Account Linking, duplicate sub conflict guard, multi-role Sign-In (Customer/Admin/2FA/Collector/Technician), suspended block & Unlink lockout guard verified');

        // ------------------------------------------------------------------
        // TEST 7: Admin OAuth Management RBAC, Policy Enforcement & Force-Unlink
        // ------------------------------------------------------------------
        // Unauthenticated API -> 401
        const unauthAdminApi = await request(app).get('/admin/oauth-management/api/config').set('Accept', 'application/json');
        assert.strictEqual(unauthAdminApi.status, 401);

        // Secondary admin WITHOUT `oauth_manage` permission -> 403
        const agRegularAdmin = request.agent(app);
        await agRegularAdmin.post('/__test_login').send({
            sessionData: { isAdmin: true, adminId: testAdmin.lastID, adminUser: `adm_${TEST_TAG}`, adminRole: 'admin' }
        });
        const forbiddenRes = await agRegularAdmin.get('/admin/oauth-management/api/config').set('Accept', 'application/json');
        assert.strictEqual(forbiddenRes.status, 403, 'Non-superadmin without oauth_manage permission must receive 403');

        // Super Admin -> 200 Config, Accounts, Logs, Policy Toggle & Force Unlink
        const agSuper = request.agent(app);
        await agSuper.post('/__test_login').send({
            sessionData: { isAdmin: true, adminId: 1, adminUser: 'superadmin', adminRole: 'super_admin' }
        });
        const pageRes = await agSuper.get('/admin/oauth-management');
        assert.strictEqual(pageRes.status, 200);
        assert.ok(pageRes.text.includes('Authentication &amp; OAuth') || pageRes.text.includes('Authentication & OAuth'));
        assert.ok(!pageRes.text.includes(TEST_CLIENT_SECRET), 'Admin HTML MUST NOT leak Client Secret');

        const ovRes = await agSuper.get('/admin/oauth-management/api/config').set('Accept', 'application/json');
        assert.strictEqual(ovRes.status, 200);
        assert.strictEqual(ovRes.body.success, true);
        assert.ok(!JSON.stringify(ovRes.body).includes(TEST_CLIENT_SECRET), 'Config API MUST NOT leak Client Secret');

        // Disable admin_login via Admin API and verify linked Admin login is blocked by Role Policy!
        await agSuper.post('/admin/oauth-management/api/config').send({
            roleAccess: { admin_login: false }
        });
        const blockedByPolicy = await performGoogleLogin('admin', subAdmin, `adm.${TEST_TAG}@example.test`);
        assert.ok(blockedByPolicy.res.headers.location.includes('oauth_error=role_login_disabled'), 'Disabled role policy must block Google login');

        const accListRes = await agSuper.get(`/admin/oauth-management/api/accounts?search=${encodeURIComponent(TEST_TAG)}`);
        assert.strictEqual(accListRes.status, 200);
        assert.ok(accListRes.body.total >= 2, 'Connected accounts query must list linked test accounts');

        const logsListRes = await agSuper.get('/admin/oauth-management/api/logs?limit=20');
        assert.strictEqual(logsListRes.status, 200);
        assert.ok(logsListRes.body.total >= 5, 'OAuth audit logs must record login/link/failure events');

        // Admin force-unlink
        const targetLinkRow = accListRes.body.items[0];
        const forceUnlinkRes = await agSuper.delete(`/admin/oauth-management/api/accounts/${targetLinkRow.id}`);
        assert.strictEqual(forceUnlinkRes.status, 200);
        assert.strictEqual(forceUnlinkRes.body.success, true);

        console.log('  [PASS] 7/8 Admin OAuth Management RBAC (401/403/200), Role Policy enforcement, Audit Logs & Force-Unlink verified');

        // ------------------------------------------------------------------
        // TEST 8: EJS Compilation Check Across All Modified & Created Views
        // ------------------------------------------------------------------
        const viewsToVerify = [
            'views/admin/system/oauth-management.ejs',
            'views/admin/partials/sidebar.ejs',
            'views/admin/dashboard/adminLogin.ejs',
            'views/admin/security/index.ejs',
            'views/admin/settings/2fa.ejs',
            'views/customer/auth/login.ejs',
            'views/customer/auth/register.ejs',
            'views/customer/profile/profile.ejs',
            'views/collector/login.ejs',
            'views/collector/profile.ejs',
            'views/technician/auth/technicianLogin.ejs',
            'views/technician/dashboard/settings.ejs',
            'views/cashier/login.ejs',
            'views/cashier/profile.ejs',
            'views/agent/login.ejs',
            'views/agent/profile.ejs',
            'views/noc/workspace.ejs'
        ];
        for (const relPath of viewsToVerify) {
            const absPath = path.join(ROOT_DIR, relPath);
            const src = fs.readFileSync(absPath, 'utf8');
            ejs.compile(src, { filename: absPath });
        }
        console.log(`  [PASS] 8/8 EJS template compilation succeeded across all ${viewsToVerify.length} OAuth-enabled views`);

        console.log('======================================================================');
        console.log('✅ ALL 8/8 GOOGLE OAUTH E2E & SECURITY SUITES PASSED!');
        console.log('======================================================================');
    } finally {
        // Restore methods, clean temporary DB test data, and restore original settings.json
        googleOAuthService._exchangeAndVerifyIdToken = origExchange;
        OAuth2Client.prototype.getToken = origGetToken;
        OAuth2Client.prototype.verifyIdToken = origVerifyIdToken;

        try {
            await dbRun(`DELETE FROM user_oauth_accounts WHERE provider_user_id LIKE ? OR provider_email LIKE ?`, [`%${TEST_TAG}%`, `%${TEST_TAG}%`]);
            await dbRun(`DELETE FROM oauth_login_logs WHERE username LIKE ? OR user_id LIKE ? OR failure_reason LIKE ?`, [`%${TEST_TAG}%`, `%${TEST_TAG}%`, `%${TEST_TAG}%`]);
            await dbRun(`DELETE FROM oauth_login_logs WHERE failure_reason IN ('Invalid, expired, or replayed OAuth CSRF state', 'Google login disabled for role admin by policy') AND created_at >= datetime('now', '-5 minutes')`);
            for (const id of createdIds.customers) {
                await dbRun('DELETE FROM auth_logs WHERE user_type = ? AND user_id = ?', ['customer', id]).catch(() => {});
                await dbRun('DELETE FROM customers WHERE id = ?', [id]).catch(() => {});
            }
            for (const id of createdIds.admins) {
                await dbRun('DELETE FROM auth_logs WHERE user_type = ? AND user_id = ?', ['admin', id]).catch(() => {});
                await dbRun('DELETE FROM admins WHERE id = ?', [id]).catch(() => {});
            }
            for (const id of createdIds.collectors) {
                await dbRun('DELETE FROM auth_logs WHERE user_type = ? AND user_id = ?', ['collector', id]).catch(() => {});
                await dbRun('DELETE FROM collectors WHERE id = ?', [id]).catch(() => {});
            }
            for (const id of createdIds.technicians) {
                await dbRun('DELETE FROM auth_logs WHERE user_type = ? AND user_id = ?', ['technician', id]).catch(() => {});
                await dbRun('DELETE FROM technicians WHERE id = ?', [id]).catch(() => {});
            }
            await dbRun(`DELETE FROM audit_logs WHERE module = 'OAUTH_CONFIG' AND created_at >= datetime('now', '-5 minutes')`).catch(() => {});
            await dbRun(`DELETE FROM admin_notifications WHERE title LIKE '%Budi Sesuai KTP%'`).catch(() => {});
        } catch (cleanupErr) {
            console.warn('Cleanup warning:', cleanupErr.message);
        }

        if (originalSettingsRaw !== null) {
            fs.writeFileSync(SETTINGS_PATH, originalSettingsRaw, 'utf8');
            clearSettingsCache();
        }
    }
}

main()
    .then(() => process.exit(0))
    .catch((err) => {
        console.error('❌ E2E TEST FAILED:', err);
        process.exit(1);
    });
