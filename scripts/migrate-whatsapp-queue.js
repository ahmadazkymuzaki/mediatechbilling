/**
 * Safe, Non-Destructive Migration & Rollback Tool for WhatsApp Outbound Queue Tables
 *
 * Usage:
 *   node scripts/migrate-whatsapp-queue.js --up        (create tables & indexes if missing)
 *   node scripts/migrate-whatsapp-queue.js --status    (inspect table existence & row counts)
 *   node scripts/migrate-whatsapp-queue.js --rollback  (archive rows to backups/ JSON, then drop ONLY the 4 wa_* queue tables)
 */
const fs = require('fs');
const path = require('path');
const sqlite3 = require('sqlite3').verbose();

const DB_PATH = process.env.DB_PATH || path.join(__dirname, '../data/billing.db');
const BACKUP_DIR = path.join(__dirname, '../backups');
const TABLES = ['wa_outbound_messages', 'wa_outbound_attempts', 'wa_broadcast_batches', 'wa_session_events'];

function openDb() {
    return new sqlite3.Database(DB_PATH);
}

const run = (db, sql, p = []) => new Promise((res, rej) => db.run(sql, p, function (e) { e ? rej(e) : res(this); }));
const all = (db, sql, p = []) => new Promise((res, rej) => db.all(sql, p, (e, r) => (e ? rej(e) : res(r))));
const exec = (db, sql) => new Promise((res, rej) => db.exec(sql, (e) => (e ? rej(e) : res())));

const UP_SQL = `
CREATE TABLE IF NOT EXISTS wa_outbound_messages (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL DEFAULT 'default',
    batch_id TEXT,
    kind TEXT NOT NULL DEFAULT 'notification',
    priority INTEGER NOT NULL DEFAULT 3,
    recipient_jid TEXT NOT NULL,
    recipient_masked TEXT,
    recipient_name TEXT,
    payload_json TEXT,
    payload_hash TEXT,
    status TEXT NOT NULL DEFAULT 'PENDING',
    attempts INTEGER NOT NULL DEFAULT 0,
    max_attempts INTEGER NOT NULL DEFAULT 3,
    next_attempt_at INTEGER NOT NULL DEFAULT 0,
    locked_by TEXT,
    locked_at INTEGER,
    wa_message_id TEXT,
    ack_level INTEGER NOT NULL DEFAULT 0,
    unknown_outcome INTEGER NOT NULL DEFAULT 0,
    last_error TEXT,
    last_error_class TEXT,
    meta_json TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    sent_at TEXT,
    server_ack_at TEXT,
    delivered_at TEXT,
    read_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_wa_out_pick ON wa_outbound_messages(status, priority, next_attempt_at, created_at);
CREATE INDEX IF NOT EXISTS idx_wa_out_batch ON wa_outbound_messages(batch_id);
CREATE INDEX IF NOT EXISTS idx_wa_out_waid ON wa_outbound_messages(wa_message_id);
CREATE TABLE IF NOT EXISTS wa_outbound_attempts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    message_id TEXT NOT NULL,
    attempt_no INTEGER NOT NULL,
    worker_id TEXT,
    started_at TEXT NOT NULL,
    finished_at TEXT,
    duration_ms INTEGER,
    outcome TEXT,
    error_class TEXT,
    error TEXT,
    wa_message_id TEXT
);
CREATE INDEX IF NOT EXISTS idx_wa_att_msg ON wa_outbound_attempts(message_id);
CREATE TABLE IF NOT EXISTS wa_broadcast_batches (
    id TEXT PRIMARY KEY,
    name TEXT,
    category TEXT,
    created_by TEXT,
    total INTEGER NOT NULL DEFAULT 0,
    rejected INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS wa_session_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id TEXT NOT NULL DEFAULT 'default',
    event TEXT NOT NULL,
    state TEXT,
    status_code INTEGER,
    detail TEXT,
    created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_wa_evt_time ON wa_session_events(created_at);
`;

async function main() {
    const arg = process.argv[2] || '--up';
    const db = openDb();
    try {
        if (arg === '--up') {
            await exec(db, UP_SQL);
            console.log(`✅ Migrasi WhatsApp Queue selesai pada: ${DB_PATH}`);
        } else if (arg === '--status') {
            for (const t of TABLES) {
                const exists = await all(db, "SELECT name FROM sqlite_master WHERE type='table' AND name=?", [t]);
                if (exists.length) {
                    const cnt = await all(db, `SELECT COUNT(*) AS n FROM "${t}"`);
                    console.log(`  ✅ ${t}: ${cnt[0].n} baris`);
                } else {
                    console.log(`  ➖ ${t}: belum dibuat`);
                }
            }
        } else if (arg === '--rollback') {
            if (!fs.existsSync(BACKUP_DIR)) fs.mkdirSync(BACKUP_DIR, { recursive: true });
            const snapshot = { createdAt: new Date().toISOString(), dbPath: DB_PATH, tables: {} };
            for (const t of TABLES) {
                const exists = await all(db, "SELECT name FROM sqlite_master WHERE type='table' AND name=?", [t]);
                if (exists.length) {
                    snapshot.tables[t] = await all(db, `SELECT * FROM "${t}"`);
                }
            }
            const snapPath = path.join(BACKUP_DIR, `wa-queue-rollback-${Date.now()}.json`);
            fs.writeFileSync(snapPath, JSON.stringify(snapshot, null, 2), 'utf8');
            await exec(db, 'BEGIN IMMEDIATE;');
            for (const t of TABLES) {
                await run(db, `DROP TABLE IF EXISTS "${t}"`);
            }
            await exec(db, 'COMMIT;');
            console.log(`✅ Rollback tabel WhatsApp Queue berhasil. Snapshot disimpan di: ${snapPath}`);
        } else {
            console.error(`Argumen tidak dikenal: ${arg} (gunakan --up, --status, atau --rollback)`);
            process.exitCode = 1;
        }
    } finally {
        db.close();
    }
}

main().catch((e) => {
    console.error('❌ Migrasi gagal:', e);
    process.exit(1);
});
