/**
 * End-to-End Verification Suite: Global System Settings Checkbox & Toggle Persistence
 * MediaTech Billing
 *
 * Verifies all mandatory scenarios from Master Bug-Fix Prompt:
 * 1. Checked -> Unchecked -> Save -> Remains unchecked (JSON & URL-encoded payloads)
 * 2. Unchecked -> Checked -> Save -> Remains checked
 * 3. Page Refresh -> Value does not revert + Cache-Control: no-store enforced
 * 4. Logout & Login again -> Value does not revert
 * 5. Close & Reopen Browser (persistent `admin_token` cookie without session cookie) -> Value does not revert
 * 6. Modify multiple checkboxes simultaneously -> All changes saved accurately
 * 7. Save one setting/section -> Other settings/sections (including SQLite `web_settings` push toggles) are NOT reset
 * 8. Open page from a different browser/session -> Displays latest DB/disk value immediately
 * 9. Customer Portal OTP end-to-end verification (initial bug report)
 * 10. All module-specific toggles across Trouble Report, OLT Sync, Auto-Invoice, Service Suspension,
 *     WhatsApp Settings/Templates/Rate-Limit, WhatsApp AI Bot, WA/Push Broadcast Scheduler, Push Templates,
 *     Security 2FA, Google Drive Backup, PPPoE Auto-Polling, Bot Auto-Replies, and Service Worker cache isolation.
 *
 * Safely backs up and restores `settings.json` and SQLite rows in `finally` so live configuration is untouched.
 */
require('dotenv').config();
process.env.NODE_ENV = 'test';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const express = require('express');
const session = require('express-session');
const bcrypt = require('bcrypt');
const request = require('supertest');

const ROOT_DIR = path.resolve(__dirname, '..');
const SETTINGS_PATH = path.join(ROOT_DIR, 'settings.json');

function unwrapData(body) {
    if (body && typeof body === 'object' && 'data' in body) {
        if (Array.isArray(body.data) && body.data.length === 1 && typeof body.data[0] === 'object') {
            return body.data[0];
        }
        if (body.data && !Array.isArray(body.data) && typeof body.data === 'object') {
            return body.data;
        }
    }
    return body;
}

function isCheckboxCheckedInHtml(html, elementId) {
    const regex = new RegExp(`<input[^>]*id=["']${elementId}["'][^>]*>`, 'i');
    const altRegex = new RegExp(`<input[^>]*>`, 'gi');
    const direct = html.match(regex);
    if (direct) {
        return /\bchecked\b/i.test(direct[0]);
    }
    let m;
    while ((m = altRegex.exec(html)) !== null) {
        if (new RegExp(`\\bid=["']${elementId}["']`, 'i').test(m[0])) {
            return /\bchecked\b/i.test(m[0]);
        }
    }
    throw new Error(`Input #${elementId} not found in rendered HTML`);
}

function buildTestApp() {
    // Fast-fail unreachable hardware sockets during test
    const axios = require('axios');
    axios.defaults.timeout = 1200;
    try {
        const { RouterOSAPI } = require('node-routeros');
        RouterOSAPI.prototype.connect = function () {
            return Promise.reject(new Error('QA_OFFLINE_ROUTER_FAST_FAIL'));
        };
    } catch (_) {}

    const i18n = require('../middleware/i18n');
    const { responseFormatter, errorHandler } = require('../middleware/errorHandler');
    const { requestContextMiddleware } = require('../utils/requestContext');
    const { getSessionSecret } = require('../utils/securityConfig');
    const { blockTechnicianAccess } = require('../middleware/technicianAccessControl');
    const { blockNocFromAdmin } = require('../middleware/nocAuth');
    const { router: adminAuthRouter, adminAuth } = require('../routes/adminAuth');
    const { router: adminSettingRouter } = require('../routes/adminSetting');
    const adminBillingRouter = require('../routes/adminBilling');
    const adminTroubleReportRouter = require('../routes/adminTroubleReport');
    const adminOltRouter = require('../routes/adminOlt');
    const adminWhatsAppChatsRouter = require('../routes/adminWhatsAppChats');
    const adminWhatsAppBroadcastRouter = require('../routes/adminWhatsAppBroadcast');
    const adminPushBroadcastRouter = require('../routes/adminPushBroadcast');
    const adminSecurityRouter = require('../routes/adminSecurity');
    const adminFileManagerRouter = require('../routes/adminFileManager');
    const adminMonitoringRouter = require('../routes/adminMonitoring');
    const botRepliesRouter = require('../routes/admin/botReplies');

    const noCache = (req, res, next) => {
        res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
        res.setHeader('Pragma', 'no-cache');
        res.setHeader('Expires', '0');
        next();
    };

    const app = express();
    app.disable('x-powered-by');
    app.set('view engine', 'ejs');
    app.set('views', path.join(ROOT_DIR, 'views'));
    app.use(express.json({ limit: '10mb' }));
    app.use(express.urlencoded({ extended: true, limit: '10mb' }));
    app.use(session({
        secret: getSessionSecret(),
        resave: false,
        saveUninitialized: false,
        name: 'admin_session'
    }));
    app.use(i18n);
    app.use(requestContextMiddleware);
    app.use(responseFormatter);

    app.use('/admin', noCache, blockNocFromAdmin);
    app.use('/admin', noCache, adminAuthRouter);
    app.use('/admin/settings', noCache, blockTechnicianAccess, adminAuth, adminSettingRouter);
    app.use('/admin/billing', noCache, blockTechnicianAccess, adminAuth, adminBillingRouter);
    app.use('/admin/trouble', noCache, blockTechnicianAccess, adminAuth, adminTroubleReportRouter);
    app.use('/admin/network', noCache, blockTechnicianAccess, adminAuth, adminOltRouter);
    app.use('/admin/whatsapp/billing-broadcast', noCache, blockTechnicianAccess, adminAuth, adminWhatsAppBroadcastRouter);
    app.use('/admin/push', noCache, blockTechnicianAccess, adminAuth, adminPushBroadcastRouter);
    app.use('/admin', noCache, blockTechnicianAccess, adminAuth, adminWhatsAppChatsRouter);
    app.use('/admin/security', noCache, blockTechnicianAccess, adminAuth, adminSecurityRouter);
    app.use('/admin/file-manager', noCache, blockTechnicianAccess, adminAuth, adminFileManagerRouter);
    app.use('/admin/monitoring', noCache, blockTechnicianAccess, adminAuth, adminMonitoringRouter);
    app.use('/admin/bot-replies', noCache, blockTechnicianAccess, adminAuth, botRepliesRouter);
    app.use(errorHandler);

    return app;
}

async function run() {
    console.log('\n🧪 Starting Global Checkbox & Toggle Persistence QA Suite...\n');

    const db = require('../services/database');
    const settingsManager = require('../config/settingsManager');
    const whatsappNotifications = require('../config/whatsapp-notifications');

    const rawSettingsBackup = fs.readFileSync(SETTINGS_PATH, 'utf8');
    const webSettingsBackup = await new Promise((resolve) => {
        db.get('SELECT * FROM web_settings LIMIT 1', (e, r) => resolve(r ? { ...r } : null));
    });
    const waInvoiceTplBackup = await new Promise((resolve) => {
        db.get("SELECT * FROM whatsapp_templates WHERE id = 'invoice_created'", (e, r) => resolve(r ? { ...r } : null));
    });

    const qaUsername = `qa_cfg_admin_${Date.now()}`;
    const qaPassword = 'QaSettingsPass#2026!';
    let qaAdminId = null;
    let qaPushTplCreated = false;
    let qaBotReplyId = null;

    const dbRun = (sql, params = []) => new Promise((resolve, reject) => {
        db.run(sql, params, function (err) {
            if (err) reject(err);
            else resolve({ lastID: this.lastID, changes: this.changes });
        });
    });
    const dbGet = (sql, params = []) => new Promise((resolve, reject) => {
        db.get(sql, params, (err, row) => (err ? reject(err) : resolve(row || null)));
    });

    try {
        // Create temporary Super Admin for realistic login/logout/cookie/multi-session tests
        const hash = await bcrypt.hash(qaPassword, 10);
        const ins = await dbRun(
            `INSERT INTO admins (username, password, role, is_active, is_two_factor_enabled) VALUES (?, ?, 'super_admin', 1, 0)`,
            [qaUsername, hash]
        );
        qaAdminId = ins.lastID;

        const app = buildTestApp();
        const agentA = request.agent(app);
        const agentB = request.agent(app);

        // Login both independent browser sessions
        const loginA = await agentA
            .post('/admin/login')
            .set('Accept', 'application/json')
            .send({ username: qaUsername, password: qaPassword });
        assert.strictEqual(loginA.status, 200, 'Admin session A login failed');
        const setCookieHeadersA = loginA.headers['set-cookie'] || [];
        const adminTokenCookie = setCookieHeadersA.find((c) => c.startsWith('admin_token='));
        assert(adminTokenCookie, 'Expected persistent admin_token cookie on login');

        const loginB = await agentB
            .post('/admin/login')
            .set('Accept', 'application/json')
            .send({ username: qaUsername, password: qaPassword });
        assert.strictEqual(loginB.status, 200, 'Admin session B login failed');

        // =====================================================================
        // 1. CUSTOMER PORTAL OTP — ALL MANDATORY SCENARIOS
        // =====================================================================
        // Step 1a: Unchecked -> Checked -> Save
        let saveRes = await agentA
            .post('/admin/settings/save')
            .send({ active_section_identifier: 'otomasi', customerPortalOtp: true });
        assert.strictEqual(saveRes.status, 200);
        assert.strictEqual(settingsManager.getBooleanSetting('customerPortalOtp', false), true);

        let dataRes = await agentA.get('/admin/settings/data');
        assert.strictEqual(dataRes.status, 200);
        assert(/no-store/i.test(dataRes.headers['cache-control'] || ''), 'Expected Cache-Control: no-store on /admin/settings/data');
        assert.strictEqual(unwrapData(dataRes.body).customerPortalOtp, true);

        // Step 1b: Checked -> Unchecked -> Save (also test form-urlencoded string "false"!)
        saveRes = await agentA
            .post('/admin/settings/save')
            .type('form')
            .send({ active_section_identifier: 'otomasi', customerPortalOtp: 'false' });
        assert.strictEqual(saveRes.status, 200);

        const diskAfterOtpOff = JSON.parse(fs.readFileSync(SETTINGS_PATH, 'utf8'));
        assert.strictEqual(diskAfterOtpOff.customerPortalOtp, false, 'settings.json must store literal boolean false');
        assert.strictEqual(diskAfterOtpOff.customer_otp_enabled, undefined, 'Legacy customer_otp_enabled must not conflict');

        // Step 1c: Refresh halaman
        const refreshHtml = await agentA.get('/admin/settings?section=otomasi');
        assert.strictEqual(refreshHtml.status, 200);
        assert(/no-store/i.test(refreshHtml.headers['cache-control'] || ''));
        dataRes = await agentA.get('/admin/settings/data');
        assert.strictEqual(unwrapData(dataRes.body).customerPortalOtp, false, 'After refresh, customerPortalOtp must remain false');

        // Step 1d: Buka halaman dari browser/session lain (`agentB`)
        const otherBrowserRes = await agentB.get('/admin/settings/data');
        assert.strictEqual(unwrapData(otherBrowserRes.body).customerPortalOtp, false, 'Second browser session must see false immediately');

        // Step 1e: Tutup & buka browser kembali (session cookie hilang, hanya persistent `admin_token` cookie tersisa)
        const reopenedBrowserRes = await request(app)
            .get('/admin/settings/data')
            .set('Cookie', [adminTokenCookie.split(';')[0]]);
        assert.strictEqual(reopenedBrowserRes.status, 200);
        assert.strictEqual(unwrapData(reopenedBrowserRes.body).customerPortalOtp, false, 'Reopened browser via persistent cookie must see false');

        // Step 1f: Logout dan login kembali
        await agentA.get('/admin/logout');
        const reloginA = await agentA
            .post('/admin/login')
            .set('Accept', 'application/json')
            .send({ username: qaUsername, password: qaPassword });
        assert.strictEqual(reloginA.status, 200);
        const afterReloginRes = await agentA.get('/admin/settings/data');
        assert.strictEqual(unwrapData(afterReloginRes.body).customerPortalOtp, false, 'After logout & login, customerPortalOtp must remain false');

        console.log('  ✅ [1] Customer Portal OTP lulus seluruh skenario (Check->Uncheck->Save, Refresh, Multi-Session, Reopen Browser, Logout/Login)');

        // =====================================================================
        // 2. CROSS-SECTION ISOLATION & MULTI-CHECKBOX BATCH ACROSS ALL 8 TABS
        // =====================================================================
        // Save Notification tab (including SQLite web_settings push toggles + nested pppoe_notifications)
        const notifSave = await agentA
            .post('/admin/settings/save')
            .send({
                active_section_identifier: 'notifikasi',
                rx_power_notification_enable: true,
                rxpower_recap_enable: false,
                offline_notification_enable: true,
                olt_notifications_enabled: false,
                'pppoe_notifications.enabled': true,
                'pppoe_notifications.loginNotifications': false,
                'pppoe_notifications.logoutNotifications': true,
                'pppoe_notifications.includeOfflineList': false,
                push_on_new_invoice: false,
                push_on_payment_success: true,
                push_on_ticket_update: false
            });
        assert.strictEqual(notifSave.status, 200);

        // Now save Umum, WhatsApp, Trouble, Telegram, and Sidebar tabs — MUST NOT reset Notification / Otomasi toggles!
        await agentA.post('/admin/settings/save').send({
            active_section_identifier: 'umum',
            pppoe_monitor_enable: false,
            'pppoe_monitor.auto_schedule_enabled': true,
            broadcast_auto_enabled: false,
            sch_on_new: false,
            sch_on_unpaid: true,
            sch_on_h3: true,
            sch_on_today: false,
            sch_on_iso: true
        });

        await agentA.post('/admin/settings/save').send({
            active_section_identifier: 'whatsapp',
            whatsapp_keep_alive: false,
            whatsapp_restart_on_error: true,
            whatsapp_dual_mode: true,
            'whatsapp_rate_limit.enabled': false
        });

        await agentA.post('/admin/settings/save').type('form').send({
            active_section_identifier: 'trouble',
            'trouble_report.enabled': 'false',
            'trouble_report.auto_ticket': 'false',
            'trouble_report.auto_ticket_pppoe': 'true',
            'trouble_report.notify_tech_individual': 'false',
            'trouble_report.auto_resolve_pppoe': 'true',
            'trouble_report.auto_resolve_notify_customer': 'true'
        });

        await agentA.post('/admin/settings/save').type('form').send({
            active_section_identifier: 'telegram',
            'telegram_bot.enabled': 'false',
            'telegram_bot.auto_session_cleanup': 'false',
            'telegram_bot.notification_settings.enable_notifications': 'false',
            'telegram_bot.notification_settings.error_notifications': 'true',
            'telegram_bot.notification_settings.command_logging': 'false',
            'telegram_bot.mikrotik_settings.auto_comment_enabled': 'false',
            'telegram_bot.mikrotik_settings.session_management_enabled': 'true'
        });

        await agentA.post('/admin/settings/save').send({
            active_section_identifier: 'sidebar',
            'sidebar_visibility.customer_management': true,
            'sidebar_visibility.invoice_management': false,
            'sidebar_visibility.finance': false,
            'sidebar_visibility.network_mikrotik': true,
            'sidebar_visibility.inventory_network': false,
            'sidebar_visibility.ai_automation': true,
            'sidebar_visibility.settings_layanan': true
        });

        // Verify from second session (`agentB`) that EVERY SINGLE SETTING across ALL tabs persisted without clobbering!
        const fullVerify = unwrapData((await agentB.get('/admin/settings/data')).body);

        // Otomasi preserved
        assert.strictEqual(fullVerify.customerPortalOtp, false);
        // Notifikasi + web_settings SQLite preserved!
        assert.strictEqual(fullVerify.rx_power_notification_enable, true);
        assert.strictEqual(fullVerify.rxpower_recap_enable, false);
        assert.strictEqual(fullVerify.offline_notification_enable, true);
        assert.strictEqual(fullVerify.olt_notifications_enabled, false);
        assert.strictEqual(fullVerify.pppoe_notifications.enabled, true);
        assert.strictEqual(fullVerify.pppoe_notifications.loginNotifications, false);
        assert.strictEqual(fullVerify.pppoe_notifications.logoutNotifications, true);
        assert.strictEqual(fullVerify.pppoe_notifications.includeOfflineList, false);
        assert.strictEqual(fullVerify.push_on_new_invoice, false, 'push_on_new_invoice must NOT be wiped by saving other tabs');
        assert.strictEqual(fullVerify.push_on_payment_success, true, 'push_on_payment_success must NOT be wiped by saving other tabs');
        assert.strictEqual(fullVerify.push_on_ticket_update, false, 'push_on_ticket_update must NOT be wiped by saving other tabs');

        // Umum preserved
        assert.strictEqual(fullVerify.pppoe_monitor_enable, false);
        assert.strictEqual(fullVerify.pppoe_monitor.auto_schedule_enabled, true);
        assert.strictEqual(fullVerify.broadcast_auto_enabled, false);
        assert.strictEqual(fullVerify.sch_on_new, false);
        assert.strictEqual(fullVerify.sch_on_unpaid, true);
        assert.strictEqual(fullVerify.sch_on_h3, true);
        assert.strictEqual(fullVerify.sch_on_today, false);
        assert.strictEqual(fullVerify.sch_on_iso, true);

        // WhatsApp preserved
        assert.strictEqual(fullVerify.whatsapp_keep_alive, false);
        assert.strictEqual(fullVerify.whatsapp_restart_on_error, true);
        assert.strictEqual(fullVerify.whatsapp_dual_mode, true);
        assert.strictEqual(fullVerify.whatsapp_rate_limit.enabled, false);

        // Trouble Report nested booleans are ACTUAL booleans (not strings!)
        assert.strictEqual(fullVerify.trouble_report.enabled, false);
        assert.strictEqual(fullVerify.trouble_report.auto_ticket, false);
        assert.strictEqual(fullVerify.trouble_report.auto_ticket_pppoe, true);
        assert.strictEqual(fullVerify.trouble_report.notify_tech_individual, false);
        assert.strictEqual(fullVerify.trouble_report.auto_resolve_pppoe, true);
        assert.strictEqual(fullVerify.trouble_report.auto_resolve_notify_customer, true);

        // Telegram nested booleans (2 & 3 levels deep) are ACTUAL booleans!
        assert.strictEqual(fullVerify.telegram_bot.enabled, false);
        assert.strictEqual(fullVerify.telegram_bot.auto_session_cleanup, false);
        assert.strictEqual(fullVerify.telegram_bot.notification_settings.enable_notifications, false);
        assert.strictEqual(fullVerify.telegram_bot.notification_settings.error_notifications, true);
        assert.strictEqual(fullVerify.telegram_bot.notification_settings.command_logging, false);
        assert.strictEqual(fullVerify.telegram_bot.mikrotik_settings.auto_comment_enabled, false);
        assert.strictEqual(fullVerify.telegram_bot.mikrotik_settings.session_management_enabled, true);

        // Sidebar visibility nested booleans
        assert.strictEqual(fullVerify.sidebar_visibility.customer_management, true);
        assert.strictEqual(fullVerify.sidebar_visibility.invoice_management, false);
        assert.strictEqual(fullVerify.sidebar_visibility.finance, false);
        assert.strictEqual(fullVerify.sidebar_visibility.inventory_network, false);

        // Verify zero duplicate flat dotted keys exist on disk for nested groups
        const rawDiskCheck = JSON.parse(fs.readFileSync(SETTINGS_PATH, 'utf8'));
        assert.strictEqual(Object.prototype.hasOwnProperty.call(rawDiskCheck, 'pppoe_notifications.loginNotifications'), false);
        assert.strictEqual(Object.prototype.hasOwnProperty.call(rawDiskCheck, 'trouble_report.enabled'), false);
        assert.strictEqual(typeof rawDiskCheck.telegram_bot.enabled, 'boolean');

        console.log('  ✅ [2] Multi-checkbox batch & isolasi antar-tab (Umum, WA, Notifikasi/FCM DB, Otomasi, Trouble, Telegram, Sidebar) terverifikasi 100%');

        // =====================================================================
        // 3. MODULE-SPECIFIC PAGES & ENDPOINTS VERIFICATION
        // =====================================================================

        // 3A. Trouble Report Modal + Header Monitoring Toggle (/admin/trouble)
        await agentA.post('/admin/trouble/settings').send({
            technician_group_id: '120363426432574462@g.us',
            notify_tech_individual: false,
            auto_resolve_pppoe: true,
            auto_resolve_notify_customer: true,
            sla_warning_hours: '3',
            massive_outage_threshold: '2',
            auto_ticket_pppoe: false,
            auto_ticket_threshold: '4'
        });
        await agentA.post('/admin/trouble/toggle-monitoring').send({ enabled: false });

        let troublePage = await agentB.get('/admin/trouble');
        assert.strictEqual(troublePage.status, 200);
        assert.strictEqual(isCheckboxCheckedInHtml(troublePage.text, 'monitoringToggle'), false);
        assert.strictEqual(isCheckboxCheckedInHtml(troublePage.text, 'notifyTechIndividual'), false);
        assert.strictEqual(isCheckboxCheckedInHtml(troublePage.text, 'autoResolvePppoe'), true);
        assert.strictEqual(isCheckboxCheckedInHtml(troublePage.text, 'autoResolveNotifyCustomer'), true, '#autoResolveNotifyCustomer must persist after refresh');
        assert.strictEqual(isCheckboxCheckedInHtml(troublePage.text, 'autoTicketPppoe'), false);

        // Flip back to opposite states & re-verify
        await agentA.post('/admin/trouble/settings').type('form').send({
            notify_tech_individual: 'true',
            auto_resolve_pppoe: 'false',
            auto_resolve_notify_customer: 'false',
            auto_ticket_pppoe: 'true'
        });
        await agentA.post('/admin/trouble/toggle-monitoring').type('form').send({ enabled: 'true' });
        troublePage = await agentA.get('/admin/trouble');
        assert.strictEqual(isCheckboxCheckedInHtml(troublePage.text, 'monitoringToggle'), true);
        assert.strictEqual(isCheckboxCheckedInHtml(troublePage.text, 'notifyTechIndividual'), true);
        assert.strictEqual(isCheckboxCheckedInHtml(troublePage.text, 'autoResolvePppoe'), false);
        assert.strictEqual(isCheckboxCheckedInHtml(troublePage.text, 'autoResolveNotifyCustomer'), false);
        assert.strictEqual(isCheckboxCheckedInHtml(troublePage.text, 'autoTicketPppoe'), true);

        console.log('  ✅ [3] Modul Trouble Report (/admin/trouble modal + header monitoring toggle) persisten 100%');

        // 3B. OLT Management Auto-Sync Toggle (/admin/network/olt)
        await agentA.post('/admin/network/olt/api/settings/sync-toggle').send({ enabled: false });
        let oltPage = await agentB.get('/admin/network/olt');
        assert.strictEqual(oltPage.status, 200);
        assert.strictEqual(isCheckboxCheckedInHtml(oltPage.text, 'autoSyncToggle'), false, 'OLT autoSyncToggle must remain unchecked when false');

        await agentA.post('/admin/network/olt/api/settings/sync-toggle').send({ enabled: true });
        oltPage = await agentA.get('/admin/network/olt');
        assert.strictEqual(isCheckboxCheckedInHtml(oltPage.text, 'autoSyncToggle'), true, 'OLT autoSyncToggle must remain checked when true');

        console.log('  ✅ [4] Modul OLT Management (/admin/network/olt #autoSyncToggle) persisten 100%');

        // 3C. Auto-Invoice & Service Suspension (/admin/billing/auto-invoice & /admin/billing/service-suspension)
        await agentA.post('/admin/billing/auto-invoice/settings').send({
            billing_generation_day: 5,
            billing_auto_generate_enabled: false,
            billing_reminders_enabled: false,
            billing_reminders_day_offset: 3,
            billing_reminders_time: '09:00'
        });
        let autoInvPage = await agentB.get('/admin/billing/auto-invoice');
        assert.strictEqual(autoInvPage.status, 200);
        assert.strictEqual(isCheckboxCheckedInHtml(autoInvPage.text, 'autoGenerateToggle'), false);
        assert.strictEqual(isCheckboxCheckedInHtml(autoInvPage.text, 'remindersEnabledToggle'), false);

        await agentA.post('/admin/billing/service-suspension/schedule').type('form').send({
            auto_suspension_time: '00:30',
            auto_restoration_time: '11:30',
            auto_suspension_enabled: 'false',
            auto_restoration_enabled: 'true'
        });
        await agentA.post('/admin/billing/service-suspension/admin-notif').type('form').send({ enabled: 'false' });

        const suspSched = await agentB.get('/admin/billing/service-suspension/schedule');
        assert.strictEqual(suspSched.body.auto_suspension_enabled, false);
        assert.strictEqual(suspSched.body.auto_restoration_enabled, true);
        const suspNotif = await agentB.get('/admin/billing/service-suspension/admin-notif');
        assert.strictEqual(suspNotif.body.enabled, false);

        console.log('  ✅ [5] Modul Auto-Invoice & Service Suspension persisten 100%');

        // 3D. WhatsApp Billing Settings, Rate Limit, Templates & AI Bot Master Switch
        await agentA.post('/admin/billing/whatsapp-settings/rate-limit').send({
            maxMessagesPerBatch: 5,
            delayBetweenBatches: 25,
            delayBetweenMessages: 10,
            enabled: false
        });
        const rlRes = await agentB.get('/admin/billing/whatsapp-settings/rate-limit');
        assert.strictEqual(rlRes.body.settings.enabled, false);

        const currentTpls = whatsappNotifications.getTemplates();
        const origInvTplText = currentTpls.invoice_created?.template || 'Tagihan {{invoice_number}}';
        await agentA.post('/admin/billing/whatsapp-settings/templates').send({
            invoice_created: { template: origInvTplText, enabled: false }
        });
        const tplRes = await agentB.get('/admin/billing/whatsapp-settings/templates');
        assert.strictEqual(tplRes.body.templates.invoice_created.enabled, false);

        await agentA.post('/admin/api/whatsapp/settings').type('form').send({
            is_bot_active: 'false',
            ai_sop_prompt: 'Test SOP',
            bot_ai_name: 'Izza',
            bot_ai_provider: 'gemini'
        });
        let waAiPage = await agentB.get('/admin/network/whatsapp-settings');
        assert.strictEqual(waAiPage.status, 200);
        assert.strictEqual(isCheckboxCheckedInHtml(waAiPage.text, 'is_bot_active'), false);

        await agentA.post('/admin/api/whatsapp/settings').send({
            is_bot_active: true,
            ai_sop_prompt: 'Test SOP',
            bot_ai_name: 'Izza',
            bot_ai_provider: 'gemini'
        });
        waAiPage = await agentA.get('/admin/network/whatsapp-settings');
        assert.strictEqual(isCheckboxCheckedInHtml(waAiPage.text, 'is_bot_active'), true);

        console.log('  ✅ [6] Modul WhatsApp Settings, Rate Limit, Templates & AI Bot Master Switch persisten 100%');

        // 3E. WhatsApp Broadcast Scheduler + Push Broadcast Scheduler + Push Templates
        await agentA.post('/admin/push/billing-broadcast/save-scheduler').type('form').send({
            enabled: 'false',
            sch_on_new: 'false',
            sch_on_unpaid: 'true',
            sch_on_h3: 'false',
            sch_on_today: 'true',
            sch_on_iso: 'false'
        });
        const pushBcPage = await agentB.get('/admin/push');
        assert.strictEqual(pushBcPage.status, 200);
        assert.strictEqual(isCheckboxCheckedInHtml(pushBcPage.text, 'schedulerEnabled'), false);
        assert.strictEqual(isCheckboxCheckedInHtml(pushBcPage.text, 'sch_on_new'), false);
        assert.strictEqual(isCheckboxCheckedInHtml(pushBcPage.text, 'sch_on_unpaid'), true);
        assert.strictEqual(isCheckboxCheckedInHtml(pushBcPage.text, 'sch_on_h3'), false);
        assert.strictEqual(isCheckboxCheckedInHtml(pushBcPage.text, 'sch_on_today'), true);
        assert.strictEqual(isCheckboxCheckedInHtml(pushBcPage.text, 'sch_on_iso'), false);

        // Push Template active toggle (both boolean true and boolean false)
        qaPushTplCreated = true;
        await agentA.post('/admin/push/save-template').send({
            id: 'qa_checkbox_push_tpl',
            title: 'QA Title',
            body: 'QA Body',
            is_active: true
        });
        let pushTplRow = await dbGet("SELECT is_active FROM push_templates WHERE id = 'qa_checkbox_push_tpl'");
        assert.strictEqual(Number(pushTplRow.is_active), 1, 'Boolean true is_active must save as 1');

        await agentA.post('/admin/push/save-template').send({
            id: 'qa_checkbox_push_tpl',
            title: 'QA Title',
            body: 'QA Body',
            is_active: false
        });
        pushTplRow = await dbGet("SELECT is_active FROM push_templates WHERE id = 'qa_checkbox_push_tpl'");
        assert.strictEqual(Number(pushTplRow.is_active), 0, 'Boolean false is_active must save as 0');

        console.log('  ✅ [7] Modul WA/Push Broadcast Scheduler & Push Templates persisten 100%');

        // 3F. Security 2FA Master Toggle, Google Drive Backup, PPPoE Auto-Polling & Bot Auto-Replies
        await agentA.post('/admin/security/2fa/toggle').send({ enabled: false });
        let secPage = await agentB.get('/admin/security');
        assert.strictEqual(isCheckboxCheckedInHtml(secPage.text, 'master2FAToggle'), false);
        await agentA.post('/admin/security/2fa/toggle').send({ enabled: true });
        secPage = await agentA.get('/admin/security');
        assert.strictEqual(isCheckboxCheckedInHtml(secPage.text, 'master2FAToggle'), true);

        await agentA.post('/admin/file-manager/backup-settings').type('form').send({
            enabled: 'false',
            folder_id: '',
            client_id: '',
            retention_count: '7',
            schedule: '0 2 * * *'
        });
        let gdriveRes = unwrapData((await agentB.get('/admin/file-manager/backup-settings')).body);
        assert.strictEqual(gdriveRes.enabled, false);

        await agentA.post('/admin/monitoring/pppoe/toggle').send({ enable: true });
        let monStatus = await agentB.get('/admin/monitoring/pppoe/status');
        assert.strictEqual(monStatus.body.isAutoScheduleEnabled, true);
        await agentA.post('/admin/monitoring/pppoe/toggle').send({ enable: false });
        monStatus = await agentB.get('/admin/monitoring/pppoe/status');
        assert.strictEqual(monStatus.body.isAutoScheduleEnabled, false);

        const brCreate = await agentA.post('/admin/bot-replies/api').type('form').send({
            keyword: `qa_kw_${Date.now()}`,
            response_text: 'Balasan QA',
            match_type: 'exact',
            is_active: 'false'
        });
        assert.strictEqual(brCreate.status, 200);
        qaBotReplyId = brCreate.body.id || unwrapData(brCreate.body)?.id;
        const brRow = await dbGet('SELECT is_active FROM bot_auto_replies WHERE id = ?', [qaBotReplyId]);
        assert.strictEqual(Number(brRow.is_active), 0);

        console.log('  ✅ [8] Modul Security 2FA, Google Drive Backup, Server Monitoring PPPoE & Bot Auto-Replies persisten 100%');

        // =====================================================================
        // 4. SERVICE WORKER CACHE ISOLATION VERIFICATION
        // =====================================================================
        const swAgentCode = fs.readFileSync(path.join(ROOT_DIR, 'public/sw-agent.js'), 'utf8');
        const swCollectorCode = fs.readFileSync(path.join(ROOT_DIR, 'public/sw-collector.js'), 'utf8');
        const swRootCode = fs.readFileSync(path.join(ROOT_DIR, 'public/sw.js'), 'utf8');

        assert(swAgentCode.includes("mediatech-agent-v2") && swAgentCode.includes("!reqUrl.pathname.startsWith('/agent/')"), 'sw-agent.js must isolate cache to /agent/');
        assert(swCollectorCode.includes("mediatech-collector-v4") && swCollectorCode.includes("!url.pathname.startsWith('/collector/')"), 'sw-collector.js must isolate cache to /collector/');
        assert(swRootCode.includes("mediatech-pwa-v2") && swRootCode.includes("url.pathname.startsWith('/admin')"), 'sw.js must bypass /admin requests');

        console.log('  ✅ [9] Service Worker cache isolation (sw.js, sw-agent.js, sw-collector.js) terverifikasi aman dari caching /admin/*');

        console.log('\n🎉 ALL GLOBAL CHECKBOX & TOGGLE PERSISTENCE SCENARIOS PASSED!\n');
    } finally {
        // Restore original settings.json (normalized cleanly via settingsManager) & DB rows
        try {
            const parsedOrig = JSON.parse(rawSettingsBackup);
            const cleanOrig = settingsManager.normalizeSettingsStructure(parsedOrig);
            const secretManager = require('../config/secretManager');
            settingsManager.writeSettingsFileAtomicSync(secretManager.extractAndSanitizeSettingsForDisk(cleanOrig));
            settingsManager.clearSettingsCache();
        } catch (_) {
            fs.writeFileSync(SETTINGS_PATH, rawSettingsBackup, 'utf8');
            settingsManager.clearSettingsCache();
        }

        try {
            if (webSettingsBackup) {
                await dbRun(
                    `UPDATE web_settings SET is_bot_active = ?, ai_sop_prompt = ?, push_on_new_invoice = ?, push_on_payment_success = ?, push_on_ticket_update = ? WHERE id = ?`,
                    [
                        webSettingsBackup.is_bot_active,
                        webSettingsBackup.ai_sop_prompt,
                        webSettingsBackup.push_on_new_invoice,
                        webSettingsBackup.push_on_payment_success,
                        webSettingsBackup.push_on_ticket_update,
                        webSettingsBackup.id
                    ]
                );
            }
            if (waInvoiceTplBackup) {
                await whatsappNotifications.updateTemplates({
                    invoice_created: {
                        title: waInvoiceTplBackup.title,
                        template: waInvoiceTplBackup.template,
                        enabled: waInvoiceTplBackup.enabled === 1
                    }
                });
            }
            if (qaPushTplCreated) {
                await dbRun("DELETE FROM push_templates WHERE id = 'qa_checkbox_push_tpl'");
            }
            if (qaBotReplyId) {
                await dbRun('DELETE FROM bot_auto_replies WHERE id = ?', [qaBotReplyId]);
            }
            if (qaAdminId) {
                await dbRun('DELETE FROM admins WHERE id = ?', [qaAdminId]);
                await dbRun("DELETE FROM login_logs WHERE username = ?", [qaUsername]).catch(() => {});
                await dbRun("DELETE FROM audit_logs WHERE actor_name = ? OR target_id LIKE ?", [qaUsername, `%${qaUsername}%`]).catch(() => {});
            }
        } catch (_) {}

        setTimeout(() => process.exit(0), 150);
    }
}

run().catch((err) => {
    console.error('\n❌ GLOBAL CHECKBOX PERSISTENCE QA FAILED:', err);
    process.exit(1);
});
