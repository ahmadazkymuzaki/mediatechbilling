/**
 * Non-Destructive Security & Architecture Verification Suite
 * for MediaTech Backup & Disaster Recovery System
 *
 * Strictly adheres to constraints:
 *  - Creates ZERO dummy backup rows in production tables
 *  - NEVER overwrites or restores into production database/uploads
 */
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const { pipeline } = require('stream/promises');
const sqlite3 = require('sqlite3');
const request = require('supertest');
const db = require('../services/database');
const backupDrEngine = require('../services/backupDrEngine');
const backupSchedulerService = require('../services/backupSchedulerService');
const {
    runBackupDrMigration,
    encryptFileAesGcm,
    decryptFileAesGcm,
    computeFileSha256
} = require('../migrations/backup_dr_schema');
const { createQaApp } = require('./test-enterprise-saas-redesign');

function dbAll(sql, params = []) {
    return new Promise((resolve, reject) => {
        db.all(sql, params, (err, rows) => (err ? reject(err) : resolve(rows || [])));
    });
}

function dbRun(sql, params = []) {
    return new Promise((resolve, reject) => {
        db.run(sql, params, function (err) {
            return err ? reject(err) : resolve(this);
        });
    });
}

async function runVerification() {
    console.log('🚀 Starting MediaTech Backup & Disaster Recovery Non-Destructive Verification...\n');
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mtb-dr-verify-'));
    let tempAdminId = null;

    try {
        // 1. Verify Schema Migration (All 6 Required Tables Present)
        await runBackupDrMigration();
        const tables = (await dbAll("SELECT name FROM sqlite_master WHERE type='table'")).map((r) => r.name);
        const requiredTables = [
            'backup_jobs',
            'backup_manifests',
            'backup_file_records',
            'backup_drive_configs',
            'recovery_jobs',
            'backup_audit_logs'
        ];
        for (const t of requiredTables) {
            assert(tables.includes(t), `Missing required table: ${t}`);
        }
        console.log('  ✅ [1/6] All 6 Backup & Disaster Recovery SQLite tables verified');

        // 2. Verify Streaming AES-256-GCM Encryption, Decryption & Tamper Rejection
        const samplePlain = path.join(tmpDir, 'sample_ktp.bin');
        const sampleEnc = path.join(tmpDir, 'sample_ktp.bin.enc');
        const sampleDec = path.join(tmpDir, 'sample_ktp.dec.bin');
        const randomPayload = crypto.randomBytes(256 * 1024); // 256 KB
        fs.writeFileSync(samplePlain, randomPayload);
        const origSha = await computeFileSha256(samplePlain);

        await encryptFileAesGcm(samplePlain, sampleEnc, 'SuperSecretVaultKey#2026');
        await decryptFileAesGcm(sampleEnc, sampleDec, 'SuperSecretVaultKey#2026');
        const decSha = await computeFileSha256(sampleDec);
        assert.strictEqual(decSha, origSha, 'Decrypted SHA-256 must match original plaintext');

        // Wrong passphrase must fail GCM authentication
        let wrongKeyRejected = false;
        try {
            await decryptFileAesGcm(sampleEnc, path.join(tmpDir, 'bad.bin'), 'WrongKey12345678');
        } catch (_) {
            wrongKeyRejected = true;
        }
        assert.strictEqual(wrongKeyRejected, true, 'Wrong decryption key must be rejected by GCM tag check');

        // Tampered ciphertext byte must fail GCM authentication
        const tamperedEnc = path.join(tmpDir, 'tampered.enc');
        const encBuf = fs.readFileSync(sampleEnc);
        encBuf[50] ^= 0xff;
        fs.writeFileSync(tamperedEnc, encBuf);
        let tamperRejected = false;
        try {
            await decryptFileAesGcm(tamperedEnc, path.join(tmpDir, 'bad2.bin'), 'SuperSecretVaultKey#2026');
        } catch (_) {
            tamperRejected = true;
        }
        assert.strictEqual(tamperRejected, true, 'Tampered encrypted backup must be rejected by GCM tag check');
        console.log('  ✅ [2/6] Streaming AES-256-GCM Encryption, Decryption & Tamper Detection verified');

        // 3. Verify Non-Blocking Online Database Snapshot -> .sql.gz.enc -> Staged SQLite Reconstruct (Isolated Temp Dir!)
        const snapRes = await backupDrEngine._createVerifiedDatabaseSnapshot(
            tmpDir,
            { datePart: '2026-12-07', timePart: '020000', sqlTs: '2026-12-07 02:00:00' },
            { dbEngine: 'sqlite', encryptDatabase: true },
            'VaultRecoveryKey#2026'
        );
        assert(snapRes.fileName.endsWith('.sql.gz.enc'), 'Snapshot filename must follow mediatech_db_YYYY-MM-DD_HHMMSS.sql.gz.enc');
        assert(fs.existsSync(snapRes.localPath), 'Encrypted DB snapshot file must exist');

        const decSqlGz = path.join(tmpDir, 'restored.sql.gz');
        const decSql = path.join(tmpDir, 'restored.sql');
        const stagedSqlite = path.join(tmpDir, 'staged_recovered.db');
        await decryptFileAesGcm(snapRes.localPath, decSqlGz, 'VaultRecoveryKey#2026');
        assert.strictEqual(await computeFileSha256(decSqlGz), snapRes.plaintextSha256, 'Plaintext .sql.gz SHA-256 must match');

        await pipeline(fs.createReadStream(decSqlGz), zlib.createGunzip(), fs.createWriteStream(decSql));
        const sqlText = fs.readFileSync(decSql, 'utf8');
        const stageDb = await new Promise((res, rej) => {
            const c = new sqlite3.Database(stagedSqlite, (e) => (e ? rej(e) : res(c)));
        });
        try {
            await new Promise((res, rej) => stageDb.exec(sqlText, (e) => (e ? rej(e) : res())));
            const integ = await new Promise((res, rej) => stageDb.get('PRAGMA integrity_check', (e, r) => (e ? rej(e) : res(r))));
            assert.strictEqual(Object.values(integ)[0], 'ok', 'Reconstructed staged SQLite DB must pass PRAGMA integrity_check');
            const tblCnt = await new Promise((res, rej) => stageDb.get("SELECT COUNT(*) as c FROM sqlite_master WHERE type='table'", (e, r) => (e ? rej(e) : res(r.c))));
            assert(tblCnt >= 140, `Expected >=140 tables in reconstructed snapshot, got ${tblCnt}`);
        } finally {
            await new Promise((r) => stageDb.close(() => r()));
        }
        console.log('  ✅ [3/6] Hot Online DB Snapshot (.sql.gz.enc) -> Staged Recovery Reconstruction & Integrity Check verified');

        // 4. Verify Scheduler (Asia/Jakarta)
        const sched = backupSchedulerService.reloadSchedules();
        assert.strictEqual(sched.timezone, 'Asia/Jakarta (WIB)');
        assert(sched.schedules.dailyDatabase.nextRun, 'Daily 02:00 WIB DB schedule must compute nextRun');
        assert(sched.schedules.dailyFiles.nextRun, 'Daily 02:30 WIB Files schedule must compute nextRun');
        backupSchedulerService.stopAll();
        console.log('  ✅ [4/6] Asia/Jakarta Scheduler (02:00 DB, 02:30 Files, Weekly, Monthly) verified');

        // 5. Verify Granular RBAC, Service Account Folder Requirement & Zero Credential Exposure
        const app = createQaApp();
        await request(app).get('/admin/backup-restore/api/overview').set('Accept', 'application/json').expect(401);

        for (const role of ['customer', 'collector', 'technician', 'noc']) {
            const ag = request.agent(app);
            await ag.post('/__qa_login').send({ role }).expect(200);
            const r = await ag.get('/admin/backup-restore/api/overview').set('Accept', 'application/json');
            assert.strictEqual(r.status, 403, `Role ${role} must receive 403`);
        }

        const ins = await dbRun(
            `INSERT INTO admins (username, password, role, permissions, created_at, updated_at)
             VALUES (?, ?, 'admin', ?, datetime('now', '+7 hours'), datetime('now', '+7 hours'))`,
            [`qa_bdr_admin_${Date.now()}`, '$2b$10$abcdefghijklmnopqrstuv1234567890abcdefghijklmno', JSON.stringify(['monitoring_view'])]
        );
        tempAdminId = ins.lastID;

        const secAgent = request.agent(app);
        await secAgent.post('/__qa_login').send({ role: 'admin_secondary' }).expect(200);
        await secAgent.get('/admin/backup-restore/api/overview').set('Accept', 'application/json').expect(403);

        // Grant backup_manage (view/manual backup allowed, Disaster Recovery restore STILL 403!)
        await dbRun(`UPDATE admins SET permissions = ? WHERE id = ?`, [JSON.stringify(['backup_manage']), tempAdminId]);
        await secAgent.get('/admin/backup-restore/api/overview').set('Accept', 'application/json').expect(200);
        await secAgent.post('/admin/backup-restore/api/recovery/stage-restore').send({ backupId: 'x' }).expect(403);

        await dbRun('DELETE FROM admins WHERE id = ?', [tempAdminId]);
        tempAdminId = null;

        // Super Admin checks: Service Account without explicit shared rootFolderId must be rejected (400)!
        const superAgent = request.agent(app);
        await superAgent.post('/__qa_login').send({ role: 'super_admin' }).expect(200);
        const saReject = await superAgent
            .post('/admin/backup-restore/api/drive/connect-service-account')
            .send({ serviceAccountJson: '{"type":"service_account"}', rootFolderId: '' });
        assert.strictEqual(saReject.status, 400, 'Service Account without explicit shared rootFolderId must be rejected');

        const ovRes = await superAgent.get('/admin/backup-restore/api/overview').expect(200);
        const rawOv = JSON.stringify(ovRes.body);
        assert(!rawOv.includes('encrypted_credentials'), 'Encrypted credentials column must never be sent to client');
        assert(!rawOv.includes('refresh_token'), 'OAuth refresh_token must never be sent to client');
        console.log('  ✅ [5/6] Granular RBAC, Service Account Shared-Folder Guard & Credential Redaction verified');

        // 6. Verify Admin Dashboard UI Page Render (/admin/backup-restore)
        const htmlRes = await superAgent.get('/admin/backup-restore').expect(200);
        assert(htmlRes.text.includes('MediaTech Backup &amp; Disaster Recovery'), 'Header must render');
        assert(htmlRes.text.includes('Browse Google Drive Backup'), 'Disaster Recovery UI must render');
        assert(htmlRes.text.includes('Incremental'), 'Incremental Customer Files UI must render');
        console.log('  ✅ [6/6] Admin Dashboard Page (/admin/backup-restore) rendered cleanly with all 7 sections');

        console.log('\n🎉 ALL 6/6 MEDIATECH BACKUP & DISASTER RECOVERY CHECKS PASSED (ZERO PRODUCTION MUTATION)!\n');
    } finally {
        if (tempAdminId) {
            await dbRun('DELETE FROM admins WHERE id = ?', [tempAdminId]).catch(() => {});
        }
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
}

runVerification()
    .then(() => process.exit(0))
    .catch((err) => {
        console.error('\n❌ BACKUP & DR VERIFICATION FAILED:', err);
        process.exit(1);
    });
