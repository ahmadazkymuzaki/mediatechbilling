/**
 * MediaTech Billing — Google OAuth Schema Migration & AES-256-GCM Secret Helper
 * Safely creates `user_oauth_accounts` & `oauth_login_logs` and backfills any legacy `customers.google_id` rows.
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const db = require('../services/database');
const logger = require('../config/logger');

function nowJakartaSql() {
    return new Date(Date.now() + 7 * 3600 * 1000).toISOString().replace('T', ' ').slice(0, 19);
}

function getOAuthSecretKey() {
    const raw = process.env.OAUTH_CONFIG_SECRET || process.env.SESSION_SECRET || 'mediatech-oauth-config-secret-v1';
    return crypto.createHash('sha256').update(`mtb-oauth-cfg:${raw}`).digest();
}

function encryptOAuthSecret(plainText) {
    if (!plainText) return null;
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', getOAuthSecretKey(), iv);
    const enc = Buffer.concat([cipher.update(String(plainText), 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    return `v1:${iv.toString('base64')}:${tag.toString('base64')}:${enc.toString('base64')}`;
}

function decryptOAuthSecret(cipherPayload) {
    if (!cipherPayload || typeof cipherPayload !== 'string' || !cipherPayload.startsWith('v1:')) return null;
    try {
        const [, ivB64, tagB64, dataB64] = cipherPayload.split(':');
        const decipher = crypto.createDecipheriv('aes-256-gcm', getOAuthSecretKey(), Buffer.from(ivB64, 'base64'));
        decipher.setAuthTag(Buffer.from(tagB64, 'base64'));
        return Buffer.concat([decipher.update(Buffer.from(dataB64, 'base64')), decipher.final()]).toString('utf8');
    } catch (_) {
        return null;
    }
}

let oauthMigPromise = null;

function runGoogleOAuthMigration() {
    if (oauthMigPromise) return oauthMigPromise;
    oauthMigPromise = new Promise((resolve, reject) => {
        try {
            const sqlPath = path.join(__dirname, '2026-12-07-create-google-oauth-tables.sql');
            const sql = fs.readFileSync(sqlPath, 'utf8');
            db.exec(sql, (err) => {
                if (err) {
                    oauthMigPromise = null;
                    logger.error(`[OAUTH-MIGRATION] Failed: ${err.message}`);
                    return reject(err);
                }

                // Safely backfill existing linked customers (`customers.google_id`) without creating duplicates
                const now = nowJakartaSql();
                db.all(
                    `SELECT id, name, email, google_id, avatar_url
                     FROM customers
                     WHERE google_id IS NOT NULL AND TRIM(google_id) != ''`,
                    [],
                    (selErr, rows) => {
                        if (selErr || !rows || rows.length === 0) return resolve(true);
                        let pending = rows.length;
                        for (const r of rows) {
                            db.run(
                                `INSERT OR IGNORE INTO user_oauth_accounts (
                                    user_id, role_type, entity_id, provider, provider_user_id,
                                    provider_email, provider_email_verified, provider_name, provider_avatar,
                                    linked_at, created_at, updated_at
                                ) VALUES (?, 'customer', ?, 'GOOGLE', ?, ?, 1, ?, ?, ?, ?, ?)`,
                                [
                                    `customer:${r.id}`,
                                    Number(r.id),
                                    String(r.google_id).trim(),
                                    r.email || null,
                                    r.name || null,
                                    r.avatar_url || null,
                                    now,
                                    now,
                                    now
                                ],
                                () => {
                                    pending--;
                                    if (pending <= 0) resolve(true);
                                }
                            );
                        }
                    }
                );
            });
        } catch (e) {
            oauthMigPromise = null;
            reject(e);
        }
    });
    return oauthMigPromise;
}

module.exports = {
    nowJakartaSql,
    encryptOAuthSecret,
    decryptOAuthSecret,
    runGoogleOAuthMigration
};
