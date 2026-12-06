/**
 * Verification Suite for System Management -> GitHub Integration
 */
const assert = require('assert');
const request = require('supertest');
const db = require('../services/database');
const githubIntegrationService = require('../services/githubIntegrationService');
const { createQaApp } = require('./test-enterprise-saas-redesign');

function dbRun(sql, params = []) {
    return new Promise((resolve, reject) => {
        db.run(sql, params, function (err) {
            return err ? reject(err) : resolve(this);
        });
    });
}

async function runTest() {
    console.log('🚀 Running GitHub Integration Security & RBAC Verification...\n');
    const app = createQaApp();
    let tempAdminId = null;

    try {
        // 1. Forbidden Secret Path Scanner Unit Verification
        const mustBlock = [
            '.env',
            '.env.local',
            '.env.production',
            'settings.json',
            'config/superadmin.txt',
            'data/billing.db',
            'data/billing.db-wal',
            'backups/db.sql.gz',
            'fcm/mediatech-firebase-adminsdk.json',
            'app/google-services.json',
            'mediatech-release.jks',
            'debug.keystore',
            'private_uploads/apk-builder/artifacts/customer/app.apk',
            'public/uploads/ktp/123.jpg',
            'ZTE/uploads/Diran/file_0.jpg',
            'logs/app.log',
            'mediatech-update-fixed.zip'
        ];
        for (const p of mustBlock) {
            assert.strictEqual(githubIntegrationService.isForbiddenPath(p), true, `Must block sensitive path: ${p}`);
        }

        const mustAllow = [
            '.env.example',
            'app.js',
            'services/githubIntegrationService.js',
            'routes/adminGithubIntegration.js',
            'views/admin/system/github-integration.ejs',
            'android-template/app/build.gradle.kts'
        ];
        for (const p of mustAllow) {
            assert.strictEqual(githubIntegrationService.isForbiddenPath(p), false, `Must allow safe source path: ${p}`);
        }
        console.log('  ✅ [1/4] Pre-Commit / Pre-Push Sensitive File Scanner verified (17 sensitive patterns blocked, safe sources allowed)');

        // 2. RBAC Enforcement
        await request(app).get('/admin/github-integration/api/status').set('Accept', 'application/json').expect(401);

        for (const role of ['customer', 'collector', 'technician', 'noc']) {
            const ag = request.agent(app);
            await ag.post('/__qa_login').send({ role }).expect(200);
            const res = await ag.get('/admin/github-integration/api/status').set('Accept', 'application/json');
            assert.strictEqual(res.status, 403, `Role ${role} must be blocked with 403`);
        }

        const ins = await dbRun(
            `INSERT INTO admins (username, password, role, permissions, created_at, updated_at)
             VALUES (?, ?, 'admin', ?, datetime('now', '+7 hours'), datetime('now', '+7 hours'))`,
            [`qa_gh_admin_${Date.now()}`, '$2b$10$abcdefghijklmnopqrstuv1234567890abcdefghijklmno', JSON.stringify(['monitoring_view'])]
        );
        tempAdminId = ins.lastID;

        const regularAdmin = request.agent(app);
        await regularAdmin.post('/__qa_login').send({ role: 'admin_secondary' }).expect(200);
        await regularAdmin.get('/admin/github-integration/api/status').set('Accept', 'application/json').expect(403);

        await dbRun('DELETE FROM admins WHERE id = ?', [tempAdminId]);
        tempAdminId = null;
        console.log('  ✅ [2/4] Granular RBAC verified (Unauth 401, Non-Admin 403, Non-Permitted Admin 403)');

        // 3. Super Admin API Status & Zero Credential Exposure
        const superAgent = request.agent(app);
        await superAgent.post('/__qa_login').send({ role: 'super_admin' }).expect(200);

        const stRes = await superAgent.get('/admin/github-integration/api/status').expect(200);
        assert.strictEqual(stRes.body.success, true);
        assert.strictEqual(stRes.body.status.isGitRepo, true);
        assert.strictEqual(stRes.body.status.branch, 'main');
        assert.strictEqual(stRes.body.status.repository.fullName, 'ahmadazkymuzaki/mediatechbilling');
        const jsonDump = JSON.stringify(stRes.body);
        assert(!/ghp_|gho_|github_pat_|password=/i.test(jsonDump), 'API must never expose credentials or tokens');
        console.log('  ✅ [3/4] Super Admin GitHub Status API & Credential Redaction verified');

        // 4. Super Admin HTML Page Render
        const htmlRes = await superAgent.get('/admin/github-integration').expect(200);
        assert(htmlRes.text.includes('GitHub Repository Integration'), 'Page header must render');
        assert(htmlRes.text.includes('Sync Repository'), 'Sync Repository button must render');
        assert(htmlRes.text.includes('Push Changes'), 'Push Changes button must render');
        assert(htmlRes.text.includes('Pull Latest Changes'), 'Pull Latest Changes button must render');
        console.log('  ✅ [4/4] Admin Dashboard Page (/admin/github-integration) rendered cleanly');

        console.log('\n🎉 ALL 4/4 GITHUB INTEGRATION VERIFICATION CHECKS PASSED!\n');
    } finally {
        if (tempAdminId) {
            await dbRun('DELETE FROM admins WHERE id = ?', [tempAdminId]).catch(() => {});
        }
    }
}

runTest()
    .then(() => process.exit(0))
    .catch((err) => {
        console.error('\n❌ GITHUB INTEGRATION TEST FAILED:', err);
        process.exit(1);
    });
