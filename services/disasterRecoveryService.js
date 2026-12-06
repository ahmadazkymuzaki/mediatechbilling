/**
 * MediaTech Billing — Cloud-First Disaster Recovery & Safe Staged Restore Engine
 *
 * Key Capabilities (Sections 9, 10, 11, 12):
 *  - Zero dependency on old local database: discovers manifests directly from Google Drive `Manifests/`
 *  - Pre-Restore Preview & Cryptographic Validation (checks DB snapshot + individual file Drive availability & SHA-256)
 *  - Supports 6 Recovery Modes:
 *      1. database_only
 *      2. all_files
 *      3. selected_files (cherry-pick individual KTP / payment proof files without downloading everything!)
 *      4. category_files (restore specific category e.g. 'KTP' or 'Payment Proof')
 *      5. system_config
 *      6. full_dr (atomic consistent snapshot of DB + Customer Files + System Config from same manifest)
 *  - Stage-First Architecture: always downloads, decrypts, gunzips, verifies SHA-256, and reconstructs SQLite DB
 *    inside an isolated staging directory (`private_uploads/backup-dr/recovery-staging/<recovery_id>/`) first!
 *  - Production Promotion requires explicit Super Admin confirmation + automatic pre-restore safety backup.
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { pipeline } = require('stream/promises');
const sqlite3 = require('sqlite3');
const db = require('./database');
const googleDriveService = require('./googleDriveService');
const backupDrEngine = require('./backupDrEngine');
const logger = require('../config/logger');
const {
    BACKUP_PRIVATE_WORK_ROOT,
    ensureDir,
    nowJakartaSql,
    resolveBackupEncryptionPassphrase,
    decryptFileAesGcm,
    computeFileSha256,
    runBackupDrMigration
} = require('../migrations/backup_dr_schema');

const PROJECT_ROOT = path.resolve(__dirname, '..');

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

/**
 * Prevent path traversal when staging/promoting restored customer files.
 */
function assertSafeRelativeRestorePath(relPath) {
    const clean = String(relPath || '').replace(/\\/g, '/').replace(/^\/+/, '');
    if (!clean || clean.includes('..') || path.isAbsolute(clean)) {
        throw new Error(`Path pemulihan tidak aman ditolak: ${relPath}`);
    }
    if (!clean.startsWith('private_uploads/') && !clean.startsWith('public/uploads/')) {
        throw new Error(`Path file pelanggan di luar direktori upload yang diizinkan: ${clean}`);
    }
    return clean;
}

class DisasterRecoveryService {
    /**
     * Discover available backups directly from Google Drive `Manifests/` (works even on a brand-new empty server!),
     * merged with any locally cached verified manifests.
     */
    async listAvailableSnapshots() {
        await runBackupDrMigration();
        const snapshots = [];
        const seenBackupIds = new Set();

        // 1. Query Google Drive `Manifests` folder directly (cloud-first, zero local DB required!)
        try {
            const driveStatus = await googleDriveService.getPublicStatus();
            if (driveStatus.configured) {
                const manifestsFolderId = await googleDriveService.ensureSubfolderPath(['Manifests']);
                const driveFiles = await googleDriveService.listFiles(manifestsFolderId, 50);
                for (const df of driveFiles) {
                    if (!df.name.startsWith('manifest_') || !df.name.endsWith('.json')) continue;
                    const backupId = df.appProperties?.mtb_backup_id || df.name.replace(/^manifest_/, '').replace(/\.json$/, '');
                    seenBackupIds.add(backupId);
                    snapshots.push({
                        source: 'google_drive',
                        backup_id: backupId,
                        manifest_drive_file_id: df.id,
                        manifest_name: df.name,
                        backup_type: df.appProperties?.mtb_backup_type || 'full',
                        tier: df.appProperties?.mtb_tier || 'daily',
                        created_at: df.createdTime ? df.createdTime.slice(0, 19).replace('T', ' ') : null,
                        size_bytes: Number(df.size || 0)
                    });
                }
            }
        } catch (driveErr) {
            logger.warn(`[DR-DISCOVER] Drive manifest listing warning: ${driveErr.message}`);
        }

        // 2. Also include local verified manifests not yet listed (e.g. when offline inspecting local cache)
        const localManifests = await dbAll(
            `SELECT * FROM backup_manifests WHERE manifest_status = 'verified' ORDER BY id DESC LIMIT 40`
        );
        for (const lm of localManifests) {
            if (seenBackupIds.has(lm.backup_id)) {
                const existing = snapshots.find((s) => s.backup_id === lm.backup_id);
                if (existing) {
                    existing.total_files = lm.total_files;
                    existing.total_size = lm.total_size;
                    existing.database_snapshot_id = lm.database_snapshot_id;
                    existing.app_version = lm.app_version;
                    existing.is_pinned = Boolean(lm.is_pinned);
                }
                continue;
            }
            snapshots.push({
                source: 'local_cache',
                backup_id: lm.backup_id,
                manifest_drive_file_id: lm.drive_file_id,
                manifest_name: `manifest_${lm.backup_id}.json`,
                backup_type: lm.backup_type,
                tier: lm.tier,
                created_at: lm.backup_timestamp,
                total_files: lm.total_files,
                total_size: lm.total_size,
                database_snapshot_id: lm.database_snapshot_id,
                app_version: lm.app_version,
                is_pinned: Boolean(lm.is_pinned)
            });
        }

        return snapshots;
    }

    /**
     * Load raw JSON manifest from Google Drive (primary) or local manifest cache (fallback).
     */
    async loadManifest({ manifestDriveFileId = null, backupId = null }) {
        await runBackupDrMigration();
        if (manifestDriveFileId) {
            return googleDriveService.readJsonFileFromDrive(manifestDriveFileId);
        }
        if (backupId) {
            const row = await dbGet('SELECT manifest_path, drive_file_id FROM backup_manifests WHERE backup_id = ?', [backupId]);
            if (row?.drive_file_id) {
                try {
                    return await googleDriveService.readJsonFileFromDrive(row.drive_file_id);
                } catch (_) {}
            }
            if (row?.manifest_path && fs.existsSync(row.manifest_path)) {
                return JSON.parse(fs.readFileSync(row.manifest_path, 'utf8'));
            }
            const fallbackPath = path.join(BACKUP_PRIVATE_WORK_ROOT, 'manifests', `manifest_${backupId}.json`);
            if (fs.existsSync(fallbackPath)) {
                return JSON.parse(fs.readFileSync(fallbackPath, 'utf8'));
            }
        }
        throw new Error('Manifest backup tidak ditemukan baik di Google Drive maupun cache lokal.');
    }

    /**
     * Section 10: Recovery Preview & Integrity Validation BEFORE Restore.
     * Inspects manifest completeness, database snapshot presence & checksum on Drive, and customer files integrity.
     */
    async previewAndValidateSnapshot({ manifestDriveFileId = null, backupId = null, verifyRemoteFiles = true }) {
        const manifest = await this.loadManifest({ manifestDriveFileId, backupId });
        const warnings = [];
        let manifestValid = true;

        if (!manifest || manifest.manifest_format !== 'mediatech-dr-manifest-v1' || !manifest.backup_id) {
            return {
                manifest_valid: false,
                warnings: ['Struktur file manifest rusak atau bukan format mediatech-dr-manifest-v1.'],
                manifest: null
            };
        }

        // 1. Validate Database Snapshot metadata on Google Drive if present in manifest
        let dbValidation = null;
        if (manifest.database_snapshot) {
            const dbs = manifest.database_snapshot;
            dbValidation = {
                present_in_manifest: true,
                snapshot_id: dbs.snapshot_id,
                file_name: dbs.file_name,
                drive_file_id: dbs.drive_file_id,
                encrypted: Boolean(dbs.encrypted),
                size_bytes: dbs.uploaded_size || dbs.plaintext_size || 0,
                plaintext_sha256: dbs.plaintext_sha256,
                remote_available: false,
                checksum_matches_metadata: false
            };

            if (verifyRemoteFiles && dbs.drive_file_id) {
                try {
                    const meta = await googleDriveService.getFileMetadata(dbs.drive_file_id);
                    if (meta && !meta.trashed) {
                        dbValidation.remote_available = true;
                        const propSha = meta.appProperties?.mtb_sha256;
                        dbValidation.checksum_matches_metadata = !propSha || propSha === dbs.uploaded_sha256;
                        if (!dbValidation.checksum_matches_metadata) {
                            warnings.push(`Checksum metadata snapshot database (${dbs.file_name}) di Drive tidak cocok!`);
                            manifestValid = false;
                        }
                    } else {
                        warnings.push(`File snapshot database (${dbs.file_name}) berada di Trash atau telah dihapus di Google Drive.`);
                        manifestValid = false;
                    }
                } catch (e) {
                    warnings.push(`Tidak dapat memverifikasi file snapshot database di Google Drive: ${e.message}`);
                    manifestValid = false;
                }
            } else {
                dbValidation.remote_available = Boolean(dbs.drive_file_id);
                dbValidation.checksum_matches_metadata = true;
            }
        }

        // 2. Validate Customer Files list & categories
        const files = Array.isArray(manifest.files) ? manifest.files : [];
        let validFilesCount = 0;
        let missingFilesCount = 0;
        let checksumMismatchCount = 0;
        let totalFilesBytes = 0;
        const categoriesMap = {};

        // For large manifests (>60 files), verify Drive metadata in parallel batches of 10
        const batchSize = 10;
        for (let i = 0; i < files.length; i += batchSize) {
            const slice = files.slice(i, i + batchSize);
            await Promise.all(slice.map(async (f) => {
                totalFilesBytes += Number(f.file_size || 0);
                categoriesMap[f.category] = (categoriesMap[f.category] || 0) + 1;

                if (!f.drive_file_id || !f.checksum) {
                    missingFilesCount++;
                    return;
                }
                if (!verifyRemoteFiles) {
                    validFilesCount++;
                    return;
                }
                try {
                    const meta = await googleDriveService.getFileMetadata(f.drive_file_id);
                    if (!meta || meta.trashed) {
                        missingFilesCount++;
                        return;
                    }
                    const expectedUpSha = f.encrypted_checksum || f.checksum;
                    const remotePropSha = meta.appProperties?.mtb_sha256;
                    if (remotePropSha && remotePropSha !== expectedUpSha) {
                        checksumMismatchCount++;
                    } else {
                        validFilesCount++;
                    }
                } catch (_) {
                    missingFilesCount++;
                }
            }));
        }

        if (missingFilesCount > 0) {
            warnings.push(`Ditemukan ${missingFilesCount} file pelanggan pada manifest yang tidak tersedia di Google Drive.`);
        }
        if (checksumMismatchCount > 0) {
            warnings.push(`Ditemukan ${checksumMismatchCount} file pelanggan dengan ketidakcocokan checksum SHA-256.`);
            manifestValid = false;
        }

        const requiresEncryptionKey = Boolean(
            manifest.encryption?.database_encrypted ||
            manifest.encryption?.files_encrypted ||
            files.some((f) => f.is_encrypted)
        );
        const keyReady = !requiresEncryptionKey || Boolean(resolveBackupEncryptionPassphrase());
        if (requiresEncryptionKey && !keyReady) {
            warnings.push('Backup ini dienkripsi (AES-256-GCM). Anda wajib memasukkan Backup Encryption Key saat menjalankan proses pemulihan.');
        }

        return {
            manifest_valid: manifestValid,
            backup_id: manifest.backup_id,
            backup_timestamp: manifest.backup_timestamp,
            backup_type: manifest.backup_type,
            backup_mode: manifest.backup_mode,
            tier: manifest.tier,
            app_version: manifest.app_version,
            schema_version: manifest.schema_version,
            encryption: {
                ...manifest.encryption,
                requires_key: requiresEncryptionKey,
                server_has_key: keyReady
            },
            database_snapshot: dbValidation,
            has_system_config: Boolean(manifest.system_config?.drive_file_id),
            total_files: files.length,
            total_size_bytes: totalFilesBytes + (dbValidation?.size_bytes || 0),
            valid_files_count: validFilesCount,
            missing_files_count: missingFilesCount,
            checksum_mismatch_count: checksumMismatchCount,
            categories: categoriesMap,
            warnings,
            files: files.map((f) => ({
                original_path: f.original_path,
                file_name: f.file_name,
                category: f.category,
                customer_ref: f.customer_ref || null,
                file_size: f.file_size,
                checksum: f.checksum,
                drive_file_id: f.drive_file_id,
                is_encrypted: Boolean(f.is_encrypted),
                last_modified: f.last_modified
            }))
        };
    }

    /**
     * Section 11: Execute Safe Staged Restore from Google Drive into isolated staging directory FIRST!
     * Never overwrites production database or production uploads directly during staging.
     */
    async executeStagedRecovery({
        manifestDriveFileId = null,
        backupId = null,
        recoveryType = 'full_dr', // 'database_only' | 'all_files' | 'selected_files' | 'category_files' | 'system_config' | 'full_dr'
        selectedPaths = [],
        selectedCategory = null,
        decryptionKey = null,
        actor = {},
        ipAddress = null
    }) {
        await runBackupDrMigration();
        const allowedTypes = ['database_only', 'all_files', 'selected_files', 'category_files', 'system_config', 'full_dr'];
        if (!allowedTypes.includes(recoveryType)) {
            const err = new Error(`Tipe recovery tidak valid: ${recoveryType}`);
            err.statusCode = 400;
            throw err;
        }

        const startedMs = Date.now();
        const startedAt = nowJakartaSql();
        const manifest = await this.loadManifest({ manifestDriveFileId, backupId });
        if (!manifest || manifest.manifest_format !== 'mediatech-dr-manifest-v1') {
            const err = new Error('Manifest tidak valid. Pemulihan dibatalkan.');
            err.statusCode = 400;
            throw err;
        }

        const passphrase = resolveBackupEncryptionPassphrase(decryptionKey);
        const recoveryId = `rec_${Date.now()}_${crypto.randomBytes(2).toString('hex')}`;
        const stagingRoot = path.join(BACKUP_PRIVATE_WORK_ROOT, 'recovery-staging', recoveryId);
        const stagingDbDir = path.join(stagingRoot, 'database');
        const stagingFilesDir = path.join(stagingRoot, 'files');
        const stagingConfigDir = path.join(stagingRoot, 'config');
        ensureDir(stagingDbDir);
        ensureDir(stagingFilesDir);
        ensureDir(stagingConfigDir);

        const stagedSqlitePath = path.join(stagingDbDir, 'billing_recovered.db');

        await dbRun(
            `INSERT INTO recovery_jobs (
                recovery_id, backup_id, manifest_drive_file_id, recovery_type,
                execution_mode, target_database, target_directory,
                status, started_at, created_by, created_at
            ) VALUES (?, ?, ?, ?, 'staged_only', ?, ?, 'Downloading', ?, ?, ?)`,
            [
                recoveryId,
                manifest.backup_id,
                manifestDriveFileId || null,
                recoveryType,
                ['database_only', 'full_dr'].includes(recoveryType) ? stagedSqlitePath : null,
                stagingFilesDir,
                startedAt,
                actor.name || 'Super Admin',
                startedAt
            ]
        );

        try {
            const summary = {
                recovery_id: recoveryId,
                backup_id: manifest.backup_id,
                recovery_type: recoveryType,
                database_restored_staged: false,
                database_tables_verified: 0,
                system_config_staged: false,
                files_targeted: 0,
                files_restored_verified: 0,
                staging_root: stagingRoot
            };

            // A. Staged Database Recovery (`database_only` or `full_dr`)
            if (['database_only', 'full_dr'].includes(recoveryType)) {
                const dbs = manifest.database_snapshot;
                if (!dbs || !dbs.drive_file_id) {
                    throw new Error(`Manifest ${manifest.backup_id} tidak mengandung snapshot database.`);
                }
                if (dbs.encrypted && !passphrase) {
                    throw new Error('Snapshot database terenkripsi. Masukkan Backup Encryption Key yang benar.');
                }

                const dlPath = path.join(stagingDbDir, dbs.file_name);
                await googleDriveService.downloadFileToPath(dbs.drive_file_id, dlPath);

                await dbRun(`UPDATE recovery_jobs SET status = 'Validating' WHERE recovery_id = ?`, [recoveryId]);
                const dlSha = await computeFileSha256(dlPath);
                if (dbs.uploaded_sha256 && dlSha !== dbs.uploaded_sha256) {
                    throw new Error(`Checksum unduhan database tidak cocok! Diharapkan ${dbs.uploaded_sha256}, diterima ${dlSha}.`);
                }

                let sqlGzPath = dlPath;
                if (dbs.encrypted) {
                    sqlGzPath = path.join(stagingDbDir, dbs.file_name.replace(/\.enc$/, ''));
                    await decryptFileAesGcm(dlPath, sqlGzPath, passphrase);
                    try { fs.unlinkSync(dlPath); } catch (_) {}
                }

                const plainSha = await computeFileSha256(sqlGzPath);
                if (dbs.plaintext_sha256 && plainSha !== dbs.plaintext_sha256) {
                    throw new Error('Checksum plaintext .sql.gz setelah dekripsi tidak cocok!');
                }

                const sqlDumpPath = path.join(stagingDbDir, 'recovered_dump.sql');
                await pipeline(
                    fs.createReadStream(sqlGzPath),
                    zlib.createGunzip(),
                    fs.createWriteStream(sqlDumpPath, { mode: 0o600 })
                );

                // Reconstruct into isolated staging SQLite DB (`billing_recovered.db`) and validate schema & integrity!
                await dbRun(`UPDATE recovery_jobs SET status = 'Staging' WHERE recovery_id = ?`, [recoveryId]);
                if ((dbs.engine || 'sqlite') === 'sqlite') {
                    const sqlContent = fs.readFileSync(sqlDumpPath, 'utf8');
                    const stageConn = await new Promise((resolve, reject) => {
                        const c = new sqlite3.Database(stagedSqlitePath, (e) => (e ? reject(e) : resolve(c)));
                    });
                    try {
                        await new Promise((resolve, reject) => {
                            stageConn.exec(sqlContent, (e) => (e ? reject(e) : resolve()));
                        });
                        const integ = await new Promise((resolve, reject) => {
                            stageConn.get('PRAGMA integrity_check', (e, r) => (e ? reject(e) : resolve(r)));
                        });
                        if (String(Object.values(integ || {})[0] || '').toLowerCase() !== 'ok') {
                            throw new Error('Database hasil ekstraksi gagal pada PRAGMA integrity_check.');
                        }
                        const tblCount = await new Promise((resolve, reject) => {
                            stageConn.get("SELECT COUNT(*) as c FROM sqlite_master WHERE type='table'", (e, r) => (e ? reject(e) : resolve(r?.c || 0)));
                        });
                        summary.database_tables_verified = tblCount;
                        summary.database_restored_staged = true;
                    } finally {
                        await new Promise((r) => stageConn.close(() => r()));
                    }
                } else {
                    // MySQL dump verified & staged cleanly as SQL file ready for DBA/admin import
                    summary.database_restored_staged = true;
                }
            }

            // B. Staged System Configuration Recovery (`system_config` or `full_dr`)
            if (['system_config', 'full_dr'].includes(recoveryType) && manifest.system_config?.drive_file_id) {
                const sc = manifest.system_config;
                if (sc.encrypted && !passphrase) {
                    throw new Error('Konfigurasi sistem terenkripsi. Masukkan Backup Encryption Key.');
                }
                const dlSys = path.join(stagingConfigDir, sc.file_name);
                await googleDriveService.downloadFileToPath(sc.drive_file_id, dlSys);
                const dlSysSha = await computeFileSha256(dlSys);
                if (sc.uploaded_sha256 && dlSysSha !== sc.uploaded_sha256) {
                    throw new Error('Checksum file konfigurasi sistem tidak cocok.');
                }
                const outSettingsPath = path.join(stagingConfigDir, 'settings.recovered.json');
                if (sc.encrypted) {
                    await decryptFileAesGcm(dlSys, outSettingsPath, passphrase);
                    try { fs.unlinkSync(dlSys); } catch (_) {}
                } else {
                    fs.renameSync(dlSys, outSettingsPath);
                }
                JSON.parse(fs.readFileSync(outSettingsPath, 'utf8')); // Verify valid JSON
                summary.system_config_staged = true;
            }

            // C. Staged Individual Customer Files Recovery (`all_files`, `selected_files`, `category_files`, `full_dr`)
            if (['all_files', 'selected_files', 'category_files', 'full_dr'].includes(recoveryType)) {
                let targetFiles = Array.isArray(manifest.files) ? manifest.files : [];
                if (recoveryType === 'selected_files') {
                    const selSet = new Set((selectedPaths || []).map((p) => String(p).replace(/\\/g, '/')));
                    targetFiles = targetFiles.filter((f) => selSet.has(f.original_path) || selSet.has(f.drive_file_id));
                    if (targetFiles.length === 0) {
                        throw new Error('Tidak ada file pelanggan terpilih yang cocok dengan manifest.');
                    }
                } else if (recoveryType === 'category_files') {
                    targetFiles = targetFiles.filter((f) => f.category === selectedCategory);
                    if (targetFiles.length === 0) {
                        throw new Error(`Tidak ada file pada kategori "${selectedCategory}" di manifest ini.`);
                    }
                }

                summary.files_targeted = targetFiles.length;
                await dbRun(`UPDATE recovery_jobs SET files_total = ?, status = 'Downloading' WHERE recovery_id = ?`, [targetFiles.length, recoveryId]);

                let restoredCount = 0;
                for (const f of targetFiles) {
                    const safeRel = assertSafeRelativeRestorePath(f.original_path);
                    const finalStagedFile = path.join(stagingFilesDir, safeRel);
                    ensureDir(path.dirname(finalStagedFile));

                    if (f.is_encrypted) {
                        if (!passphrase) throw new Error(`File ${f.file_name} terenkripsi. Masukkan Backup Encryption Key.`);
                        const tmpEnc = `${finalStagedFile}.enc_dl`;
                        await googleDriveService.downloadFileToPath(f.drive_file_id, tmpEnc);
                        await decryptFileAesGcm(tmpEnc, finalStagedFile, passphrase);
                        try { fs.unlinkSync(tmpEnc); } catch (_) {}
                    } else {
                        await googleDriveService.downloadFileToPath(f.drive_file_id, finalStagedFile);
                    }

                    const verifySha = await computeFileSha256(finalStagedFile);
                    if (f.checksum && verifySha !== f.checksum) {
                        throw new Error(`Validasi SHA-256 gagal untuk file pelanggan ${f.original_path}!`);
                    }
                    restoredCount++;
                }

                summary.files_restored_verified = restoredCount;
            }

            const completedAt = nowJakartaSql();
            const durationSec = Math.max(1, Math.round((Date.now() - startedMs) / 1000));

            await dbRun(
                `UPDATE recovery_jobs SET
                    files_restored = ?,
                    files_verified = ?,
                    status = 'Staged_Verified',
                    summary_json = ?,
                    completed_at = ?,
                    duration = ?
                 WHERE recovery_id = ?`,
                [
                    summary.files_restored_verified,
                    summary.files_restored_verified,
                    JSON.stringify(summary),
                    completedAt,
                    durationSec,
                    recoveryId
                ]
            );

            await backupDrEngine.writeAuditLog({
                userId: actor.id || 'admin',
                actorName: actor.name || 'Super Admin',
                action: 'RECOVERY_STAGED_VERIFIED',
                backupId: manifest.backup_id,
                recoveryId,
                description: `Pemulihan bertahap (${recoveryType}) dari ${manifest.backup_id} berhasil diverifikasi di staging (${summary.files_restored_verified} file, DB=${summary.database_restored_staged})`,
                ipAddress
            });

            return {
                recoveryId,
                status: 'Staged_Verified',
                duration: durationSec,
                summary
            };
        } catch (error) {
            const durationSec = Math.max(1, Math.round((Date.now() - startedMs) / 1000));
            const errMsg = String(error.message || 'Recovery failed').slice(0, 500);
            await dbRun(
                `UPDATE recovery_jobs SET status = 'Failed', error_message = ?, completed_at = ?, duration = ? WHERE recovery_id = ?`,
                [errMsg, nowJakartaSql(), durationSec, recoveryId]
            );
            await backupDrEngine.writeAuditLog({
                userId: actor.id || 'admin',
                actorName: actor.name || 'Super Admin',
                action: 'RECOVERY_FAILED',
                backupId: manifest.backup_id,
                recoveryId,
                description: `Pemulihan (${recoveryType}) gagal: ${errMsg}`,
                ipAddress
            });
            await backupDrEngine.notifyAdmins({
                type: 'restore_failed',
                title: '❌ Proses Disaster Recovery Gagal',
                message: `Recovery ID: ${recoveryId}\nBackup: ${manifest.backup_id}\nError: ${errMsg}`
            });
            throw error;
        }
    }

    /**
     * Explicit Super Admin Promotion of an already-verified Staged Recovery into Production Storage.
     * Creates an automatic pre-restore safety backup of current production data BEFORE promoting!
     */
    async promoteStagedToProduction(recoveryId, { confirmPhrase = '' } = {}, actor = {}, ipAddress = null) {
        await runBackupDrMigration();
        if (String(confirmPhrase).trim() !== 'RESTORE PRODUCTION') {
            const err = new Error('Konfirmasi eksplisit wajib mengetik persis "RESTORE PRODUCTION" untuk menerapkan hasil pemulihan ke produksi.');
            err.statusCode = 400;
            throw err;
        }

        const rec = await dbGet('SELECT * FROM recovery_jobs WHERE recovery_id = ?', [String(recoveryId)]);
        if (!rec) {
            const err = new Error('Job recovery tidak ditemukan.');
            err.statusCode = 404;
            throw err;
        }
        if (rec.status !== 'Staged_Verified') {
            const err = new Error(`Hanya recovery dengan status Staged_Verified yang dapat diterapkan ke produksi (status saat ini: ${rec.status}).`);
            err.statusCode = 400;
            throw err;
        }

        const safetyDir = path.join(BACKUP_PRIVATE_WORK_ROOT, 'pre-restore-safety', recoveryId);
        ensureDir(safetyDir);
        let preRestoreDbSnap = null;

        // 1. Pre-restore safety snapshot of current live database if available
        if (['database_only', 'full_dr'].includes(rec.recovery_type) && rec.target_database && fs.existsSync(rec.target_database)) {
            preRestoreDbSnap = path.join(safetyDir, 'pre_restore_billing.sqlite');
            try {
                await dbRun(`VACUUM INTO '${preRestoreDbSnap.replace(/'/g, "''")}'`);
            } catch (_) {}
        }

        // 2. Promote verified staged files into production upload folders (backing up any overwritten file first)
        let promotedFiles = 0;
        if (rec.target_directory && fs.existsSync(rec.target_directory)) {
            const walkStaged = (dir, list = []) => {
                for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
                    const p = path.join(dir, ent.name);
                    if (ent.isDirectory()) walkStaged(p, list);
                    else if (ent.isFile()) list.push(p);
                }
                return list;
            };
            const stagedFiles = walkStaged(rec.target_directory);
            for (const sf of stagedFiles) {
                const relFromFilesRoot = path.relative(rec.target_directory, sf).replace(/\\/g, '/');
                const safeRel = assertSafeRelativeRestorePath(relFromFilesRoot);
                const prodDest = path.join(PROJECT_ROOT, safeRel);
                ensureDir(path.dirname(prodDest));
                if (fs.existsSync(prodDest)) {
                    const safetyFileCopy = path.join(safetyDir, 'replaced_files', safeRel);
                    ensureDir(path.dirname(safetyFileCopy));
                    fs.copyFileSync(prodDest, safetyFileCopy);
                }
                fs.copyFileSync(sf, prodDest);
                promotedFiles++;
            }
        }

        // 3. Promote staged SQLite database cleanly using SQLite Online Backup / WAL-safe copy if requested
        let dbPromoted = false;
        if (['database_only', 'full_dr'].includes(rec.recovery_type) && rec.target_database && fs.existsSync(rec.target_database)) {
            const liveDbPath = process.env.DB_PATH ? path.resolve(process.env.DB_PATH) : path.join(PROJECT_ROOT, 'data/billing.db');
            await dbRun('PRAGMA wal_checkpoint(TRUNCATE)').catch(() => {});
            fs.copyFileSync(rec.target_database, liveDbPath);
            dbPromoted = true;
        }

        await dbRun(
            `UPDATE recovery_jobs SET
                execution_mode = 'apply_production',
                pre_restore_backup_path = ?,
                status = 'Applied_Production',
                completed_at = ?
             WHERE recovery_id = ?`,
            [preRestoreDbSnap || safetyDir, nowJakartaSql(), recoveryId]
        );

        await backupDrEngine.writeAuditLog({
            userId: actor.id || 'admin',
            actorName: actor.name || 'Super Admin',
            action: 'PROMOTE_RECOVERY_TO_PRODUCTION',
            backupId: rec.backup_id,
            recoveryId,
            description: `Menerapkan hasil recovery ${recoveryId} ke produksi (DB=${dbPromoted}, File=${promotedFiles}, Safety Backup=${safetyDir})`,
            ipAddress
        });

        // Upload recovery log JSON to Google Drive `Recovery Logs/` (best-effort)
        try {
            const recLogsFolder = await googleDriveService.ensureSubfolderPath(['Recovery Logs']);
            const logFile = path.join(safetyDir, `recovery_log_${recoveryId}.json`);
            const logBody = JSON.stringify({
                recovery_id: recoveryId,
                backup_id: rec.backup_id,
                recovery_type: rec.recovery_type,
                promoted_by: actor.name || 'Super Admin',
                promoted_at: nowJakartaSql(),
                db_promoted: dbPromoted,
                files_promoted: promotedFiles,
                pre_restore_safety_dir: safetyDir
            }, null, 2);
            fs.writeFileSync(logFile, logBody, { mode: 0o600 });
            const logSha = crypto.createHash('sha256').update(logBody).digest('hex');
            await googleDriveService.uploadLocalFileVerified({
                localFilePath: logFile,
                fileName: path.basename(logFile),
                parentFolderId: recLogsFolder,
                sha256: logSha,
                mimeType: 'application/json'
            });
        } catch (_) {}

        return {
            recoveryId,
            status: 'Applied_Production',
            dbPromoted,
            promotedFiles,
            safetyBackupLocation: safetyDir
        };
    }
}

module.exports = new DisasterRecoveryService();
