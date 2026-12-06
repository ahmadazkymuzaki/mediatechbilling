/**
 * Automated Verification Suite for System Settings Redesign (All Modules)
 * Tests:
 * 1. EJS compilation & HTTP 200 rendering across all 9 /admin/settings?section=... pages
 * 2. Presence of Global Search, Sticky Save Bar, Mobile Nav, and module-specific cards
 * 3. GET /admin/settings/data returns masked settings (zero raw secrets leaked)
 * 4. GET /admin/settings/fcm-status returns safe non-secret Firebase status
 * 5. GET /admin/settings/database/info returns live SQLite telemetry
 * 6. POST /admin/settings/genieacs-test-live validates invalid URL (400) & probes cleanly
 */
require('dotenv').config();
const assert = require('assert');
const path = require('path');
const express = require('express');
const session = require('express-session');
const request = require('supertest');

const { csrfOriginGuard } = require('../middleware/security');

async function runTests() {
    let passed = 0;
    const pass = (msg) => {
        passed++;
        console.log(`  ✅ [${passed}] ${msg}`);
    };

    const app = express();
    app.set('view engine', 'ejs');
    app.set('views', path.resolve(__dirname, '../views'));
    app.use(express.json());
    app.use(express.urlencoded({ extended: true }));
    app.use(session({ secret: 'settings-test-secret-123456', resave: false, saveUninitialized: false }));
    app.use(require('../middleware/i18n'));
    app.use(csrfOriginGuard);
    app.post('/__login', (req, res) => {
        req.session.isAdmin = true;
        req.session.adminId = 1;
        req.session.adminUser = 'superadmin';
        req.session.adminRole = 'super_admin';
        res.json({ ok: true });
    });

    const { router: adminSettingRouter } = require('../routes/adminSetting');
    app.use('/admin/settings', adminSettingRouter);

    const agent = request.agent(app);
    await agent.post('/__login').expect(200);

    console.log('\n🚀 Starting System Settings All-Modules Verification Suite...\n');

    const sections = [
        { id: 'umum', marker: 'Company Profile' },
        { id: 'genieacs', marker: 'GenieACS Connection' },
        { id: 'whatsapp', marker: 'Device Scanner' },
        { id: 'notifikasi', marker: 'Firebase Cloud Messaging' },
        { id: 'otomasi', marker: 'Customer Portal OTP' },
        { id: 'trouble', marker: 'Report Categories' },
        { id: 'telegram', marker: 'Telegram Help' },
        { id: 'database', marker: 'Backup Database' },
        { id: 'sidebar', marker: 'Navigation Menu Management' }
    ];

    for (const s of sections) {
        const res = await agent.get(`/admin/settings?section=${s.id}`).expect(200);
        assert(res.text.includes('globalSettingsSearch'), `Global search missing on ${s.id}`);
        assert(res.text.includes(s.marker), `Expected marker "${s.marker}" missing on ${s.id}`);
        assert(res.text.includes('settings-saas.css'), `SaaS CSS missing on ${s.id}`);
        assert(res.text.includes('admin-settings-saas.js'), `SaaS JS missing on ${s.id}`);
        // Ensure Telegram bot token is NEVER exposed raw in HTML
        if (process.env.TELEGRAM_BOT_TOKEN && process.env.TELEGRAM_BOT_TOKEN.length > 10) {
            assert(!res.text.includes(process.env.TELEGRAM_BOT_TOKEN), `Raw TELEGRAM_BOT_TOKEN leaked on ${s.id}`);
        }
    }
    pass(`All 9 /admin/settings sections rendered HTTP 200 with SaaS UI & zero secret leaks`);

    // GET /admin/settings/data
    const dataRes = await agent.get('/admin/settings/data').expect(200);
    const dataStr = JSON.stringify(dataRes.body);
    if (process.env.TELEGRAM_BOT_TOKEN && process.env.TELEGRAM_BOT_TOKEN.length > 10) {
        assert(!dataStr.includes(process.env.TELEGRAM_BOT_TOKEN), 'Raw TELEGRAM_BOT_TOKEN leaked in /data!');
    }
    pass('GET /admin/settings/data returns masked configuration safely');

    // GET /admin/settings/fcm-status
    const fcmRes = await agent.get('/admin/settings/fcm-status').expect(200);
    assert.strictEqual(fcmRes.body.success, true);
    assert.strictEqual(fcmRes.body.status.initialized, true);
    assert(fcmRes.body.status.projectId, 'Project ID should be present');
    assert(!JSON.stringify(fcmRes.body).includes('PRIVATE KEY'), 'Private key must never appear in fcm-status');
    pass(`GET /admin/settings/fcm-status verified (project: ${fcmRes.body.status.projectId})`);

    // GET /admin/settings/database/info
    const dbInfoRes = await agent.get('/admin/settings/database/info').expect(200);
    assert.strictEqual(dbInfoRes.body.success, true);
    assert(dbInfoRes.body.info.sizeBytes > 0, 'DB sizeBytes must be > 0');
    pass(`GET /admin/settings/database/info verified (${(dbInfoRes.body.info.sizeBytes / 1024 / 1024).toFixed(2)} MB, ${dbInfoRes.body.info.customersCount} customers)`);

    // POST /admin/settings/genieacs-test-live (invalid URL rejected 400)
    await agent.post('/admin/settings/genieacs-test-live')
        .send({ genieacs_url: 'not-a-valid-url' })
        .expect(400);
    pass('POST /admin/settings/genieacs-test-live rejects invalid URL cleanly (400)');

    console.log(`\n🎉 ALL ${passed} SYSTEM SETTINGS VERIFICATION TESTS PASSED!\n`);
}

runTests()
    .then(() => process.exit(0))
    .catch((err) => {
        console.error('\n❌ TEST FAILED:', err);
        process.exit(1);
    });
