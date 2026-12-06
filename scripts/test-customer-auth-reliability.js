/**
 * Customer Portal Authentication Reliability & Regression Test Suite
 * Verifies fixes for intermittent simultaneous customer login failures:
 * 1. Sequential customer logins
 * 2. 25 concurrent different customers from the SAME CGNAT IP (previously failed at #16!)
 * 3. Per-account rate limit isolates abusive account without locking out other customers on same IP
 * 4. Token verify (/customer/verify-token) does not starve /customer/login
 * 5. Invalid format & unregistered customer return clean 400/401 with clear message
 * 6. Login under heavy concurrent SQLite write load (busy_timeout + bounded retry)
 * 7. Logout revokes JWT & clean re-login succeeds
 * 8. Persistence across simulated app restart
 * 9. Admin login works completely independently during customer auth load/failures
 */
require('dotenv').config();
const assert = require('assert');
const path = require('path');
const express = require('express');
const session = require('express-session');
const request = require('supertest');

const { csrfOriginGuard } = require('../middleware/security');
const { requestContextMiddleware } = require('../utils/requestContext');
const { dbAll, dbGet, dbRun } = require('../services/dbService');
const { customerLoginRateLimit, customerTokenVerifyRateLimit } = require('../services/customerAuthService');

function buildApp() {
    const app = express();
    app.set('trust proxy', 1);
    app.set('view engine', 'ejs');
    app.set('views', path.resolve(__dirname, '../views'));
    app.use(express.json());
    app.use(express.urlencoded({ extended: true }));
    app.use(session({
        secret: 'test-cust-auth-secret-123456',
        resave: false,
        saveUninitialized: false
    }));
    app.use(require('../middleware/i18n'));
    app.use(requestContextMiddleware);
    app.use(csrfOriginGuard);

    const customerPortal = require('../routes/customerPortal');
    const { router: adminAuthRouter } = require('../routes/adminAuth');
    app.use('/customer', customerPortal);
    app.use('/admin', adminAuthRouter);
    return app;
}

async function runTests() {
    customerLoginRateLimit._clearStore();
    customerTokenVerifyRateLimit._clearStore();

    const app = buildApp();
    let passed = 0;
    const pass = (msg) => {
        passed++;
        console.log(`  ✅ [${passed}] ${msg}`);
    };

    console.log('\n🚀 Starting Customer Portal Auth Reliability Test Suite...\n');

    // Fetch up to 25 real customers with valid phone numbers from DB
    const customers = await dbAll(
        "SELECT id, username, name, phone FROM customers WHERE phone IS NOT NULL AND length(phone) >= 8 LIMIT 25"
    );
    assert(customers.length >= 5, 'Need at least 5 customers in DB for concurrency tests');

    // TEST 1: Sequential login for multiple customers
    for (let i = 0; i < 3; i++) {
        const c = customers[i];
        const res = await request(app)
            .post('/customer/login')
            .set('Accept', 'application/json')
            .set('X-Requested-With', 'XMLHttpRequest')
            .send({ phone: c.phone })
            .expect(200);
        assert(res.body.success === true && res.body.token, `Sequential login failed for ${c.phone}`);
    }
    pass(`Sequential customer logins succeeded (3/3)`);

    // TEST 2: 25 concurrent different customers from the SAME CGNAT IP
    customerLoginRateLimit._clearStore();
    const cgnatIp = '103.55.10.1';
    const concurrentResults = await Promise.all(
        customers.map((c) =>
            request(app)
                .post('/customer/login')
                .set('X-Forwarded-For', cgnatIp)
                .set('Accept', 'application/json')
                .set('X-Requested-With', 'XMLHttpRequest')
                .send({ phone: c.phone })
        )
    );
    const allOk = concurrentResults.every((r) => r.status === 200 && r.body.success === true);
    assert(allOk, `Expected all ${customers.length} CGNAT customers to succeed, got statuses: ${concurrentResults.map(r => r.status).join(',')}`);
    pass(`${customers.length} concurrent customers from SAME CGNAT IP all logged in (0 false 429s)`);

    // TEST 3: Per-account brute-force limit isolates ONLY the abusive phone, NOT other customers on same IP
    customerLoginRateLimit._clearStore();
    const abusivePhone = customers[0].phone;
    const innocentPhone = customers[1].phone;
    let lastStatus = 200;
    for (let i = 0; i < 14; i++) {
        const r = await request(app)
            .post('/customer/login')
            .set('X-Forwarded-For', cgnatIp)
            .set('Accept', 'application/json')
            .set('X-Requested-With', 'XMLHttpRequest')
            .send({ phone: abusivePhone });
        lastStatus = r.status;
    }
    assert.strictEqual(lastStatus, 429, 'Abusive phone should be rate-limited (429)');

    const innocentRes = await request(app)
        .post('/customer/login')
        .set('X-Forwarded-For', cgnatIp)
        .set('Accept', 'application/json')
        .set('X-Requested-With', 'XMLHttpRequest')
        .send({ phone: innocentPhone })
        .expect(200);
    assert.strictEqual(innocentRes.body.success, true, 'Innocent customer on same IP must NOT be locked out');
    pass('Per-account rate limit blocks abusive phone (429) while innocent customer on same IP succeeds (200)');

    // TEST 4: /customer/verify-token uses separate limiter & restores session
    customerLoginRateLimit._clearStore();
    customerTokenVerifyRateLimit._clearStore();
    const agent = request.agent(app);
    const loginRes = await agent
        .post('/customer/login')
        .set('Accept', 'application/json')
        .set('X-Requested-With', 'XMLHttpRequest')
        .send({ phone: customers[2].phone })
        .expect(200);
    const jwtToken = loginRes.body.token;
    assert(jwtToken, 'JWT token should be issued');

    const verifyRes = await request(app)
        .post('/customer/verify-token')
        .set('Accept', 'application/json')
        .set('X-Requested-With', 'XMLHttpRequest')
        .send({ token: jwtToken })
        .expect(200);
    assert.strictEqual(verifyRes.body.success, true);
    pass('Session restoration via /customer/verify-token works cleanly');

    // TEST 5: Invalid format (400) & unregistered number (401) return clear structured messages
    const badFmt = await request(app)
        .post('/customer/login')
        .set('Accept', 'application/json')
        .set('X-Requested-With', 'XMLHttpRequest')
        .send({ phone: 'abc' })
        .expect(400);
    assert(badFmt.body.message && badFmt.body.code === 'INVALID_PHONE');

    const unreg = await request(app)
        .post('/customer/login')
        .set('Accept', 'application/json')
        .set('X-Requested-With', 'XMLHttpRequest')
        .send({ phone: '089999999999' })
        .expect(401);
    assert(unreg.body.message && unreg.body.code === 'NOT_REGISTERED');
    pass('Invalid format (400) and unregistered phone (401) return structured messages');

    // TEST 6: Customer login under concurrent SQLite write load
    const writePromises = [];
    for (let i = 0; i < 10; i++) {
        writePromises.push(
            dbRun("CREATE TABLE IF NOT EXISTS _auth_stress_tmp (id INTEGER PRIMARY KEY, ts TEXT)")
                .then(() => dbRun("INSERT INTO _auth_stress_tmp (ts) VALUES (?)", [new Date().toISOString()]))
        );
    }
    const loginUnderLoad = Promise.all(
        customers.slice(0, 8).map((c) =>
            request(app)
                .post('/customer/login')
                .set('Accept', 'application/json')
                .set('X-Requested-With', 'XMLHttpRequest')
                .send({ phone: c.phone })
        )
    );
    const [, loadRes] = await Promise.all([Promise.all(writePromises), loginUnderLoad]);
    await dbRun("DROP TABLE IF EXISTS _auth_stress_tmp");
    assert(loadRes.every((r) => r.status === 200 && r.body.success), 'All logins under DB write load must succeed');
    pass('Customer logins remain 100% reliable under concurrent SQLite write load');

    // TEST 7: Logout revokes JWT and re-login succeeds
    await agent.get('/customer/logout').expect(302);
    const revokedCheck = await request(app)
        .post('/customer/verify-token')
        .set('Accept', 'application/json')
        .set('X-Requested-With', 'XMLHttpRequest')
        .send({ token: jwtToken })
        .expect(200);
    assert.strictEqual(revokedCheck.body.success, false, 'Logged-out token must be rejected');

    const relogin = await agent
        .post('/customer/login')
        .set('Accept', 'application/json')
        .set('X-Requested-With', 'XMLHttpRequest')
        .send({ phone: customers[2].phone })
        .expect(200);
    assert.strictEqual(relogin.body.success, true);
    pass('Logout revokes previous JWT and clean re-login succeeds');

    // TEST 8: Simulated app restart — persistent token still restores session on fresh Express app
    const freshApp = buildApp();
    const afterRestart = await request(freshApp)
        .post('/customer/verify-token')
        .set('Accept', 'application/json')
        .set('X-Requested-With', 'XMLHttpRequest')
        .send({ token: relogin.body.token })
        .expect(200);
    assert.strictEqual(afterRestart.body.success, true);
    pass('Session recovery works cleanly across simulated app restart');

    // TEST 9: Admin Login endpoint remains completely independent and unaffected
    const adminPage = await request(app).get('/admin/login').expect(200);
    assert(adminPage.text.length > 100, 'Admin login page renders normally');
    const adminBadLogin = await request(app)
        .post('/admin/login')
        .set('Accept', 'application/json')
        .set('X-Requested-With', 'XMLHttpRequest')
        .send({ username: '__nonexistent_admin__', password: 'wrong' });
    assert(adminBadLogin.status === 401 || adminBadLogin.status === 400, `Admin login responded cleanly (${adminBadLogin.status})`);
    pass('Admin authentication path verified completely independent and unaffected');

    // Verify busy_timeout pragma is active on SQLite connection
    const bt = await dbGet('PRAGMA busy_timeout');
    assert(bt && bt.timeout >= 5000, `Expected PRAGMA busy_timeout >= 5000, got ${JSON.stringify(bt)}`);
    pass(`SQLite PRAGMA busy_timeout verified active (${bt.timeout}ms)`);

    console.log(`\n🎉 ALL ${passed} CUSTOMER AUTH RELIABILITY TESTS PASSED!\n`);
}

runTests()
    .then(() => process.exit(0))
    .catch((err) => {
        console.error('\n❌ TEST FAILED:', err);
        process.exit(1);
    });
