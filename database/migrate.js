/**
 * Database Migration Script V2.2 (Self-Healing)
 * Tool: Node.js (fs, path, sqlite3)
 * Purpose: Fresh Install / Auto-Migrate Schema & Seeds
 */

const fs = require('fs');
const path = require('path');
const sqlite3 = require('sqlite3').verbose();

// Configuration
const DB_FILE = process.env.DB_PATH || path.join(__dirname, '../data/billing.db');
const SCHEMA_FILE = path.join(__dirname, 'schema.sql');
const SEED_FILE = path.join(__dirname, 'seed.sql');
const MIGRATIONS_DIR = path.join(__dirname, '../migrations');

// Terminal Colors
const colors = {
    reset: "\x1b[0m",
    bright: "\x1b[1m",
    green: "\x1b[32m",
    cyan: "\x1b[36m",
    yellow: "\x1b[33m",
    red: "\x1b[1;31m",
    magenta: "\x1b[35m"
};

async function runMigration() {
    return new Promise((resolve, reject) => {
        console.log(`${colors.bright}${colors.magenta}===============================================`);
        console.log(`${colors.bright}${colors.cyan}   ISP BILLING - SELF-HEALING DATABASE V2.2   `);
        console.log(`${colors.bright}${colors.magenta}===============================================${colors.reset}\n`);

        const dataDir = path.dirname(DB_FILE);
        if (!fs.existsSync(dataDir)) {
            fs.mkdirSync(dataDir, { recursive: true });
        }

        const isNewDatabase = !fs.existsSync(DB_FILE);

        const db = new sqlite3.Database(DB_FILE, (err) => {
            if (err) {
                console.error(`${colors.red}❌ Gagal membuka database: ${err.message}${colors.reset}`);
                return reject(err);
            }

            db.serialize(async () => {
                try {
                    // 1. Core Schema
                    console.log(`${colors.yellow}⏳ Membangun struktur tabel (schema.sql)...${colors.reset}`);
                    const schemaSql = fs.readFileSync(SCHEMA_FILE, 'utf8');
                    await execSql(db, schemaSql);
                    console.log(`${colors.green}✅ Struktur tabel berhasil diinisialisasi/diperbarui.${colors.reset}`);

                    // 2. Seeding (Only for Fresh Install)
                    if (isNewDatabase && fs.existsSync(SEED_FILE)) {
                        console.log(`${colors.yellow}⏳ Inisialisasi data bawaan (seed.sql)...${colors.reset}`);
                        const seedSql = fs.readFileSync(SEED_FILE, 'utf8');
                        await execSql(db, seedSql);
                        console.log(`${colors.green}✅ Data seeder (default admin/admin) berhasil dipasang.${colors.reset}`);
                        
                        // Mark all existing migrations as DONE to avoid duplication errors
                        await syncMigrationTable(db);
                    } else {
                        // 3. Incremental Migrations (For existing DBs)
                        await runPendingMigrations(db);
                    }

                    // 4. Self-Healing Schema Fixes (e.g. missing columns)
                    await fixSchemaAnomalies(db);

                    console.log(`\n${colors.bright}${colors.green}🚀 DATABASE READY!${colors.reset}\n`);
                    db.close();
                    resolve();
                } catch (err) {
                    console.error(`${colors.red}❌ Terjadi kesalahan fatal: ${err.message}${colors.reset}`);
                    db.close();
                    reject(err);
                }
            });
        });
    });
}

/**
 * Executes multi-statement SQL strings
 */
function execSql(db, sql) {
    return new Promise((resolve, reject) => {
        db.exec(sql, (err) => {
            if (err) reject(err);
            else resolve();
        });
    });
}

/**
 * Mark all current .sql files in migrations/ as already executed
 */
async function syncMigrationTable(db) {
    if (!fs.existsSync(MIGRATIONS_DIR)) return;
    
    console.log(`${colors.yellow}⏳ Mensinkronkan tabel migrasi...${colors.reset}`);
    const files = fs.readdirSync(MIGRATIONS_DIR).filter(f => f.endsWith('.sql')).sort();
    
    for (const file of files) {
        await new Promise(resolve => {
            db.run("INSERT OR IGNORE INTO migrations (name) VALUES (?)", [file], () => resolve());
        });
    }
    console.log(`${colors.green}✅ Tabel migrasi berhasil disinkronkan.${colors.reset}`);
}

/**
 * Runs pending .sql migrations that aren't in the migrations table
 */
async function runPendingMigrations(db) {
    if (!fs.existsSync(MIGRATIONS_DIR)) return;
    
    const files = fs.readdirSync(MIGRATIONS_DIR).filter(f => f.endsWith('.sql')).sort();
    
    const executed = await new Promise((resolve) => {
        db.all("SELECT name FROM migrations", (err, rows) => {
            if (err) resolve([]);
            else resolve(rows.map(r => r.name));
        });
    });
    
    const pending = files.filter(f => !executed.includes(f));
    
    if (pending.length > 0) {
        console.log(`${colors.yellow}⏳ Menjalankan ${pending.length} migrasi tertunda...${colors.reset}`);
        for (const file of pending) {
            console.log(`   - ${file}`);
            const sql = fs.readFileSync(path.join(MIGRATIONS_DIR, file), 'utf8');
            try {
                await execSql(db, sql);
                await new Promise(resolve => {
                    db.run("INSERT OR IGNORE INTO migrations (name) VALUES (?)", [file], () => resolve());
                });
            } catch (err) {
                // Ignore duplicate column errors during incremental migration
                if (!err.message.includes('duplicate column') && !err.message.includes('already exists')) {
                    console.error(`${colors.red}     ❌ Gagal di ${file}: ${err.message}${colors.reset}`);
                }
            }
        }
        console.log(`${colors.green}✅ Semua migrasi tertunda diproses.${colors.reset}`);
    }
}

async function ensureColumn(db, table, column, definition) {
    return new Promise((resolve) => {
        db.all(`PRAGMA table_info("${table}")`, (err, rows) => {
            if (err || !Array.isArray(rows) || rows.length === 0) return resolve(false);
            if (rows.some((r) => r.name === column)) return resolve(false);
            db.run(`ALTER TABLE "${table}" ADD COLUMN "${column}" ${definition}`, (alterErr) => {
                if (!alterErr) {
                    console.log(`${colors.green}✅ Kolom "${column}" ditambahkan ke tabel "${table}".${colors.reset}`);
                }
                resolve(!alterErr);
            });
        });
    });
}

async function dropUniqueOnCoverageAreaCode(db) {
    const row = await new Promise((resolve) => {
        db.get("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'coverage_areas'", (err, r) => resolve(err ? null : r));
    });
    if (!row || !row.sql || !/\bcode\s+TEXT\s+UNIQUE\b/i.test(row.sql)) return false;

    const cols = await new Promise((resolve) => {
        db.all('PRAGMA table_info("coverage_areas")', (err, rows) => resolve(err || !Array.isArray(rows) ? [] : rows.map((r) => r.name)));
    });
    if (cols.length === 0) return false;

    const newCreateSql = row.sql
        .replace(/CREATE\s+TABLE\s+["'`]?coverage_areas["'`]?/i, 'CREATE TABLE coverage_areas_migrated')
        .replace(/\bcode\s+TEXT\s+UNIQUE\b/i, 'code TEXT');
    const colList = cols.map((c) => `"${c}"`).join(', ');

    try {
        await execSql(db, `
            PRAGMA foreign_keys = OFF;
            BEGIN TRANSACTION;
            DROP TABLE IF EXISTS coverage_areas_migrated;
            ${newCreateSql};
            INSERT INTO coverage_areas_migrated (${colList}) SELECT ${colList} FROM coverage_areas;
            DROP TABLE coverage_areas;
            ALTER TABLE coverage_areas_migrated RENAME TO coverage_areas;
            COMMIT;
            PRAGMA foreign_keys = ON;
        `);
        console.log(`${colors.green}✅ Constraint UNIQUE pada coverage_areas.code berhasil dihapus (kode area boleh sama).${colors.reset}`);
        return true;
    } catch (err) {
        await execSql(db, 'ROLLBACK; PRAGMA foreign_keys = ON;').catch(() => {});
        console.error(`${colors.red}❌ Gagal menghapus UNIQUE pada coverage_areas.code: ${err.message}${colors.reset}`);
        return false;
    }
}

/**
 * Checks for missing columns/anomalies in the schema and fixes them
 */
async function fixSchemaAnomalies(db) {
    await ensureColumn(db, 'inventory_items', 'price', 'DECIMAL(15,2) DEFAULT 0');
    await dropUniqueOnCoverageAreaCode(db);

    // Additive Invoices columns (self-healing for older production SQLite databases)
    const invoiceColumns = [
        ['payment_proof', 'TEXT'],
        ['proof_of_payment', 'TEXT'],
        ['unique_code', 'INTEGER DEFAULT 0'],
        ['confirmed_by', 'INTEGER'],
        ['gateway_url', 'TEXT'],
        ['payment_gateway', 'TEXT'],
        ['payment_token', 'TEXT'],
        ['payment_url', 'TEXT'],
        ['payment_status', "TEXT DEFAULT 'pending'"],
        ['items', 'TEXT'],
        ['invoice_type', "TEXT DEFAULT 'auto'"],
        ['non_customer_name', 'TEXT'],
        ['package_name', 'TEXT'],
        ['created_by', 'INTEGER'],
        ['description', 'TEXT'],
        ['base_amount', 'DECIMAL(10,2)'],
        ['tax_rate', 'DECIMAL(5,2)'],
        ['amount_paid', 'DECIMAL(10,2) DEFAULT 0'],
        ['discount', 'INTEGER DEFAULT 0'],
        ['discount_note', 'TEXT'],
        ['collector_id', 'INTEGER'],
        ['cashier_id', 'INTEGER'],
        ['arrears_amount', 'DECIMAL(10,2) DEFAULT 0'],
        ['last_broadcast_at', 'DATETIME'],
        ['updated_at', 'DATETIME']
    ];
    for (const [col, def] of invoiceColumns) {
        await ensureColumn(db, 'invoices', col, def);
    }

    // Additive Payments columns (self-healing for older production SQLite databases)
    const paymentColumns = [
        ['proof_image', 'TEXT'],
        ['cashier_id', 'INTEGER'],
        ['updated_at', 'DATETIME'],
        ['collector_id', 'INTEGER'],
        ['commission_amount', 'DECIMAL(15,2) DEFAULT 0'],
        ['payment_type', "TEXT DEFAULT 'direct'"],
        ['remittance_status', "TEXT DEFAULT 'pending'"],
        ['remittance_date', 'DATETIME'],
        ['remittance_notes', 'TEXT']
    ];
    for (const [col, def] of paymentColumns) {
        await ensureColumn(db, 'payments', col, def);
    }

    // Additive International Phone country code columns (non-destructive, backward-compatible)
    const phoneTables = [
        'customers',
        'admins',
        'users',
        'technicians',
        'collectors',
        'cashiers',
        'agents',
        'installation_jobs',
        'voucher_purchases',
        'agent_voucher_sales'
    ];
    for (const tbl of phoneTables) {
        await ensureColumn(db, tbl, 'phone_country_code', "TEXT DEFAULT 'ID'");
    }

    // Additive WhatsApp Persistent Outbound Queue & Session Event Tables (non-destructive)
    await execSql(db, `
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
    `);
}

// Run if called directly
if (require.main === module) {
    runMigration().catch(() => process.exit(1));
}

module.exports = runMigration;
