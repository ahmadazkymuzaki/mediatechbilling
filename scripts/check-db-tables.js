const sqlite3 = require('sqlite3').verbose();
const path = require('path');

const dbPath = path.join(process.cwd(), 'data', 'billing.db');
const db = new sqlite3.Database(dbPath);

const tables = ['vouchers', 'voucher_purchases', 'settings', 'message_templates'];

async function checkTables() {
    for (const table of tables) {
        try {
            await new Promise((resolve, reject) => {
                db.all(`PRAGMA table_info(${table})`, [], (err, rows) => {
                    if (err) {
                        console.log(`Table ${table} does not exist or error: ${err.message}`);
                        resolve();
                    } else if (rows && rows.length > 0) {
                        console.log(`Table ${table} exists with columns: ${rows.map(r => r.name).join(', ')}`);
                        resolve();
                    } else {
                        console.log(`Table ${table} does not exist.`);
                        resolve();
                    }
                });
            });
        } catch (e) {
            console.log(`Error checking table ${table}: ${e.message}`);
        }
    }
    db.close();
}

checkTables();
