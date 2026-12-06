const sqlite3 = require('sqlite3').verbose();
const path = require('path');

const dbPath = path.join(process.cwd(), 'data', 'billing.db');
const db = new sqlite3.Database(dbPath);

const searchQuery = 'demo.mediatechdigital';

db.all("SELECT * FROM settings", [], (err, rows) => {
    if (err) {
        console.error(err);
        process.exit(1);
    }

    console.log('--- DATABASE SEARCH ---');
    rows.forEach(row => {
        if (JSON.stringify(row).includes(searchQuery)) {
            console.log(`MATCH in settings: ${row.key} = ${row.value}`);
        }
    });

    db.all("SELECT * FROM message_templates", [], (err, templates) => {
        if (!err && templates) {
            templates.forEach(t => {
                if (JSON.stringify(t).includes(searchQuery)) {
                    console.log(`MATCH in message_templates: ${t.name}`);
                }
            });
        }
        
        db.all("SELECT * FROM vouchers", [], (err, vouchers) => {
            if (!err && vouchers) {
                console.log(`Checking ${vouchers.length} vouchers...`);
                vouchers.forEach(v => {
                    if (JSON.stringify(v).includes(searchQuery)) {
                        console.log(`MATCH in vouchers: ${v.code}`);
                    }
                });
            }
            db.close();
        });
    });
});
