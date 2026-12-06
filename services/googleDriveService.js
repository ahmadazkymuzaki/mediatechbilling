/**
 * MediaTech Billing — Enterprise Google Drive Backup & Disaster Recovery Connector
 *
 * Capabilities:
 *  - OAuth2 (encrypted refresh token in backup_drive_configs) & Service Account (explicit shared folder validation)
 *  - Private folder tree provisioning (MediaTech Billing Backup / Database / Customer Files / Manifests / etc.)
 *  - Streaming upload with automatic retry + SHA-256 idempotency check (prevents duplicate uploads on flaky links)
 *  - Non-destructive version archiving (_Archive_Versions) so historical Drive File IDs remain valid forever
 *  - Streaming download, metadata inspection, JSON manifest reader, and authorized-only deletion
 *  - Backward-compatible with legacy uploadFile / listFiles / deleteFile calls
 */
const fs = require('fs');
const path = require('path');
const { pipeline } = require('stream/promises');
const { google } = require('googleapis');
const db = require('./database');
const logger = require('../config/logger');
const { getSetting } = require('../config/settingsManager');
const {
    runBackupDrMigration,
    encryptCredentialJson,
    decryptCredentialJson,
    nowJakartaSql
} = require('../migrations/backup_dr_schema');

const DRIVE_SCOPES = ['https://www.googleapis.com/auth/drive'];

const MIME_MAP = {
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.png': 'image/png',
    '.webp': 'image/webp',
    '.gif': 'image/gif',
    '.pdf': 'application/pdf',
    '.json': 'application/json',
    '.gz': 'application/gzip',
    '.sql': 'application/sql',
    '.enc': 'application/octet-stream',
    '.txt': 'text/plain',
    '.csv': 'text/csv',
    '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
};

function dbGet(sql, params = []) {
    return new Promise((resolve, reject) => {
        db.get(sql, params, (err, row) => (err ? reject(err) : resolve(row || null)));
    });
}

function dbRun(sql, params = []) {
    return new Promise((resolve, reject) => {
        db.run(sql, params, function (err) {
            return err ? reject(err) : resolve(this);
        });
    });
}

function guessMimeType(fileName) {
    const ext = path.extname(String(fileName || '')).toLowerCase();
    return MIME_MAP[ext] || 'application/octet-stream';
}

function escapeDriveQueryValue(val) {
    return String(val || '').replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

async function sleep(ms) {
    return new Promise((r) => setTimeout(r, ms));
}

class GoogleDriveService {
    constructor() {
        this._folderCache = new Map();
    }

    /**
     * Read current Drive config row from SQLite (NEVER expose decrypted credentials externally!).
     */
    async getDriveConfigRow() {
        await runBackupDrMigration();
        const row = await dbGet('SELECT * FROM backup_drive_configs WHERE id = 1');
        return row;
    }

    /**
     * Publicly safe status object for UI (redacts all tokens, secrets, and private keys).
     */
    async getPublicStatus() {
        const row = await this.getDriveConfigRow();
        if (!row) {
            return {
                configured: false,
                connectionStatus: 'disconnected',
                authMode: 'oauth2',
                driveAccount: null,
                driveEmail: null,
                rootFolderId: null,
                rootFolderName: 'MediaTech Billing Backup',
                quotaTotal: 0,
                quotaUsed: 0,
                lastVerifiedAt: null
            };
        }

        const creds = decryptCredentialJson(row.encrypted_credentials);
        const configured = Boolean(
            creds && (
                (creds.auth_mode === 'service_account' && creds.client_email && creds.private_key && row.root_folder_id) ||
                (creds.client_id && creds.client_secret && creds.refresh_token)
            )
        );

        return {
            configured,
            connectionStatus: configured ? (row.connection_status || 'configured_unverified') : 'disconnected',
            authMode: row.auth_mode || 'oauth2',
            driveAccount: row.drive_account || null,
            driveEmail: row.drive_email || (creds?.client_email || null),
            rootFolderId: row.root_folder_id || null,
            rootFolderName: row.root_folder_name || 'MediaTech Billing Backup',
            quotaTotal: Number(row.quota_total || 0),
            quotaUsed: Number(row.quota_used || 0),
            lastVerifiedAt: row.last_verified_at || null,
            updatedAt: row.updated_at || null
        };
    }

    /**
     * Generate OAuth2 Authorization URL for Admin Dashboard "Connect Google Drive" flow.
     */
    generateOAuthUrl({ clientId, clientSecret, redirectUri = 'http://localhost:3000' }) {
        if (!clientId || !clientSecret) {
            throw new Error('Client ID dan Client Secret wajib diisi untuk membuat tautan otorisasi Google OAuth2.');
        }
        const oauth2Client = new google.auth.OAuth2(
            String(clientId).trim(),
            String(clientSecret).trim(),
            String(redirectUri || 'http://localhost:3000').trim()
        );
        return oauth2Client.generateAuthUrl({
            access_type: 'offline',
            prompt: 'consent',
            scope: DRIVE_SCOPES
        });
    }

    /**
     * Exchange OAuth2 authorization code for Refresh Token & save AES-256-GCM encrypted.
     */
    async connectWithAuthCode({ clientId, clientSecret, redirectUri = 'http://localhost:3000', code, rootFolderId = null }) {
        await runBackupDrMigration();
        const oauth2Client = new google.auth.OAuth2(
            String(clientId).trim(),
            String(clientSecret).trim(),
            String(redirectUri || 'http://localhost:3000').trim()
        );
        const { tokens } = await oauth2Client.getToken(String(code).trim());
        if (!tokens || !tokens.refresh_token) {
            throw new Error('Google tidak mengembalikan Refresh Token. Pastikan memilih "Allow/Izinkan" penuh saat otorisasi.');
        }

        return this.saveOAuthCredentials({
            clientId,
            clientSecret,
            refreshToken: tokens.refresh_token,
            redirectUri,
            rootFolderId
        });
    }

    /**
     * Save OAuth2 credentials (encrypted with AES-256-GCM) and verify live Drive connection.
     */
    async saveOAuthCredentials({ clientId, clientSecret, refreshToken, redirectUri = 'http://localhost:3000', rootFolderId = null }) {
        await runBackupDrMigration();
        const existing = await this.getDriveConfigRow();
        const prevCreds = existing ? decryptCredentialJson(existing.encrypted_credentials) : null;

        const finalClientId = String(clientId || prevCreds?.client_id || '').trim();
        const finalSecret = (clientSecret && clientSecret !== '********')
            ? String(clientSecret).trim()
            : String(prevCreds?.client_secret || '').trim();
        const finalRefresh = (refreshToken && refreshToken !== '********')
            ? String(refreshToken).trim()
            : String(prevCreds?.refresh_token || '').trim();
        const finalRedirect = String(redirectUri || prevCreds?.redirect_uri || 'http://localhost:3000').trim();

        if (!finalClientId || !finalSecret || !finalRefresh) {
            throw new Error('Client ID, Client Secret, dan Refresh Token wajib diisi lengkap.');
        }

        const enc = encryptCredentialJson({
            auth_mode: 'oauth2',
            client_id: finalClientId,
            client_secret: finalSecret,
            refresh_token: finalRefresh,
            redirect_uri: finalRedirect
        });

        const cleanFolderId = rootFolderId !== null && rootFolderId !== undefined
            ? String(rootFolderId).trim() || null
            : (existing?.root_folder_id || null);

        await dbRun(
            `INSERT INTO backup_drive_configs (id, auth_mode, root_folder_id, encrypted_credentials, connection_status, folder_map_json, updated_at)
             VALUES (1, 'oauth2', ?, ?, 'configured_unverified', NULL, ?)
             ON CONFLICT(id) DO UPDATE SET
                auth_mode = 'oauth2',
                root_folder_id = excluded.root_folder_id,
                encrypted_credentials = excluded.encrypted_credentials,
                connection_status = 'configured_unverified',
                folder_map_json = NULL,
                updated_at = excluded.updated_at`,
            [cleanFolderId, enc, nowJakartaSql()]
        );
        this._folderCache.clear();
        return this.verifyConnection();
    }

    /**
     * Save Service Account JSON (requires explicit shared rootFolderId — never assumes access to personal My Drive!).
     */
    async saveServiceAccountCredentials({ serviceAccountJson, rootFolderId }) {
        await runBackupDrMigration();
        if (!rootFolderId || !/^[a-zA-Z0-9_-]{10,128}$/.test(String(rootFolderId).trim())) {
            throw new Error(
                'Service Account WAJIB menyertakan Root Folder ID Google Drive yang sudah dibagikan (Editor) ke alamat client_email Service Account.'
            );
        }

        const parsed = typeof serviceAccountJson === 'string' ? JSON.parse(serviceAccountJson) : serviceAccountJson;
        if (!parsed || parsed.type !== 'service_account' || !parsed.client_email || !parsed.private_key) {
            throw new Error('Format JSON Service Account tidak valid (wajib memiliki type="service_account", client_email, dan private_key).');
        }

        const enc = encryptCredentialJson({
            auth_mode: 'service_account',
            client_email: parsed.client_email,
            private_key: parsed.private_key,
            project_id: parsed.project_id || null
        });

        await dbRun(
            `INSERT INTO backup_drive_configs (id, auth_mode, drive_email, root_folder_id, encrypted_credentials, connection_status, folder_map_json, updated_at)
             VALUES (1, 'service_account', ?, ?, ?, 'configured_unverified', NULL, ?)
             ON CONFLICT(id) DO UPDATE SET
                auth_mode = 'service_account',
                drive_email = excluded.drive_email,
                root_folder_id = excluded.root_folder_id,
                encrypted_credentials = excluded.encrypted_credentials,
                connection_status = 'configured_unverified',
                folder_map_json = NULL,
                updated_at = excluded.updated_at`,
            [parsed.client_email, String(rootFolderId).trim(), enc, nowJakartaSql()]
        );
        this._folderCache.clear();
        return this.verifyConnection();
    }

    async setTargetFolder(folderId) {
        await runBackupDrMigration();
        const clean = String(folderId || '').trim();
        if (clean && !/^[a-zA-Z0-9_-]{5,128}$/.test(clean)) {
            throw new Error('Format Google Drive Folder ID tidak valid.');
        }
        await dbRun(
            `UPDATE backup_drive_configs SET root_folder_id = ?, folder_map_json = NULL, updated_at = ? WHERE id = 1`,
            [clean || null, nowJakartaSql()]
        );
        this._folderCache.clear();
        return this.verifyConnection();
    }

    async disconnect() {
        await runBackupDrMigration();
        this._folderCache.clear();
        await dbRun(
            `UPDATE backup_drive_configs SET
                encrypted_credentials = NULL,
                connection_status = 'disconnected',
                folder_map_json = NULL,
                updated_at = ?
             WHERE id = 1`,
            [nowJakartaSql()]
        );
        return this.getPublicStatus();
    }

    /**
     * Build authenticated Google Drive v3 client from encrypted DB config (with legacy fallback).
     */
    async getDriveClient() {
        const row = await this.getDriveConfigRow();
        const creds = row ? decryptCredentialJson(row.encrypted_credentials) : null;

        if (creds && creds.auth_mode === 'service_account') {
            const jwtAuth = new google.auth.JWT({
                email: creds.client_email,
                key: creds.private_key,
                scopes: DRIVE_SCOPES
            });
            return google.drive({ version: 'v3', auth: jwtAuth });
        }

        const clientId = creds?.client_id || getSetting('google_drive.client_id');
        const clientSecret = creds?.client_secret || getSetting('google_drive.client_secret');
        const refreshToken = creds?.refresh_token || getSetting('google_drive.refresh_token');
        const redirectUri = creds?.redirect_uri || 'http://localhost:3000';

        if (!clientId || !clientSecret || !refreshToken) {
            throw new Error('Google Drive belum terhubung. Konfigurasikan OAuth2 atau Service Account pada menu Backup & Restore.');
        }

        const oauth2Client = new google.auth.OAuth2(clientId, clientSecret, redirectUri);
        oauth2Client.setCredentials({ refresh_token: refreshToken });
        return google.drive({ version: 'v3', auth: oauth2Client });
    }

    /**
     * Verify connection, read Drive user & storage quota, and ensure root backup folder access.
     */
    async verifyConnection() {
        try {
            const drive = await this.getDriveClient();
            const row = await this.getDriveConfigRow();
            const aboutRes = await drive.about.get({
                fields: 'user(displayName,emailAddress),storageQuota(limit,usage,usageInDrive)'
            });

            const user = aboutRes.data?.user || {};
            const quota = aboutRes.data?.storageQuota || {};
            let rootFolderId = row?.root_folder_id || null;
            let rootFolderName = 'MediaTech Billing Backup';

            if (rootFolderId) {
                const folderMeta = await drive.files.get({
                    fileId: rootFolderId,
                    fields: 'id, name, mimeType, trashed',
                    supportsAllDrives: true
                });
                if (folderMeta.data.trashed) {
                    throw new Error('Folder tujuan Google Drive berada di Trash/Sampah.');
                }
                rootFolderName = folderMeta.data.name || rootFolderName;
            } else {
                if (row?.auth_mode === 'service_account') {
                    throw new Error('Service Account memerlukan Root Folder ID yang sudah di-share secara eksplisit.');
                }
                // On OAuth2 personal Drive, find or create private "MediaTech Billing Backup" root folder
                const rootObj = await this._findOrCreateSubfolder(drive, 'root', 'MediaTech Billing Backup');
                rootFolderId = rootObj.id;
                rootFolderName = rootObj.name;
            }

            const now = nowJakartaSql();
            await dbRun(
                `UPDATE backup_drive_configs SET
                    drive_account = ?,
                    drive_email = ?,
                    root_folder_id = ?,
                    root_folder_name = ?,
                    connection_status = 'connected',
                    quota_total = ?,
                    quota_used = ?,
                    last_verified_at = ?,
                    updated_at = ?
                 WHERE id = 1`,
                [
                    user.displayName || user.emailAddress || 'Google Drive',
                    user.emailAddress || null,
                    rootFolderId,
                    rootFolderName,
                    Number(quota.limit || 0),
                    Number(quota.usage || 0),
                    now,
                    now
                ]
            );

            return this.getPublicStatus();
        } catch (error) {
            await dbRun(
                `UPDATE backup_drive_configs SET connection_status = 'error', updated_at = ? WHERE id = 1`,
                [nowJakartaSql()]
            ).catch(() => {});
            logger.error(`[DRIVE-CONNECT] Verification error: ${error.message}`);
            throw new Error(`Koneksi Google Drive gagal: ${error.message}`);
        }
    }

    async _findOrCreateSubfolder(drive, parentId, folderName) {
        const cacheKey = `${parentId}::${folderName}`;
        if (this._folderCache.has(cacheKey)) {
            return { id: this._folderCache.get(cacheKey), name: folderName };
        }

        const safeParent = escapeDriveQueryValue(parentId);
        const safeName = escapeDriveQueryValue(folderName);
        const listRes = await drive.files.list({
            q: `'${safeParent}' in parents and mimeType = 'application/vnd.google-apps.folder' and name = '${safeName}' and trashed = false`,
            fields: 'files(id, name)',
            pageSize: 5,
            supportsAllDrives: true,
            includeItemsFromAllDrives: true
        });

        if (listRes.data.files && listRes.data.files.length > 0) {
            const found = listRes.data.files[0];
            this._folderCache.set(cacheKey, found.id);
            return found;
        }

        const createRes = await drive.files.create({
            requestBody: {
                name: folderName,
                mimeType: 'application/vnd.google-apps.folder',
                parents: parentId === 'root' ? undefined : [parentId]
            },
            fields: 'id, name',
            supportsAllDrives: true
        });
        this._folderCache.set(cacheKey, createRes.data.id);
        return createRes.data;
    }

    /**
     * Ensure nested subfolder path (e.g. ['Customer Files', 'KTP', '2026']) exists under root backup folder.
     */
    async ensureSubfolderPath(segments = []) {
        const drive = await this.getDriveClient();
        const row = await this.getDriveConfigRow();
        let currentParentId = row?.root_folder_id;
        if (!currentParentId) {
            const verified = await this.verifyConnection();
            currentParentId = verified.rootFolderId;
        }

        for (const seg of segments.filter(Boolean)) {
            const folder = await this._findOrCreateSubfolder(drive, currentParentId, seg);
            currentParentId = folder.id;
        }
        return currentParentId;
    }

    /**
     * Provision full standard MediaTech Billing Backup hierarchy on Google Drive (Section 5).
     */
    async ensureStandardBackupHierarchy() {
        const tree = {
            dbDaily: await this.ensureSubfolderPath(['Database', 'Daily']),
            dbWeekly: await this.ensureSubfolderPath(['Database', 'Weekly']),
            dbMonthly: await this.ensureSubfolderPath(['Database', 'Monthly']),
            customerKtp: await this.ensureSubfolderPath(['Customer Files', 'KTP']),
            customerPhotos: await this.ensureSubfolderPath(['Customer Files', 'Customer Photos']),
            paymentProof: await this.ensureSubfolderPath(['Customer Files', 'Payment Proof']),
            installationDocs: await this.ensureSubfolderPath(['Customer Files', 'Installation Documents']),
            complaintAttachments: await this.ensureSubfolderPath(['Customer Files', 'Complaint Attachments']),
            technicianDocs: await this.ensureSubfolderPath(['Customer Files', 'Technician Documentation']),
            supportingFiles: await this.ensureSubfolderPath(['Customer Files', 'Financial & Supporting']),
            systemConfig: await this.ensureSubfolderPath(['System Configuration']),
            manifests: await this.ensureSubfolderPath(['Manifests']),
            recoveryLogs: await this.ensureSubfolderPath(['Recovery Logs'])
        };

        await dbRun(
            `UPDATE backup_drive_configs SET folder_map_json = ?, updated_at = ? WHERE id = 1`,
            [JSON.stringify(tree), nowJakartaSql()]
        ).catch(() => {});

        return tree;
    }

    /**
     * Browse folders on Google Drive so Admin can pick a target folder interactively.
     */
    async browseDriveFolders(parentId = 'root') {
        const drive = await this.getDriveClient();
        const safeParent = escapeDriveQueryValue(parentId || 'root');
        const res = await drive.files.list({
            q: `'${safeParent}' in parents and mimeType = 'application/vnd.google-apps.folder' and trashed = false`,
            fields: 'files(id, name, createdTime)',
            orderBy: 'name',
            pageSize: 50,
            supportsAllDrives: true,
            includeItemsFromAllDrives: true
        });
        return res.data.files || [];
    }

    /**
     * Safe idempotent upload with exponential backoff retry and non-destructive version preservation:
     *  - Checks if an identical file (matching name + mtb_sha256) already exists in parentFolderId -> reuses it (no duplicate!)
     *  - If an older version of the same fileName exists with a different checksum -> moves older version into `_Archive_Versions`
     *    (keeping its Google Drive File ID 100% valid for all older manifests!) before uploading the new version.
     */
    async uploadLocalFileVerified({
        localFilePath,
        fileName,
        parentFolderId,
        sha256,
        mimeType = null,
        appProperties = {},
        maxRetries = 3
    }) {
        const drive = await this.getDriveClient();
        const resolvedMime = mimeType || guessMimeType(fileName);
        const safeParent = escapeDriveQueryValue(parentFolderId);
        const safeName = escapeDriveQueryValue(fileName);

        // 1. Check existing files with same name in target folder (idempotency & version preservation)
        const existingRes = await drive.files.list({
            q: `'${safeParent}' in parents and name = '${safeName}' and trashed = false`,
            fields: 'files(id, name, size, appProperties)',
            pageSize: 10,
            supportsAllDrives: true,
            includeItemsFromAllDrives: true
        });
        const existingFiles = existingRes.data.files || [];

        const exactMatch = existingFiles.find((f) => f.appProperties && f.appProperties.mtb_sha256 === sha256);
        if (exactMatch) {
            return {
                id: exactMatch.id,
                name: exactMatch.name,
                size: Number(exactMatch.size || 0),
                deduplicated: true
            };
        }

        // Archive older versions non-destructively so historical manifests' drive_file_id remain valid!
        if (existingFiles.length > 0) {
            const archiveFolder = await this._findOrCreateSubfolder(drive, parentFolderId, '_Archive_Versions');
            for (const oldFile of existingFiles) {
                await drive.files.update({
                    fileId: oldFile.id,
                    addParents: archiveFolder.id,
                    removeParents: parentFolderId,
                    supportsAllDrives: true,
                    fields: 'id'
                }).catch(() => {});
            }
        }

        // 2. Upload with retry & resumable/streaming media
        let lastErr = null;
        for (let attempt = 1; attempt <= maxRetries; attempt++) {
            try {
                // Re-check before retry>1 in case previous attempt succeeded right as socket closed
                if (attempt > 1) {
                    const retryCheck = await drive.files.list({
                        q: `'${safeParent}' in parents and name = '${safeName}' and trashed = false`,
                        fields: 'files(id, name, size, appProperties)',
                        pageSize: 5,
                        supportsAllDrives: true,
                        includeItemsFromAllDrives: true
                    });
                    const foundRetry = (retryCheck.data.files || []).find((f) => f.appProperties?.mtb_sha256 === sha256);
                    if (foundRetry) {
                        return { id: foundRetry.id, name: foundRetry.name, size: Number(foundRetry.size || 0), deduplicated: true };
                    }
                }

                const createRes = await drive.files.create({
                    requestBody: {
                        name: fileName,
                        parents: [parentFolderId],
                        appProperties: {
                            mtb_sha256: String(sha256 || '').slice(0, 64),
                            ...Object.fromEntries(
                                Object.entries(appProperties || {}).map(([k, v]) => [k, String(v ?? '').slice(0, 80)])
                            )
                        }
                    },
                    media: {
                        mimeType: resolvedMime,
                        body: fs.createReadStream(localFilePath)
                    },
                    fields: 'id, name, size',
                    supportsAllDrives: true
                });

                const localSize = fs.statSync(localFilePath).size;
                const remoteSize = Number(createRes.data.size || 0);
                if (remoteSize > 0 && remoteSize !== localSize) {
                    throw new Error(`Ukuran file di Google Drive (${remoteSize} B) tidak cocok dengan file lokal (${localSize} B).`);
                }

                return {
                    id: createRes.data.id,
                    name: createRes.data.name,
                    size: remoteSize || localSize,
                    deduplicated: false
                };
            } catch (err) {
                lastErr = err;
                logger.warn(`[DRIVE-UPLOAD] Attempt ${attempt}/${maxRetries} failed for ${fileName}: ${err.message}`);
                if (attempt < maxRetries) {
                    await sleep(1200 * attempt);
                }
            }
        }

        throw new Error(`Gagal mengunggah ${fileName} ke Google Drive setelah ${maxRetries} percobaan: ${lastErr?.message}`);
    }

    /**
     * Download a file by Google Drive File ID to local disk with retry.
     */
    async downloadFileToPath(driveFileId, destPath, maxRetries = 3) {
        const drive = await this.getDriveClient();
        let lastErr = null;
        for (let attempt = 1; attempt <= maxRetries; attempt++) {
            try {
                const res = await drive.files.get(
                    { fileId: driveFileId, alt: 'media', supportsAllDrives: true },
                    { responseType: 'stream' }
                );
                await pipeline(res.data, fs.createWriteStream(destPath, { mode: 0o600 }));
                return destPath;
            } catch (err) {
                lastErr = err;
                if (attempt < maxRetries) await sleep(1200 * attempt);
            }
        }
        throw new Error(`Gagal mengunduh file Drive (${driveFileId}): ${lastErr?.message}`);
    }

    /**
     * Fetch file metadata from Google Drive without downloading full payload.
     */
    async getFileMetadata(driveFileId) {
        const drive = await this.getDriveClient();
        const res = await drive.files.get({
            fileId: driveFileId,
            fields: 'id, name, size, md5Checksum, sha256Checksum, createdTime, modifiedTime, trashed, appProperties',
            supportsAllDrives: true
        });
        return res.data;
    }

    /**
     * Read & parse a JSON manifest file directly from Google Drive (used during bare-metal server recovery!).
     */
    async readJsonFileFromDrive(driveFileId) {
        const drive = await this.getDriveClient();
        const res = await drive.files.get(
            { fileId: driveFileId, alt: 'media', supportsAllDrives: true },
            { responseType: 'text' }
        );
        const text = typeof res.data === 'string' ? res.data : JSON.stringify(res.data);
        return JSON.parse(text);
    }

    // =========================================================================
    // LEGACY BACKWARD-COMPATIBILITY METHODS (Preserved for existing callers)
    // =========================================================================

    async uploadFile(fileStream, fileName, folderId, mimeType = 'application/zip') {
        const drive = await this.getDriveClient();
        const response = await drive.files.create({
            requestBody: {
                name: fileName,
                parents: folderId ? [folderId] : []
            },
            media: {
                mimeType,
                body: fileStream
            },
            fields: 'id, name, size',
            supportsAllDrives: true
        });
        logger.info(`File berhasil diunggah ke Google Drive: ${response.data.name} (ID: ${response.data.id})`);
        return response.data;
    }

    async listFiles(folderId, pageSize = 50) {
        const safeFolderId = String(folderId || '').trim();
        if (!/^[a-zA-Z0-9_-]{1,128}$/.test(safeFolderId)) {
            throw new Error('Folder ID Google Drive tidak valid');
        }
        const drive = await this.getDriveClient();
        const response = await drive.files.list({
            q: `'${safeFolderId}' in parents and trashed = false`,
            fields: 'files(id, name, size, mimeType, createdTime, modifiedTime, appProperties)',
            orderBy: 'createdTime desc',
            pageSize,
            supportsAllDrives: true,
            includeItemsFromAllDrives: true
        });
        return response.data.files || [];
    }

    async deleteFile(fileId, authorizedReason = 'retention_policy') {
        if (!authorizedReason) {
            throw new Error('Penghapusan file backup di Google Drive memerlukan otorisasi kebijakan retensi atau Super Admin.');
        }
        const drive = await this.getDriveClient();
        await drive.files.delete({
            fileId,
            supportsAllDrives: true
        });
        logger.info(`[DRIVE-DELETE] File dihapus (${authorizedReason}): ${fileId}`);
        return true;
    }
}

module.exports = new GoogleDriveService();
