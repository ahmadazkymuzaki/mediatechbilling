/**
 * MediaTech Billing — Security Hardening Schema & Secret Encryption Helper
 *
 * Responsibilities:
 * 1. Idempotently ensures all security hardening tables exist (works on both fresh DB & existing production DB).
 * 2. Safely adds 2FA recovery code columns (`two_factor_recovery_hashes`, `two_factor_updated_at`) to `admins` & `noc_accounts`.
 * 3. Provides AES-256-GCM encryption/decryption for TOTP secrets & Turnstile secrets at rest,
 *    and automatically upgrades any legacy plaintext Base32 `two_factor_secret` rows in `admins` & `noc_accounts`!
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const db = require('../services/database');
const logger = require('../config/logger');
const { getSessionSecret } = require('../utils/securityConfig');

const ENC_PREFIX = 'enc:v1:';

function getSecurityEncryptionKey() {
    const raw = process.env.TWO_FACTOR_ENCRYPTION_KEY ||
        process.env.SECURITY_ENCRYPTION_KEY ||
        getSessionSecret() ||
        'mediatech-security-master-key-v1';
    return crypto.createHash('sha256').update(`mtb-sec-aes256:${raw}`).digest();
}

function encryptSecuritySecret(plainText) {
    if (!plainText || typeof plainText !== 'string') return null;
    if (plainText.startsWith(ENC_PREFIX)) return plainText;
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', getSecurityEncryptionKey(), iv);
    const encrypted = Buffer.concat([cipher.update(plainText, 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    return `${ENC_PREFIX}${iv.toString('base64')}:${tag.toString('base64')}:${encrypted.toString('base64')}`;
}

function decryptSecuritySecret(storedValue) {
    if (!storedValue || typeof storedValue !== 'string') return null;
    if (!storedValue.startsWith(ENC_PREFIX)) {
        // Legacy plaintext Base32 compatibility (transparently readable before/during migration)
        return storedValue;
    }
    try {
        const payload = storedValue.slice(ENC_PREFIX.length);
        const [ivB64, tagB64, dataB64] = payload.split(':');
        if (!ivB64 || !tagB64 || !dataB64) return null;
        const decipher = crypto.createDecipheriv(
            'aes-256-gcm',
            getSecurityEncryptionKey(),
            Buffer.from(ivB64, 'base64')
        );
        decipher.setAuthTag(Buffer.from(tagB64, 'base64'));
        return Buffer.concat([
            decipher.update(Buffer.from(dataB64, 'base64')),
            decipher.final()
        ]).toString('utf8');
    } catch (err) {
        logger.error(`[SECURITY-CRYPTO] Failed to decrypt secret: ${err.message}`);
        return null;
    }
}

function hashRecoveryCode(code) {
    const normalized = String(code || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
    return crypto
        .createHmac('sha256', getSecurityEncryptionKey())
        .update(`mtb-2fa-recovery:${normalized}`)
        .digest('hex');
}

function generateRecoveryCodes(count = 8) {
    const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // unambiguous alphanumeric
    const plainCodes = [];
    const hashes = [];
    for (let i = 0; i < count; i++) {
        let partA = '';
        let partB = '';
        for (let j = 0; j < 4; j++) {
            partA += alphabet[crypto.randomInt(0, alphabet.length)];
            partB += alphabet[crypto.randomInt(0, alphabet.length)];
        }
        const formatted = `${partA}-${partB}`;
        plainCodes.push(formatted);
        hashes.push(hashRecoveryCode(formatted));
    }
    return { plainCodes, hashes };
}

function ensureColumn(tableName, colName, colDef) {
    return new Promise((resolve) => {
        db.all(`PRAGMA table_info(${tableName})`, [], (err, cols) => {
            if (err || !Array.isArray(cols)) return resolve(false);
            if (cols.some((c) => c.name === colName)) return resolve(true);
            db.run(`ALTER TABLE ${tableName} ADD COLUMN ${colName} ${colDef}`, [], () => resolve(true));
        });
    });
}

function encryptLegacyTwoFactorSecrets(tableName) {
    return new Promise((resolve) => {
        db.all(
            `SELECT id, two_factor_secret FROM ${tableName} WHERE two_factor_secret IS NOT NULL AND TRIM(two_factor_secret) != ''`,
            [],
            (err, rows) => {
                if (err || !Array.isArray(rows) || rows.length === 0) return resolve(0);
                let toUpdate = rows.filter((r) => !String(r.two_factor_secret).startsWith(ENC_PREFIX));
                if (toUpdate.length === 0) return resolve(0);
                let pending = toUpdate.length;
                for (const row of toUpdate) {
                    const enc = encryptSecuritySecret(String(row.two_factor_secret).trim());
                    db.run(
                        `UPDATE ${tableName} SET two_factor_secret = ? WHERE id = ?`,
                        [enc, row.id],
                        () => {
                            pending--;
                            if (pending <= 0) resolve(toUpdate.length);
                        }
                    );
                }
            }
        );
    });
}

let migrationPromise = null;

function runSecurityHardeningMigration() {
    if (migrationPromise) return migrationPromise;

    migrationPromise = new Promise((resolve, reject) => {
        try {
            const sqlPath = path.join(__dirname, '2026-12-07-create-security-hardening-tables.sql');
            const sql = fs.readFileSync(sqlPath, 'utf8');
            db.exec(sql, async (err) => {
                if (err) {
                    migrationPromise = null;
                    logger.error(`[SECURITY-MIGRATION] Failed executing SQL: ${err.message}`);
                    return reject(err);
                }

                try {
                    await ensureColumn('admins', 'two_factor_secret', 'TEXT');
                    await ensureColumn('admins', 'is_two_factor_enabled', 'INTEGER DEFAULT 0');
                    await ensureColumn('admins', 'two_factor_recovery_hashes', 'TEXT');
                    await ensureColumn('admins', 'two_factor_updated_at', 'TEXT');
                    await ensureColumn('admins', 'wa_otp_code', 'TEXT');
                    await ensureColumn('admins', 'wa_otp_expires', 'TEXT');

                    await ensureColumn('noc_accounts', 'two_factor_secret', 'TEXT');
                    await ensureColumn('noc_accounts', 'is_two_factor_enabled', 'INTEGER DEFAULT 0');
                    await ensureColumn('noc_accounts', 'two_factor_recovery_hashes', 'TEXT');
                    await ensureColumn('noc_accounts', 'two_factor_updated_at', 'TEXT');

                    await encryptLegacyTwoFactorSecrets('admins');
                    await encryptLegacyTwoFactorSecrets('noc_accounts');
                    resolve(true);
                } catch (colErr) {
                    logger.warn(`[SECURITY-MIGRATION] Non-fatal column upgrade note: ${colErr.message}`);
                    resolve(true);
                }
            });
        } catch (error) {
            migrationPromise = null;
            reject(error);
        }
    });

    return migrationPromise;
}

module.exports = {
    ENC_PREFIX,
    encryptSecuritySecret,
    decryptSecuritySecret,
    hashRecoveryCode,
    generateRecoveryCodes,
    runSecurityHardeningMigration
};
