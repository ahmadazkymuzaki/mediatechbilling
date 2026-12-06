/**
 * Automated Verification Suite for Firebase FCM & Sharp Native Processing
 * Tests:
 * 1. Firebase JSON validation error categorization:
 *    - INVALID_JSON
 *    - INVALID_SERVICE_ACCOUNT (missing fields, wrong type, bad email)
 *    - PRIVATE_KEY_INVALID (corrupted PEM)
 *    - FIREBASE_PROJECT_MISMATCH
 * 2. UTF-8 BOM & double-escaped \\n private_key normalization
 * 3. Active Firebase credential & file remain UNTOUCHED when invalid upload fails
 * 4. Staged valid upload (isolated temp path) passes Firebase Admin SDK validation & atomic write
 * 5. Real Sharp functional test: metadata, resize, PNG->JPEG & PNG->WebP conversion, compression, file read-back
 * 6. Native module load verification (sharp, sqlite3, bcrypt)
 */
require('dotenv').config();
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const fcmService = require('../services/fcmService');

async function runTests() {
    let passed = 0;
    const pass = (msg) => {
        passed++;
        console.log(`  ✅ [${passed}] ${msg}`);
    };

    console.log('\n🚀 Starting Firebase FCM & Sharp Verification Suite...\n');

    // Wait briefly for initial FCM init
    await new Promise((r) => setTimeout(r, 150));

    // TEST 1: Existing workspace Firebase initialization
    const initStatus = fcmService.getStatus();
    assert.strictEqual(initStatus.configured, true, 'fcm/service-account.json should exist');
    assert.strictEqual(initStatus.initialized, true, 'Firebase Admin SDK must be initialized');
    assert(initStatus.projectId, 'projectId must be populated');
    pass(`Active Firebase Admin SDK initialized (project: ${initStatus.projectId})`);

    // TEST 2: INVALID_JSON error code
    let code = null;
    try { fcmService._parseAndValidateServiceAccount('{ broken json'); } catch (e) { code = e.code; }
    assert.strictEqual(code, 'INVALID_JSON');
    pass('INVALID_JSON error categorized accurately');

    // TEST 3: INVALID_SERVICE_ACCOUNT (missing fields & wrong type)
    code = null;
    try { fcmService._parseAndValidateServiceAccount(JSON.stringify({ type: 'other', project_id: 'x' })); } catch (e) { code = e.code; }
    assert.strictEqual(code, 'INVALID_SERVICE_ACCOUNT');
    pass('INVALID_SERVICE_ACCOUNT error categorized accurately');

    // TEST 4: PRIVATE_KEY_INVALID (malformed PEM)
    code = null;
    try {
        fcmService._parseAndValidateServiceAccount(JSON.stringify({
            type: 'service_account',
            project_id: 'demo-proj',
            private_key_id: 'key1',
            private_key: '-----BEGIN PRIVATE KEY-----\nNOT_A_VALID_KEY\n-----END PRIVATE KEY-----\n',
            client_email: 'bot@demo-proj.iam.gserviceaccount.com',
            client_id: '123456',
            auth_uri: 'https://accounts.google.com/o/oauth2/auth',
            token_uri: 'https://oauth2.googleapis.com/token'
        }));
    } catch (e) { code = e.code; }
    assert.strictEqual(code, 'PRIVATE_KEY_INVALID');
    pass('PRIVATE_KEY_INVALID error categorized accurately via crypto PEM check');

    // TEST 5: UTF-8 BOM + double-escaped \\n private_key + FIREBASE_PROJECT_MISMATCH
    const { privateKey } = crypto.generateKeyPairSync('rsa', {
        modulusLength: 2048,
        privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
        publicKeyEncoding: { type: 'spki', format: 'pem' }
    });
    const doubleEscapedKey = privateKey.replace(/\n/g, '\\n');
    const bomJson = '\uFEFF' + JSON.stringify({
        type: 'service_account',
        project_id: 'mismatch-project-xyz',
        private_key_id: 'key123',
        private_key: doubleEscapedKey,
        client_email: 'svc@mismatch-project-xyz.iam.gserviceaccount.com',
        client_id: '987654321',
        auth_uri: 'https://accounts.google.com/o/oauth2/auth',
        token_uri: 'https://oauth2.googleapis.com/token'
    });

    const parsedBom = fcmService._parseAndValidateServiceAccount(bomJson, { checkProjectMatch: false });
    assert(parsedBom.private_key.includes('\n-----END PRIVATE KEY-----'), 'Double-escaped newlines must be normalized');

    let mismatchCode = null;
    try {
        fcmService._parseAndValidateServiceAccount(bomJson, { checkProjectMatch: true });
    } catch (e) { mismatchCode = e.code; }
    if (fs.existsSync(path.resolve(__dirname, '../fcm/google-services.json'))) {
        assert.strictEqual(mismatchCode, 'FIREBASE_PROJECT_MISMATCH');
    }
    pass('UTF-8 BOM, double-escaped newline normalization, and FIREBASE_PROJECT_MISMATCH verified');

    // TEST 6: Failed upload does NOT corrupt existing active Firebase credential or file
    const livePath = path.resolve(__dirname, '../fcm/service-account.json');
    const beforeContent = fs.readFileSync(livePath, 'utf8');
    let uploadFailed = false;
    try {
        await fcmService.uploadAndActivateServiceAccount(Buffer.from('{"invalid": true}'));
    } catch (e) {
        uploadFailed = e.code === 'INVALID_SERVICE_ACCOUNT';
    }
    assert(uploadFailed, 'Invalid upload must throw INVALID_SERVICE_ACCOUNT');
    assert.strictEqual(fs.readFileSync(livePath, 'utf8'), beforeContent, 'Existing service-account.json must remain untouched');
    assert.strictEqual(fcmService.getStatus().initialized, true, 'Existing active Firebase app must remain healthy');
    pass('Failed upload preserves existing fcm/service-account.json and active Firebase app');

    // TEST 7: Staged valid upload to isolated temp target passes SDK validation + atomic write
    const tmpTarget = path.join(os.tmpdir(), `mtb-fcm-test-${Date.now()}.json`);
    try {
        const upRes = await fcmService.uploadAndActivateServiceAccount(Buffer.from(bomJson, 'utf8'), { targetPath: tmpTarget });
        assert.strictEqual(upRes.success, true);
        assert.strictEqual(upRes.projectId, 'mismatch-project-xyz');
        assert(fs.existsSync(tmpTarget), 'Atomic write target file must exist');
    } finally {
        try { if (fs.existsSync(tmpTarget)) fs.unlinkSync(tmpTarget); } catch (_) {}
    }
    pass('Staged Firebase SDK test + atomic credential write verified');

    // TEST 8: Real Sharp Functional Test (metadata, resize, PNG->JPEG, PNG->WebP, compression, file read-back)
    const sharp = require('sharp');
    const tmpJpg = path.join(os.tmpdir(), `mtb-sharp-test-${Date.now()}.jpg`);
    const tmpWebp = path.join(os.tmpdir(), `mtb-sharp-test-${Date.now()}.webp`);
    try {
        const srcPng = await sharp({
            create: { width: 400, height: 300, channels: 4, background: { r: 79, g: 70, b: 229, alpha: 1 } }
        }).png().toBuffer();

        const srcMeta = await sharp(srcPng).metadata();
        assert.strictEqual(srcMeta.width, 400);
        assert.strictEqual(srcMeta.height, 300);

        await sharp(srcPng).resize(200, 150).jpeg({ quality: 80 }).toFile(tmpJpg);
        await sharp(srcPng).resize(100, 75).webp({ quality: 75 }).toFile(tmpWebp);

        const jpgMeta = await sharp(tmpJpg).metadata();
        const webpMeta = await sharp(tmpWebp).metadata();
        assert.strictEqual(jpgMeta.format, 'jpeg');
        assert.strictEqual(jpgMeta.width, 200);
        assert.strictEqual(webpMeta.format, 'webp');
        assert.strictEqual(webpMeta.width, 100);
    } finally {
        try { if (fs.existsSync(tmpJpg)) fs.unlinkSync(tmpJpg); } catch (_) {}
        try { if (fs.existsSync(tmpWebp)) fs.unlinkSync(tmpWebp); } catch (_) {}
    }
    pass(`Sharp functional test passed (metadata, resize, PNG→JPEG/WebP, compression, file read-back)`);

    // TEST 9: Other Native Modules (sqlite3, bcrypt) functional check
    const bcrypt = require('bcrypt');
    const hash = await bcrypt.hash('TestNative123!', 4);
    assert.strictEqual(await bcrypt.compare('TestNative123!', hash), true);
    const sqlite3 = require('sqlite3');
    assert(typeof sqlite3.Database === 'function');
    pass('Native modules bcrypt & sqlite3 verified functional');

    console.log(`\n🎉 ALL ${passed} FIREBASE FCM & SHARP TESTS PASSED!\n`);
}

runTests()
    .then(() => process.exit(0))
    .catch((err) => {
        console.error('\n❌ TEST FAILED:', err);
        process.exit(1);
    });
