/**
 * Separate Log Database Service (`data/logs.db`, attached as `logs_db`).
 *
 * Moves high-volume monitoring & history log tables out of `billing.db` (`main`)
 * into `logs.db` (`logs_db`) with ZERO data loss:
 *   1. Recreates exact table DDL + indexes in `logs_db`.
 *   2. Copies 100% of existing rows (`INSERT OR IGNORE INTO logs_db.<tbl> SELECT * FROM main.<tbl>`).
 *   3. Verifies row count in `logs_db` >= `main` BEFORE dropping `main.<tbl>`.
 *   4. Runs `VACUUM main` + WAL checkpoint so `billing.db` immediately shrinks on disk.
 *
 * Because `logs_db` is attached on the singleton SQLite connection (`services/database.js`),
 * all existing unqualified SELECT/INSERT/UPDATE/DELETE/JOIN queries across the codebase
 * resolve seamlessly to `logs_db` without rewriting any application query.
 */
const fs = require('fs');
const path = require('path');
const db = require('./dbService');
const rawDb = require('./database');
const logger = require('../config/logger');

const LOG_TABLES = [
    // Primary high-volume monitoring & traffic history tables
    'service_health_history',
    'monitor_logs',
    'noc_monitoring_snapshots',
    'system_logs',
    'olt_traffic_history',
    'mikrotik_traffic_history',
    'ap_snmp_history',
    // Secondary logs, events, audit trail & notifications
    'user_notifications',
    'admin_notifications',
    'audit_logs',
    'activity_logs',
    'olt_onu_events',
    'olt_system_events',
    'login_history',
    'downtime_logs',
    'security_events'
];

function qualifyCreateTable(sql, tableName) {
    // Convert: CREATE TABLE [IF NOT EXISTS] ["`[]?tableName["`\]]?  -> CREATE TABLE IF NOT EXISTS logs_db."tableName"
    const re = new RegExp(`CREATE\\s+TABLE\\s+(?:IF\\s+NOT\\s+EXISTS\\s+)?["'\`\\[]?${tableName}["'\`\\]]?`, 'i');
    let out = sql.replace(re, `CREATE TABLE IF NOT EXISTS logs_db."${tableName}"`);
    // SQLite does not allow cross-database FOREIGN KEY clauses between attached DBs
    out = out.replace(/,\s*FOREIGN\s+KEY\s*\([^)]+\)\s*REFERENCES\s+[^\s(,]+(?:\s*\([^)]+\))?(?:\s+ON\s+(?:DELETE|UPDATE)\s+(?:CASCADE|SET\s+NULL|SET\s+DEFAULT|RESTRICT|NO\s+ACTION))*/gi, '');
    return out;
}

function qualifyCreateIndex(sql, indexName) {
    const re = new RegExp(`CREATE\\s+(UNIQUE\\s+)?INDEX\\s+(?:IF\\s+NOT\\s+EXISTS\\s+)?["'\`\\[]?${indexName}["'\`\\]]?`, 'i');
    return sql.replace(re, (_, uniq) => `CREATE ${uniq || ''}INDEX IF NOT EXISTS logs_db."${indexName}"`);
}

async function isLogsDbAttached() {
    const dbs = await db.dbAll('PRAGMA database_list');
    return Array.isArray(dbs) && dbs.some((d) => d.name === 'logs_db');
}

function getFileSizeMb(filePath) {
    try {
        if (!filePath || !fs.existsSync(filePath)) return 0;
        const mainSize = fs.statSync(filePath).size;
        const walPath = `${filePath}-wal`;
        const walSize = fs.existsSync(walPath) ? fs.statSync(walPath).size : 0;
        return Number(((mainSize + walSize) / (1024 * 1024)).toFixed(2));
    } catch (_) {
        return 0;
    }
}

/**
 * Migrate all existing log tables from `main` (billing.db) to `logs_db` (logs.db)
 * without losing any existing rows. Safe & idempotent on every startup.
 */
async function migrateLogTablesToLogsDb() {
    const attached = await isLogsDbAttached();
    if (!attached) {
        logger.warn('[LOGS-DB] logs_db tidak terpasang, migrasi dilewati.');
        return { migrated: [], skipped: LOG_TABLES.slice(), billingBeforeMb: 0, billingAfterMb: 0, logsMb: 0 };
    }

    const billingBeforeMb = getFileSizeMb(rawDb.dbPath);
    const migrated = [];
    const skipped = [];

    for (const table of LOG_TABLES) {
        try {
            const mainTbl = await db.dbGet(
                `SELECT sql FROM main.sqlite_master WHERE type = 'table' AND name = ?`,
                [table]
            );
            if (!mainTbl || !mainTbl.sql) {
                skipped.push(table);
                continue;
            }

            const countBeforeRow = await db.dbGet(`SELECT COUNT(*) AS n FROM main."${table}"`);
            const countBefore = Number(countBeforeRow ? countBeforeRow.n : 0);

            // 1. Ensure table exists in logs_db with exact same schema
            const logsTbl = await db.dbGet(
                `SELECT name FROM logs_db.sqlite_master WHERE type = 'table' AND name = ?`,
                [table]
            );
            if (!logsTbl) {
                const createSql = qualifyCreateTable(mainTbl.sql, table);
                await db.dbRun(createSql);
            }

            // 2. Copy all rows from main -> logs_db (zero data loss)
            if (countBefore > 0) {
                await db.dbRun(`INSERT OR IGNORE INTO logs_db."${table}" SELECT * FROM main."${table}"`);
            }

            // 3. Verify row count in logs_db BEFORE dropping main table
            const countAfterRow = await db.dbGet(`SELECT COUNT(*) AS n FROM logs_db."${table}"`);
            const countAfter = Number(countAfterRow ? countAfterRow.n : 0);
            if (countAfter < countBefore) {
                throw new Error(`Verifikasi jumlah baris gagal untuk ${table}: main=${countBefore}, logs_db=${countAfter}`);
            }

            // 4. Recreate indexes in logs_db
            const mainIndexes = await db.dbAll(
                `SELECT name, sql FROM main.sqlite_master WHERE type = 'index' AND tbl_name = ? AND sql IS NOT NULL`,
                [table]
            );
            for (const idx of (mainIndexes || [])) {
                try {
                    await db.dbRun(qualifyCreateIndex(idx.sql, idx.name));
                } catch (idxErr) {
                    logger.warn(`[LOGS-DB] Index ${idx.name} warning: ${idxErr.message}`);
                }
            }

            // 5. Drop migrated table from main (billing.db)
            await db.dbRun(`DROP TABLE main."${table}"`);
            migrated.push({ table, rowsMoved: countBefore, rowsInLogsDb: countAfter });
            logger.info(`[LOGS-DB] Migrasi ${table} selesai: ${countBefore} baris dipindahkan ke logs.db (terverifikasi ${countAfter} baris).`);
        } catch (err) {
            logger.error(`[LOGS-DB] Gagal migrasi tabel ${table} (data di billing.db tetap aman): ${err.message}`);
        }
    }

    // Reclaim freed pages in billing.db immediately after migration
    if (migrated.length > 0) {
        try {
            await db.dbRun('PRAGMA main.wal_checkpoint(TRUNCATE)');
            await db.dbRun('VACUUM main');
            await db.dbRun('PRAGMA main.wal_checkpoint(TRUNCATE)');
            await db.dbRun('PRAGMA logs_db.wal_checkpoint(PASSIVE)');
        } catch (vacErr) {
            logger.warn(`[LOGS-DB] VACUUM main warning: ${vacErr.message}`);
        }
    }

    const billingAfterMb = getFileSizeMb(rawDb.dbPath);
    const logsMb = getFileSizeMb(rawDb.logsDbPath);
    if (migrated.length > 0) {
        logger.info(`[LOGS-DB] Pemisahan DB selesai! billing.db: ${billingBeforeMb} MB -> ${billingAfterMb} MB | logs.db: ${logsMb} MB`);
    }

    return { migrated, skipped, billingBeforeMb, billingAfterMb, logsMb };
}

async function getLogDbStats() {
    const attached = await isLogsDbAttached();
    const logsPath = rawDb.logsDbPath || path.join(__dirname, '../data/logs.db');
    const sizeMb = getFileSizeMb(logsPath);
    let totalRows = 0;
    const tables = [];

    if (attached) {
        const rows = await db.dbAll(`SELECT name FROM logs_db.sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name ASC`).catch(() => []);
        for (const r of (rows || [])) {
            try {
                const c = await db.dbGet(`SELECT COUNT(*) AS n FROM logs_db."${r.name}"`);
                const n = Number(c ? c.n : 0);
                totalRows += n;
                tables.push({ name: r.name, rows: n });
            } catch (_) {}
        }
    }

    return {
        attached,
        filename: path.basename(logsPath),
        path: logsPath,
        size_mb: sizeMb,
        total_rows: totalRows,
        tables
    };
}

module.exports = {
    LOG_TABLES,
    isLogsDbAttached,
    migrateLogTablesToLogsDb,
    getLogDbStats
};
