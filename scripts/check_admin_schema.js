const sqlite3 = require('sqlite3').verbose();
const path = require('path');
const dbPath = path.join(__dirname, '../data/billing.db');
const db = new sqlite3.Database(dbPath);

db.serialize(() => {
    db.all("PRAGMA table_info(admins)", (err, rows) => {
        if (err) {
            console.error('Error fetching table info:', err.message);
        } else {
            console.log('--- Table: admins ---');
            rows.forEach(row => {
                console.log(`${row.name} (${row.type}) ${row.notnull ? 'NOT NULL' : ''} ${row.pk ? 'PRIMARY KEY' : ''}`);
            });
        }
    });

    db.all("SELECT * FROM admins", (err, rows) => {
        if (err) {
            console.error('Error fetching admins:', err.message);
        } else {
            console.log('\n--- Existing Admins ---');
            console.log('Count:', rows.length);
            rows.forEach(row => {
                console.log(`- ID: ${row.id}, Username: ${row.username}`);
            });
        }
    });
});

db.close();
