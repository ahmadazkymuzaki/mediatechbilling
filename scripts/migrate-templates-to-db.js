/**
 * Migration Script: Move WhatsApp templates from JSON to SQLite
 * Run: node scripts/migrate-templates-to-db.js
 */

const fs = require('fs');
const path = require('path');
const sqlite3 = require('sqlite3').verbose();

const JSON_FILE = path.join(__dirname, '../data/whatsapp-templates.json');
const DB_FILE = path.join(__dirname, '../data/billing.db');

async function migrate() {
    console.log('🚀 Starting WhatsApp templates migration...');

    if (!fs.existsSync(JSON_FILE)) {
        console.error('❌ Error: whatsapp-templates.json not found.');
        return;
    }

    if (!fs.existsSync(DB_FILE)) {
        console.error('❌ Error: billing.db not found.');
        return;
    }

    const templates = JSON.parse(fs.readFileSync(JSON_FILE, 'utf8'));
    const db = new sqlite3.Database(DB_FILE);

    return new Promise((resolve, reject) => {
        db.serialize(() => {
            // Ensure table exists (redundant if migration SQL already run)
            db.run(`CREATE TABLE IF NOT EXISTS whatsapp_templates (
                id TEXT PRIMARY KEY,
                title TEXT,
                template TEXT NOT NULL,
                enabled INTEGER DEFAULT 1,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
            )`);

            const stmt = db.prepare('INSERT OR REPLACE INTO whatsapp_templates (id, title, template, enabled) VALUES (?, ?, ?, ?)');

            Object.keys(templates).forEach(id => {
                const data = templates[id];
                stmt.run(
                    id,
                    data.title || id.replace(/_/g, ' ').replace(/\b\w/g, l => l.toUpperCase()),
                    data.template,
                    data.enabled === false ? 0 : 1
                );
                console.log(`✅ Migrated template: ${id}`);
            });

            stmt.finalize((err) => {
                if (err) {
                    console.error('❌ Error migrating templates:', err.message);
                    db.close();
                    reject(err);
                } else {
                    console.log('🎉 Migration completed successfully!');
                    db.close();
                    resolve();
                }
            });
        });
    });
}

migrate().catch(console.error);
