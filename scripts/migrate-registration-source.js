const sqlite3 = require('sqlite3').verbose();
const path = require('path');
const fs = require('fs');

// Check both potential database locations
const dbPaths = [
    path.join(__dirname, '../database.sqlite'),
    path.join(__dirname, '../data/billing.db')
];

async function migrate() {
    for (const dbPath of dbPaths) {
        if (!fs.existsSync(dbPath)) {
            console.log(`Database not found at ${dbPath}, skipping...`);
            continue;
        }

        console.log(`Migrating database at ${dbPath}...`);
        const db = new sqlite3.Database(dbPath);

        try {
            await new Promise((resolve, reject) => {
                db.run("ALTER TABLE customers ADD COLUMN registration_source TEXT DEFAULT 'manual'", (err) => {
                    if (err) {
                        if (err.message.includes('duplicate column name')) {
                            console.log('Column registration_source already exists.');
                            resolve();
                        } else {
                            reject(err);
                        }
                    } else {
                        console.log('Column registration_source added successfully.');
                        resolve();
                    }
                });
            });
        } catch (error) {
            console.error(`Error migrating ${dbPath}:`, error.message);
        } finally {
            db.close();
        }
    }
}

migrate();
