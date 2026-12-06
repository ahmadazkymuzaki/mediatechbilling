/**
 * Complete Automated Verification Suite — Firebase Cloud Messaging Management System
 * MediaTech Billing
 *
 * Verifies:
 *  1. Centralized SQLite schema (fcm_devices, fcm_notification_logs, fcm_notification_batches, fcm_audit_logs)
 *  2. Multi-device registration (Customer 3 devices, Admin 2 devices, Collector 2 devices — zero overwrite!)
 *  3. Anti-spoofing security (backend ignores client-sent role/user_id)
 *  4. Token lifecycle: idempotent heartbeat, token refresh, single-device logout unlink & re-login reactivation
 *  5. Multi-device multicast dispatcher, surgical invalid-token deactivation, exponential backoff & telemetry
 *  6. Strict RBAC (Customer, Collector, default NOC blocked; Super Admin allowed; tokens strictly masked)
 *  7. WebView JS bridge (/js/fcm-client-sync.js) loaded on Customer, Collector & Admin portals
 *  8. Playwright UI verification of all 6 tabs + modals + CSV export on /admin/monitoring-center/fcm
 *  9. Full cleanup of temporary QA test rows in finally {} so zero dummy data remains in SQLite!
 */
require('dotenv').config();
process.env.NODE_ENV = 'test';

const assert = require('assert');
const http = require('http');
const request = require('supertest');
const { chromium } = require('@playwright/test');
const { createQaApp } = require('./test-enterprise-saas-redesign');
const db = require('../services/database');
const fcmService = require('../services/fcmService');
const fcmDeviceService = require('../services/fcmDeviceService');
const { runFcmMigration } = require('../migrations/fcm_schema');

function dbAll(sql, params = []) {
    return new Promise((resolve, reject) => {
        db.all(sql, params, (err, rows) => (err ? reject(err) : resolve(rows || [])));
    });
}

function dbRun(sql, params = []) {
    return new Promise((resolve, reject) => {
        db.run(sql, params, function (err) { return err ? reject(err) : resolve(this); });
    });
}

async function launchBrowser() {
    for (const opts of [
        { headless: true, channel: 'msedge' },
        { headless: true, channel: 'chrome' },
        { headless: true }
    ]) {
        try {
            return await chromium.launch(opts);
        } catch (_) {}
    }
    throw new Error('Unable to launch Chromium/Edge for FCM E2E suite');
}

async function run() {
    let passed = 0;
    const ok = (msg) => {
        passed++;
        console.log(`  ✅ [${passed}] ${msg}`);
    };

    console.log('\n🚀 Starting Complete Multi-Device FCM Management Verification Suite...\n');

    await runFcmMigration();
    const tables = await dbAll(
        `SELECT name FROM sqlite_master WHERE type='table' AND name IN ('fcm_devices','fcm_notification_logs','fcm_notification_batches','fcm_audit_logs')`
    );
    assert.strictEqual(tables.length, 4, 'All 4 centralized FCM tables must exist');
    ok('Centralized FCM tables (fcm_devices, fcm_notification_logs, fcm_notification_batches, fcm_audit_logs) verified');

    const app = createQaApp();
    const server = http.createServer(app);
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    const baseUrl = `http://127.0.0.1:${server.address().port}`;

    const origSendToMultiple = fcmService.sendToMultiple.bind(fcmService);
    let browser = null;

    // Track test artifacts by prefix 'qa_fcm_e2e_' so finally {} leaves zero test rows behind!
    const QA_PREFIX = `qa_fcm_e2e_${Date.now()}`;
    const createdBatchIds = [];
    const createdNotifIds = [];

    try {
        // ---------------------------------------------------------------------
        // 1. MULTI-DEVICE TOKEN REGISTRATION & ANTI-SPOOFING
        // ---------------------------------------------------------------------
        const custAgent = request.agent(app);
        await custAgent.post('/__qa_login').set('X-Requested-With', 'XMLHttpRequest').send({ role: 'customer' }).expect(200);

        const tokCustHp1 = `${QA_PREFIX}_cust_hp1_token_${'A'.repeat(40)}`;
        const tokCustHp2 = `${QA_PREFIX}_cust_hp2_token_${'B'.repeat(40)}`;
        const tokCustTab = `${QA_PREFIX}_cust_tab_token_${'C'.repeat(40)}`;

        // Register HP 1 (also attempt role spoofing role='admin', user_id=99999 — backend MUST ignore!)
        const reg1 = await custAgent.post('/api/fcm/register')
            .set('X-Requested-With', 'XMLHttpRequest')
            .send({
                token: tokCustHp1,
                installation_id: `${QA_PREFIX}_install_hp1`,
                device_name: 'Samsung Galaxy A54',
                device_model: 'SM-A546E',
                manufacturer: 'Samsung',
                platform: 'android',
                package_name: 'com.sibango.net.customer',
                app_version: '1.1',
                notification_permission: 'granted',
                role: 'admin',
                user_id: 99999
            }).expect(200);

        assert(reg1.body && reg1.body.success === true, `HP 1 registration must succeed: ${JSON.stringify(reg1.body)}`);

        // Verify anti-spoofing: stored role MUST be 'customer', NEVER 'admin'!
        const hp1Row = (await dbAll(`SELECT * FROM fcm_devices WHERE installation_id = ?`, [`${QA_PREFIX}_install_hp1`]))[0];
        assert.strictEqual(hp1Row.role, 'customer', 'Backend must strictly derive role from session, ignoring spoofed body.role');
        assert.notStrictEqual(hp1Row.user_id, 99999, 'Backend must strictly derive user_id from session');
        const testCustomerId = hp1Row.user_id;

        // Register HP 2 & Tablet 1 for the SAME Customer account!
        await custAgent.post('/api/fcm/register')
            .set('X-Requested-With', 'XMLHttpRequest')
            .send({
                token: tokCustHp2,
                installation_id: `${QA_PREFIX}_install_hp2`,
                device_name: 'Redmi Note 13',
                device_model: '23129RAA4G',
                manufacturer: 'Xiaomi',
                platform: 'android',
                package_name: 'com.sibango.net.customer',
                app_version: '1.1',
                notification_permission: 'granted'
            }).expect(200);

        const reg3 = await custAgent.post('/api/fcm/register')
            .set('X-Requested-With', 'XMLHttpRequest')
            .send({
                token: tokCustTab,
                installation_id: `${QA_PREFIX}_install_tab1`,
                device_name: 'Galaxy Tab A9',
                device_model: 'SM-X115',
                manufacturer: 'Samsung',
                platform: 'android',
                package_name: 'com.sibango.net.customer',
                app_version: '1.1',
                notification_permission: 'granted'
            }).expect(200);

        const qaCustDevices = await dbAll(
            `SELECT * FROM fcm_devices WHERE role = 'customer' AND user_id = ? AND installation_id LIKE ? AND token_status = 'active'`,
            [testCustomerId, `${QA_PREFIX}%`]
        );
        assert.strictEqual(qaCustDevices.length, 3, 'All 3 Customer devices (HP 1, HP 2, Tablet 1) must remain active simultaneously without overwriting!');
        ok('Multi-device Customer registration (3 simultaneous devices) & anti-spoofing verified');

        // Also verify Admin multi-device (HP 1 + HP 2) & Collector multi-device (HP 1 + HP 2)
        const adminAgent = request.agent(app);
        await adminAgent.post('/__qa_login').set('X-Requested-With', 'XMLHttpRequest').send({ role: 'super_admin' }).expect(200);
        await adminAgent.post('/admin/api/fcm-token').set('X-Requested-With', 'XMLHttpRequest')
            .send({ token: `${QA_PREFIX}_adm_hp1_${'D'.repeat(40)}`, installation_id: `${QA_PREFIX}_adm_1`, device_name: 'Admin HP Utama' }).expect(200);
        await adminAgent.post('/admin/api/fcm-token').set('X-Requested-With', 'XMLHttpRequest')
            .send({ token: `${QA_PREFIX}_adm_hp2_${'E'.repeat(40)}`, installation_id: `${QA_PREFIX}_adm_2`, device_name: 'Admin HP Kedua' }).expect(200);

        const colAgent = request.agent(app);
        await colAgent.post('/__qa_login').set('X-Requested-With', 'XMLHttpRequest').send({ role: 'collector' }).expect(200);
        await colAgent.post('/api/fcm/register').set('X-Requested-With', 'XMLHttpRequest')
            .send({ token: `${QA_PREFIX}_col_hp1_${'F'.repeat(40)}`, installation_id: `${QA_PREFIX}_col_1`, device_name: 'Kolektor HP 1' }).expect(200);
        await colAgent.post('/api/fcm/register').set('X-Requested-With', 'XMLHttpRequest')
            .send({ token: `${QA_PREFIX}_col_hp2_${'G'.repeat(40)}`, installation_id: `${QA_PREFIX}_col_2`, device_name: 'Kolektor HP 2' }).expect(200);

        const qaAdmCol = await dbAll(`SELECT role, COUNT(*) as c FROM fcm_devices WHERE installation_id LIKE ? GROUP BY role`, [`${QA_PREFIX}_%`]);
        assert(qaAdmCol.find(r => r.role === 'admin')?.c === 2, 'Admin must hold 2 simultaneous active devices');
        assert(qaAdmCol.find(r => r.role === 'collector')?.c === 2, 'Collector must hold 2 simultaneous active devices');
        ok('Multi-device Admin (2 phones) & Collector (2 phones) simultaneous registration verified');

        // ---------------------------------------------------------------------
        // 2. TOKEN REFRESH & SINGLE-DEVICE LOGOUT LIFECYCLE
        // ---------------------------------------------------------------------
        const tokCustHp2Refreshed = `${QA_PREFIX}_cust_hp2_REFRESHED_${'H'.repeat(36)}`;
        await custAgent.post('/api/fcm/register')
            .set('X-Requested-With', 'XMLHttpRequest')
            .send({
                token: tokCustHp2Refreshed,
                installation_id: `${QA_PREFIX}_install_hp2`,
                device_name: 'Redmi Note 13'
            }).expect(200);

        const hp2AfterRefresh = (await dbAll(`SELECT * FROM fcm_devices WHERE installation_id = ?`, [`${QA_PREFIX}_install_hp2`]))[0];
        assert.strictEqual(hp2AfterRefresh.fcm_token, tokCustHp2Refreshed, 'Refreshed token must update existing installation row');
        assert(hp2AfterRefresh.last_token_refresh_at, 'last_token_refresh_at must be recorded on token refresh');

        // Logout ONLY HP 2 -> HP 1 and Tablet 1 MUST remain active!
        await custAgent.post('/api/fcm/unregister')
            .set('X-Requested-With', 'XMLHttpRequest')
            .send({ installation_id: `${QA_PREFIX}_install_hp2` }).expect(200);

        const hp2Unlinked = (await dbAll(`SELECT token_status FROM fcm_devices WHERE installation_id = ?`, [`${QA_PREFIX}_install_hp2`]))[0];
        const hp1StillActive = (await dbAll(`SELECT token_status FROM fcm_devices WHERE installation_id = ?`, [`${QA_PREFIX}_install_hp1`]))[0];
        assert.strictEqual(hp2Unlinked.token_status, 'unlinked', 'Logged-out device must become unlinked');
        assert.strictEqual(hp1StillActive.token_status, 'active', 'Logout on HP 2 MUST NOT affect HP 1');

        // Re-login on HP 2 reactivates it
        await custAgent.post('/api/fcm/register')
            .set('X-Requested-With', 'XMLHttpRequest')
            .send({ token: tokCustHp2Refreshed, installation_id: `${QA_PREFIX}_install_hp2` }).expect(200);
        ok('Token refresh, single-device logout unlinking, and re-login reactivation verified');

        // ---------------------------------------------------------------------
        // 3. MULTI-DEVICE DISPATCHER, SURGICAL INVALID-TOKEN & RETRY BACKOFF
        // ---------------------------------------------------------------------
        let transientAttempt = 0;
        fcmService.sendToMultiple = async (tokens) => {
            const responses = tokens.map((t) => {
                if (t === tokCustTab) {
                    // Simulate uninstalled token on Tablet 1
                    return {
                        success: false,
                        error: { code: 'messaging/registration-token-not-registered', message: 'Requested entity was not found.' }
                    };
                }
                if (t === tokCustHp2Refreshed && transientAttempt === 0) {
                    transientAttempt++;
                    return {
                        success: false,
                        error: { code: 'messaging/unavailable', message: 'Temporary backend unavailability' }
                    };
                }
                return {
                    success: true,
                    messageId: `projects/mediatechdigital-9df78/messages/msg_${Date.now()}_${t.slice(-6)}`
                };
            });
            return { success: true, response: { responses } };
        };

        const dispatchOut = await fcmDeviceService.dispatchToUser(testCustomerId, 'customer', {
            title: '[QA] Tagihan Baru Terbit',
            body: 'Tagihan bulan ini telah terbit.',
            notificationType: 'qa_multi_device_test'
        });
        if (dispatchOut.batchId) createdBatchIds.push(dispatchOut.batchId);
        if (dispatchOut.notificationId) createdNotifIds.push(dispatchOut.notificationId);

        assert(dispatchOut.totalDevices >= 3, 'Dispatcher must target all active devices of Customer');
        assert.strictEqual(dispatchOut.invalidTokenCount, 1, 'Tablet 1 invalid token must be counted');
        assert(transientAttempt === 1 && dispatchOut.successCount >= 2, 'HP 2 transient failure must succeed via exponential backoff retry');

        const tabAfterInvalid = (await dbAll(`SELECT token_status FROM fcm_devices WHERE installation_id = ?`, [`${QA_PREFIX}_install_tab1`]))[0];
        const hp1AfterSend = (await dbAll(`SELECT token_status FROM fcm_devices WHERE installation_id = ?`, [`${QA_PREFIX}_install_hp1`]))[0];
        assert.strictEqual(tabAfterInvalid.token_status, 'invalid', 'Invalid token on Tablet 1 must be deactivated');
        assert.strictEqual(hp1AfterSend.token_status, 'active', 'Invalid token on Tablet 1 must NEVER deactivate HP 1');

        // Verify delivery & open telemetry
        await custAgent.post('/api/fcm/telemetry')
            .set('X-Requested-With', 'XMLHttpRequest')
            .send({ notification_id: dispatchOut.notificationId, event: 'opened', installation_id: `${QA_PREFIX}_install_hp1` })
            .expect(200);
        const openedLog = (await dbAll(`SELECT telemetry_status, opened_at FROM fcm_notification_logs WHERE notification_id = ? AND device_id = ?`, [dispatchOut.notificationId, hp1Row.id]))[0];
        assert.strictEqual(openedLog.telemetry_status, 'user_opened', 'Notification open telemetry must update telemetry_status to user_opened');
        ok('Multi-device multicast dispatch, exponential backoff retry, surgical invalid-token cleanup & telemetry verified');

        // Restore real fcmService.sendToMultiple & verify Google FCM dry-run credential check
        fcmService.sendToMultiple = origSendToMultiple;
        const dryCheck = await fcmService.dryRunSend();
        assert(dryCheck.success && dryCheck.credentialValid, `Live Firebase Admin SDK dryRunSend failed: ${JSON.stringify(dryCheck)}`);
        ok('Live Firebase Admin SDK credential authenticated against Google FCM (validate_only dry-run)');

        // ---------------------------------------------------------------------
        // 4. STRICT RBAC & TOKEN MASKING SECURITY
        // ---------------------------------------------------------------------
        // Customer blocked
        const custForbidden = await custAgent.get('/admin/monitoring-center/fcm/api/overview').set('Accept', 'application/json');
        assert([401, 403].includes(custForbidden.status), `Customer must be blocked from FCM Management (got ${custForbidden.status})`);

        // Collector blocked
        const colForbidden = await colAgent.get('/admin/monitoring-center/fcm/api/overview').set('Accept', 'application/json');
        assert([401, 403].includes(colForbidden.status), `Collector must be blocked from FCM Management (got ${colForbidden.status})`);

        // NOC without explicit noc.fcm.view blocked
        const nocAgent = request.agent(app);
        await nocAgent.post('/__qa_login').set('X-Requested-With', 'XMLHttpRequest').send({ role: 'noc' }).expect(200);
        const nocForbidden = await nocAgent.get('/admin/fcm-management/api/overview').set('Accept', 'application/json');
        assert.strictEqual(nocForbidden.status, 403, 'NOC without explicit noc.fcm.view permission must receive HTTP 403');

        // Super Admin allowed & raw tokens NEVER leaked in API response!
        const devListRes = await adminAgent.get(`/admin/monitoring-center/fcm/api/devices?search=${encodeURIComponent(QA_PREFIX)}`).expect(200);
        const rawJsonStr = JSON.stringify(devListRes.body);
        assert(!rawJsonStr.includes(tokCustHp1), 'Full raw FCM token MUST NEVER appear in /api/devices response');
        assert(rawJsonStr.includes('••••'), 'Masked token format must be present in /api/devices response');
        ok('RBAC enforcement (Customer, Collector, default NOC blocked) & strict token masking verified');

        // ---------------------------------------------------------------------
        // 5. PLAYWRIGHT BROWSER UI VERIFICATION ACROSS PORTALS & ALL 6 FCM TABS
        // ---------------------------------------------------------------------
        browser = await launchBrowser();
        const ctx = await browser.newContext({ viewport: { width: 1440, height: 920 } });
        const page = await ctx.newPage();
        const jsErrors = [];
        page.on('pageerror', e => jsErrors.push(e.message));

        // Login as Super Admin in browser
        await page.goto(`${baseUrl}/admin/login`, { waitUntil: 'domcontentloaded' }).catch(() => {});
        await page.evaluate(async (url) => {
            await fetch(`${url}/__qa_login`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'XMLHttpRequest' },
                body: JSON.stringify({ role: 'super_admin' })
            });
        }, baseUrl);

        await page.goto(`${baseUrl}/admin/monitoring-center/fcm`, { waitUntil: 'networkidle' });

        // Verify sidebar menu item + global WebView bridge window.onTokenReceived
        const hasSidebarMenu = await page.locator('a[href="/admin/monitoring-center/fcm"]').count();
        assert(hasSidebarMenu >= 1, 'Sidebar link to Firebase FCM Management must exist');
        const hasAdminBridge = await page.evaluate(() => typeof window.onTokenReceived === 'function');
        assert(hasAdminBridge, 'window.onTokenReceived bridge must be registered on Admin Portal');

        // Verify all 6 tabs switch & render live data without JS errors
        for (const tab of ['overview', 'devices', 'logs', 'batches', 'diagnostics', 'maintenance']) {
            await page.click(`[data-fcm-tab="${tab}"]`);
            await page.waitForTimeout(250);
            const isActive = await page.evaluate((t) => document.getElementById(`fcmPanel-${t}`)?.classList.contains('active'), tab);
            assert(isActive, `FCM tab panel #fcmPanel-${tab} must become active`);
        }

        // Open Device Detail Modal on Devices tab
        await page.click('[data-fcm-tab="devices"]');
        await page.waitForSelector('#devicesTableBody button', { timeout: 5000 });
        await page.click('#devicesTableBody button:first-child');
        await page.waitForSelector('#deviceDetailModal.show', { timeout: 5000 });
        const modalHtml = await page.innerHTML('#deviceDetailModalBody');
        assert(modalHtml.includes('••••') && !modalHtml.includes(tokCustHp1), 'Device Detail Modal must display masked token only');

        // Verify CSV Export returns HTTP 200 text/csv with masked tokens
        const csvRes = await adminAgent.get('/admin/monitoring-center/fcm/api/export/devices').expect(200);
        assert(csvRes.headers['content-type'].includes('text/csv'), 'CSV export must return text/csv');
        assert(!csvRes.text.includes(tokCustHp1), 'CSV export must NEVER expose raw FCM tokens');
        ok('Admin FCM Management UI (all 6 tabs, charts, Device Detail modal, CSV export) verified in Chromium');

        // Verify Customer Portal also loads /js/fcm-client-sync.js (fixing Root Cause #3!)
        await page.evaluate(async (url) => {
            await fetch(`${url}/__qa_login`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'XMLHttpRequest' },
                body: JSON.stringify({ role: 'customer' })
            });
        }, baseUrl);
        await page.goto(`${baseUrl}/customer/dashboard`, { waitUntil: 'domcontentloaded' });
        await page.waitForFunction(() => typeof window.onTokenReceived === 'function', { timeout: 5000 });
        ok('Customer Portal (/customer/dashboard) verified with active multi-device window.onTokenReceived bridge');

        assert.strictEqual(jsErrors.length, 0, `Unexpected browser JS errors: ${jsErrors.join('; ')}`);
        ok('Zero browser JavaScript runtime errors across all portals & FCM Management Center');

        console.log('\n🎉 ALL 9 COMPLETE FIREBASE FCM MANAGEMENT VERIFICATION CHECKS PASSED!\n');
    } finally {
        fcmService.sendToMultiple = origSendToMultiple;
        // Clean up ALL QA test rows so production database remains 100% free of test/dummy data!
        try {
            await dbRun(`DELETE FROM fcm_notification_logs WHERE notification_type = 'qa_multi_device_test' OR notification_id IN (${createdNotifIds.map(() => '?').join(',') || "''"})`, createdNotifIds);
            await dbRun(`DELETE FROM fcm_notification_batches WHERE notification_type = 'qa_multi_device_test' OR batch_id IN (${createdBatchIds.map(() => '?').join(',') || "''"})`, createdBatchIds);
            await dbRun(`DELETE FROM fcm_devices WHERE installation_id LIKE ? OR fcm_token LIKE ?`, [`${QA_PREFIX}%`, `${QA_PREFIX}%`]);
            await dbRun(`DELETE FROM fcm_audit_logs WHERE summary LIKE ? OR summary LIKE '%Samsung Galaxy A54%' OR summary LIKE '%Redmi Note 13%' OR summary LIKE '%Galaxy Tab A9%' OR summary LIKE '%Admin HP%' OR summary LIKE '%Kolektor HP%' OR summary LIKE '%fcm_devices.csv%'`, [`%${QA_PREFIX}%`]);
            // Resync legacy single-column mirrors cleanly after cleanup
            for (const role of ['customer', 'admin', 'collector']) {
                const rows = await dbAll(`SELECT DISTINCT user_id FROM fcm_devices WHERE role = ?`, [role]);
                for (const r of rows) {
                    await fcmDeviceService._syncLegacyColumnMirror(role, r.user_id, null);
                }
            }
        } catch (cleanErr) {
            console.warn('Cleanup warning:', cleanErr.message);
        }
        if (browser) await browser.close().catch(() => {});
        server.close();
    }
}

run()
    .then(() => process.exit(0))
    .catch((err) => {
        console.error('\n❌ FCM Management Verification Failed:', err);
        process.exit(1);
    });
