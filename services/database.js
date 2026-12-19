const sqlite3 = require('sqlite3').verbose();
const path = require('path');
const fs = require('fs');

const dbPath = process.env.DB_PATH
    ? path.resolve(process.env.DB_PATH)
    : path.join(__dirname, '../data/billing.db');
const dataDir = path.dirname(dbPath);
const logsDbPath = process.env.LOGS_DB_PATH
    ? path.resolve(process.env.LOGS_DB_PATH)
    : path.join(dataDir, 'logs.db');

// Ensure the data directory exists
if (!fs.existsSync(dataDir)) {
    fs.mkdirSync(dataDir, { recursive: true });
}
const logsDataDir = path.dirname(logsDbPath);
if (!fs.existsSync(logsDataDir)) {
    fs.mkdirSync(logsDataDir, { recursive: true });
}

// Create singleton database connection
const db = new sqlite3.Database(dbPath, (err) => {
    if (err) {
        console.error('Error opening billing database:', err.message);
    } else {
        console.log('Billing database connected (via centralized database.js)');
    }
});

// Penanganan error global untuk mencegah crash aplikasi jika ada error yang tidak tertangkap di callback
db.on('error', (err) => {
    console.error('[DATABASE-GLOBAL-ERROR]', err);
});

// Serialized initialization: PRAGMAs + ATTACH logs.db run strictly before any app queries
const escapedLogsPath = logsDbPath.replace(/'/g, "''");
try { db.configure('busyTimeout', 5000); } catch (_) {}

db.serialize(() => {
    db.run('PRAGMA journal_mode = WAL', (walErr) => {
        if (walErr) console.error('Error enabling WAL mode:', walErr.message);
        else console.log('✅ SQLite WAL mode enabled');
    });
    db.run('PRAGMA busy_timeout = 5000', (busyErr) => {
        if (busyErr) console.error('Error setting SQLite busy_timeout:', busyErr.message);
        else console.log('✅ SQLite busy_timeout set to 5000ms');
    });
    db.run('PRAGMA foreign_keys = ON', (fkErr) => {
        if (fkErr) console.error('Error enabling foreign keys:', fkErr.message);
        else console.log('✅ Foreign keys enabled for cascade delete');
    });
    db.run(`ATTACH DATABASE '${escapedLogsPath}' AS logs_db`, (attachErr) => {
        if (attachErr) {
            console.error('Error attaching logs.db:', attachErr.message);
        } else {
            console.log(`✅ Separate log database attached (logs_db -> ${path.basename(logsDbPath)})`);
        }
    });
    db.run('PRAGMA logs_db.journal_mode = WAL', (err) => {
        if (err) console.error('Error enabling WAL on logs_db:', err.message);
    });
    db.run('PRAGMA logs_db.busy_timeout = 5000');
});

db.dbPath = dbPath;
db.logsDbPath = logsDbPath;

module.exports = db;
