/**
 * MediaTech Billing — Automated Backup Process Engine
 *
 * Implements:
 *  - Hot non-blocking SQLite WAL backup (`VACUUM INTO` + verified `.sql.gz` dump) & optional MySQL `mysqldump --single-transaction`
 *  - Individual Customer File Backup to Google Drive (NO mandatory ZIP) preserving filenames, subfolders & customer relations
 *  - Incremental SHA-256 comparison against last verified manifest (skips unchanged files, versions modified files, preserves deleted files)
 *  - Streaming AES-256-GCM encryption for DB dumps, system config, and optionally customer files
 *  - Self-contained JSON Backup Manifest uploaded to Google Drive `Manifests/`
 *  - Reference-counted Retention Policy (Daily 7 / Weekly 4 / Monthly 12) that never deletes files still referenced by retained manifests
 *  - Background serial job queue with checkpointing & Admin/Telegram alerting
 */
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const { spawn } = require('child_process');
const sqlite3 = require('sqlite3');
const axios = require('axios');
const db = require('./database');
const googleDriveService = require('./googleDriveService');
const adminNotificationService = require('./adminNotificationService');
const auditService = require('./auditService');
const logger = require('../config/logger');
const { getSetting, setSetting } = require('../config/settingsManager');
const {
    BACKUP_PRIVATE_WORK_ROOT,
    ensureDir,
    nowJakartaSql,
    encryptCredentialJson,
    resolveBackupEncryptionPassphrase,
    hasConfiguredEncryptionKey,
    encryptFileAesGcm,
    computeFileSha256,
    runBackupDrMigration
} = require('../migrations/backup_dr_schema');

const PROJECT_ROOT = path.resolve(__dirname, '..');
const RESOLVED_SQLITE_DB_PATH = process.env.DB_PATH
    ? path.resolve(process.env.DB_PATH)
    : path.join(PROJECT_ROOT, 'data', 'billing.db');
const pkgJson = require('../package.json');

/**
 * Canonical mapping of all local customer & operational file directories to Google Drive categories (Section 3 & 5).
 */
const CUSTOMER_FILE_SOURCES = [
    { relDir: 'private_uploads/ktp', scope: 'private_uploads', category: 'KTP', driveFolderKey: 'customerKtp' },
    { relDir: 'private_uploads/customers', scope: 'private_uploads', category: 'Customer Photos', driveFolderKey: 'customerPhotos' },
    { relDir: 'public/uploads/customers', scope: 'public_uploads', category: 'Customer Photos', driveFolderKey: 'customerPhotos' },
    { relDir: 'private_uploads/payments', scope: 'private_uploads', category: 'Payment Proof', driveFolderKey: 'paymentProof' },
    { relDir: 'private_uploads/proofs', scope: 'private_uploads', category: 'Payment Proof', driveFolderKey: 'paymentProof' },
    { relDir: 'private_uploads/receipts', scope: 'private_uploads', category: 'Payment Proof', driveFolderKey: 'paymentProof' },
    { relDir: 'private_uploads/remittances', scope: 'private_uploads', category: 'Payment Proof', driveFolderKey: 'paymentProof' },
    { relDir: 'public/uploads/payments', scope: 'public_uploads', category: 'Payment Proof', driveFolderKey: 'paymentProof' },
    { relDir: 'private_uploads/customer-docs', scope: 'private_uploads', category: 'Installation Documents', driveFolderKey: 'installationDocs' },
    { relDir: 'private_uploads/registration-forms', scope: 'private_uploads', category: 'Installation Documents', driveFolderKey: 'installationDocs' },
    { relDir: 'public/uploads/customer-docs', scope: 'public_uploads', category: 'Installation Documents', driveFolderKey: 'installationDocs' },
    { relDir: 'private_uploads/trouble', scope: 'private_uploads', category: 'Complaint Attachments', driveFolderKey: 'complaintAttachments' },
    { relDir: 'public/uploads/trouble', scope: 'public_uploads', category: 'Complaint Attachments', driveFolderKey: 'complaintAttachments' },
    { relDir: 'private_uploads/installations', scope: 'private_uploads', category: 'Technician Documentation', driveFolderKey: 'technicianDocs' },
    { relDir: 'private_uploads/technicians', scope: 'private_uploads', category: 'Technician Documentation', driveFolderKey: 'technicianDocs' },
    { relDir: 'public/uploads/installations', scope: 'public_uploads', category: 'Technician Documentation', driveFolderKey: 'technicianDocs' },
    { relDir: 'private_uploads/expenses', scope: 'private_uploads', category: 'Financial & Supporting', driveFolderKey: 'supportingFiles' },
    { relDir: 'private_uploads/gold_assets', scope: 'private_uploads', category: 'Financial & Supporting', driveFolderKey: 'supportingFiles' },
    { relDir: 'public/uploads/products', scope: 'public_uploads', category: 'Financial & Supporting', driveFolderKey: 'supportingFiles' }
];

function dbGet(sql, params = []) {
    return new Promise((resolve, reject) => {
        db.get(sql, params, (err, row) => (err ? reject(err) : resolve(row || null)));
    });
}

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

function jakartaCompactStamp() {
    const d = new Date(Date.now() + 7 * 3600 * 1000);
    const iso = d.toISOString(); // YYYY-MM-DDTHH:MM:SS.sssZ
    return {
        datePart: iso.slice(0, 10),
        timePart: iso.slice(11, 19).replace(/:/g, ''),
        sqlTs: iso.slice(0, 19).replace('T', ' ')
    };
}

function escapeSqlValue(val) {
    if (val === null || val === undefined) return 'NULL';
    if (typeof val === 'number') return Number.isFinite(val) ? String(val) : 'NULL';
    if (typeof val === 'boolean') return val ? '1' : '0';
    if (Buffer.isBuffer(val)) return `X'${val.toString('hex')}'`;
    return `'${String(val).replace(/'/g, "''")}'`;
}

function walkFilesRecursive(absDir, out = []) {
    if (!fs.existsSync(absDir)) return out;
    for (const entry of fs.readdirSync(absDir, { withFileTypes: true })) {
        if (entry.name.startsWith('.')) continue;
        const full = path.join(absDir, entry.name);
        if (entry.isDirectory()) {
            walkFilesRecursive(full, out);
        } else if (entry.isFile()) {
            out.push(full);
        }
    }
    return out;
}

class BackupDrEngine {
    constructor() {
        this.jobQueue = [];
        this.isWorkerRunning = false;
        this.activeJobProgress = null;
    }

    async ensureReady() {
        await runBackupDrMigration();
        await this._reconcileVerifiedManifestJobs().catch(() => {});
    }

    /**
     * Self-heal any historical backup_jobs row that finished uploading its DB + all files + verified manifest
     * to Google Drive & backup_manifests, but hit shared-connection SQLite COMMIT collision at the final line.
     */
    async _reconcileVerifiedManifestJobs() {
        const candidates = await dbAll(
            `SELECT j.backup_id, m.total_files, m.total_size, m.database_snapshot_id,
                    m.db_drive_file_id, m.drive_file_id AS manifest_drive_file_id, m.created_at AS manifest_created_at
             FROM backup_jobs j
             INNER JOIN backup_manifests m ON m.backup_id = j.backup_id
             WHERE j.status = 'Failed'
               AND m.manifest_status = 'verified'
               AND m.drive_file_id IS NOT NULL`
        );
        for (const c of candidates) {
            await dbRun(
                `UPDATE backup_jobs
                 SET status = 'Completed',
                     total_files = ?,
                     total_size = ?,
                     db_snapshot_id = COALESCE(?, db_snapshot_id),
                     db_drive_file_id = COALESCE(?, db_drive_file_id),
                     manifest_drive_file_id = ?,
                     error_message = NULL
                 WHERE backup_id = ?`,
                [
                    Number(c.total_files || 0),
                    Number(c.total_size || 0),
                    c.database_snapshot_id || null,
                    c.db_drive_file_id || null,
                    c.manifest_drive_file_id,
                    c.backup_id
                ]
            );
            await this.writeAuditLog({
                userId: 'backup-worker',
                actorName: 'Backup Engine',
                action: 'BACKUP_RECONCILED',
                backupId: c.backup_id,
                description: `Status job disinkronkan ke Completed karena manifest & ${c.total_files || 0} file di Google Drive sudah 100% terverifikasi.`
            }).catch(() => {});
        }
    }

    /**
     * Persist thousands of backup_file_records + backup_manifests inside an ISOLATED SQLite connection
     * (`BEGIN IMMEDIATE` ... `COMMIT`) using 50-row batched INSERTs.
     * Prevents shared-connection transaction collisions (`SQLITE_ERROR: cannot commit - no transaction is active`)
     * when other background services (MikroTik mirror, wallet, monitoring) run concurrent transactions on `services/database.js`.
     */
    async _persistManifestAndRecordsIsolated({
        backupId,
        allFileRecords,
        manifestParams
    }) {
        const isoDb = await new Promise((resolve, reject) => {
            const conn = new sqlite3.Database(RESOLVED_SQLITE_DB_PATH, (err) => {
                if (err) reject(err);
                else resolve(conn);
            });
        });

        const isoRun = (sql, params = []) => new Promise((resolve, reject) => {
            isoDb.run(sql, params, function (err) {
                if (err) reject(err);
                else resolve(this);
            });
        });

        try {
            try { isoDb.configure('busyTimeout', 20000); } catch (_) {}
            await isoRun('PRAGMA journal_mode = WAL');
            await isoRun('PRAGMA busy_timeout = 20000');

            await isoRun('BEGIN IMMEDIATE TRANSACTION');
            try {
                // Clean any partial records from a retried backup_id just in case
                await isoRun('DELETE FROM backup_file_records WHERE backup_id = ?', [backupId]);
                await isoRun('DELETE FROM backup_manifests WHERE backup_id = ?', [backupId]);

                // Batch insert 50 rows at a time (50 * 17 = 850 bound params < SQLite 999 legacy limit)
                const BATCH_SIZE = 50;
                const rowPlaceholder = '(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)';
                for (let i = 0; i < allFileRecords.length; i += BATCH_SIZE) {
                    const chunk = allFileRecords.slice(i, i + BATCH_SIZE);
                    const placeholders = chunk.map(() => rowPlaceholder).join(', ');
                    const flatParams = [];
                    for (const f of chunk) {
                        flatParams.push(
                            backupId,
                            f.category,
                            f.storage_scope,
                            f.original_path,
                            f.file_name,
                            f.customer_ref || null,
                            f.drive_file_id || null,
                            f.drive_folder_id || null,
                            f.file_size || 0,
                            f.uploaded_size || 0,
                            f.checksum,
                            f.encrypted_checksum || null,
                            f.is_encrypted ? 1 : 0,
                            f.last_modified || null,
                            f.change_type,
                            f.upload_status,
                            manifestParams.nowDone
                        );
                    }
                    await isoRun(
                        `INSERT INTO backup_file_records (
                            backup_id, category, storage_scope, original_path, file_name,
                            customer_ref, drive_file_id, drive_folder_id, file_size, uploaded_size,
                            checksum, encrypted_checksum, is_encrypted, last_modified,
                            change_type, upload_status, created_at
                        ) VALUES ${placeholders}`,
                        flatParams
                    );
                }

                await isoRun(
                    `INSERT INTO backup_manifests (
                        backup_id, manifest_path, drive_file_id, checksum, backup_timestamp,
                        backup_type, tier, database_snapshot_id, db_drive_file_id, db_file_name,
                        db_checksum, db_size, encrypted, total_files, total_size,
                        schema_version, app_version, manifest_status, created_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'verified', ?)`,
                    [
                        backupId,
                        manifestParams.localManifestPath,
                        manifestParams.uploadedManifestId,
                        manifestParams.manifestChecksum,
                        manifestParams.backupTimestamp,
                        manifestParams.backupType,
                        manifestParams.tier,
                        manifestParams.dbSnapshotId,
                        manifestParams.dbDriveFileId,
                        manifestParams.dbFileName,
                        manifestParams.dbChecksum,
                        manifestParams.dbSize,
                        manifestParams.encryptedFlag,
                        manifestParams.totalFiles,
                        manifestParams.totalSize,
                        manifestParams.schemaVersion,
                        manifestParams.appVersion,
                        manifestParams.nowDone
                    ]
                );

                await isoRun('COMMIT');
            } catch (txErr) {
                await isoRun('ROLLBACK').catch(() => {});
                throw txErr;
            }
        } finally {
            await new Promise((r) => isoDb.close(() => r()));
        }
    }

    /**
     * Read current Backup & Retention configuration (with sensible ISP defaults).
     */
    getConfiguration() {
        return {
            autoEnabled: getSetting('backup_dr.auto_enabled', true) !== false && getSetting('backup_dr.auto_enabled', 'true') !== 'false',
            dbCron: getSetting('backup_dr.db_cron', '0 2 * * *'), // 02:00 WIB daily
            filesCron: getSetting('backup_dr.files_cron', '30 2 * * *'), // 02:30 WIB daily
            weeklyCron: getSetting('backup_dr.weekly_cron', '0 3 * * 0'), // Sunday 03:00 WIB
            monthlyCron: getSetting('backup_dr.monthly_cron', '30 3 1 * *'), // 1st of month 03:30 WIB
            defaultMode: getSetting('backup_dr.default_mode', 'incremental'), // 'incremental' | 'full'
            dbEngine: getSetting('backup_dr.db_engine', process.env.DB_ENGINE || 'sqlite'), // 'sqlite' | 'mysql'
            encryptDatabase: getSetting('backup_dr.encrypt_database', true) !== false,
            encryptCustomerFiles: Boolean(getSetting('backup_dr.encrypt_customer_files', false) === true || getSetting('backup_dr.encrypt_customer_files', 'false') === 'true'),
            hasEncryptionKey: hasConfiguredEncryptionKey(),
            encryptionKeySource: process.env.BACKUP_ENCRYPTION_KEY ? 'env' : (getSetting('backup_dr.encryption_key_enc', '') ? 'encrypted_setting' : 'none'),
            retention: {
                dailyKeep: Math.max(1, parseInt(getSetting('backup_dr.retention_daily', 7), 10) || 7),
                weeklyKeep: Math.max(1, parseInt(getSetting('backup_dr.retention_weekly', 4), 10) || 4),
                monthlyKeep: Math.max(1, parseInt(getSetting('backup_dr.retention_monthly', 12), 10) || 12)
            },
            notifyOnSuccess: getSetting('backup_dr.notify_on_success', true) !== false,
            notifyOnFailure: getSetting('backup_dr.notify_on_failure', true) !== false,
            notifyTelegram: Boolean(getSetting('backup_dr.notify_telegram', true) !== false),
            monitoredSources: CUSTOMER_FILE_SOURCES.map((s) => ({
                relDir: s.relDir,
                category: s.category,
                exists: fs.existsSync(path.join(PROJECT_ROOT, s.relDir))
            }))
        };
    }

    /**
     * Save Backup Configuration & optional new Encryption Key (never stored plaintext!).
     */
    async updateConfiguration(payload = {}, actor = {}, ipAddress = null) {
        await this.ensureReady();
        if (payload.autoEnabled !== undefined) setSetting('backup_dr.auto_enabled', Boolean(payload.autoEnabled));
        if (payload.dbCron) setSetting('backup_dr.db_cron', String(payload.dbCron).trim());
        if (payload.filesCron) setSetting('backup_dr.files_cron', String(payload.filesCron).trim());
        if (payload.weeklyCron) setSetting('backup_dr.weekly_cron', String(payload.weeklyCron).trim());
        if (payload.monthlyCron) setSetting('backup_dr.monthly_cron', String(payload.monthlyCron).trim());
        if (payload.defaultMode && ['incremental', 'full'].includes(payload.defaultMode)) {
            setSetting('backup_dr.default_mode', payload.defaultMode);
        }
        if (payload.encryptDatabase !== undefined) setSetting('backup_dr.encrypt_database', Boolean(payload.encryptDatabase));
        if (payload.encryptCustomerFiles !== undefined) setSetting('backup_dr.encrypt_customer_files', Boolean(payload.encryptCustomerFiles));
        if (payload.notifyOnSuccess !== undefined) setSetting('backup_dr.notify_on_success', Boolean(payload.notifyOnSuccess));
        if (payload.notifyOnFailure !== undefined) setSetting('backup_dr.notify_on_failure', Boolean(payload.notifyOnFailure));
        if (payload.notifyTelegram !== undefined) setSetting('backup_dr.notify_telegram', Boolean(payload.notifyTelegram));

        if (payload.retention && typeof payload.retention === 'object') {
            if (payload.retention.dailyKeep) setSetting('backup_dr.retention_daily', Math.max(1, parseInt(payload.retention.dailyKeep, 10) || 7));
            if (payload.retention.weeklyKeep) setSetting('backup_dr.retention_weekly', Math.max(1, parseInt(payload.retention.weeklyKeep, 10) || 4));
            if (payload.retention.monthlyKeep) setSetting('backup_dr.retention_monthly', Math.max(1, parseInt(payload.retention.monthlyKeep, 10) || 12));
        }

        if (payload.newEncryptionKey && String(payload.newEncryptionKey).trim().length > 0) {
            const cleanKey = String(payload.newEncryptionKey).trim();
            if (cleanKey.length < 12) {
                const err = new Error('Backup Encryption Key minimal 12 karakter demi keamanan data pelanggan.');
                err.statusCode = 400;
                throw err;
            }
            setSetting('backup_dr.encryption_key_enc', encryptCredentialJson({ passphrase: cleanKey, updatedAt: nowJakartaSql() }));
        }

        await this.writeAuditLog({
            userId: actor.id || 'admin',
            actorName: actor.name || 'Super Admin',
            action: 'UPDATE_BACKUP_CONFIG',
            description: 'Memperbarui jadwal, retensi, atau konfigurasi enkripsi Backup & Disaster Recovery',
            ipAddress
        });

        return this.getConfiguration();
    }

    async writeAuditLog({ userId = 'system', actorName = 'System', action, backupId = null, recoveryId = null, description, ipAddress = null }) {
        try {
            await this.ensureReady();
            await dbRun(
                `INSERT INTO backup_audit_logs (user_id, actor_name, action, backup_id, recovery_id, description, ip_address, created_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
                [
                    String(userId),
                    String(actorName || 'System'),
                    String(action),
                    backupId || null,
                    recoveryId || null,
                    String(description || '').slice(0, 600),
                    ipAddress || null,
                    nowJakartaSql()
                ]
            );
        } catch (err) {
            logger.warn(`[BACKUP-AUDIT] Non-fatal log error: ${err.message}`);
        }
    }

    /**
     * Send Admin in-app notification + optional Telegram alert (Section 16).
     */
    async notifyAdmins({ type, title, message }) {
        try {
            await adminNotificationService.addNotification(type || 'backup', title || 'Backup Sistem', message || '');
        } catch (_) {}

        const cfg = this.getConfiguration();
        if (!cfg.notifyTelegram) return;
        const botToken = getSetting('telegram_bot.bot_token') || process.env.TELEGRAM_BOT_TOKEN;
        const chatId = getSetting('telegram_bot.backup_chat_id') || process.env.TELEGRAM_CHAT_ID;
        if (!botToken || !chatId) return;

        try {
            await axios.post(`https://api.telegram.org/bot${botToken}/sendMessage`, {
                chat_id: chatId,
                text: `${title}\n\n${message}`
            }, { timeout: 10000 });
        } catch (_) {}
    }

    /**
     * Enqueue a Backup Job (`database` | `customer_files` | `full` | `weekly_snapshot` | `monthly_snapshot`).
     */
    async enqueueBackupJob({
        backupType = 'full',
        backupMode = null,
        tier = 'manual',
        triggeredBy = 'Super Admin',
        actorId = 'admin',
        ipAddress = null
    } = {}) {
        await this.ensureReady();
        const validTypes = ['database', 'customer_files', 'full', 'weekly_snapshot', 'monthly_snapshot'];
        if (!validTypes.includes(backupType)) {
            const err = new Error(`Jenis backup tidak valid: ${backupType}`);
            err.statusCode = 400;
            throw err;
        }

        const cfg = this.getConfiguration();
        const effectiveMode = backupMode || (['weekly_snapshot', 'monthly_snapshot', 'full'].includes(backupType) ? 'full' : cfg.defaultMode);
        const effectiveTier = backupType === 'weekly_snapshot'
            ? 'weekly'
            : (backupType === 'monthly_snapshot' ? 'monthly' : (tier || 'daily'));

        const { datePart, timePart, sqlTs } = jakartaCompactStamp();
        const backupId = `bkp_${datePart.replace(/-/g, '')}_${timePart}_${crypto.randomBytes(2).toString('hex')}`;

        await dbRun(
            `INSERT INTO backup_jobs (
                backup_id, backup_type, backup_mode, tier, status,
                triggered_by, created_at
            ) VALUES (?, ?, ?, ?, 'Queued', ?, ?)`,
            [backupId, backupType, effectiveMode, effectiveTier, triggeredBy, sqlTs]
        );

        await this.writeAuditLog({
            userId: actorId,
            actorName: triggeredBy,
            action: 'QUEUE_BACKUP_JOB',
            backupId,
            description: `Menjadwalkan job backup ${backupType} (${effectiveMode}, tier=${effectiveTier})`,
            ipAddress
        });

        this.jobQueue.push({ backupId });
        setImmediate(() => this._drainQueue());

        return this.getBackupJobById(backupId);
    }

    async _drainQueue() {
        if (this.isWorkerRunning) return;
        this.isWorkerRunning = true;
        try {
            while (this.jobQueue.length > 0) {
                const { backupId } = this.jobQueue.shift();
                await this._executeBackupJob(backupId).catch((err) => {
                    logger.error(`[BACKUP-ENGINE] Worker unhandled error (${backupId}): ${err.message}`);
                });
            }
        } finally {
            this.isWorkerRunning = false;
            this.activeJobProgress = null;
        }
    }

    async _setJobStatus(backupId, status, extraCols = {}) {
        const sets = ['status = ?'];
        const vals = [status];
        for (const [k, v] of Object.entries(extraCols)) {
            sets.push(`${k} = ?`);
            vals.push(v);
        }
        vals.push(backupId);
        await dbRun(`UPDATE backup_jobs SET ${sets.join(', ')} WHERE backup_id = ?`, vals);
        if (this.activeJobProgress && this.activeJobProgress.backupId === backupId) {
            this.activeJobProgress.status = status;
            Object.assign(this.activeJobProgress, extraCols);
        }
    }

    /**
     * Check free temporary disk space before creating database dumps.
     */
    async _checkDiskSpaceOrWarn(workDir) {
        if (typeof fs.statfsSync !== 'function') return;
        const st = fs.statfsSync(workDir);
        const freeBytes = Number(st.bavail) * Number(st.bsize);
        const minRequired = 150 * 1024 * 1024; // 150 MB minimum safety margin
        if (freeBytes > 0 && freeBytes < minRequired) {
            await this.notifyAdmins({
                type: 'backup_disk_low',
                title: '⚠️ Kapasitas Disk Server Hampir Penuh',
                message: `Sisa ruang disk sementara hanya ${(freeBytes / (1024 * 1024)).toFixed(1)} MB (< 150 MB). Proses backup dihentikan demi mencegah gangguan database.`
            });
            throw new Error(`Ruang disk sementara hampir penuh (${(freeBytes / (1024 * 1024)).toFixed(1)} MB tersisa). Bersihkan ruang server terlebih dahulu.`);
        }
    }

    /**
     * Step 3–5 of Backup Process Engine:
     * Non-blocking online database snapshot -> `.sql.gz` compression -> integrity verification -> optional AES-256-GCM encryption.
     */
    async _createVerifiedDatabaseSnapshot(jobWorkDir, stamp, cfg, passphrase) {
        const baseSqlGzName = `mediatech_db_${stamp.datePart}_${stamp.timePart}.sql.gz`;
        const sqlGzPath = path.join(jobWorkDir, baseSqlGzName);

        if (cfg.dbEngine === 'mysql' && process.env.MYSQL_HOST && process.env.MYSQL_DATABASE) {
            // Optional MySQL/MariaDB consistent online dump (--single-transaction avoids table locks on InnoDB)
            await new Promise((resolve, reject) => {
                const args = [
                    `--host=${process.env.MYSQL_HOST}`,
                    `--port=${process.env.MYSQL_PORT || '3306'}`,
                    `--user=${process.env.MYSQL_USER || 'root'}`,
                    '--single-transaction',
                    '--quick',
                    '--routines',
                    '--triggers',
                    '--events',
                    process.env.MYSQL_DATABASE
                ];
                const child = spawn('mysqldump', args, {
                    shell: false,
                    windowsHide: true,
                    env: { ...process.env, MYSQL_PWD: process.env.MYSQL_PASSWORD || '' }
                });
                const gzip = zlib.createGzip({ level: 6 });
                const out = fs.createWriteStream(sqlGzPath, { mode: 0o600 });
                let errTxt = '';
                child.stderr.on('data', (d) => { errTxt += d.toString(); });
                child.stdout.pipe(gzip).pipe(out);
                out.on('finish', () => resolve());
                out.on('error', reject);
                child.on('error', (e) => reject(new Error(`Gagal menjalankan mysqldump: ${e.message}`)));
                child.on('close', (code) => {
                    if (code !== 0) reject(new Error(`mysqldump keluar dengan kode ${code}: ${errTxt.slice(0, 240)}`));
                });
            });
        } else {
            // Primary Production Engine: SQLite WAL Hot Non-Blocking Snapshot (`VACUUM INTO`) + Complete SQL Dump `.sql.gz`
            const hotSnapSqlite = path.join(jobWorkDir, `hot_snapshot_${Date.now()}.sqlite`);
            const escapedSnap = hotSnapSqlite.replace(/'/g, "''");
            await dbRun(`VACUUM INTO '${escapedSnap}'`);

            // Open isolated snapshot read-only so production `data/billing.db` experiences ZERO lock contention!
            const roDb = await new Promise((resolve, reject) => {
                const conn = new sqlite3.Database(hotSnapSqlite, sqlite3.OPEN_READONLY, (err) => {
                    if (err) reject(err);
                    else resolve(conn);
                });
            });

            try {
                const integrity = await new Promise((resolve, reject) => {
                    roDb.get('PRAGMA integrity_check', (e, r) => (e ? reject(e) : resolve(r)));
                });
                const integrityVal = integrity ? Object.values(integrity)[0] : '';
                if (String(integrityVal).toLowerCase() !== 'ok') {
                    throw new Error(`Pemeriksaan integritas snapshot SQLite gagal: ${integrityVal}`);
                }

                const schemaObjs = await new Promise((resolve, reject) => {
                    roDb.all(
                        `SELECT type, name, tbl_name, sql
                         FROM sqlite_master
                         WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%'
                         ORDER BY CASE type WHEN 'table' THEN 1 WHEN 'index' THEN 2 WHEN 'trigger' THEN 3 WHEN 'view' THEN 4 ELSE 5 END, rowid`,
                        (e, rows) => (e ? reject(e) : resolve(rows || []))
                    );
                });

                await new Promise((resolve, reject) => {
                    const gzip = zlib.createGzip({ level: 6 });
                    const out = fs.createWriteStream(sqlGzPath, { mode: 0o600 });
                    gzip.pipe(out);
                    out.on('error', reject);
                    gzip.on('error', reject);

                    const writeChunk = (str) => new Promise((resW) => {
                        if (!gzip.write(str)) gzip.once('drain', resW);
                        else resW();
                    });

                    (async () => {
                        await writeChunk(`-- MediaTech Billing Consistent Database Dump\n`);
                        await writeChunk(`-- Generated At (Asia/Jakarta): ${stamp.sqlTs}\n`);
                        await writeChunk(`-- App Version: ${pkgJson.version}\n`);
                        await writeChunk(`PRAGMA foreign_keys = OFF;\nBEGIN TRANSACTION;\n\n`);

                        const tables = schemaObjs.filter((o) => o.type === 'table');
                        for (const tbl of tables) {
                            await writeChunk(`-- Table: ${tbl.name}\n${tbl.sql};\n`);
                            const rows = await new Promise((resR, rejR) => {
                                roDb.all(`SELECT * FROM "${tbl.name.replace(/"/g, '""')}"`, (e, r) => (e ? rejR(e) : resR(r || [])));
                            });
                            if (rows.length > 0) {
                                const cols = Object.keys(rows[0]).map((c) => `"${c.replace(/"/g, '""')}"`).join(', ');
                                let batchBuf = '';
                                for (const row of rows) {
                                    const vals = Object.values(row).map(escapeSqlValue).join(', ');
                                    batchBuf += `INSERT INTO "${tbl.name.replace(/"/g, '""')}" (${cols}) VALUES (${vals});\n`;
                                    if (batchBuf.length >= 65536) {
                                        await writeChunk(batchBuf);
                                        batchBuf = '';
                                    }
                                }
                                if (batchBuf) await writeChunk(batchBuf);
                            }
                            await writeChunk('\n');
                        }

                        // Indexes, Triggers, Views
                        for (const obj of schemaObjs.filter((o) => o.type !== 'table')) {
                            await writeChunk(`${obj.sql};\n`);
                        }

                        await writeChunk(`\nCOMMIT;\nPRAGMA foreign_keys = ON;\n`);
                        gzip.end();
                    })().catch((streamErr) => {
                        gzip.destroy(streamErr);
                        reject(streamErr);
                    });

                    out.on('finish', resolve);
                });
            } finally {
                await new Promise((r) => roDb.close(() => r()));
                if (fs.existsSync(hotSnapSqlite)) {
                    try { fs.unlinkSync(hotSnapSqlite); } catch (_) {}
                }
            }
        }

        const plainStat = fs.statSync(sqlGzPath);
        if (plainStat.size < 128) {
            throw new Error('Hasil dump database terlalu kecil atau kosong.');
        }
        const plainSha256 = await computeFileSha256(sqlGzPath);

        // Encrypt `.sql.gz` -> `.sql.gz.enc` when encryption is enabled & passphrase configured
        const shouldEncrypt = Boolean(cfg.encryptDatabase && passphrase);
        let finalUploadPath = sqlGzPath;
        let finalFileName = baseSqlGzName;
        let uploadedSha256 = plainSha256;
        let uploadedSize = plainStat.size;

        if (shouldEncrypt) {
            finalFileName = `${baseSqlGzName}.enc`;
            finalUploadPath = path.join(jobWorkDir, finalFileName);
            await encryptFileAesGcm(sqlGzPath, finalUploadPath, passphrase);
            uploadedSize = fs.statSync(finalUploadPath).size;
            uploadedSha256 = await computeFileSha256(finalUploadPath);
            try { fs.unlinkSync(sqlGzPath); } catch (_) {}
        }

        return {
            snapshotId: `dbsnap_${stamp.datePart.replace(/-/g, '')}_${stamp.timePart}`,
            engine: cfg.dbEngine === 'mysql' ? 'mysql' : 'sqlite',
            localPath: finalUploadPath,
            fileName: finalFileName,
            plaintextSha256: plainSha256,
            plaintextSize: plainStat.size,
            uploadedSha256,
            uploadedSize,
            encrypted: shouldEncrypt
        };
    }

    /**
     * Build lookup map connecting uploaded filenames to Customer IDs / Invoice numbers so customer relationships are preserved!
     */
    async _buildCustomerFileRelationMap() {
        const relMap = new Map();
        try {
            const customers = await dbAll('SELECT id, username, name, ktp_photo_path FROM customers');
            for (const c of customers) {
                if (c.ktp_photo_path) {
                    relMap.set(path.basename(c.ktp_photo_path), `customer:${c.id}:${c.username || c.name || ''}`);
                }
            }
        } catch (_) {}

        try {
            const docs = await dbAll('SELECT customer_id, file_path FROM customer_docs');
            for (const d of docs) {
                if (d.file_path) relMap.set(path.basename(d.file_path), `customer:${d.customer_id}`);
            }
        } catch (_) {}

        try {
            const confs = await dbAll('SELECT customer_id, invoice_id, proof_image FROM payment_confirmations WHERE proof_image IS NOT NULL');
            for (const p of confs) {
                if (p.proof_image) relMap.set(path.basename(p.proof_image), `customer:${p.customer_id}:invoice:${p.invoice_id || ''}`);
            }
        } catch (_) {}

        return relMap;
    }

    /**
     * Load last verified manifest's file map for O(1) SHA-256 incremental diffing.
     */
    async _loadLastVerifiedFileIndex() {
        const lastManifest = await dbGet(
            `SELECT backup_id FROM backup_manifests
             WHERE manifest_status = 'verified' AND total_files > 0
             ORDER BY id DESC LIMIT 1`
        );
        if (!lastManifest) return new Map();

        const rows = await dbAll(
            `SELECT * FROM backup_file_records
             WHERE backup_id = ? AND upload_status IN ('uploaded', 'reused_incremental')`,
            [lastManifest.backup_id]
        );
        const map = new Map();
        for (const r of rows) {
            map.set(r.original_path, r);
        }
        return map;
    }

    /**
     * Execute full 13-stage Backup Process Engine (Section 8).
     */
    async _executeBackupJob(backupId) {
        const startedMs = Date.now();
        const stamp = jakartaCompactStamp();
        const jobRow = await dbGet('SELECT * FROM backup_jobs WHERE backup_id = ?', [backupId]);
        if (!jobRow) return;

        const jobWorkDir = path.join(BACKUP_PRIVATE_WORK_ROOT, 'temp', backupId);
        ensureDir(jobWorkDir);

        this.activeJobProgress = {
            backupId,
            backupType: jobRow.backup_type,
            status: 'Preparing',
            processedFiles: 0,
            totalCandidateFiles: 0
        };

        const cfg = this.getConfiguration();
        const passphrase = resolveBackupEncryptionPassphrase();
        const includeDb = ['database', 'full', 'weekly_snapshot', 'monthly_snapshot'].includes(jobRow.backup_type);
        const includeFiles = ['customer_files', 'full', 'weekly_snapshot', 'monthly_snapshot'].includes(jobRow.backup_type);

        await this._setJobStatus(backupId, 'Preparing', { started_at: stamp.sqlTs });

        try {
            // 1. Check disk space & verify Google Drive connectivity + private hierarchy
            await this._checkDiskSpaceOrWarn(jobWorkDir);
            await googleDriveService.verifyConnection();
            const driveTree = await googleDriveService.ensureStandardBackupHierarchy();

            let dbResult = null;
            let sysConfigResult = null;

            // 2. Database Snapshot -> Compress -> Encrypt -> Upload -> Verify
            if (includeDb) {
                await this._setJobStatus(backupId, 'Compressing');
                dbResult = await this._createVerifiedDatabaseSnapshot(jobWorkDir, stamp, cfg, passphrase);

                await this._setJobStatus(backupId, 'Uploading');
                const dbTargetFolderId = jobRow.tier === 'weekly'
                    ? driveTree.dbWeekly
                    : (jobRow.tier === 'monthly' ? driveTree.dbMonthly : driveTree.dbDaily);

                const uploadedDb = await googleDriveService.uploadLocalFileVerified({
                    localFilePath: dbResult.localPath,
                    fileName: dbResult.fileName,
                    parentFolderId: dbTargetFolderId,
                    sha256: dbResult.uploadedSha256,
                    appProperties: {
                        mtb_backup_id: backupId,
                        mtb_type: 'database_snapshot',
                        mtb_plain_sha256: dbResult.plaintextSha256,
                        mtb_encrypted: dbResult.encrypted ? '1' : '0'
                    }
                });
                dbResult.driveFileId = uploadedDb.id;
                dbResult.driveFolderId = dbTargetFolderId;

                // 2b. Also snapshot & upload separate logs.db to the same Google Drive DB folder
                try {
                    const logsDbPath = process.env.LOGS_DB_PATH
                        ? path.resolve(process.env.LOGS_DB_PATH)
                        : path.join(path.dirname(DB_PATH), 'logs.db');
                    if (fs.existsSync(logsDbPath)) {
                        const rawDb = require('./database');
                        await new Promise((resolve) => rawDb.run('PRAGMA logs_db.wal_checkpoint(TRUNCATE)', () => resolve()));
                        const logsCopyPath = path.join(jobWorkDir, `logs_${stamp.datePart}_${stamp.timePart}.db`);
                        fs.copyFileSync(logsDbPath, logsCopyPath);
                        const gzName = `logs_${stamp.datePart}_${stamp.timePart}.db.gz`;
                        const gzPath = path.join(jobWorkDir, gzName);
                        await new Promise((resolve, reject) => {
                            const zlib = require('zlib');
                            fs.createReadStream(logsCopyPath)
                                .pipe(zlib.createGzip({ level: 6 }))
                                .pipe(fs.createWriteStream(gzPath))
                                .on('finish', resolve)
                                .on('error', reject);
                        });
                        try { fs.unlinkSync(logsCopyPath); } catch (_) {}

                        let logsUploadPath = gzPath;
                        let logsFileName = gzName;
                        if (passphrase) {
                            logsFileName = `${gzName}.enc`;
                            const encLogsPath = path.join(jobWorkDir, logsFileName);
                            await encryptFileAesGcm(gzPath, encLogsPath, passphrase);
                            try { fs.unlinkSync(gzPath); } catch (_) {}
                            logsUploadPath = encLogsPath;
                        }
                        const logsSha = await computeFileSha256(logsUploadPath);
                        const upLogs = await googleDriveService.uploadLocalFileVerified({
                            localFilePath: logsUploadPath,
                            fileName: logsFileName,
                            parentFolderId: dbTargetFolderId,
                            sha256: logsSha,
                            appProperties: {
                                mtb_backup_id: backupId,
                                mtb_type: 'logs_database_snapshot',
                                mtb_encrypted: passphrase ? '1' : '0'
                            }
                        });
                        dbResult.logsDriveFileId = upLogs.id;
                        dbResult.logsFileName = logsFileName;
                        logger.info(`[BACKUP-DR] logs.db snapshot uploaded to Google Drive: ${logsFileName}`);
                    }
                } catch (logsUpErr) {
                    logger.warn(`[BACKUP-DR] Optional logs.db upload skipped/failed: ${logsUpErr.message}`);
                }

                // System Configuration Snapshot (encrypted if passphrase present)
                const settingsPath = path.join(PROJECT_ROOT, 'settings.json');
                if (fs.existsSync(settingsPath)) {
                    const sysBaseName = `sysconfig_${stamp.datePart}_${stamp.timePart}.json`;
                    let sysUploadPath = path.join(jobWorkDir, sysBaseName);
                    fs.copyFileSync(settingsPath, sysUploadPath);
                    const plainSysSha = await computeFileSha256(sysUploadPath);
                    let sysFileName = sysBaseName;
                    let sysUpSha = plainSysSha;
                    let sysEncrypted = false;
                    if (passphrase) {
                        sysFileName = `${sysBaseName}.enc`;
                        const encSysPath = path.join(jobWorkDir, sysFileName);
                        await encryptFileAesGcm(sysUploadPath, encSysPath, passphrase);
                        try { fs.unlinkSync(sysUploadPath); } catch (_) {}
                        sysUploadPath = encSysPath;
                        sysUpSha = await computeFileSha256(sysUploadPath);
                        sysEncrypted = true;
                    }
                    const upSys = await googleDriveService.uploadLocalFileVerified({
                        localFilePath: sysUploadPath,
                        fileName: sysFileName,
                        parentFolderId: driveTree.systemConfig,
                        sha256: sysUpSha,
                        appProperties: { mtb_backup_id: backupId, mtb_type: 'system_config' }
                    });
                    sysConfigResult = {
                        driveFileId: upSys.id,
                        fileName: sysFileName,
                        plaintextSha256: plainSysSha,
                        uploadedSha256: sysUpSha,
                        encrypted: sysEncrypted
                    };
                }
            }

            // 3. Scan Individual Customer Files & Perform SHA-256 Incremental Comparison
            const manifestFileEntries = [];
            const deletedLocallyEntries = [];
            let uploadedCount = 0;
            let skippedCount = 0;
            let totalFilesBytes = 0;

            if (includeFiles) {
                await this._setJobStatus(backupId, 'Running');
                const [relationMap, prevIndex] = await Promise.all([
                    this._buildCustomerFileRelationMap(),
                    jobRow.backup_mode === 'incremental' ? this._loadLastVerifiedFileIndex() : Promise.resolve(new Map())
                ]);

                const discovered = [];
                for (const src of CUSTOMER_FILE_SOURCES) {
                    const absBase = path.join(PROJECT_ROOT, src.relDir);
                    if (!fs.existsSync(absBase)) continue;
                    const absFiles = walkFilesRecursive(absBase);
                    for (const absFile of absFiles) {
                        const relFromRoot = path.relative(PROJECT_ROOT, absFile).replace(/\\/g, '/');
                        const relInsideSource = path.relative(absBase, absFile).replace(/\\/g, '/');
                        discovered.push({
                            absFile,
                            relFromRoot,
                            relSubDir: path.posix.dirname(relInsideSource) === '.' ? '' : path.posix.dirname(relInsideSource),
                            fileName: path.basename(absFile),
                            scope: src.scope,
                            category: src.category,
                            driveFolderKey: src.driveFolderKey
                        });
                    }
                }

                if (this.activeJobProgress) {
                    this.activeJobProgress.totalCandidateFiles = discovered.length;
                }

                await this._setJobStatus(backupId, 'Uploading');
                const seenPaths = new Set();
                const subfolderCache = new Map();

                for (const item of discovered) {
                    seenPaths.add(item.relFromRoot);
                    const fStat = fs.statSync(item.absFile);
                    const fileSha256 = await computeFileSha256(item.absFile);
                    const lastModIso = fStat.mtime.toISOString();
                    const customerRef = relationMap.get(item.fileName) || null;
                    totalFilesBytes += fStat.size;

                    const prev = prevIndex.get(item.relFromRoot);
                    if (
                        jobRow.backup_mode === 'incremental' &&
                        prev &&
                        prev.checksum === fileSha256 &&
                        prev.drive_file_id
                    ) {
                        // Unchanged file -> skip upload, preserve exact Drive File ID in new manifest!
                        skippedCount++;
                        const rec = {
                            category: item.category,
                            storage_scope: item.scope,
                            original_path: item.relFromRoot,
                            file_name: item.fileName,
                            customer_ref: customerRef,
                            drive_file_id: prev.drive_file_id,
                            drive_folder_id: prev.drive_folder_id,
                            file_size: fStat.size,
                            uploaded_size: prev.uploaded_size || fStat.size,
                            checksum: fileSha256,
                            encrypted_checksum: prev.encrypted_checksum || fileSha256,
                            is_encrypted: Boolean(prev.is_encrypted),
                            last_modified: lastModIso,
                            change_type: 'unchanged',
                            upload_status: 'reused_incremental'
                        };
                        manifestFileEntries.push(rec);
                    } else {
                        // New or Modified file -> upload individually preserving subfolder hierarchy!
                        const categoryRootId = driveTree[item.driveFolderKey];
                        let targetParentId = categoryRootId;
                        if (item.relSubDir) {
                            const subKey = `${categoryRootId}::${item.relSubDir}`;
                            if (subfolderCache.has(subKey)) {
                                targetParentId = subfolderCache.get(subKey);
                            } else {
                                const segs = ['Customer Files', item.category, ...item.relSubDir.split('/').filter(Boolean)];
                                targetParentId = await googleDriveService.ensureSubfolderPath(segs);
                                subfolderCache.set(subKey, targetParentId);
                            }
                        }

                        const encryptThisFile = Boolean(cfg.encryptCustomerFiles && passphrase);
                        let uploadSourcePath = item.absFile;
                        let uploadName = item.fileName;
                        let uploadSha = fileSha256;
                        let uploadBytes = fStat.size;

                        if (encryptThisFile) {
                            uploadName = `${item.fileName}.enc`;
                            uploadSourcePath = path.join(jobWorkDir, `f_${crypto.randomBytes(6).toString('hex')}.enc`);
                            await encryptFileAesGcm(item.absFile, uploadSourcePath, passphrase);
                            uploadBytes = fs.statSync(uploadSourcePath).size;
                            uploadSha = await computeFileSha256(uploadSourcePath);
                        }

                        try {
                            const upFile = await googleDriveService.uploadLocalFileVerified({
                                localFilePath: uploadSourcePath,
                                fileName: uploadName,
                                parentFolderId: targetParentId,
                                sha256: uploadSha,
                                appProperties: {
                                    mtb_orig_path: item.relFromRoot,
                                    mtb_plain_sha256: fileSha256,
                                    mtb_customer: customerRef || ''
                                }
                            });
                            uploadedCount++;

                            manifestFileEntries.push({
                                category: item.category,
                                storage_scope: item.scope,
                                original_path: item.relFromRoot,
                                file_name: item.fileName,
                                drive_file_name: uploadName,
                                customer_ref: customerRef,
                                drive_file_id: upFile.id,
                                drive_folder_id: targetParentId,
                                file_size: fStat.size,
                                uploaded_size: uploadBytes,
                                checksum: fileSha256,
                                encrypted_checksum: uploadSha,
                                is_encrypted: encryptThisFile,
                                last_modified: lastModIso,
                                change_type: prev ? 'modified' : 'new',
                                upload_status: 'uploaded'
                            });
                        } finally {
                            if (encryptThisFile && fs.existsSync(uploadSourcePath)) {
                                try { fs.unlinkSync(uploadSourcePath); } catch (_) {}
                            }
                        }
                    }

                    if (this.activeJobProgress) {
                        this.activeJobProgress.processedFiles++;
                    }
                    // Save lightweight checkpoint every 25 files
                    if ((uploadedCount + skippedCount) % 25 === 0) {
                        await dbRun(
                            `UPDATE backup_jobs SET checkpoint_json = ? WHERE backup_id = ?`,
                            [JSON.stringify({ processed: uploadedCount + skippedCount, uploadedCount, skippedCount }), backupId]
                        ).catch(() => {});
                    }
                }

                // Track locally deleted files WITHOUT deleting their historical copies on Google Drive!
                for (const [prevPath, prevRec] of prevIndex.entries()) {
                    if (!seenPaths.has(prevPath)) {
                        deletedLocallyEntries.push({
                            category: prevRec.category,
                            storage_scope: prevRec.storage_scope,
                            original_path: prevPath,
                            file_name: prevRec.file_name,
                            customer_ref: prevRec.customer_ref,
                            drive_file_id: prevRec.drive_file_id,
                            file_size: prevRec.file_size,
                            checksum: prevRec.checksum,
                            last_modified: prevRec.last_modified,
                            change_type: 'deleted_locally',
                            upload_status: 'deleted_locally'
                        });
                    }
                }
            }

            // 4. Verification Stage + Build & Upload Self-Contained JSON Manifest (Section 6 & 8)
            await this._setJobStatus(backupId, 'Verifying');

            if (dbResult && dbResult.driveFileId) {
                const remoteDbMeta = await googleDriveService.getFileMetadata(dbResult.driveFileId);
                if (!remoteDbMeta || remoteDbMeta.trashed) {
                    throw new Error('Verifikasi snapshot database di Google Drive gagal: file tidak ditemukan.');
                }
            }

            const migCountRow = await dbGet('SELECT COUNT(*) as c FROM sqlite_master WHERE type = ?', ['table']);
            const schemaVersion = `tables:${migCountRow ? migCountRow.c : 0}`;
            const totalCombinedBytes = (dbResult ? dbResult.uploadedSize : 0) + totalFilesBytes;

            const manifestPayload = {
                manifest_format: 'mediatech-dr-manifest-v1',
                backup_id: backupId,
                backup_timestamp: stamp.sqlTs,
                timezone: 'Asia/Jakarta',
                backup_type: jobRow.backup_type,
                backup_mode: jobRow.backup_mode,
                tier: jobRow.tier,
                app_version: pkgJson.version,
                schema_version: schemaVersion,
                encryption: {
                    algorithm: 'aes-256-gcm-scrypt-mtbkp01',
                    database_encrypted: Boolean(dbResult?.encrypted),
                    files_encrypted: Boolean(cfg.encryptCustomerFiles && passphrase)
                },
                database_snapshot: dbResult
                    ? {
                        snapshot_id: dbResult.snapshotId,
                        engine: dbResult.engine,
                        drive_file_id: dbResult.driveFileId,
                        file_name: dbResult.fileName,
                        plaintext_sha256: dbResult.plaintextSha256,
                        uploaded_sha256: dbResult.uploadedSha256,
                        plaintext_size: dbResult.plaintextSize,
                        uploaded_size: dbResult.uploadedSize,
                        encrypted: dbResult.encrypted
                    }
                    : null,
                system_config: sysConfigResult,
                summary: {
                    total_active_files: manifestFileEntries.length,
                    uploaded_files: uploadedCount,
                    reused_incremental_files: skippedCount,
                    deleted_locally_files: deletedLocallyEntries.length,
                    total_files_bytes: totalFilesBytes,
                    total_backup_bytes: totalCombinedBytes
                },
                files: manifestFileEntries,
                deleted_locally: deletedLocallyEntries
            };

            const manifestJsonStr = JSON.stringify(manifestPayload, null, 2);
            const manifestChecksum = crypto.createHash('sha256').update(manifestJsonStr, 'utf8').digest('hex');
            const manifestFileName = `manifest_${backupId}.json`;
            const localManifestPath = path.join(BACKUP_PRIVATE_WORK_ROOT, 'manifests', manifestFileName);
            fs.writeFileSync(localManifestPath, manifestJsonStr, { mode: 0o600 });

            const uploadedManifest = await googleDriveService.uploadLocalFileVerified({
                localFilePath: localManifestPath,
                fileName: manifestFileName,
                parentFolderId: driveTree.manifests,
                sha256: manifestChecksum,
                mimeType: 'application/json',
                appProperties: {
                    mtb_backup_id: backupId,
                    mtb_type: 'backup_manifest',
                    mtb_backup_type: jobRow.backup_type,
                    mtb_tier: jobRow.tier
                }
            });

            // Persist file records & manifest in an isolated SQLite connection (immune to shared-connection transaction interleaving)
            const nowDone = nowJakartaSql();
            await this._persistManifestAndRecordsIsolated({
                backupId,
                allFileRecords: [...manifestFileEntries, ...deletedLocallyEntries],
                manifestParams: {
                    localManifestPath,
                    uploadedManifestId: uploadedManifest.id,
                    manifestChecksum,
                    backupTimestamp: stamp.sqlTs,
                    backupType: jobRow.backup_type,
                    tier: jobRow.tier,
                    dbSnapshotId: dbResult ? dbResult.snapshotId : null,
                    dbDriveFileId: dbResult ? dbResult.driveFileId : null,
                    dbFileName: dbResult ? dbResult.fileName : null,
                    dbChecksum: dbResult ? dbResult.plaintextSha256 : null,
                    dbSize: dbResult ? dbResult.uploadedSize : 0,
                    encryptedFlag: (dbResult?.encrypted || (cfg.encryptCustomerFiles && passphrase)) ? 1 : 0,
                    totalFiles: manifestFileEntries.length,
                    totalSize: totalCombinedBytes,
                    schemaVersion,
                    appVersion: pkgJson.version,
                    nowDone
                }
            });

            const durationSec = Math.max(1, Math.round((Date.now() - startedMs) / 1000));
            await this._setJobStatus(backupId, 'Completed', {
                completed_at: nowDone,
                duration: durationSec,
                total_files: manifestFileEntries.length,
                uploaded_files: uploadedCount,
                skipped_files: skippedCount,
                total_size: totalCombinedBytes,
                db_snapshot_id: dbResult ? dbResult.snapshotId : null,
                db_drive_file_id: dbResult ? dbResult.driveFileId : null,
                manifest_drive_file_id: uploadedManifest.id,
                error_message: null
            });

            // Clean temporary workspace ONLY after backup & manifest are 100% verified!
            if (fs.existsSync(jobWorkDir)) {
                try { fs.rmSync(jobWorkDir, { recursive: true, force: true }); } catch (_) {}
            }

            await this.writeAuditLog({
                userId: 'backup-worker',
                actorName: 'Backup Engine',
                action: 'BACKUP_COMPLETED',
                backupId,
                description: `Backup ${jobRow.backup_type} selesai & terverifikasi (${manifestFileEntries.length} file, baru/ubah=${uploadedCount}, incremental=${skippedCount}, ${(totalCombinedBytes / (1024 * 1024)).toFixed(2)} MB, ${durationSec} dtk)`
            });

            // Run safe reference-counted retention ONLY after new backup succeeded!
            await this.enforceRetentionPolicy().catch((retErr) => {
                logger.warn(`[BACKUP-RETENTION] Warning: ${retErr.message}`);
            });

            if (cfg.notifyOnSuccess) {
                await this.notifyAdmins({
                    type: 'backup_success',
                    title: '✅ Backup Google Drive Berhasil & Terverifikasi',
                    message: `ID: ${backupId}\nTipe: ${jobRow.backup_type} (${jobRow.backup_mode})\nFile Aktif: ${manifestFileEntries.length} (Upload: ${uploadedCount}, Incremental Skip: ${skippedCount})\nUkuran: ${(totalCombinedBytes / (1024 * 1024)).toFixed(2)} MB • Durasi: ${durationSec} dtk`
                });
            }
        } catch (error) {
            const durationSec = Math.max(1, Math.round((Date.now() - startedMs) / 1000));
            const errMsg = String(error.message || 'Unknown backup error').slice(0, 500);

            // Preserve temp checkpoint info for troubleshooting; mark job Failed (never Completed!)
            await this._setJobStatus(backupId, 'Failed', {
                completed_at: nowJakartaSql(),
                duration: durationSec,
                error_message: errMsg
            });

            await this.writeAuditLog({
                userId: 'backup-worker',
                actorName: 'Backup Engine',
                action: 'BACKUP_FAILED',
                backupId,
                description: `Backup ${jobRow.backup_type} gagal: ${errMsg}`
            });

            await auditService.logSystemEvent({
                service: 'BACKUP_DR',
                category: 'GOOGLE_DRIVE',
                event: 'BACKUP_JOB_FAILED',
                severity: 'ERROR',
                status: 'FAILED',
                message: `Backup ${backupId} gagal: ${errMsg}`
            }).catch(() => {});

            if (cfg.notifyOnFailure) {
                await this.notifyAdmins({
                    type: 'backup_failed',
                    title: '❌ Backup Google Drive Gagal',
                    message: `ID: ${backupId}\nTipe: ${jobRow.backup_type}\nPenyebab: ${errMsg}`
                });
            }
        }
    }

    /**
     * Reference-Counted Retention Policy (Section 13):
     *  - Keeps N daily, N weekly, and N monthly verified snapshots (plus all pinned backups).
     *  - NEVER deletes the newest verified backup.
     *  - NEVER deletes any customer file on Google Drive that is still referenced by ANY retained manifest!
     */
    async enforceRetentionPolicy() {
        const cfg = this.getConfiguration();
        const tiers = [
            { name: 'daily', keep: cfg.retention.dailyKeep },
            { name: 'weekly', keep: cfg.retention.weeklyKeep },
            { name: 'monthly', keep: cfg.retention.monthlyKeep }
        ];

        const expiredManifests = [];
        for (const t of tiers) {
            const rows = await dbAll(
                `SELECT * FROM backup_manifests
                 WHERE tier = ? AND manifest_status = 'verified' AND is_pinned = 0
                 ORDER BY id DESC`,
                [t.name]
            );
            if (rows.length > t.keep) {
                expiredManifests.push(...rows.slice(t.keep));
            }
        }

        if (expiredManifests.length === 0) return { prunedManifests: 0, prunedDbSnapshots: 0 };

        // Collect all Drive File IDs still referenced by retained manifests
        const expiredIds = new Set(expiredManifests.map((m) => m.backup_id));
        const allVerified = await dbAll(`SELECT backup_id, db_drive_file_id FROM backup_manifests WHERE manifest_status = 'verified'`);
        const retainedBackupIds = allVerified.filter((m) => !expiredIds.has(m.backup_id)).map((m) => m.backup_id);

        const protectedDriveFileIds = new Set();
        for (const m of allVerified) {
            if (!expiredIds.has(m.backup_id) && m.db_drive_file_id) {
                protectedDriveFileIds.add(m.db_drive_file_id);
            }
        }
        if (retainedBackupIds.length > 0) {
            const placeholders = retainedBackupIds.map(() => '?').join(',');
            const retainedFiles = await dbAll(
                `SELECT DISTINCT drive_file_id FROM backup_file_records WHERE backup_id IN (${placeholders}) AND drive_file_id IS NOT NULL`,
                retainedBackupIds
            );
            for (const rf of retainedFiles) protectedDriveFileIds.add(rf.drive_file_id);
        }

        let prunedDbCount = 0;
        for (const exp of expiredManifests) {
            // Only delete DB snapshot on Drive if no retained manifest references it
            if (exp.db_drive_file_id && !protectedDriveFileIds.has(exp.db_drive_file_id)) {
                const ok = await googleDriveService.deleteFile(exp.db_drive_file_id, `retention_${exp.tier}`).catch(() => false);
                if (ok) prunedDbCount++;
            }
            if (exp.drive_file_id) {
                await googleDriveService.deleteFile(exp.drive_file_id, `retention_manifest_${exp.tier}`).catch(() => {});
            }
            await dbRun(
                `UPDATE backup_manifests SET manifest_status = 'deleted_by_retention' WHERE backup_id = ?`,
                [exp.backup_id]
            );
            await this.writeAuditLog({
                userId: 'retention-policy',
                actorName: 'Retention Manager',
                action: 'RETENTION_PRUNE',
                backupId: exp.backup_id,
                description: `Menghapus snapshot kadaluwarsa tier ${exp.tier} sesuai kebijakan retensi (file aktif tetap dipertahankan)`
            });
        }

        return { prunedManifests: expiredManifests.length, prunedDbSnapshots: prunedDbCount };
    }

    async togglePinBackup(backupId, pinned, actor = {}, ipAddress = null) {
        await this.ensureReady();
        const flag = pinned ? 1 : 0;
        await dbRun(`UPDATE backup_jobs SET is_pinned = ? WHERE backup_id = ?`, [flag, backupId]);
        await dbRun(`UPDATE backup_manifests SET is_pinned = ? WHERE backup_id = ?`, [flag, backupId]);
        await this.writeAuditLog({
            userId: actor.id || 'admin',
            actorName: actor.name || 'Super Admin',
            action: pinned ? 'PIN_BACKUP' : 'UNPIN_BACKUP',
            backupId,
            description: `${pinned ? 'Mengunci (mengecualikan dari retensi)' : 'Melepas kunci retensi'} backup ${backupId}`,
            ipAddress
        });
        return { backupId, is_pinned: Boolean(flag) };
    }

    // =========================================================================
    // DASHBOARD QUERIES (Overview, History, Job Status)
    // =========================================================================

    async getBackupJobById(backupId) {
        await this.ensureReady();
        const row = await dbGet('SELECT * FROM backup_jobs WHERE backup_id = ?', [String(backupId)]);
        return row;
    }

    async getDashboardOverview() {
        await this.ensureReady();
        const [
            driveStatus,
            lastSuccess,
            lastJob,
            dbBackupCountRow,
            latestFilesManifest,
            totalSizeRow,
            stats30d,
            recentJobs,
            recentRecoveries,
            recentAudits
        ] = await Promise.all([
            googleDriveService.getPublicStatus(),
            dbGet(`SELECT * FROM backup_jobs WHERE status = 'Completed' ORDER BY id DESC LIMIT 1`),
            dbGet(`SELECT * FROM backup_jobs ORDER BY id DESC LIMIT 1`),
            dbGet(`SELECT COUNT(*) as c FROM backup_manifests WHERE manifest_status = 'verified' AND db_drive_file_id IS NOT NULL`),
            dbGet(`SELECT total_files, backup_id, backup_timestamp FROM backup_manifests WHERE manifest_status = 'verified' AND total_files > 0 ORDER BY id DESC LIMIT 1`),
            dbGet(`SELECT COALESCE(SUM(total_size), 0) as total_bytes FROM backup_manifests WHERE manifest_status = 'verified'`),
            dbGet(
                `SELECT
                    COUNT(*) as total_runs,
                    SUM(CASE WHEN status = 'Completed' THEN 1 ELSE 0 END) as completed_runs,
                    SUM(CASE WHEN status = 'Failed' THEN 1 ELSE 0 END) as failed_runs
                 FROM backup_jobs`
            ),
            dbAll(`SELECT * FROM backup_jobs ORDER BY id DESC LIMIT 30`),
            dbAll(`SELECT * FROM recovery_jobs ORDER BY id DESC LIMIT 20`),
            dbAll(`SELECT * FROM backup_audit_logs ORDER BY id DESC LIMIT 30`)
        ]);

        const totalRuns = Number(stats30d?.total_runs || 0);
        const completedRuns = Number(stats30d?.completed_runs || 0);
        const successRate = totalRuns > 0 ? +((completedRuns / totalRuns) * 100).toFixed(1) : 100;

        return {
            drive: driveStatus,
            config: this.getConfiguration(),
            activeWorker: this.activeJobProgress,
            metrics: {
                lastSuccessfulBackup: lastSuccess || null,
                lastJobStatus: lastJob ? lastJob.status : 'Belum Pernah',
                lastJob: lastJob || null,
                totalDatabaseBackups: Number(dbBackupCountRow?.c || 0),
                totalCustomerFilesBackedUp: Number(latestFilesManifest?.total_files || 0),
                totalBackupSizeBytes: Number(totalSizeRow?.total_bytes || 0),
                successRate,
                totalRuns,
                failedRuns: Number(stats30d?.failed_runs || 0)
            },
            history: recentJobs,
            recoveryHistory: recentRecoveries,
            auditLogs: recentAudits
        };
    }
}

module.exports = new BackupDrEngine();
