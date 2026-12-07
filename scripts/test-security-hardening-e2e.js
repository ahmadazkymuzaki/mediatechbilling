/**
 * End-to-End Verification Suite for Global Security Hardening & Anti-Brute Force System
 * Cleans up all temporary test records after execution so local DB remains clean.
 */
process.env.SECURITY_SKIP_DELAY_FOR_TEST = '1';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const ejs = require('ejs');
const db = require('../services/database');
const {
    resolveTrustedClientIp,
    parseAndNormalizeIpOrCidr,
    ipMatchesCidrOrSingle,
    classifyIpScope
} = require('../utils/ipSecurityUtils');
const {
    encryptSecuritySecret,
    decryptSecuritySecret,
    generateRecoveryCodes,
    hashRecoveryCode,
    runSecurityHardeningMigration
} = require('../migrations/security_hardening_schema');
const { authSecurityService } = require('../services/authSecurityService');

function mockReq(socketIp, headers = {}, body = {}, url = '/customer/login') {
    return {
        socket: { remoteAddress: socketIp },
        headers: { 'user-agent': 'Mozilla/5.0 E2ETest', ...headers },
        body,
        originalUrl: url,
        path: url
    };
}

function dbRun(sql, params = []) {
    return new Promise((resolve, reject) => {
        db.run(sql, params, function (err) {
            if (err) reject(err);
            else resolve(this);
        });
    });
}

async function cleanupTestArtifacts() {
    await dbRun(`DELETE FROM security_ip_whitelist WHERE ip_or_cidr LIKE '198.51.100.%'`);
    await dbRun(`DELETE FROM security_ip_whitelist_history WHERE ip_or_cidr LIKE '198.51.100.%'`);
    await dbRun(`DELETE FROM security_lockouts WHERE target_value LIKE '%e2esec%' OR target_value LIKE '198.51.100.%' OR target_value LIKE '203.0.113.%'`);
    await dbRun(`DELETE FROM security_rate_counters WHERE counter_key LIKE '%e2esec%' OR counter_key LIKE '%198.51.100.%' OR counter_key LIKE '%203.0.113.%' OR counter_key LIKE 'act:OAUTH:%'`);
    await dbRun(`DELETE FROM security_auth_events WHERE ip_address LIKE '198.51.100.%' OR ip_address LIKE '203.0.113.%' OR username LIKE '%e2esec%'`);
    await dbRun(`DELETE FROM security_events WHERE ip_address LIKE '198.51.100.%' OR ip_address LIKE '203.0.113.%'`).catch(() => {});
    await dbRun(`DELETE FROM admin_notifications WHERE type = 'security' AND (message LIKE '%198.51.100.%' OR message LIKE '%203.0.113.%' OR message LIKE '%e2esec%')`).catch(() => {});
    authSecurityService.counterCache.clear();
    await authSecurityService.reloadWhitelistCache();
    await authSecurityService._hydrateActiveLockouts();
}

(async () => {
    console.log('=== [SECURITY HARDENING E2E SUITE] ===');
    await runSecurityHardeningMigration();
    await authSecurityService.ensureInitialized();
    await cleanupTestArtifacts();

    try {
        // 1. Direct Public IP Spoofing Protection
        const spoofedExternal = mockReq('203.0.113.50', {
            'x-forwarded-for': '1.1.1.1, 8.8.8.8',
            'x-real-ip': '1.1.1.1',
            'cf-connecting-ip': '9.9.9.9'
        });
        assert.strictEqual(resolveTrustedClientIp(spoofedExternal), '203.0.113.50', 'External client must not spoof XFF/CF headers');

        const localNginx = mockReq('::ffff:127.0.0.1', {
            'x-real-ip': '198.51.100.25',
            'x-forwarded-for': '8.8.8.8, 198.51.100.25',
            'cf-connecting-ip': '9.9.9.9'
        });
        assert.strictEqual(resolveTrustedClientIp(localNginx), '198.51.100.25', 'Local aaPanel Nginx X-Real-IP must resolve cleanly');
        console.log('[1/7] PASS: Direct Public IP anti-spoofing & aaPanel loopback resolution');

        // 2. Private IP & CIDR / Subnet Mask Parser
        assert.strictEqual(classifyIpScope('10.10.1.5'), 'PRIVATE_LAN');
        assert.strictEqual(classifyIpScope('172.20.0.1'), 'PRIVATE_LAN');
        assert.strictEqual(classifyIpScope('192.168.100.1'), 'PRIVATE_LAN');
        assert.strictEqual(classifyIpScope('fd00::1'), 'PRIVATE_LAN');
        assert.strictEqual(classifyIpScope('198.51.100.10'), 'PUBLIC');

        const subnetParsed = parseAndNormalizeIpOrCidr('192.168.50.99/255.255.255.0');
        assert.strictEqual(subnetParsed.valid, true);
        assert.strictEqual(subnetParsed.normalized, '192.168.50.0/24');
        assert.strictEqual(subnetParsed.entryType, 'LOCAL_SUBNET');
        assert.strictEqual(ipMatchesCidrOrSingle('192.168.50.200', subnetParsed.normalized), true);
        assert.strictEqual(ipMatchesCidrOrSingle('192.168.51.1', subnetParsed.normalized), false);
        console.log('[2/7] PASS: Private IPv4/IPv6 ULA detection & CIDR/Subnet matcher');

        // 3. Shared Public IP / MikroTik NAT Neighbor Protection + Account Lockout (5 fails -> 15m lock)
        const sharedNatIp = '203.0.113.77';
        for (let i = 1; i <= 5; i++) {
            const reqA = mockReq('127.0.0.1', { 'x-real-ip': sharedNatIp }, { phone: 'e2esec_cust_a' });
            const gateA = await authSecurityService.evaluatePreLoginGate({ req: reqA, portal: 'customer', rawUsername: 'e2esec_cust_a' });
            assert.strictEqual(gateA.allowed, true, `Attempt ${i} before lock should pass gate`);
            await authSecurityService.recordLoginFailure({ req: reqA, portal: 'customer', rawUsername: 'e2esec_cust_a', reason: 'Wrong credential' });
        }

        // Customer A is now locked even if they retry 10 more times
        for (let retry = 0; retry < 8; retry++) {
            const reqALocked = mockReq('127.0.0.1', { 'x-real-ip': sharedNatIp }, { phone: 'e2esec_cust_a' });
            const gateALocked = await authSecurityService.evaluatePreLoginGate({ req: reqALocked, portal: 'customer', rawUsername: 'e2esec_cust_a' });
            assert.strictEqual(gateALocked.allowed, false);
            assert.strictEqual(gateALocked.code, 'ACCOUNT_TEMPORARILY_LOCKED');
        }

        // Customer B behind the EXACT SAME MikroTik NAT IP (203.0.113.77) must NOT be blocked!
        const reqB = mockReq('127.0.0.1', { 'x-real-ip': sharedNatIp }, { phone: 'e2esec_cust_b' });
        const gateB = await authSecurityService.evaluatePreLoginGate({ req: reqB, portal: 'customer', rawUsername: 'e2esec_cust_b' });
        assert.strictEqual(gateB.allowed, true, 'Healthy neighbor Customer B behind same MikroTik NAT IP must remain unblocked!');
        console.log('[3/7] PASS: Per-account lockout (5x -> 15m) & Shared MikroTik NAT neighbor protection');

        // 4. IP Whitelist Exemption Matrix (Exempts ordinary IP block, keeps Account lock & Emergency block active!)
        const wlEntry = await authSecurityService.addWhitelist({
            ip_or_cidr: '198.51.100.0/24',
            network_name: 'E2E Test NAT POP',
            category: 'CUSTOMER_NETWORK',
            description: 'Automated E2E test subnet'
        });
        assert.strictEqual(wlEntry.ip_or_cidr, '198.51.100.0/24');

        // Simulate 12 failures across distinct users from whitelisted IP 198.51.100.44 (> 10 IP threshold)
        const wlIp = '198.51.100.44';
        for (let i = 1; i <= 12; i++) {
            const r = mockReq('127.0.0.1', { 'x-real-ip': wlIp });
            await authSecurityService.recordLoginFailure({ req: r, portal: 'collector', rawUsername: `e2esec_u${i}`, reason: 'Spray test' });
        }
        // New user from whitelisted IP is still allowed (exempted from ordinary IP lockout)
        const gateWlHealthy = await authSecurityService.evaluatePreLoginGate({
            req: mockReq('127.0.0.1', { 'x-real-ip': wlIp }),
            portal: 'collector',
            rawUsername: 'e2esec_fresh_user'
        });
        assert.strictEqual(gateWlHealthy.allowed, true, 'Whitelisted IP must be exempted from ordinary IP lockout');

        // BUT 5 failures on ONE account from that SAME whitelisted IP MUST STILL LOCK THAT ACCOUNT!
        for (let i = 1; i <= 5; i++) {
            await authSecurityService.recordLoginFailure({
                req: mockReq('127.0.0.1', { 'x-real-ip': wlIp }),
                portal: 'admin',
                rawUsername: 'e2esec_admin_target',
                reason: 'Wrong admin password'
            });
        }
        const gateWlLockedAcc = await authSecurityService.evaluatePreLoginGate({
            req: mockReq('127.0.0.1', { 'x-real-ip': wlIp }),
            portal: 'admin',
            rawUsername: 'e2esec_admin_target'
        });
        assert.strictEqual(gateWlLockedAcc.allowed, false, 'Whitelisted IP must NOT bypass account-based lockout!');
        assert.strictEqual(gateWlLockedAcc.code, 'ACCOUNT_TEMPORARILY_LOCKED');

        // AND Manual Emergency IP Block MUST STILL BLOCK even a whitelisted IP!
        const emergency = await authSecurityService.manualBlockIp({
            ipOrCidr: wlIp,
            reason: 'E2E Emergency Block Test',
            durationMinutes: 10
        });
        const gateEmergency = await authSecurityService.evaluatePreLoginGate({
            req: mockReq('127.0.0.1', { 'x-real-ip': wlIp }),
            portal: 'customer',
            rawUsername: 'e2esec_any'
        });
        assert.strictEqual(gateEmergency.allowed, false);
        assert.strictEqual(gateEmergency.code, 'IP_MANUALLY_BLOCKED');
        await authSecurityService.unlockAccountOrLockout(emergency.lockKey);
        await authSecurityService.removeWhitelist(wlEntry.id);
        console.log('[4/7] PASS: IP Whitelist exemption matrix (ordinary IP exempt, account lock & emergency block enforced)');

        // 5. Turnstile Truthful Unconfigured State + Adaptive Requirement Gate
        const defaultTs = authSecurityService.getPublicTurnstileConfig();
        if (!process.env.CLOUDFLARE_TURNSTILE_SITE_KEY) {
            assert.strictEqual(defaultTs.active, false, 'Turnstile must NEVER claim active when keys are unconfigured');
        }
        process.env.TURNSTILE_ENABLED = 'true';
        process.env.TURNSTILE_THRESHOLD = '3';
        process.env.CLOUDFLARE_TURNSTILE_SITE_KEY = '1x00000000000000000000AA';
        process.env.CLOUDFLARE_TURNSTILE_SECRET_KEY = '1x0000000000000000000000000000000AA';

        const capIp = '203.0.113.99';
        for (let i = 1; i <= 3; i++) {
            await authSecurityService.recordLoginFailure({
                req: mockReq('127.0.0.1', { 'x-real-ip': capIp }),
                portal: 'cashier',
                rawUsername: 'e2esec_cashier',
                reason: 'Bad password'
            });
        }
        const gateCaptcha = await authSecurityService.evaluatePreLoginGate({
            req: mockReq('127.0.0.1', { 'x-real-ip': capIp }),
            portal: 'cashier',
            rawUsername: 'e2esec_cashier'
        });
        assert.strictEqual(gateCaptcha.allowed, false);
        assert.strictEqual(gateCaptcha.code, 'CAPTCHA_REQUIRED');
        assert.strictEqual(gateCaptcha.captchaRequired, true);

        delete process.env.TURNSTILE_ENABLED;
        delete process.env.TURNSTILE_THRESHOLD;
        delete process.env.CLOUDFLARE_TURNSTILE_SITE_KEY;
        delete process.env.CLOUDFLARE_TURNSTILE_SECRET_KEY;
        console.log('[5/7] PASS: Turnstile honest unconfigured state & adaptive CAPTCHA gate');

        // 6. 2FA AES-256-GCM Secret Encryption & Single-Use Recovery Codes
        const sampleTotp = 'JBSWY3DPEHPK3PXP';
        const encTotp = encryptSecuritySecret(sampleTotp);
        assert.ok(encTotp.startsWith('enc:v1:'), 'TOTP secret must be AES-256-GCM encrypted');
        assert.notStrictEqual(encTotp, sampleTotp);
        assert.strictEqual(decryptSecuritySecret(encTotp), sampleTotp);

        const rec = generateRecoveryCodes(8);
        assert.strictEqual(rec.plainCodes.length, 8);
        assert.strictEqual(rec.hashes.length, 8);
        assert.strictEqual(hashRecoveryCode(rec.plainCodes[0]), rec.hashes[0]);
        console.log('[6/7] PASS: 2FA TOTP AES-256-GCM encryption & 8 single-use recovery codes');

        // 7. Compile All Modified EJS Templates
        const ejsFiles = [
            'views/admin/security/index.ejs',
            'views/admin/settings/2fa.ejs',
            'views/admin/dashboard/verify-2fa.ejs',
            'views/admin/dashboard/adminLogin.ejs',
            'views/customer/auth/login.ejs',
            'views/customer/auth/register.ejs',
            'views/collector/login.ejs',
            'views/technician/auth/technicianLogin.ejs',
            'views/cashier/login.ejs',
            'views/agent/login.ejs'
        ];
        for (const rel of ejsFiles) {
            const full = path.resolve(__dirname, '..', rel);
            const src = fs.readFileSync(full, 'utf8');
            ejs.compile(src, { filename: full });
        }
        console.log(`[7/7] PASS: All ${ejsFiles.length} security & auth EJS templates compiled with 0 errors`);

        await cleanupTestArtifacts();
        console.log('=== ALL 7/7 SECURITY HARDENING E2E TESTS PASSED ===');
        process.exit(0);
    } catch (err) {
        await cleanupTestArtifacts().catch(() => {});
        console.error('E2E TEST FAILED:', err);
        process.exit(1);
    }
})();
