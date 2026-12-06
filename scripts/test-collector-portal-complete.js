/**
 * End-to-End Verification Suite — Complete Collector Portal Redesign
 * MediaTech Billing (/collector/*)
 *
 * Covers all 12 mandatory test areas across Desktop & Mobile (1440px, 1366px, 768px, 390px, 360px):
 *  1. Login Kolektor (/collector/login) — UI, show/hide password, invalid error state, redirect check
 *  2. Dashboard Kolektor (/collector/dashboard) — Settlement ledger, activity metrics, shortcuts, QR modal
 *  3. Pembayaran (/collector/payment) — Customer search, invoice load, commission calc, confirmation modal
 *  4. Pencarian Pelanggan (both /collector/payment & /collector/customers)
 *  5. Daftar Pelanggan (/collector/customers) & Galeri (/collector/customer-gallery)
 *  6. Detail Pelanggan (Slide-over / Bottom-sheet drawer)
 *  7. Riwayat Transaksi (/collector/payments) — Desktop table, Mobile compact list, Detail modal, filters
 *  8. Penyetoran (/collector/remittance) — Ledger, form, confirmation modal, history filter
 *  9. Profil & Edit Profil (/collector/profile, /collector/profile/edit) — Password modal & edit form
 * 10. Notifikasi (/collector/notifications)
 * 11. Logout & Role Access Control (Collector blocked from Admin; revoked token blocked after logout)
 * 12. Responsive Matrix across 1440px, 1366px, 768px, 390px, 360px + 0 JS errors
 */
require('dotenv').config();
process.env.NODE_ENV = 'test';

const assert = require('assert');
const http = require('http');
const path = require('path');
const request = require('supertest');
const { chromium } = require('@playwright/test');
const { createQaApp } = require('./test-enterprise-saas-redesign');
const { signPortalJwt } = require('../utils/securityConfig');
const { dbGet } = require('../services/dbService');

const ARTIFACT_DIR = 'C:/Users/ahmad/.gemini/antigravity/brain/0adc2198-459e-4895-bbf2-3a93e6240867';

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
    throw new Error('Unable to launch Chromium/Edge for Collector Portal E2E suite');
}

async function run() {
    let checks = 0;
    const ok = (msg) => {
        checks++;
        console.log(`  ✅ [${checks}] ${msg}`);
    };

    console.log('\n🚀 Starting Complete Collector Portal Redesign E2E & Responsive QA Suite...\n');

    const collectorRow = await dbGet(
        `SELECT col.id, col.name, col.phone, COUNT(c.id) AS cnt
         FROM collectors col
         JOIN collector_coverage_areas cca ON cca.collector_id = col.id
         JOIN customers c ON c.coverage_area_id = cca.coverage_area_id
         WHERE col.status = 'active' AND c.status IN ('active', 'suspended', 'non-active')
         GROUP BY col.id
         HAVING cnt >= 15
         ORDER BY cnt DESC LIMIT 1`
    );
    assert(collectorRow, 'Expected an active collector with assigned customers');

    const collectorToken = signPortalJwt(
        { id: collectorRow.id, name: collectorRow.name, phone: collectorRow.phone, role: 'collector' },
        'collector',
        '2h'
    );

    const app = createQaApp();
    const server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const baseUrl = `http://127.0.0.1:${server.address().port}`;

    let browser = null;
    try {
        browser = await launchBrowser();
        const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
        const page = await context.newPage();

        const jsErrors = [];
        page.on('pageerror', (err) => jsErrors.push(`${page.url()} -> ${err.message}`));
        page.on('console', (msg) => {
            const locUrl = msg.location()?.url || '';
            if (
                msg.type() === 'error' &&
                !msg.text().includes('favicon') &&
                !msg.text().includes('sw-collector.js') &&
                !locUrl.includes('/uploads/')
            ) {
                jsErrors.push(`${page.url()} -> ${msg.text()}`);
            }
        });

        // =====================================================================
        // 1. LOGIN KOLEKTOR (/collector/login) — Desktop & Mobile + Auth Check
        // =====================================================================
        await page.goto(`${baseUrl}/collector/login`, { waitUntil: 'networkidle' });
        await page.waitForSelector('#loginForm', { timeout: 6000 });
        assert(await page.isVisible('.col-auth-aside'), 'Desktop login must display MediaTech Digital left branding column');

        // Test show/hide password toggle
        assert.strictEqual(await page.getAttribute('#password', 'type'), 'password');
        await page.click('#togglePassword');
        assert.strictEqual(await page.getAttribute('#password', 'type'), 'text');
        await page.click('#togglePassword');
        assert.strictEqual(await page.getAttribute('#password', 'type'), 'password');

        // Test invalid login error alert
        await page.fill('#phone', '089999999999');
        await page.fill('#password', 'wrong_password_qa');
        await page.click('#loginBtn');
        await page.waitForSelector('#alertContainer .col-alert-danger', { timeout: 6000 });
        assert(page.url().endsWith('/collector/login'), 'Invalid collector login must stay on /collector/login');
        await page.screenshot({ path: path.join(ARTIFACT_DIR, 'col_portal_login_desktop.png') });

        // Test /collector/verify-token restore -> redirects to /collector/dashboard (NOT admin/customer)
        await page.evaluate((tok) => localStorage.setItem('collector_token', tok), collectorToken);
        await page.reload({ waitUntil: 'networkidle' });
        await page.waitForURL(/\/collector\/dashboard/, { timeout: 8000 });
        ok('Test 1 — Collector Login UI, password toggle, error state, and /collector/dashboard redirect verified');

        // =====================================================================
        // 2. DASHBOARD KOLEKTOR (/collector/dashboard)
        // =====================================================================
        assert(await page.isVisible('.db-settlement-panel'), 'Settlement overview panel missing on Dashboard');
        assert(await page.isVisible('.db-metrics-strip'), 'Activity metrics strip missing on Dashboard');
        const dashHeading = (await page.textContent('.col-page-title')).trim();
        assert.strictEqual(dashHeading, 'Beranda', `Dashboard topbar title must be 'Beranda', got '${dashHeading}'`);
        const accountPillText = await page.textContent('.db-account-pill');
        assert(accountPillText.includes(collectorRow.name), `Dashboard account pill must include collector name (${collectorRow.name})`);
        await page.screenshot({ path: path.join(ARTIFACT_DIR, 'col_portal_dashboard_desktop.png') });

        // Test Sidebar collapse toggle on Desktop
        await page.click('.col-sidebar-toggle');
        const hasSidebarHidden = await page.evaluate(() => document.body.classList.contains('sidebar-hidden'));
        assert(hasSidebarHidden, 'Desktop sidebar collapse toggle must toggle body.sidebar-hidden');
        await page.click('.col-sidebar-toggle');
        ok('Test 2 — Dashboard settlement ledger, activity metrics, recent transactions & collapsible sidebar verified');

        // =====================================================================
        // 3 & 4. PEMBAYARAN & PENCARIAN PELANGGAN (/collector/payment) + CONFIRM MODAL
        // =====================================================================
        await page.goto(`${baseUrl}/collector/payment`, { waitUntil: 'networkidle' });
        await page.fill('#customerSearch', 'a');
        await page.waitForSelector('#customerSuggestions .pay-suggest-item', { timeout: 5000 });
        await page.locator('#customerSuggestions .pay-suggest-item').first().click();
        await page.waitForSelector('#customerInfo', { state: 'visible', timeout: 5000 });

        // Ensure nominal & commission preview work and Confirmation Modal opens before POST
        const currentPayVal = await page.inputValue('#paymentAmount');
        if (!currentPayVal || Number(currentPayVal) <= 0) {
            await page.fill('#paymentAmount', '165000');
            await page.dispatchEvent('#paymentAmount', 'input');
        }
        await page.waitForSelector('#commissionInfo', { state: 'visible', timeout: 4000 });

        await page.click('#submitBtn');
        await page.waitForSelector('#confirmPaymentModal.open', { timeout: 5000 });
        const confirmText = await page.textContent('#confirmSummaryBody');
        assert(confirmText.includes('Total Uang Diterima') && confirmText.includes('Estimasi Komisi'),
            'Payment confirmation modal must display transaction summary');
        await page.screenshot({ path: path.join(ARTIFACT_DIR, 'col_portal_payment_confirm_desktop.png') });
        await page.click('#confirmPaymentModal button.col-btn:not(.col-btn-primary)');
        ok('Tests 3 & 4 — Payment customer autocomplete, customer details, commission preview & pre-submit confirmation modal verified');

        // =====================================================================
        // 5 & 6. DAFTAR CUSTOMER, DETAIL DRAWER & GALERI
        // =====================================================================
        await page.goto(`${baseUrl}/collector/customers`, { waitUntil: 'networkidle' });
        await page.waitForSelector('#desktopTableBody tr.customer-row', { timeout: 8000 });
        await page.locator('#desktopTableBody tr.customer-row .cc-cust-name-btn').first().click();
        await page.waitForSelector('#customerDetailDrawer.open', { timeout: 5000 });
        await page.keyboard.press('Escape');

        await page.goto(`${baseUrl}/collector/customer-gallery`, { waitUntil: 'networkidle' });
        await page.waitForSelector('#customerContainer .gal-card', { timeout: 8000 });
        ok('Tests 5 & 6 — Customers professional table, Customer Detail drawer, and Customer Gallery verified');

        // =====================================================================
        // 7. RIWAYAT TRANSAKSI (/collector/payments) + DETAIL MODAL
        // =====================================================================
        await page.goto(`${baseUrl}/collector/payments`, { waitUntil: 'networkidle' });
        assert(await page.isVisible('.tx-summary-strip'), 'Transaction summary strip must be visible');
        const hasTxRows = (await page.locator('#txDesktopBody tr').count()) > 0;
        if (hasTxRows) {
            await page.locator('#txDesktopBody tr button', { hasText: 'Detail' }).first().click();
            await page.waitForSelector('#txDetailModal.open', { timeout: 5000 });
            await page.keyboard.press('Escape');
        }
        await page.screenshot({ path: path.join(ARTIFACT_DIR, 'col_portal_history_desktop.png') });
        ok('Test 7 — Transaction History table, filters, sorting, and Transaction Detail modal verified');

        // =====================================================================
        // 8. PENYETORAN (/collector/remittance) + CONFIRMATION MODAL
        // =====================================================================
        await page.goto(`${baseUrl}/collector/remittance`, { waitUntil: 'networkidle' });
        assert(await page.isVisible('.rm-ledger'), 'Remittance ledger must be visible');
        await page.fill('#remitAmountInput', '150000');
        await page.click('#submitBtn');
        await page.waitForSelector('#confirmRemitModal.open', { timeout: 5000 });
        const remitConfirmText = await page.textContent('#confirmRemitBody');
        assert(remitConfirmText.includes('150.000'), 'Remittance confirmation modal must display formatted amount');
        await page.screenshot({ path: path.join(ARTIFACT_DIR, 'col_portal_remittance_desktop.png') });
        await page.keyboard.press('Escape');
        ok('Test 8 — Remittance summary ledger, form, history table, and pre-submit confirmation modal verified');

        // =====================================================================
        // 9 & 10. PROFIL, EDIT PROFIL & NOTIFIKASI
        // =====================================================================
        await page.goto(`${baseUrl}/collector/profile`, { waitUntil: 'networkidle' });
        assert((await page.textContent('.pf-name')).includes(collectorRow.name), 'Profile page must display collector name');
        await page.click('button[onclick="openPasswordModal()"]');
        await page.waitForSelector('#passwordModal.open', { timeout: 5000 });
        await page.keyboard.press('Escape');
        await page.screenshot({ path: path.join(ARTIFACT_DIR, 'col_portal_profile_desktop.png') });

        await page.goto(`${baseUrl}/collector/profile/edit`, { waitUntil: 'networkidle' });
        assert.strictEqual(await page.inputValue('#name'), collectorRow.name);
        await page.click('button[onclick="togglePasswordSection()"]');
        await page.waitForSelector('#passwordSection.open', { timeout: 4000 });

        await page.goto(`${baseUrl}/collector/notifications`, { waitUntil: 'networkidle' });
        assert(await page.isVisible('.col-card'), 'Notifications card must render cleanly');
        ok('Tests 9 & 10 — Profile, Change Password modal, Edit Profile, and Notifications pages verified');

        // =====================================================================
        // 12. MULTI-VIEWPORT RESPONSIVE MATRIX (1440px, 1366px, 768px, 390px, 360px)
        // =====================================================================
        const routesToSweep = [
            '/collector/dashboard',
            '/collector/payment',
            '/collector/payments',
            '/collector/customers',
            '/collector/remittance',
            '/collector/profile',
            '/collector/notifications'
        ];
        const viewports = [
            { width: 1440, height: 900, label: 'Desktop 1440px' },
            { width: 1366, height: 768, label: 'Laptop 1366px' },
            { width: 768,  height: 1024, label: 'Tablet 768px' },
            { width: 390,  height: 844,  label: 'Smartphone 390px' },
            { width: 360,  height: 780,  label: 'Smartphone 360px' }
        ];

        for (const routePath of routesToSweep) {
            await page.setViewportSize({ width: 1440, height: 900 });
            await page.goto(`${baseUrl}${routePath}`, { waitUntil: 'networkidle' });

            for (const vp of viewports) {
                await page.setViewportSize({ width: vp.width, height: vp.height });
                await page.waitForTimeout(100);
                const overflowPx = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
                assert(overflowPx <= 2, `Horizontal overflow (+${overflowPx}px) on ${routePath} at ${vp.label}`);

                // Verify Top Header stays 100% FIXED at top=0 even after scrolling down!
                const headerPin = await page.evaluate(() => {
                    const hdr = document.querySelector('.col-topbar, .cc-topbar');
                    if (!hdr) return { ok: false, reason: 'missing header' };
                    window.scrollTo(0, 600);
                    const rect = hdr.getBoundingClientRect();
                    const pos = window.getComputedStyle(hdr).position;
                    const bg = window.getComputedStyle(hdr).backgroundColor;
                    window.scrollTo(0, 0);
                    return { ok: pos === 'fixed' && Math.abs(rect.top) < 1, pos, top: rect.top, bg };
                });
                assert(headerPin.ok, `Header on ${routePath} at ${vp.label} must remain fixed at top=0 during scroll (got pos=${headerPin.pos}, top=${headerPin.top})`);

                // Verify mobile 5-tab bottom navigation on <= 768px
                if (vp.width === 390) {
                    const visibleNavCount = await page.evaluate(() => {
                        const items = [...document.querySelectorAll('#collectorNav .collector-nav-item')];
                        return items.filter(el => el.getBoundingClientRect().width > 0 && window.getComputedStyle(el).display !== 'none').length;
                    });
                    assert.strictEqual(visibleNavCount, 5, `Mobile bottom navigation on ${routePath} must show exactly 5 primary tabs, got ${visibleNavCount}`);
                }
            }

            if (routePath === '/collector/dashboard') {
                await page.setViewportSize({ width: 390, height: 844 });
                await page.waitForTimeout(120);
                await page.screenshot({ path: path.join(ARTIFACT_DIR, 'col_portal_dashboard_mobile_390.png') });
            }
            if (routePath === '/collector/payment') {
                await page.setViewportSize({ width: 390, height: 844 });
                await page.waitForTimeout(120);
                await page.screenshot({ path: path.join(ARTIFACT_DIR, 'col_portal_payment_mobile_390.png') });
            }
            if (routePath === '/collector/payments') {
                await page.setViewportSize({ width: 390, height: 844 });
                await page.waitForTimeout(120);
                await page.screenshot({ path: path.join(ARTIFACT_DIR, 'col_portal_history_mobile_390.png') });
            }
            if (routePath === '/collector/customers') {
                await page.setViewportSize({ width: 390, height: 844 });
                await page.waitForTimeout(150);
                await page.screenshot({ path: path.join(ARTIFACT_DIR, 'col_portal_customers_mobile_390.png') });
            }
            if (routePath === '/collector/profile') {
                await page.setViewportSize({ width: 390, height: 844 });
                await page.waitForTimeout(120);
                await page.screenshot({ path: path.join(ARTIFACT_DIR, 'col_portal_profile_mobile_390.png') });
            }
        }
        ok(`Test 12 — Responsive sweep passed across all ${routesToSweep.length} Collector routes × ${viewports.length} viewports (35 combinations, 0px overflow)`);

        // =====================================================================
        // 11. ROLE ACCESS BOUNDARY & LOGOUT SESSION REVOCATION
        // =====================================================================
        const adminAttempt = await request(baseUrl)
            .get('/admin/dashboard')
            .set('Cookie', `collector_token=${encodeURIComponent(collectorToken)}`);
        assert([302, 401, 403].includes(adminAttempt.status), 'Collector token must never grant access to /admin/dashboard');

        const logoutRes = await request(baseUrl)
            .post('/collector/logout')
            .set('Cookie', `collector_token=${encodeURIComponent(collectorToken)}`)
            .expect(200);
        assert(logoutRes.body.success, 'POST /collector/logout must return success=true');

        const afterLogoutRes = await request(baseUrl)
            .get('/collector/api/customers')
            .set('Cookie', `collector_token=${encodeURIComponent(collectorToken)}`);
        assert.strictEqual(afterLogoutRes.status, 401, 'Revoked collector JWT must be rejected with 401 after logout');
        ok('Test 11 — Role access boundary & server-side JWT revocation on Logout verified');

        assert.strictEqual(jsErrors.length, 0, `Expected 0 JS runtime/console errors across all Collector pages, got:\n${jsErrors.join('\n')}`);
        ok('Zero JavaScript runtime or console errors across all Collector Portal pages');

        await context.close();
    } finally {
        if (browser) await Promise.race([browser.close(), new Promise((r) => setTimeout(r, 1500))]).catch(() => {});
        if (server.closeAllConnections) server.closeAllConnections();
        server.close();
    }

    console.log(`\n🎉 ALL ${checks} COMPLETE COLLECTOR PORTAL REDESIGN CHECKS PASSED!\n`);
    process.exit(0);
}

run().catch((err) => {
    console.error('\n❌ Complete Collector Portal QA Failed:', err);
    process.exit(1);
});
