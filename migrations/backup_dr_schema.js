/**
 * MediaTech Billing — Backup & Disaster Recovery Schema Migration & Cryptographic Helpers
 *
 * Encryption Design (Section 12 & 14):
 *  - Credential Store Encryption (OAuth refresh token / Service Account JSON in DB):
 *    AES-256-GCM keyed via BACKUP_CREDENTIAL_SECRET / SESSION_SECRET.
 *  - Backup Payload Encryption (Database dumps, Individual files, System Config on Google Drive):
 *    Uses dedicated BACKUP_ENCRYPTION_KEY (recommended to store off-server in Password Manager / Vault!).
 *    Format: Magic header "MTBKP01\0" (8 bytes) + Salt (16 bytes) + IV (12 bytes) + AuthTag (16 bytes) + Ciphertext.
 *    Key derivation: scryptSync(keyMaterial, salt, 32) so even human-memorable recovery passphrases derive a 256-bit key!
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { pipeline } = require('stream/promises');
const db = require('../services/database');
const { getSetting } = require('../config/settingsManager');
const logger = require('../config/logger');

const MAGIC_HEADER = Buffer.from('MTBKP01\0', 'binary'); // 8 bytes
const BACKUP_PRIVATE_WORK_ROOT = path.resolve(__dirname, '../private_uploads/backup-dr');

function ensureDir(dirPath) {
    if (!fs.existsSync(dirPath)) {
        fs.mkdirSync(dirPath, { recursive: true, mode: 0o700 });
    }
}

function nowJakartaSql() {
    return new Date(Date.now() + 7 * 3600 * 1000).toISOString().replace('T', ' ').slice(0, 19);
}

/**
 * Derive internal credential encryption key (used strictly for backup_drive_configs.encrypted_credentials)
 */
function getInternalCredentialKey() {
    const raw = process.env.BACKUP_CREDENTIAL_SECRET || process.env.APK_BUILDER_SECRET || process.env.SESSION_SECRET || 'mediatech-dr-cred-key-v1';
    return crypto.createHash('sha256').update(`mtb-dr-cred:${raw}`).digest();
}

function encryptCredentialJson(obj) {
    if (!obj) return null;
    const plain = typeof obj === 'string' ? obj : JSON.stringify(obj);
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', getInternalCredentialKey(), iv);
    const enc = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    return `v1:${iv.toString('base64')}:${tag.toString('base64')}:${enc.toString('base64')}`;
}

function decryptCredentialJson(payload) {
    if (!payload || typeof payload !== 'string' || !payload.startsWith('v1:')) return null;
    try {
        const [, ivB64, tagB64, dataB64] = payload.split(':');
        const decipher = crypto.createDecipheriv('aes-256-gcm', getInternalCredentialKey(), Buffer.from(ivB64, 'base64'));
        decipher.setAuthTag(Buffer.from(tagB64, 'base64'));
        const dec = Buffer.concat([decipher.update(Buffer.from(dataB64, 'base64')), decipher.final()]).toString('utf8');
        return JSON.parse(dec);
    } catch (_) {
        return null;
    }
}

/**
 * Resolve portable Backup Encryption Key (MUST be saved externally by Super Admin for bare-metal DR!).
 * Never returns the raw key to any API response.
 */
function resolveBackupEncryptionPassphrase(explicitOverride = null) {
    if (explicitOverride && String(explicitOverride).trim().length >= 8) {
        return String(explicitOverride).trim();
    }
    if (process.env.BACKUP_ENCRYPTION_KEY && String(process.env.BACKUP_ENCRYPTION_KEY).trim().length >= 8) {
        return String(process.env.BACKUP_ENCRYPTION_KEY).trim();
    }
    const storedEnc = getSetting('backup_dr.encryption_key_enc', '');
    if (storedEnc) {
        const parsed = decryptCredentialJson(storedEnc);
        if (parsed && parsed.passphrase) return parsed.passphrase;
    }
    return null;
}

function hasConfiguredEncryptionKey() {
    return Boolean(resolveBackupEncryptionPassphrase());
}

/**
 * Encrypt a local file to an authenticated AES-256-GCM `.enc` file using streaming (safe for multi-GB DB dumps!).
 * File Layout: [8B MAGIC "MTBKP01\0"][16B SALT][12B IV][...CIPHERTEXT...][16B GCM AUTH TAG]
 */
async function encryptFileAesGcm(inputPath, outputPath, passphrase) {
    if (!passphrase || String(passphrase).length < 8) {
        throw new Error('Encryption Key minimal 8 karakter diperlukan untuk mengenkripsi backup.');
    }
    const salt = crypto.randomBytes(16);
    const iv = crypto.randomBytes(12);
    const key = crypto.scryptSync(String(passphrase), salt, 32);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);

    await new Promise((resolve, reject) => {
        const out = fs.createWriteStream(outputPath, { mode: 0o600 });
        const inp = fs.createReadStream(inputPath);
        out.on('error', reject);
        inp.on('error', reject);

        out.write(MAGIC_HEADER);
        out.write(salt);
        out.write(iv);

        inp.on('data', (chunk) => {
            const c = cipher.update(chunk);
            if (c.length > 0 && !out.write(c)) {
                inp.pause();
                out.once('drain', () => inp.resume());
            }
        });

        inp.on('end', () => {
            try {
                const fin = cipher.final();
                if (fin.length > 0) out.write(fin);
                const tag = cipher.getAuthTag(); // 16 bytes appended at EOF
                out.write(tag);
                out.end(() => resolve());
            } catch (e) {
                out.destroy();
                reject(e);
            }
        });
    });
}

/**
 * Decrypt an authenticated AES-256-GCM `.enc` file created by `encryptFileAesGcm`.
 * Verifies the 16-byte GCM authentication tag before completing!
 */
async function decryptFileAesGcm(inputPath, outputPath, passphrase) {
    if (!passphrase) {
        throw new Error('Encryption Key wajib diisi untuk mendekripsi file backup terenkripsi.');
    }
    const stat = fs.statSync(inputPath);
    // Header = 8 + 16 + 12 = 36 bytes; Footer Tag = 16 bytes -> minimum 52 bytes
    if (stat.size < 52) {
        throw new Error('File backup terenkripsi rusak atau terlalu pendek.');
    }

    const fd = fs.openSync(inputPath, 'r');
    const headerBuf = Buffer.alloc(36);
    const tagBuf = Buffer.alloc(16);
    try {
        fs.readSync(fd, headerBuf, 0, 36, 0);
        fs.readSync(fd, tagBuf, 0, 16, stat.size - 16);
    } finally {
        fs.closeSync(fd);
    }

    if (!headerBuf.subarray(0, 8).equals(MAGIC_HEADER)) {
        throw new Error('Header file enkripsi tidak dikenali (bukan format MTBKP01).');
    }
    const salt = headerBuf.subarray(8, 24);
    const iv = headerBuf.subarray(24, 36);
    const key = crypto.scryptSync(String(passphrase), salt, 32);
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(tagBuf);

    const cipherEndPos = stat.size - 17; // inclusive end offset in createReadStream
    await new Promise((resolve, reject) => {
        const out = fs.createWriteStream(outputPath, { mode: 0o600 });
        if (cipherEndPos < 36) {
            try {
                const fin = decipher.final();
                if (fin.length) out.write(fin);
                out.end(() => resolve());
            } catch (_) {
                out.destroy();
                reject(new Error('Dekripsi gagal: Encryption Key salah atau file telah dimodifikasi.'));
            }
            return;
        }

        const inp = fs.createReadStream(inputPath, { start: 36, end: cipherEndPos });
        out.on('error', reject);
        inp.on('error', reject);

        inp.on('data', (chunk) => {
            try {
                const p = decipher.update(chunk);
                if (p.length > 0 && !out.write(p)) {
                    inp.pause();
                    out.once('drain', () => inp.resume());
                }
            } catch (e) {
                inp.destroy();
                out.destroy();
                reject(new Error('Dekripsi gagal: Encryption Key tidak cocok.'));
            }
        });

        inp.on('end', () => {
            try {
                const fin = decipher.final();
                if (fin.length > 0) out.write(fin);
                out.end(() => resolve());
            } catch (_) {
                out.destroy();
                if (fs.existsSync(outputPath)) {
                    try { fs.unlinkSync(outputPath); } catch (__) {}
                }
                reject(new Error('Autentikasi GCM gagal: Encryption Key salah atau integritas file backup rusak.'));
            }
        });
    });
}

/**
 * Compute streaming SHA-256 hex digest of any file without loading into RAM.
 */
async function computeFileSha256(filePath) {
    const hash = crypto.createHash('sha256');
    await pipeline(fs.createReadStream(filePath), hash);
    return hash.digest('hex');
}

let migrationPromise = null;

function runBackupDrMigration() {
    if (migrationPromise) return migrationPromise;
    migrationPromise = new Promise((resolve, reject) => {
        try {
            ensureDir(BACKUP_PRIVATE_WORK_ROOT);
            ensureDir(path.join(BACKUP_PRIVATE_WORK_ROOT, 'temp'));
            ensureDir(path.join(BACKUP_PRIVATE_WORK_ROOT, 'manifests'));
            ensureDir(path.join(BACKUP_PRIVATE_WORK_ROOT, 'recovery-staging'));
            ensureDir(path.join(BACKUP_PRIVATE_WORK_ROOT, 'pre-restore-safety'));

            const sqlFile = path.join(__dirname, '2026-12-07-create-backup-dr-tables.sql');
            const sql = fs.readFileSync(sqlFile, 'utf8');

            db.exec(sql, (err) => {
                if (err) {
                    migrationPromise = null;
                    logger.error(`[BACKUP-DR] Schema migration failed: ${err.message}`);
                    return reject(err);
                }

                // Migrate legacy Google Drive OAuth settings from settings.json into encrypted backup_drive_configs if present
                db.get('SELECT id, encrypted_credentials FROM backup_drive_configs WHERE id = 1', [], (selErr, row) => {
                    if (selErr || row) return resolve(true);

                    const legacyClientId = getSetting('google_drive.client_id', '');
                    const legacySecret = getSetting('google_drive.client_secret', '');
                    const legacyRefresh = getSetting('google_drive.refresh_token', '');
                    const legacyFolder = getSetting('google_drive.folder_id', '');

                    const hasLegacy = Boolean(legacyClientId && legacySecret && legacyRefresh);
                    const encCreds = hasLegacy
                        ? encryptCredentialJson({
                            auth_mode: 'oauth2',
                            client_id: legacyClientId,
                            client_secret: legacySecret,
                            refresh_token: legacyRefresh,
                            redirect_uri: 'http://localhost:3000'
                        })
                        : null;

                    db.run(
                        `INSERT OR IGNORE INTO backup_drive_configs (
                            id, auth_mode, drive_account, root_folder_id, root_folder_name,
                            encrypted_credentials, connection_status, updated_at
                        ) VALUES (1, 'oauth2', ?, ?, 'MediaTech Billing Backup', ?, ?, ?)`,
                        [
                            hasLegacy ? 'Migrated OAuth2 Account' : null,
                            legacyFolder || null,
                            encCreds,
                            hasLegacy ? 'configured_unverified' : 'disconnected',
                            nowJakartaSql()
                        ],
                        () => resolve(true)
                    );
                });
            });
        } catch (e) {
            migrationPromise = null;
            reject(e);
        }
    });
    return migrationPromise;
}

module.exports = {
    BACKUP_PRIVATE_WORK_ROOT,
    MAGIC_HEADER,
    ensureDir,
    nowJakartaSql,
    encryptCredentialJson,
    decryptCredentialJson,
    resolveBackupEncryptionPassphrase,
    hasConfiguredEncryptionKey,
    encryptFileAesGcm,
    decryptFileAesGcm,
    computeFileSha256,
    runBackupDrMigration
};
