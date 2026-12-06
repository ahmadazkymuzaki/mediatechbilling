const sqlite3 = require('sqlite3').verbose();
const path = require('path');

const dbPath = path.join(__dirname, '../data/billing.db');
const db = new sqlite3.Database(dbPath);

db.serialize(() => {
    // 1. Create hris_settings table
    db.run(`
        CREATE TABLE IF NOT EXISTS hris_settings (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            setting_key VARCHAR UNIQUE,
            setting_value VARCHAR,
            description TEXT
        )
    `, (err) => {
        if (err) {
            console.error("Error creating hris_settings table:", err);
        } else {
            console.log("hris_settings table created successfully.");
            
            // 2. Seed default values
            const defaultSettings = [
                ['late_penalty', '10000', 'Denda per keterlambatan (Rp)'],
                ['base_allowance', '0', 'Tunjangan dasar default (Rp)']
            ];

            const stmt = db.prepare("INSERT OR IGNORE INTO hris_settings (setting_key, setting_value, description) VALUES (?, ?, ?)");
            defaultSettings.forEach(s => {
                stmt.run(s);
            });
            stmt.finalize(() => {
                console.log("Default HRIS settings seeded.");
            });
        }
    });

    // 3. Ensure payrolls table has index/constraints if needed, though usually standard is fine
});

// Close database
setTimeout(() => {
    db.close();
    process.exit(0);
}, 2000);
