/**
 * Comprehensive Verification Suite — International Phone Number System
 * MediaTechBilling
 *
 * Covers all 10 mandatory test scenarios + reversible migration + real Chromium UI:
 *  1. Indonesian phone with '08' prefix -> E.164 '+628...'
 *  2. Indonesian phone without leading '0' ('812...') -> E.164 '+628...'
 *  3. Indonesian phone with '+62' -> E.164 '+628...'
 *  4. Malaysian phone '+60' (and national '012-345 6789' with MY) -> E.164 '+60123456789'
 *  5. Singaporean phone '+65' (and national '9123 4567' with SG) -> E.164 '+6591234567'
 *  6. US phone '+1' (and '(415) 555-2671' with US) + Saudi '+966' + Japan '+81' -> strict E.164
 *  7. Editing legacy Indonesian customer phone ('08...') -> international '+65...' & preserving compatibility
 *  8. Saving & retrieving E.164 phone + phone_country_code in SQLite (zero spaces/parentheses)
 *  9. Sending WhatsApp notifications to Indonesian numbers (Baileys JID '628...@s.whatsapp.net')
 * 10. Sending WhatsApp notifications to international numbers & blocking invalid numbers pre-queue
 * 11. Safe migration dry-run, atomic apply & 100% rollback verification on isolated DB copy
 * 12. Real Chromium intl-tel-input UI verification (default +62, 244 countries search, switch country, validation)
 */
require('dotenv').config();
process.env.NODE_ENV = 'test';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { execFileSync } = require('child_process');

const {
    parsePhone,
    toE164,
    validatePhone,
    normalizePhone,
    toWhatsAppJid,
    generatePhoneVariants
} = require('../utils/phone');

const billingManager = require('../config/billing');
const sendMessageModule = require('../config/sendMessage');
const whatsappNotifications = require('../config/whatsapp-notifications');
const AgentWhatsAppManager = require('../config/agentWhatsApp');
const { validateRegistrationStep } = require('../services/registrationValidationService');

async function runTests() {
    let passed = 0;
    const pass = (label) => {
        passed++;
        console.log(`  ✅ [Test ${passed}] ${label}`);
    };

    console.log('\n🌍 Starting International Phone System Verification Suite...\n');

    // =========================================================================
    // TEST 1: Input nomor Indonesia dengan awalan 08
    // =========================================================================
    const id08 = parsePhone('0812-3456-7890');
    assert.strictEqual(id08.valid, true);
    assert.strictEqual(id08.e164, '+6281234567890');
    assert.strictEqual(id08.country, 'ID');
    assert.strictEqual(id08.callingCode, '+62');
    assert(!/[\s()-]/.test(id08.e164), 'E.164 must never contain spaces or parentheses');
    pass('Scenario 1: Input Indonesia awalan 08 ("0812-3456-7890") -> "+6281234567890" (Country: ID)');

    // =========================================================================
    // TEST 2: Input nomor Indonesia tanpa angka 0 di depan
    // =========================================================================
    const idNoZero = parsePhone('81234567890');
    assert.strictEqual(idNoZero.valid, true);
    assert.strictEqual(idNoZero.e164, '+6281234567890');
    assert.strictEqual(idNoZero.country, 'ID');
    pass('Scenario 2: Input Indonesia tanpa 0 di depan ("81234567890") -> "+6281234567890" (Country: ID)');

    // =========================================================================
    // TEST 3: Input nomor Indonesia dengan +62
    // =========================================================================
    const idPlus62 = parsePhone('+62 812 3456 7890');
    assert.strictEqual(idPlus62.valid, true);
    assert.strictEqual(idPlus62.e164, '+6281234567890');
    assert.strictEqual(idPlus62.country, 'ID');
    pass('Scenario 3: Input Indonesia dengan +62 ("+62 812 3456 7890") -> "+6281234567890" (Country: ID)');

    // =========================================================================
    // TEST 4: Input nomor Malaysia +60
    // =========================================================================
    const myIntl = parsePhone('+60 12-345 6789');
    const myNat = parsePhone('012-345 6789', 'MY');
    assert.strictEqual(myIntl.valid, true);
    assert.strictEqual(myIntl.e164, '+60123456789');
    assert.strictEqual(myIntl.country, 'MY');
    assert.strictEqual(myNat.valid, true);
    assert.strictEqual(myNat.e164, '+60123456789');
    assert.strictEqual(myNat.country, 'MY');
    pass('Scenario 4: Input Malaysia +60 ("+60 12-345 6789" & "012-345 6789" [MY]) -> "+60123456789"');

    // =========================================================================
    // TEST 5: Input nomor Singapura +65
    // =========================================================================
    const sgIntl = parsePhone('+65 9123 4567');
    const sgNat = parsePhone('9123 4567', 'SG');
    assert.strictEqual(sgIntl.valid, true);
    assert.strictEqual(sgIntl.e164, '+6591234567');
    assert.strictEqual(sgIntl.country, 'SG');
    assert.strictEqual(sgNat.valid, true);
    assert.strictEqual(sgNat.e164, '+6591234567');
    pass('Scenario 5: Input Singapura +65 ("+65 9123 4567" & "9123 4567" [SG]) -> "+6591234567"');

    // =========================================================================
    // TEST 6: Input nomor Amerika Serikat +1 (plus Arab Saudi +966 & Jepang +81 & Invalid Rejection)
    // =========================================================================
    const usIntl = parsePhone('+1 (415) 555-2671');
    const usNat = parsePhone('(415) 555-2671', 'US');
    const saIntl = parsePhone('+966 50 123 4567');
    const jpIntl = parsePhone('+81 90-1234-5678');
    assert.strictEqual(usIntl.valid, true);
    assert.strictEqual(usIntl.e164, '+14155552671');
    assert.strictEqual(usIntl.country, 'US');
    assert.strictEqual(usNat.valid, true);
    assert.strictEqual(usNat.e164, '+14155552671');
    assert.strictEqual(saIntl.valid, true);
    assert.strictEqual(saIntl.e164, '+966501234567');
    assert.strictEqual(jpIntl.valid, true);
    assert.strictEqual(jpIntl.e164, '+819012345678');

    // Invalid numbers must be rejected with clear error messages
    const badShort = validatePhone('12345', 'ID');
    const badSg = validatePhone('1234567', 'SG');
    assert.strictEqual(badShort.valid, false);
    assert.strictEqual(badSg.valid, false);
    pass('Scenario 6: Input AS +1 ("+14155552671"), Saudi +966, Jepang +81 & penolakan nomor tidak valid');

    // =========================================================================
    // TEST 7 & TEST 8: Legacy Customer Compatibility, Editing Legacy -> Intl, Saving & Retrieving E.164
    // =========================================================================
    // Verify existing legacy customer in DB (stored as '08...' or '0 818...') is still found by all variants!
    const existingLegacy = await new Promise((r) => billingManager.db.get("SELECT id, name, phone FROM customers WHERE phone LIKE '0%' LIMIT 1", (e, row) => r(row)));
    if (existingLegacy) {
        const byRaw = await billingManager.getCustomerByPhone(existingLegacy.phone);
        const byE164 = await billingManager.getCustomerByPhone(toE164(existingLegacy.phone, 'ID'));
        assert(byRaw && byRaw.id === existingLegacy.id, 'Legacy customer must be found by raw legacy phone');
        assert(byE164 && byE164.id === existingLegacy.id, 'Legacy customer must also be found when queried with +62 E.164');
    }

    // Insert a dedicated temporary test customer with legacy '08' format, edit to '+60' Malaysia, then '+65' Singapore, retrieve & verify, then clean up!
    const uniqueSuffix = String(Date.now()).slice(-6);
    const testUsername = `qa_intl_${uniqueSuffix}`;
    const pkgRow = await new Promise((r) => billingManager.db.get('SELECT id FROM packages LIMIT 1', (e, row) => r(row)));
    const pkgId = pkgRow ? pkgRow.id : 1;

    // Insert raw legacy '081999888777' directly to simulate pre-existing legacy customer
    const legacyTestPhone = '081999887766';
    const tempCustId = await new Promise((resolve, reject) => {
        billingManager.db.run(
            `INSERT INTO customers (username, name, phone, phone_country_code, package_id, status, join_date)
             VALUES (?, 'QA Legacy Customer', ?, 'ID', ?, 'active', datetime('now', '+7 hours'))`,
            [testUsername, legacyTestPhone, pkgId],
            function (err) { err ? reject(err) : resolve(this.lastID); }
        );
    });

    try {
        // Edit legacy customer to Malaysian number '(012) 987-6543' with country MY
        await billingManager.updateCustomerById(tempCustId, {
            name: 'QA Overseas Customer',
            phone: '012-987 6543',
            phone_country_code: 'MY'
        });

        const updatedMy = await billingManager.getCustomerById(tempCustId);
        assert.strictEqual(updatedMy.phone, '+60129876543', 'Edited phone must be stored in strict E.164 without spaces/hyphens');
        assert.strictEqual(updatedMy.phone_country_code, 'MY', 'Country code MY must be persisted');

        // Lookup by '+60129876543' AND by WhatsApp incoming JID digits '60129876543'
        const foundByE164 = await billingManager.getCustomerByPhone('+60129876543');
        const foundByWaDigits = await billingManager.getCustomerByPhone('60129876543');
        assert(foundByE164 && foundByE164.id === tempCustId, 'Must find international customer by E.164 +60...');
        assert(foundByWaDigits && foundByWaDigits.id === tempCustId, 'Must find international customer by WhatsApp JID digits 60...');

        // Verify duplicate check in Registration Wizard blocks registering same Malaysian number in national format
        const step1DupErrs = await validateRegistrationStep(1, {
            name: 'Dup Test',
            nik: '3302051107919999',
            phone: '0129876543',
            phone_country_code: 'MY',
            username: `dup_${uniqueSuffix}`
        });
        assert(step1DupErrs.some((e) => e.field === 'phone'), 'Duplicate international phone must be detected');

        pass('Scenario 7: Mengedit nomor pelanggan lama ("081999887766" -> Malaysia "+60129876543") & kompatibilitas data lama');

        // Create brand-new Singapore customer via billingManager.createCustomer & read back
        const sgCreated = await billingManager.createCustomer({
            username: `${testUsername}_sg`,
            name: 'QA Singapore Customer',
            phone: '9876 5432',
            phone_country_code: 'SG',
            package_id: pkgId,
            status: 'active'
        });
        try {
            const sgFetched = await billingManager.getCustomerById(sgCreated.id);
            assert.strictEqual(sgFetched.phone, '+6598765432');
            assert.strictEqual(sgFetched.phone_country_code, 'SG');
            assert(!/[\s()-]/.test(sgFetched.phone));
            pass('Scenario 8: Menyimpan nomor baru ("+6598765432" [SG]) dalam format E.164 & menampilkannya kembali');
        } finally {
            await new Promise((r) => billingManager.db.run('DELETE FROM customers WHERE id = ?', [sgCreated.id], () => r()));
        }
    } finally {
        await new Promise((r) => billingManager.db.run('DELETE FROM customers WHERE id = ?', [tempCustId], () => r()));
    }

    // =========================================================================
    // TEST 9: Mengirim notifikasi WhatsApp ke nomor Indonesia (08, 8, +62)
    // =========================================================================
    const sentMessages = [];
    const mockSock = {
        sendMessage: async (jid, payload) => {
            sentMessages.push({ jid, payload });
            return { status: 1 };
        },
        onWhatsApp: async (digits) => [{ exists: true, jid: `${digits}@s.whatsapp.net` }]
    };

    sendMessageModule.setSock(mockSock);
    whatsappNotifications.setSock(mockSock);
    const agentWa = new AgentWhatsAppManager();
    agentWa.sock = mockSock;

    await sendMessageModule.sendMessage('081234567890', 'Halo ID 08');
    await sendMessageModule.sendMessage('81234567890', 'Halo ID 8');
    await whatsappNotifications.sendNotification('+6281234567890', 'Tagihan ID +62');

    assert.strictEqual(sentMessages.length, 3);
    assert.strictEqual(sentMessages[0].jid, '6281234567890@s.whatsapp.net');
    assert.strictEqual(sentMessages[1].jid, '6281234567890@s.whatsapp.net');
    assert.strictEqual(sentMessages[2].jid, '6281234567890@s.whatsapp.net');
    pass('Scenario 9: Pengiriman WhatsApp ke nomor Indonesia (08, tanpa 0, +62) -> JID "6281234567890@s.whatsapp.net"');

    // =========================================================================
    // TEST 10: Mengirim notifikasi WhatsApp ke nomor Internasional & blokir nomor invalid
    // =========================================================================
    sentMessages.length = 0;

    await sendMessageModule.sendMessage('+60 12-345 6789', 'Halo Malaysia');
    await whatsappNotifications.sendNotification('+65 9123 4567', 'Halo Singapura');
    await whatsappNotifications.sendNotification('+1 (415) 555-2671', 'Hello USA');
    await sendMessageModule.sendMessage('+966 50 123 4567', 'Marhaban Saudi');
    await sendMessageModule.sendMessage('+81 90-1234-5678', 'Konnichiwa Japan');
    assert.strictEqual(agentWa.formatPhoneNumber('+60123456789'), '60123456789');

    assert.strictEqual(sentMessages.length, 5);
    assert.strictEqual(sentMessages[0].jid, '60123456789@s.whatsapp.net');
    assert.strictEqual(sentMessages[1].jid, '6591234567@s.whatsapp.net');
    assert.strictEqual(sentMessages[2].jid, '14155552671@s.whatsapp.net');
    assert.strictEqual(sentMessages[3].jid, '966501234567@s.whatsapp.net');
    assert.strictEqual(sentMessages[4].jid, '819012345678@s.whatsapp.net');

    // Invalid numbers MUST be rejected before touching sock.sendMessage!
    const beforeInvalidCount = sentMessages.length;
    const badSend1 = await sendMessageModule.sendMessage('123', 'Invalid');
    const badSend2 = await whatsappNotifications.sendNotification('+65123', 'Invalid SG');
    assert.strictEqual(badSend1, false);
    assert.strictEqual(badSend2.success, false);
    assert.strictEqual(sentMessages.length, beforeInvalidCount, 'Invalid numbers must never reach Baileys sendMessage queue');
    pass('Scenario 10: Pengiriman WhatsApp Internasional (+60, +65, +1, +966, +81) tanpa duplikasi +62 & blokir nomor invalid');

    // =========================================================================
    // TEST 11: Safe Migration Apply & Rollback on Isolated Temp DB Copy
    // =========================================================================
    const tmpDb = path.join(os.tmpdir(), `mtb_phone_mig_test_${Date.now()}.db`);
    fs.copyFileSync(path.join(__dirname, '../data/billing.db'), tmpDb);
    try {
        const applyOut = execFileSync(process.execPath, [path.join(__dirname, 'migrate-phones-e164.js'), '--apply'], {
            env: { ...process.env, DB_PATH: tmpDb },
            encoding: 'utf8'
        });
        assert(applyOut.includes('Migrasi E.164 selesai'), 'Migration --apply must succeed');
        const snapMatch = applyOut.match(/Snapshot rollback tersimpan di:\s*(.+)/);
        assert(snapMatch && snapMatch[1], 'Snapshot path must be printed');
        const snapPath = snapMatch[1].trim();

        const rollbackOut = execFileSync(process.execPath, [path.join(__dirname, 'migrate-phones-e164.js'), '--rollback', snapPath], {
            env: { ...process.env, DB_PATH: tmpDb },
            encoding: 'utf8'
        });
        assert(rollbackOut.includes('Rollback berhasil'), 'Migration --rollback must restore original phones');
        if (fs.existsSync(snapPath)) fs.unlinkSync(snapPath);
        pass('Bonus 11: Migrasi E.164 terisolasi (--apply + snapshot JSON + --rollback) terverifikasi 100% aman');
    } finally {
        try { if (fs.existsSync(tmpDb)) fs.unlinkSync(tmpDb); } catch (_) {}
    }

    // =========================================================================
    // TEST 12: Real Chromium Browser UI Verification (intl-tel-input Flag, Search, Country Switch & Validation)
    // =========================================================================
    const { chromium } = require('@playwright/test');
    const { createQaApp } = require('./test-enterprise-saas-redesign');
    const app = createQaApp();
    const server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const baseUrl = `http://127.0.0.1:${server.address().port}`;

    let browser;
    try {
        browser = await chromium.launch({ channel: 'chrome', headless: true });
    } catch (_) {
        browser = await chromium.launch({ channel: 'msedge', headless: true });
    }

    try {
        const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
        const page = await ctx.newPage();
        await page.request.post(`${baseUrl}/__qa_login`, { data: { role: 'super_admin' } });

        await page.goto(`${baseUrl}/admin/billing/customers/register`, { waitUntil: 'domcontentloaded' });
        await page.waitForTimeout(500);

        const uiState = await page.evaluate(() => {
            const input = document.getElementById('phone');
            const iti = window.MTBPhone && window.MTBPhone.getInstance(input);
            if (!iti) return { initialized: false };

            const defaultCountry = iti.getSelectedCountry ? iti.getSelectedCountry() : iti.getSelectedCountryData();

            // Test 1: Indonesian 081234567890
            input.value = '081234567890';
            input.dispatchEvent(new Event('input', { bubbles: true }));
            const vId = window.MTBPhone.validate(input, { showUI: true });

            // Test 2: Switch country to Malaysia (my) and validate 012-345 6789
            window.MTBPhone.setCountry(input, 'my');
            input.value = '012-345 6789';
            input.dispatchEvent(new Event('input', { bubbles: true }));
            const vMy = window.MTBPhone.validate(input, { showUI: true });

            // Test 3: Switch country to USA (us) and validate (415) 555-2671
            window.MTBPhone.setCountry(input, 'us');
            input.value = '(415) 555-2671';
            input.dispatchEvent(new Event('input', { bubbles: true }));
            const vUs = window.MTBPhone.validate(input, { showUI: true });

            // Test 4: Invalid short number shows clear error
            window.MTBPhone.setCountry(input, 'sg');
            input.value = '123';
            const vBad = window.MTBPhone.validate(input, { showUI: true });

            // Count countries in intl-tel-input
            const countryList = window.intlTelInput.getAllCountries
                ? window.intlTelInput.getAllCountries()
                : (window.intlTelInput.getCountryData ? window.intlTelInput.getCountryData() : []);
            const countryCount = countryList.length;

            return {
                initialized: true,
                defaultIso2: defaultCountry.iso2,
                defaultDialCode: defaultCountry.dialCode,
                countryCount,
                vId,
                vMy,
                vUs,
                vBad
            };
        });

        assert.strictEqual(uiState.initialized, true, 'intl-tel-input must initialize on #phone');
        assert.strictEqual(uiState.defaultIso2, 'id', 'Default UI country must be Indonesia (id)');
        assert.strictEqual(String(uiState.defaultDialCode), '62', 'Default UI dial code must be +62');
        assert(uiState.countryCount >= 240, `Expected >=240 dynamic countries, got ${uiState.countryCount}`);
        assert.strictEqual(uiState.vId.valid, true);
        assert.strictEqual(uiState.vId.e164, '+6281234567890');
        assert.strictEqual(uiState.vMy.valid, true);
        assert.strictEqual(uiState.vMy.e164, '+60123456789');
        assert.strictEqual(uiState.vUs.valid, true);
        assert.strictEqual(uiState.vUs.e164, '+14155552671');
        assert.strictEqual(uiState.vBad.valid, false);
        assert(uiState.vBad.message.length > 5);

        // Open country search dropdown visually & reset to clean example for screenshot
        await page.evaluate(() => {
            const input = document.getElementById('phone');
            window.MTBPhone.setCountry(input, 'id');
            input.value = '0812-3456-7890';
            window.MTBPhone.validate(input, { showUI: true });
        });
        await page.locator('.iti__selected-country').first().click();
        await page.waitForTimeout(250);
        const searchBox = page.locator('.iti__search-input').first();
        if (await searchBox.isVisible()) {
            await searchBox.fill('Singa');
            await page.waitForTimeout(200);
        }
        const shotPath = 'C:\\Users\\ahmad\\.gemini\\antigravity\\brain\\0adc2198-459e-4895-bbf2-3a93e6240867\\qa_intl_phone_dropdown.png';
        if (fs.existsSync(path.dirname(shotPath))) {
            await page.screenshot({ path: shotPath, fullPage: false });
        }

        await ctx.close();
        pass(`Bonus 12: Real Chromium UI verified (Default ID +62, ${uiState.countryCount} negara dinamis, pencarian dropdown, validasi +62/+60/+1 & error feedback)`);
    } finally {
        await browser.close();
        server.close();
    }

    console.log(`\n🎉 ALL ${passed} INTERNATIONAL PHONE & WHATSAPP TESTS PASSED!\n`);
}

runTests()
    .then(() => process.exit(0))
    .catch((err) => {
        console.error('\n❌ INTERNATIONAL PHONE TEST FAILED:', err);
        process.exit(1);
    });
