const sqlite3 = require('sqlite3').verbose();
const path = require('path');
const fs = require('fs');

const dbPath = process.env.DB_PATH
    ? path.resolve(process.env.DB_PATH)
    : path.join(__dirname, '../data/billing.db');
const dataDir = path.dirname(dbPath);

// Ensure the data directory exists
if (!fs.existsSync(dataDir)) {
    fs.mkdirSync(dataDir, { recursive: true });
}

// Create singleton database connection
const db = new sqlite3.Database(dbPath, (err) => {
    if (err) {
        console.error('Error opening billing database:', err.message);
    } else {
        console.log('Billing database connected (via centralized database.js)');
        
        // Ensure write-ahead log mode is enabled for better concurrency
        db.run("PRAGMA journal_mode = WAL", (walErr) => {
            if (walErr) console.error('Error enabling WAL mode:', walErr.message);
            else console.log('✅ SQLite WAL mode enabled');
        });

        // Prevent immediate SQLITE_BUSY under concurrent background writes
        try { db.configure('busyTimeout', 5000); } catch (_) {}
        db.run("PRAGMA busy_timeout = 5000", (busyErr) => {
            if (busyErr) console.error('Error setting SQLite busy_timeout:', busyErr.message);
            else console.log('✅ SQLite busy_timeout set to 5000ms');
        });
    }
});

// Penanganan error global untuk mencegah crash aplikasi jika ada error yang tidak tertangkap di callback
db.on('error', (err) => {
    console.error('[DATABASE-GLOBAL-ERROR]', err);
});

// Enable foreign keys
db.run("PRAGMA foreign_keys = ON", (err) => {
    if (err) {
        console.error('Error enabling foreign keys:', err.message);
    } else {
        console.log('✅ Foreign keys enabled for cascade delete');
    }
});

module.exports = db;
