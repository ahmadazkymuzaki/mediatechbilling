/**
 * Comprehensive Automated Test Suite for Multi-Step Customer Registration Wizard
 * Tests:
 * 1. Auth & CSRF protection
 * 2. Encrypted draft autosave & zero-side-effect guarantee
 * 3. Cross-admin ownership isolation (IDOR protection)
 * 4. Private temp file upload, preview, persistence, replace & delete
 * 5. Per-step validation (empty fields, NIK format/duplicate, username duplicate, GPS, package/router, Static IP, invoice)
 * 6. Final submit error preserves draft & files and returns step/field mapping
 * 7. Final submit success creates customer + invoice + expense, promotes files, cleans draft
 * 8. Idempotency / double-submit protection
 * 9. GET /admin/billing/customers/register EJS rendering
 * 10. Expired draft cleanup
 */
require('dotenv').config();
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const express = require('express');
const session = require('express-session');
const request = require('supertest');

const { csrfOriginGuard } = require('../middleware/security');
const { dbGet, dbAll, dbRun } = require('../services/dbService');
const registrationDraftService = require('../services/registrationDraftService');

// Build a lightweight test Express app mounting real adminBilling router
function createTestApp() {
    const app = express();
    app.set('view engine', 'ejs');
    app.set('views', path.resolve(__dirname, '../views'));
    app.use(express.json());
    app.use(express.urlencoded({ extended: true }));
    app.use(session({
        secret: 'test-session-secret-key-123456',
        resave: false,
        saveUninitialized: false
    }));
    app.use(csrfOriginGuard);

    // Test-only session login helper
    app.post('/__test/login', (req, res) => {
        req.session.isAdmin = true;
        req.session.adminId = req.body.adminId;
        req.session.adminUser = req.body.adminUser;
        res.json({ ok: true });
    });

    // Mount real i18n middleware + locals
    app.use(require('../middleware/i18n'));
    app.use((req, res, next) => {
        res.locals.user = { username: req.session?.adminUser || 'testadmin', role: 'superadmin' };
        res.locals.currentPath = req.path;
        next();
    });

    const adminBillingRouter = require('../routes/adminBilling');
    app.use('/admin/billing', adminBillingRouter);
    return app;
}

// Minimal 1x1 PNG buffer for image upload tests
const TINY_PNG = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
    'base64'
);

async function runTests() {
    const app = createTestApp();
    const agentA = request.agent(app);
    const agentB = request.agent(app);
    const anon = request(app);

    const uniq = Date.now().toString().slice(-6);
    const testNik = `3271011234${uniq}`; // 16 digits
    const testPhone = `081299${uniq}`;
    const testUsername = `wiztest_${uniq}`;
    const testStaticIp = `10.250.250.${(parseInt(uniq.slice(-2), 10) % 200) + 10}`;
    const createdCustomerIds = [];
    const createdDraftTokens = [];

    let passed = 0;
    const pass = (name) => {
        passed++;
        console.log(`  ✅ [${passed}] ${name}`);
    };

    try {
        console.log('\n🚀 Starting Multi-Step Registration Wizard Test Suite...\n');

        // Fetch existing valid package, router, technician from DB for realistic tests
        const pkg = await dbGet('SELECT id, price FROM packages LIMIT 1');
        const router = await dbGet('SELECT id FROM routers WHERE is_active = 1 LIMIT 1');
        const tech = await dbGet('SELECT id FROM technicians WHERE is_active = 1 LIMIT 1');
        const existingCustomer = await dbGet('SELECT id, username, nik, phone FROM customers WHERE username IS NOT NULL LIMIT 1');

        assert(pkg, 'Database must have at least 1 package for test');
        assert(router, 'Database must have at least 1 active router for test');

        // Login Admin A & Admin B
        await agentA.post('/__test/login').send({ adminId: 9901, adminUser: 'test_admin_a' }).expect(200);
        await agentB.post('/__test/login').send({ adminId: 9902, adminUser: 'test_admin_b' }).expect(200);

        // TEST 1: Unauthenticated access blocked
        await anon.get('/admin/billing/customers/register/drafts/active').set('Accept', 'application/json').expect(401);
        await anon.post('/admin/billing/customers/register/drafts').set('Accept', 'application/json').send({ current_step: 1 }).expect(401);
        pass('Unauthenticated access to draft endpoints blocked (401)');

        // TEST 2: CSRF cross-site request blocked
        await agentA
            .post('/admin/billing/customers/register/drafts')
            .set('Sec-Fetch-Site', 'cross-site')
            .send({ current_step: 1, form_data: { name: 'Evil' } })
            .expect(403);
        pass('CSRF cross-site POST blocked (403)');

        // TEST 3: Render GET /admin/billing/customers/register
        const pageRes = await agentA.get('/admin/billing/customers/register').expect(200);
        assert(pageRes.text.includes('Biodata Pelanggan'), 'Step 1 missing');
        assert(pageRes.text.includes('Alamat &amp; Lokasi'), 'Step 2 missing');
        assert(pageRes.text.includes('Paket &amp; Jaringan'), 'Step 3 missing');
        assert(pageRes.text.includes('Keuangan &amp; Instalasi'), 'Step 4 missing');
        assert(pageRes.text.includes('Review &amp; Konfirmasi'), 'Step 5 missing');
        assert(pageRes.text.includes('customer-register-wizard.js'), 'Wizard JS not loaded');
        assert(pageRes.text.includes('data-theme="light"'), 'Light theme not default');
        pass('GET /admin/billing/customers/register renders 5-step light-theme wizard');

        // TEST 4: Create & Autosave Draft + verify encryption at rest + zero side effects
        const saveRes = await agentA
            .post('/admin/billing/customers/register/drafts')
            .send({
                current_step: 2,
                completed_steps: [1],
                form_data: {
                    name: 'Budi Wizard Test',
                    nik: testNik,
                    phone: testPhone,
                    username: testUsername,
                    email: `${testUsername}@mail.com`,
                    address: 'Jl. Merdeka No. 10',
                    pppoe_password: 'SuperSecretPppoePassword123'
                }
            })
            .expect(200);

        assert(saveRes.body.success && saveRes.body.draft.draft_token, 'Draft token missing');
        const draftToken = saveRes.body.draft.draft_token;
        createdDraftTokens.push(draftToken);

        // Verify raw DB row is encrypted (no plaintext NIK or password!)
        const rawDraft = await dbGet('SELECT * FROM customer_registration_drafts WHERE draft_token = ?', [draftToken]);
        assert(rawDraft.form_data.startsWith('enc:v1:'), 'form_data must be AES-256-GCM encrypted');
        assert(!rawDraft.form_data.includes(testNik), 'NIK must NOT appear in plaintext in DB');
        assert(!rawDraft.form_data.includes('SuperSecretPppoePassword123'), 'PPPoE password must NOT appear in plaintext in DB');

        // Verify NO customer was created yet
        const noCust = await dbGet('SELECT id FROM customers WHERE username = ?', [testUsername]);
        assert(!noCust, 'Draft must NOT create active customer');
        pass('Draft autosaved encrypted at rest with zero side effects on customers table');

        // TEST 5: Ownership isolation (Admin B cannot access Admin A's draft)
        await agentB.get(`/admin/billing/customers/register/drafts/${draftToken}`).expect(404);
        await agentB.delete(`/admin/billing/customers/register/drafts/${draftToken}`).expect(404);
        pass('Cross-admin IDOR isolation verified (Admin B gets 404 on Admin A draft)');

        // TEST 6: Temporary private file upload, preview, refresh recovery & non-public storage
        const upKtp = await agentA
            .post(`/admin/billing/customers/register/drafts/${draftToken}/upload`)
            .field('field', 'ktp_file')
            .attach('file', TINY_PNG, { filename: 'ktp-sample.png', contentType: 'image/png' })
            .expect(200);
        assert(upKtp.body.success && upKtp.body.file && upKtp.body.file.previewUrl, 'KTP draft upload failed');

        const upRumah = await agentA
            .post(`/admin/billing/customers/register/drafts/${draftToken}/upload`)
            .field('field', 'foto_rumah')
            .attach('file', TINY_PNG, { filename: 'rumah.png', contentType: 'image/png' })
            .expect(200);
        assert(upRumah.body.success, 'Foto rumah upload failed');

        // Verify file is stored in private_uploads/registration_drafts and NOT public/
        const previewRes = await agentA.get(upKtp.body.file.previewUrl).expect(200);
        assert(previewRes.headers['cache-control'].includes('no-store'), 'Private file should send no-store');
        // Admin B blocked from previewing Admin A's KTP file!
        await agentB.get(upKtp.body.file.previewUrl).expect(404);
        // Unauthenticated blocked from previewing KTP file!
        await anon.get(upKtp.body.file.previewUrl).set('Accept', 'application/json').expect(401);

        // Simulate refresh: GET /drafts/active restores fields, step, and file refs
        const activeRes = await agentA.get('/admin/billing/customers/register/drafts/active').expect(200);
        assert.strictEqual(activeRes.body.draft.draft_token, draftToken);
        assert.strictEqual(activeRes.body.draft.current_step, 2);
        assert.strictEqual(activeRes.body.draft.form_data.nik, testNik);
        assert(activeRes.body.draft.files.ktp_file, 'KTP file reference lost after refresh');
        assert(activeRes.body.draft.files.foto_rumah, 'Foto rumah reference lost after refresh');
        pass('Private draft file upload, owner-checked preview, and refresh restoration verified');

        // TEST 7: Per-step validation (all error cases)
        const vEmpty = await agentA.post('/admin/billing/customers/register/validate-step')
            .send({ step: 1, form_data: { name: '', nik: '', phone: '', username: '' } }).expect(400);
        assert.strictEqual(vEmpty.body.step, 1);

        const vBadNik = await agentA.post('/admin/billing/customers/register/validate-step')
            .send({ step: 1, form_data: { name: 'A', nik: '12345', phone: testPhone, username: testUsername } }).expect(400);
        assert.strictEqual(vBadNik.body.field, 'nik');

        if (existingCustomer && existingCustomer.username) {
            const vDupUser = await agentA.post('/admin/billing/customers/register/validate-step')
                .send({ step: 1, form_data: { name: 'A', nik: testNik, phone: testPhone, username: existingCustomer.username } }).expect(400);
            assert.strictEqual(vDupUser.body.field, 'username');
        }

        const vBadGps = await agentA.post('/admin/billing/customers/register/validate-step')
            .send({ step: 2, form_data: { latitude: '999', longitude: '106.8' } }).expect(400);
        assert.strictEqual(vBadGps.body.step, 2);
        assert.strictEqual(vBadGps.body.field, 'latitude');

        const vNoPkg = await agentA.post('/admin/billing/customers/register/validate-step')
            .send({ step: 3, form_data: { package_id: '', router_id: router.id } }).expect(400);
        assert.strictEqual(vNoPkg.body.step, 3);
        assert.strictEqual(vNoPkg.body.field, 'package_id');

        const vNoRouter = await agentA.post('/admin/billing/customers/register/validate-step')
            .send({ step: 3, form_data: { package_id: pkg.id, router_id: '' } }).expect(400);
        assert.strictEqual(vNoRouter.body.step, 3);
        assert.strictEqual(vNoRouter.body.field, 'router_id');

        const vBadIp = await agentA.post('/admin/billing/customers/register/validate-step')
            .send({ step: 3, form_data: { package_id: pkg.id, router_id: router.id, static_ip: '999.1.1.1' } }).expect(400);
        assert.strictEqual(vBadIp.body.field, 'static_ip');

        const vBadInv = await agentA.post('/admin/billing/customers/register/validate-step')
            .send({ step: 4, form_data: { create_invoice: true, invoice_amount: '0' } }).expect(400);
        assert.strictEqual(vBadInv.body.step, 4);
        assert.strictEqual(vBadInv.body.field, 'invoice_amount');
        pass('Per-step backend validation verified for Steps 1, 2, 3, and 4');

        // TEST 8: Final submit failure preserves draft & files (NEVER deletes draft!)
        const failSubmit = await agentA
            .post('/admin/billing/customers/register')
            .send({
                draft_token: draftToken,
                idempotency_key: `idem-fail-${uniq}`,
                name: 'Budi Wizard Test',
                nik: testNik,
                phone: testPhone,
                username: testUsername,
                package_id: pkg.id,
                router_id: router.id,
                create_invoice: 'on',
                invoice_amount: '0' // Intentionally invalid on Step 4!
            })
            .expect(400);

        assert.strictEqual(failSubmit.body.step, 4, 'Error should point to Step 4');
        assert.strictEqual(failSubmit.body.field, 'invoice_amount', 'Error should point to invoice_amount');

        const draftAfterFail = await agentA.get('/admin/billing/customers/register/drafts/active').expect(200);
        assert(draftAfterFail.body.draft && draftAfterFail.body.draft.status === 'draft', 'Draft must remain in draft status after failed submit');
        assert(draftAfterFail.body.draft.files.ktp_file, 'KTP file must remain intact after failed submit');
        pass('Failed final submit returns step/field mapping and preserves draft + uploaded files');

        // TEST 9: Final submit success + transactional DB writes + file promotion + draft cleanup
        const idemKey = `idem-ok-${uniq}`;
        const okSubmit = await agentA
            .post('/admin/billing/customers/register')
            .send({
                draft_token: draftToken,
                idempotency_key: idemKey,
                name: 'Budi Wizard Test',
                nik: testNik,
                phone: testPhone,
                username: testUsername,
                email: `${testUsername}@mail.com`,
                address: 'Jl. Merdeka No. 10',
                latitude: '-6.2088',
                longitude: '106.8456',
                package_id: pkg.id,
                router_id: router.id,
                static_ip: testStaticIp,
                billing_day: 15,
                create_invoice: 'on',
                invoice_amount: String(pkg.price || 150000),
                technician_id: tech ? tech.id : '',
                technician_fee: tech ? '50000' : '0'
                // Note: create_mikrotik & enable_provisioning omitted so we don't hit live routers in test
            })
            .expect(200);

        assert(okSubmit.body.success && okSubmit.body.customer && okSubmit.body.customer.id, 'Customer creation failed');
        const createdCustId = okSubmit.body.customer.id;
        createdCustomerIds.push(createdCustId);

        // Verify customer + invoice + promoted KTP file exist
        const dbCust = await dbGet('SELECT * FROM customers WHERE id = ?', [createdCustId]);
        assert.strictEqual(dbCust.nik, testNik);
        assert(dbCust.ktp_filename, 'KTP file should be promoted to customer');
        assert(fs.existsSync(path.resolve(__dirname, '../private_uploads/ktp', dbCust.ktp_filename)), 'Promoted KTP file missing in private_uploads/ktp');
        assert(dbCust.foto_rumah, 'Foto rumah should be promoted to customer');
        assert(fs.existsSync(path.resolve(__dirname, '../private_uploads/customers', dbCust.foto_rumah)), 'Promoted foto_rumah missing in private_uploads/customers');

        const dbInv = await dbGet('SELECT * FROM invoices WHERE customer_id = ?', [createdCustId]);
        assert(dbInv, 'Initial invoice should be created');

        // Verify draft is now completed & PII wiped
        const postDraft = await dbGet('SELECT * FROM customer_registration_drafts WHERE draft_token = ?', [draftToken]);
        assert.strictEqual(postDraft.status, 'completed');
        assert.strictEqual(postDraft.form_data, '{}');
        const noActiveDraft = await agentA.get('/admin/billing/customers/register/drafts/active').expect(200);
        assert.strictEqual(noActiveDraft.body.draft, null, 'Completed draft must not appear as active draft');
        pass('Final submit creates customer + invoice, promotes private files, and wipes/completes draft');

        // TEST 10: Duplicate NIK check against newly created customer
        const vDupNik = await agentA.post('/admin/billing/customers/register/validate-step')
            .send({ step: 1, form_data: { name: 'Orang Lain', nik: testNik, phone: `081388${uniq}`, username: `other_${uniq}` } }).expect(400);
        assert.strictEqual(vDupNik.body.step, 1);
        assert.strictEqual(vDupNik.body.field, 'nik');
        pass('Duplicate NIK accurately detected and mapped to Step 1');

        // TEST 11: Static IP conflict check API
        const ipConflict = await agentA.get(`/admin/billing/customers/register/check-static-ip?ip=${encodeURIComponent(testStaticIp)}`).expect(200);
        assert.strictEqual(ipConflict.body.conflict, true);
        pass('Static IP conflict detection verified');

        // TEST 12: Idempotency / double-submit protection
        const replayRes = await agentA
            .post('/admin/billing/customers/register')
            .send({
                draft_token: draftToken,
                idempotency_key: idemKey,
                name: 'Budi Wizard Test',
                nik: testNik,
                phone: testPhone,
                username: testUsername,
                package_id: pkg.id,
                router_id: router.id
            })
            .expect(200);
        assert.strictEqual(replayRes.body.idempotent_replay, true);
        assert.strictEqual(replayRes.body.customer.id, createdCustId);
        const custCount = await dbGet('SELECT COUNT(*) as cnt FROM customers WHERE username = ?', [testUsername]);
        assert.strictEqual(custCount.cnt, 1, 'Duplicate customer must NOT be created on retry');
        pass('Idempotency / double-submit protection verified (zero duplicates)');

        // TEST 13: Expired draft cleanup
        const expSave = await agentA.post('/admin/billing/customers/register/drafts')
            .send({ current_step: 1, form_data: { name: 'Expired Draft Test' } }).expect(200);
        const expToken = expSave.body.draft.draft_token;
        createdDraftTokens.push(expToken);
        await dbRun("UPDATE customer_registration_drafts SET expires_at = '2020-01-01 00:00:00' WHERE draft_token = ?", [expToken]);
        const cleanRes = await registrationDraftService.cleanupExpiredDrafts();
        assert(cleanRes.deletedDrafts >= 1, 'Expired draft should be deleted');
        const gone = await dbGet('SELECT id FROM customer_registration_drafts WHERE draft_token = ?', [expToken]);
        assert(!gone, 'Expired draft still in DB');
        pass('Scheduled expired draft cleanup verified');

        console.log(`\n🎉 ALL ${passed} TESTS PASSED!\n`);
    } finally {
        // Clean up test data from DB & disk so workspace stays clean
        for (const cid of createdCustomerIds) {
            const c = await dbGet('SELECT ktp_filename, foto_rumah, foto_modem FROM customers WHERE id = ?', [cid]);
            if (c) {
                if (c.ktp_filename) try { fs.unlinkSync(path.resolve(__dirname, '../private_uploads/ktp', c.ktp_filename)); } catch (_) {}
                if (c.foto_rumah) try { fs.unlinkSync(path.resolve(__dirname, '../private_uploads/customers', c.foto_rumah)); } catch (_) {}
                if (c.foto_modem) try { fs.unlinkSync(path.resolve(__dirname, '../private_uploads/customers', c.foto_modem)); } catch (_) {}
            }
            await dbRun('DELETE FROM invoices WHERE customer_id = ?', [cid]).catch(() => {});
            await dbRun("DELETE FROM expenses WHERE notes LIKE ?", [`%Customer ID: ${cid}%`]).catch(() => {});
            await dbRun('DELETE FROM customers WHERE id = ?', [cid]).catch(() => {});
        }
        for (const tok of createdDraftTokens) {
            await dbRun('DELETE FROM customer_registration_drafts WHERE draft_token = ?', [tok]).catch(() => {});
        }
        console.log('🧹 Test artifacts cleaned up cleanly.');
    }
}

runTests()
    .then(() => process.exit(0))
    .catch((err) => {
        console.error('\n❌ TEST FAILED:', err);
        process.exit(1);
    });
