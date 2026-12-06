/**
 * Verification Suite for Persistent Sidebar & Partial Page Navigation
 * Checks:
 * 1. sidebar.ejs compiles cleanly & includes persistent-nav.js
 * 2. Complete inventory of all /admin/* sidebar routes
 * 3. Partial-nav HTTP requests (X-Partial-Nav: 1, Accept: text/html) return valid HTML with .main-content
 * 4. Unauthenticated partial-nav request cleanly redirects to /admin/login (302)
 */
require('dotenv').config();
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const ejs = require('ejs');
const express = require('express');
const session = require('express-session');
const request = require('supertest');

async function runTests() {
    let passed = 0;
    const pass = (msg) => {
        passed++;
        console.log(`  ✅ [${passed}] ${msg}`);
    };

    console.log('\n🚀 Starting Persistent Sidebar & Partial Navigation Verification...\n');

    // 1. Compile sidebar.ejs & audit routes
    const sidebarSrc = fs.readFileSync(path.resolve(__dirname, '../views/admin/partials/sidebar.ejs'), 'utf8');
    ejs.compile(sidebarSrc, { filename: 'views/admin/partials/sidebar.ejs' });
    assert(sidebarSrc.includes('/js/persistent-nav.js'), 'sidebar.ejs must include /js/persistent-nav.js');
    const allLinks = [...sidebarSrc.matchAll(/href="(\/admin\/[^"]+)"/g)].map((m) => m[1]);
    const uniqueRoutes = [...new Set(allLinks)];
    const navRoutes = uniqueRoutes.filter((r) => r !== '/admin/logout');
    pass(`sidebar.ejs compiled OK — ${navRoutes.length} internal /admin/* sidebar routes supported + logout excluded`);

    // 2. Build Express test app with adminAuth + adminBilling + adminSetting
    const app = express();
    app.set('view engine', 'ejs');
    app.set('views', path.resolve(__dirname, '../views'));
    app.use(express.json());
    app.use(express.urlencoded({ extended: true }));
    app.use(session({ secret: 'pjax-test-secret-123456', resave: false, saveUninitialized: false }));
    app.use(require('../middleware/i18n'));
    app.post('/__login', (req, res) => {
        req.session.isAdmin = true;
        req.session.adminId = 1;
        req.session.adminUser = 'superadmin';
        req.session.adminRole = 'super_admin';
        res.json({ ok: true });
    });

    const { adminAuth } = require('../routes/adminAuth');
    const adminBilling = require('../routes/adminBilling');
    const { router: adminSetting } = require('../routes/adminSetting');
    app.use('/admin/billing', adminAuth, adminBilling);
    app.use('/admin/settings', adminAuth, adminSetting);

    // 3. Unauthenticated partial-nav request redirects cleanly to /admin/login (302)
    const unauth = await request(app)
        .get('/admin/billing/customers/register')
        .set('X-Partial-Nav', '1')
        .set('Accept', 'text/html')
        .expect(302);
    assert(unauth.headers.location && unauth.headers.location.includes('/admin/login'), 'Unauthenticated partial nav must redirect to /admin/login');
    pass('Session-expired / unauthenticated partial-nav cleanly redirects to /admin/login (302)');

    // 4. Authenticated partial-nav across key pages & all 9 Settings modules
    const agent = request.agent(app);
    await agent.post('/__login').expect(200);

    const testPaths = [
        '/admin/billing/customers/register',
        '/admin/billing/payment-settings',
        '/admin/settings?section=umum',
        '/admin/settings?section=genieacs',
        '/admin/settings?section=whatsapp',
        '/admin/settings?section=notifikasi',
        '/admin/settings?section=otomasi',
        '/admin/settings?section=trouble',
        '/admin/settings?section=telegram',
        '/admin/settings?section=database',
        '/admin/settings?section=sidebar'
    ];

    for (const p of testPaths) {
        const res = await agent
            .get(p)
            .set('X-Partial-Nav', '1')
            .set('Accept', 'text/html')
            .expect(200);
        assert(res.text.includes('main-content'), `Missing .main-content on ${p}`);
        assert(res.text.includes('/js/persistent-nav.js'), `Missing persistent-nav.js on ${p}`);
    }
    pass(`All ${testPaths.length} tested partial-nav routes returned HTTP 200 with .main-content & persistent sidebar`);

    console.log(`\n📋 Supported Sidebar Routes (${navRoutes.length}):`);
    console.log(navRoutes.map((r) => `   - ${r}`).join('\n'));
    console.log(`\n🎉 ALL ${passed} PERSISTENT NAVIGATION TESTS PASSED!\n`);
}

runTests()
    .then(() => process.exit(0))
    .catch((err) => {
        console.error('\n❌ TEST FAILED:', err);
        process.exit(1);
    });
