/**
 * Centralized Multi-Device FCM Database Schema & Safe Legacy Token Backfill
 * Idempotent & non-destructive: preserves all existing active FCM tokens across
 * customers, admins, collectors, technicians, and agents.
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const db = require('../services/database');
const logger = require('../config/logger');

let migrationPromise = null;

function dbRun(sql, params = []) {
    return new Promise((resolve, reject) => {
        db.run(sql, params, function (err) {
            return err ? reject(err) : resolve(this);
        });
    });
}

function dbAll(sql, params = []) {
    return new Promise((resolve, reject) => {
        db.all(sql, params, (err, rows) => {
            return err ? reject(err) : resolve(rows || []);
        });
    });
}

function sha256Hex(str) {
    return crypto.createHash('sha256').update(String(str || '')).digest('hex');
}

async function backfillLegacySingleColumnTokens() {
    const legacySources = [
        { table: 'customers', role: 'customer', appName: 'Portal Customer', pkg: 'com.sibango.net.customer' },
        { table: 'admins', role: 'admin', appName: 'Admin MediaTech', pkg: 'com.sibango.net.admin' },
        { table: 'collectors', role: 'collector', appName: 'Portal Kolektor', pkg: 'com.sibango.net.collector' },
        { table: 'technicians', role: 'technician', appName: 'Portal Teknisi', pkg: 'com.sibango.net.teknisi' },
        { table: 'agents', role: 'agent', appName: 'Portal Agen', pkg: 'com.sibango.net.agent' }
    ];

    let importedCount = 0;
    for (const src of legacySources) {
        try {
            const cols = await dbAll(`PRAGMA table_info(${src.table})`);
            const hasFcmCol = cols.some(c => c.name === 'fcm_token');
            if (!hasFcmCol) continue;

            const rows = await dbAll(
                `SELECT id, fcm_token FROM ${src.table} WHERE fcm_token IS NOT NULL AND TRIM(fcm_token) != ''`
            );

            for (const row of rows) {
                const token = String(row.fcm_token).trim();
                if (token.length < 20) continue;
                const tokenHash = sha256Hex(token);
                const installId = `legacy-${src.role}-${row.id}-${tokenHash.slice(0, 10)}`;

                const res = await dbRun(
                    `INSERT OR IGNORE INTO fcm_devices (
                        user_id, role, installation_id, device_name, device_model, manufacturer,
                        platform, app_name, package_name, app_version, fcm_token, token_hash,
                        token_status, notification_permission, last_registered_at, last_seen_at
                    ) VALUES (?, ?, ?, ?, ?, ?, 'android', ?, ?, 'legacy-1.0', ?, ?, 'active', 'granted', datetime('now', '+7 hours'), datetime('now', '+7 hours'))`,
                    [
                        Number(row.id),
                        src.role,
                        installId,
                        'Perangkat Utama (Migrasi)',
                        'Android Device',
                        'Android',
                        src.appName,
                        src.pkg,
                        token,
                        tokenHash
                    ]
                );
                if (res && res.changes > 0) importedCount += res.changes;
            }
        } catch (err) {
            logger.warn(`[FCM-MIGRATION] Non-fatal legacy check on ${src.table}: ${err.message}`);
        }
    }

    if (importedCount > 0) {
        logger.info(`[FCM-MIGRATION] Imported ${importedCount} existing active device token(s) into fcm_devices.`);
    }
    return importedCount;
}

async function _executeFcmMigration() {
    const sqlPath = path.join(__dirname, '2026-12-06-create-fcm-management-tables.sql');
    const ddl = fs.readFileSync(sqlPath, 'utf8');
    await new Promise((resolve, reject) => {
        db.exec(ddl, (err) => (err ? reject(err) : resolve()));
    });
    await backfillLegacySingleColumnTokens();
    return true;
}

function runFcmMigration() {
    if (!migrationPromise) {
        migrationPromise = _executeFcmMigration().catch((err) => {
            migrationPromise = null;
            logger.error(`[FCM-MIGRATION] Error initializing FCM schema: ${err.message}`);
            throw err;
        });
    }
    return migrationPromise;
}

module.exports = {
    runFcmMigration,
    sha256Hex
};
