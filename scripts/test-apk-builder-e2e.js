/**
 * End-to-End Verification Suite for MediaTech APK Builder
 * Tests:
 *  1. Toolchain readiness & zero secret exposure in API responses
 *  2. Granular RBAC (Unauth, Customer, Collector, NOC, Non-Permitted Admin, Permitted Admin vs Super Admin Signing)
 *  3. Strict google-services.json validation (blocks Service Account JSON & wrong package_name)
 *  4. Branding image upload & authenticated preview
 *  5. REAL Single-Portal Android Gradle Release Build (1 PORTAL = 1 BUILD = 1 SIGNED APK)
 *  6. Protected authenticated APK download & SHA-256 integrity verification
 *  7. Playwright Chromium UI verification across all 3 portal cards & 6 tabs (0 JS errors)
 */
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const path = require('path');
const request = require('supertest');
const sharp = require('sharp');
const { chromium } = require('playwright');
const db = require('../services/database');
const { createQaApp } = require('./test-enterprise-saas-redesign');
const { PRIVATE_APK_ROOT } = require('../migrations/apk_builder_schema');

const ARTIFACT_DIR = 'C:\\Users\\ahmad\\.gemini\\antigravity\\brain\\0adc2198-459e-4895-bbf2-3a93e6240867';

function dbRun(sql, params = []) {
    return new Promise((resolve, reject) => {
        db.run(sql, params, function (err) {
            return err ? reject(err) : resolve(this);
        });
    });
}

function dbGet(sql, params = []) {
    return new Promise((resolve, reject) => {
        db.get(sql, params, (err, row) => (err ? reject(err) : resolve(row || null)));
    });
}

async function sleep(ms) {
    return new Promise((r) => setTimeout(r, ms));
}

async function runSuite() {
    console.log('🚀 Starting MediaTech APK Builder E2E Verification Suite...\n');
    const app = createQaApp();
    let tempAdminId = null;

    try {
        // =====================================================================
        // 1. OVERVIEW & TOOLCHAIN READINESS + ZERO SECRET LEAKAGE
        // =====================================================================
        const superAgent = request.agent(app);
        await superAgent.post('/__qa_login').send({ role: 'super_admin' }).expect(200);

        const ovRes = await superAgent.get('/admin/apk-builder/api/overview').expect(200);
        assert.strictEqual(ovRes.body.success, true, 'Overview should succeed');
        assert.strictEqual(ovRes.body.environment.ready, true, `Build environment must be ready, missing: ${JSON.stringify(ovRes.body.environment.missingComponents)}`);
        assert.strictEqual(ovRes.body.portals.length, 3, 'Must expose exactly 3 portals: customer, admin, collector');

        const rawJsonStr = JSON.stringify(ovRes.body);
        assert(!rawJsonStr.includes('signing_store_pass_enc'), 'Encrypted password column must not leak to client JSON');
        assert(!rawJsonStr.includes('firebase_config_path'), 'Internal server filesystem path must not leak to client JSON');
        console.log('  ✅ [1/7] Overview API, Toolchain Detection (JDK + Android SDK + Template), and Secret Redaction verified');

        // =====================================================================
        // 2. GRANULAR RBAC & SIGNING SUPER-ADMIN RESTRICTION
        // =====================================================================
        await request(app).get('/admin/apk-builder/api/overview').set('Accept', 'application/json').expect(401);

        for (const blockedRole of ['customer', 'collector', 'technician', 'noc']) {
            const ag = request.agent(app);
            await ag.post('/__qa_login').send({ role: blockedRole }).expect(200);
            const r = await ag.get('/admin/apk-builder/api/overview').set('Accept', 'application/json');
            assert.strictEqual(r.status, 403, `Role ${blockedRole} must receive 403 on APK Builder`);
        }

        // Create temporary secondary admin WITHOUT apk_builder_manage
        const insAdmin = await dbRun(
            `INSERT INTO admins (username, password, role, permissions, created_at, updated_at)
             VALUES (?, ?, 'admin', ?, datetime('now', '+7 hours'), datetime('now', '+7 hours'))`,
            [`qa_apkb_admin_${Date.now()}`, '$2b$10$abcdefghijklmnopqrstuv1234567890abcdefghijklmno', JSON.stringify(['monitoring_view'])]
        );
        tempAdminId = insAdmin.lastID;

        const secAdminAgent = request.agent(app);
        await secAdminAgent.post('/__qa_login').send({ role: 'admin_secondary' }).expect(200);
        await secAdminAgent.get('/admin/apk-builder/api/overview').set('Accept', 'application/json').expect(403);

        // Grant apk_builder_manage -> can view/configure APK Builder, STILL blocked (403) from /signing!
        await dbRun(`UPDATE admins SET permissions = ? WHERE id = ?`, [
            JSON.stringify(['monitoring_view', 'apk_builder_manage']),
            tempAdminId
        ]);
        await secAdminAgent.get('/admin/apk-builder/api/overview').set('Accept', 'application/json').expect(200);
        const signAttempt = await secAdminAgent
            .post('/admin/apk-builder/api/portals/customer/signing')
            .set('Accept', 'application/json')
            .field('key_alias', 'androiddebugkey')
            .field('store_password', 'android');
        assert.strictEqual(signAttempt.status, 403, 'Non-Super-Admin must be blocked (403) from modifying APK Signing Keystore');

        await dbRun('DELETE FROM admins WHERE id = ?', [tempAdminId]);
        tempAdminId = null;
        console.log('  ✅ [2/7] Granular RBAC (Unauth 401, Non-Admin 403, Explicit apk_builder_manage, Super-Admin-Only Signing) verified');

        // =====================================================================
        // 3. FIREBASE VALIDATION & PORTAL CONFIG ISOLATION
        // =====================================================================
        // 3a. Block Server Service Account JSON upload
        const fakeServiceAccount = Buffer.from(JSON.stringify({
            type: 'service_account',
            project_id: 'sibango-net',
            private_key: '-----BEGIN PRIVATE KEY-----\nMIIEv...\n-----END PRIVATE KEY-----\n',
            client_email: 'firebase-adminsdk@sibango-net.iam.gserviceaccount.com'
        }), 'utf8');

        const saRes = await superAgent
            .post('/admin/apk-builder/api/portals/customer/firebase')
            .attach('firebase_file', fakeServiceAccount, 'service-account.json');
        assert.strictEqual(saRes.status, 400, 'Service Account JSON must be rejected with 400');
        assert(saRes.body.message.includes('Service Account'), 'Error message should explain Service Account rejection');

        // 3b. Block mismatched package_name (uploading Admin package to Customer portal)
        const wrongPkgFirebase = Buffer.from(JSON.stringify({
            project_info: { project_number: '599305320185', project_id: 'sibango-net' },
            client: [{
                client_info: {
                    mobilesdk_app_id: '1:599305320185:android:abcdef123456',
                    android_client_info: { package_name: 'com.sibango.net.admin' }
                },
                api_key: [{ current_key: 'AIzaSyDummyTestKey123456789' }]
            }]
        }), 'utf8');

        const wrongPkgRes = await superAgent
            .post('/admin/apk-builder/api/portals/customer/firebase')
            .attach('firebase_file', wrongPkgFirebase, 'google-services.json');
        assert.strictEqual(wrongPkgRes.status, 400, 'Mismatched package_name google-services.json must be rejected with 400');
        assert(wrongPkgRes.body.message.includes('com.sibango.net.customer'), 'Error must state required customer package_name');

        // 3c. Verify portal config update only touches target portal
        const adminBefore = await superAgent.get('/admin/apk-builder/api/portals/admin').expect(200);
        await superAgent
            .post('/admin/apk-builder/api/portals/customer/config')
            .send({
                app_name: 'MediaTech Customer',
                version_name: '1.0.2',
                version_code: 3,
                primary_color: '#0B5ED7',
                splash_bg_color: '#FFFFFF'
            })
            .expect(200);
        const adminAfter = await superAgent.get('/admin/apk-builder/api/portals/admin').expect(200);
        assert.strictEqual(adminAfter.body.detail.config.version_name, adminBefore.body.detail.config.version_name, 'Admin portal version must remain untouched');
        assert.strictEqual(adminAfter.body.detail.config.primary_color, adminBefore.body.detail.config.primary_color, 'Admin portal color must remain untouched');
        console.log('  ✅ [3/7] Firebase google-services.json Validation & Cross-Portal Isolation verified');

        // =====================================================================
        // 4. BRANDING ICON UPLOAD (SHARP) & PROTECTED PREVIEW
        // =====================================================================
        const iconSvg = Buffer.from(`
            <svg width="512" height="512" xmlns="http://www.w3.org/2000/svg">
                <rect width="512" height="512" rx="108" fill="#0B5ED7"/>
                <text x="256" y="325" font-family="Arial, sans-serif" font-size="210" font-weight="bold" fill="#FFFFFF" text-anchor="middle">MT</text>
            </svg>
        `);
        const iconPng = await sharp(iconSvg).png().toBuffer();

        await superAgent
            .post('/admin/apk-builder/api/portals/customer/branding/icon')
            .attach('image_file', iconPng, 'customer-icon.png')
            .expect(200);

        await request(app).get('/admin/apk-builder/api/portals/customer/branding/icon').set('Accept', 'application/json').expect(401);
        const prevRes = await superAgent.get('/admin/apk-builder/api/portals/customer/branding/icon').expect(200);
        assert(prevRes.headers['content-type'].includes('image/png'), 'Branding preview must return image/png');
        console.log('  ✅ [4/7] Branding Launcher Icon Upload & Authenticated Preview verified');

        // =====================================================================
        // 5. REAL SINGLE-PORTAL GRADLE BUILD (CUSTOMER PORTAL ONLY!)
        // =====================================================================
        const adminJobsBefore = (await dbGet(`SELECT COUNT(*) as c FROM apk_build_jobs WHERE portal_type = 'admin'`)).c;
        const colJobsBefore = (await dbGet(`SELECT COUNT(*) as c FROM apk_build_jobs WHERE portal_type = 'collector'`)).c;

        console.log('  ⏳ [5/7] Triggering REAL Android Gradle Release Build for Customer APK (isolated workspace)...');
        const buildStartRes = await superAgent
            .post('/admin/apk-builder/api/portals/customer/build')
            .send({ version_name: '1.0.2', version_code: 3 })
            .expect(202);

        const buildId = buildStartRes.body.job.buildId;
        assert(buildId && buildId.startsWith('apk_customer_'), 'Must return customer buildId');

        // Concurrent duplicate build on same portal must be rejected with 409 while active
        const dupRes = await superAgent
            .post('/admin/apk-builder/api/portals/customer/build')
            .send({ version_name: '1.0.3', version_code: 4 });
        assert.strictEqual(dupRes.status, 409, 'Concurrent build on same portal must return 409 Conflict');

        // Poll job status until Completed or Failed (max 6 minutes for cold/warm Gradle)
        const deadline = Date.now() + 360000;
        let finalJob = null;
        let lastPrintedStatus = '';
        while (Date.now() < deadline) {
            await sleep(2500);
            const pollRes = await superAgent.get(`/admin/apk-builder/api/jobs/${encodeURIComponent(buildId)}`).expect(200);
            finalJob = pollRes.body.job;
            if (finalJob.build_status !== lastPrintedStatus) {
                console.log(`       -> [${finalJob.build_id}] Status: ${finalJob.build_status}`);
                lastPrintedStatus = finalJob.build_status;
            }
            if (finalJob.build_status === 'Completed' || finalJob.build_status === 'Failed') {
                break;
            }
        }

        assert(finalJob, 'Job polling must return job state');
        if (finalJob.build_status !== 'Completed') {
            console.error('\n--- BUILD FAILURE LOG ---\n' + finalJob.log_summary);
            assert.fail(`Real Gradle build failed: ${finalJob.error_summary}`);
        }

        // Verify ONLY Customer APK was built (1 PORTAL = 1 BUILD = 1 FILE APK)
        const adminJobsAfter = (await dbGet(`SELECT COUNT(*) as c FROM apk_build_jobs WHERE portal_type = 'admin'`)).c;
        const colJobsAfter = (await dbGet(`SELECT COUNT(*) as c FROM apk_build_jobs WHERE portal_type = 'collector'`)).c;
        assert.strictEqual(adminJobsAfter, adminJobsBefore, 'Admin portal must NOT be built when building Customer');
        assert.strictEqual(colJobsAfter, colJobsBefore, 'Collector portal must NOT be built when building Customer');

        // Verify temporary workspace was cleaned up
        const tempWorkspace = path.join(PRIVATE_APK_ROOT, 'workspaces', buildId);
        assert.strictEqual(fs.existsSync(tempWorkspace), false, 'Isolated build workspace must be cleaned up after completion');

        assert(finalJob.artifact && finalJob.artifact.file_available, 'Completed build must produce an available signed APK artifact');
        assert(finalJob.artifact.file_size > 1024 * 1024, `Signed APK size should be > 1 MB (got ${finalJob.artifact.file_size} bytes)`);
        assert(/^[0-9a-f]{64}$/.test(finalJob.artifact.checksum), 'Artifact must record 64-hex SHA-256 checksum');
        assert(/^[0-9a-f]{64}$/.test(finalJob.artifact.signing_cert_sha256 || ''), 'apksigner must verify certificate SHA-256 digest');
        console.log(`  ✅ [5/7] Real Single-Portal Gradle Build PASSED in ${finalJob.duration}s -> ${finalJob.artifact.file_name} (${finalJob.artifact.file_size_mb} MB, Cert SHA-256 verified)`);

        // =====================================================================
        // 6. PROTECTED AUTHENTICATED APK DOWNLOAD & SHA-256 MATCH
        // =====================================================================
        const artifactId = finalJob.artifact.id;
        await request(app).get(`/admin/apk-builder/download/${artifactId}`).set('Accept', 'application/json').expect(401);

        const dlRes = await superAgent
            .get(`/admin/apk-builder/download/${artifactId}`)
            .buffer(true)
            .parse((res, cb) => {
                const chunks = [];
                res.on('data', (c) => chunks.push(c));
                res.on('end', () => cb(null, Buffer.concat(chunks)));
            })
            .expect(200);

        assert(dlRes.headers['content-type'].includes('application/vnd.android.package-archive'), 'Download must serve APK MIME type');
        assert.strictEqual(dlRes.body.slice(0, 4).toString('binary'), 'PK\x03\x04', 'Downloaded APK must have valid ZIP/APK magic header');
        assert.strictEqual(dlRes.body.length, finalJob.artifact.file_size, 'Downloaded byte length must match recorded file_size');
        const dlSha256 = crypto.createHash('sha256').update(dlRes.body).digest('hex');
        assert.strictEqual(dlSha256, finalJob.artifact.checksum, 'Downloaded APK SHA-256 must match recorded checksum');
        console.log('  ✅ [6/7] Authenticated APK Download & Cryptographic SHA-256 Checksum verified');

        // =====================================================================
        // 7. PLAYWRIGHT CHROMIUM UI & SCREENSHOT VERIFICATION
        // =====================================================================
        const server = http.createServer(app);
        await new Promise((r) => server.listen(0, '127.0.0.1', r));
        const port = server.address().port;
        const baseUrl = `http://127.0.0.1:${port}`;

        const browser = await chromium.launch({ headless: true });
        try {
            const context = await browser.newContext({ viewport: { width: 1440, height: 920 } });
            const page = await context.newPage();
            const jsErrors = [];
            page.on('pageerror', (err) => jsErrors.push(err.message));

            await page.request.post(`${baseUrl}/__qa_login`, { data: { role: 'super_admin' } });
            await page.goto(`${baseUrl}/admin/apk-builder`, { waitUntil: 'networkidle' });

            // Verify 3 portal cards & absence of any "Build All" button
            const cardCount = await page.locator('[data-card-portal]').count();
            assert.strictEqual(cardCount, 3, 'UI must render exactly 3 portal cards');
            const bodyText = await page.locator('body').innerText();
            assert(!/build all|bangun semua/i.test(bodyText), 'UI must NOT have any Build All button');

            await page.screenshot({ path: path.join(ARTIFACT_DIR, 'apk_builder_overview_desktop.png'), fullPage: false });

            // Click through all 6 tabs and verify each pane activates cleanly
            for (const tab of ['firebase', 'branding', 'android', 'signing', 'history', 'general']) {
                await page.click(`[data-apkb-tab="${tab}"]`);
                await page.waitForSelector(`#apkbPane-${tab}.active`, { state: 'visible' });
            }

            // Capture Build History tab showing our completed real Customer APK build
            await page.click('[data-apkb-tab="history"]');
            await page.waitForSelector('#apkbPane-history.active', { state: 'visible' });
            await page.screenshot({ path: path.join(ARTIFACT_DIR, 'apk_builder_history_completed.png'), fullPage: false });

            assert.strictEqual(jsErrors.length, 0, `Zero JS errors expected on /admin/apk-builder, got: ${jsErrors.join('; ')}`);
            console.log('  ✅ [7/7] Playwright Chromium UI Verification (3 Portal Cards + 6 Tabs + 0 JS Errors) verified');
        } finally {
            await browser.close();
            await new Promise((r) => server.close(r));
        }

        console.log('\n🎉 ALL 7/7 MEDIATECH APK BUILDER E2E VERIFICATION TESTS PASSED!\n');
    } finally {
        if (tempAdminId) {
            await dbRun('DELETE FROM admins WHERE id = ?', [tempAdminId]).catch(() => {});
        }
    }
}

runSuite()
    .then(() => process.exit(0))
    .catch((err) => {
        console.error('\n❌ APK BUILDER E2E SUITE FAILED:', err);
        process.exit(1);
    });
