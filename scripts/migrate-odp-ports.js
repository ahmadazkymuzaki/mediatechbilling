/**
 * Migration Script: Add port_number to customers table if not exists
 * Run this to ensure database synchronization for ODP port selection
 */
const sqlite3 = require('sqlite3').verbose();
const path = require('path');
const dbPath = path.join(__dirname, '../data/billing.db');

const db = new sqlite3.Database(dbPath, (err) => {
    if (err) {
        console.error('Error connecting to database:', err.message);
        process.exit(1);
    }
    console.log('Connected to the billing database.');
});

db.serialize(() => {
    // 1. Check if port_number exists in customers table
    db.all("PRAGMA table_info(customers)", [], (err, rows) => {
        if (err) {
            console.error('Error checking table info:', err.message);
            db.close();
            return;
        }

        const hasPortNumber = rows.some(row => row.name === 'port_number');
        
        if (!hasPortNumber) {
            console.log('Adding port_number column to customers table...');
            db.run("ALTER TABLE customers ADD COLUMN port_number INTEGER", (err) => {
                if (err) {
                    console.error('Error adding column:', err.message);
                } else {
                    console.log('Successfully added port_number column.');
                }
            });
        } else {
            console.log('Column port_number already exists in customers table.');
        }

        // 2. Check if created_by_technician_id exists
        const hasTechId = rows.some(row => row.name === 'created_by_technician_id');
        if (!hasTechId) {
            console.log('Adding created_by_technician_id column...');
            db.run("ALTER TABLE customers ADD COLUMN created_by_technician_id INTEGER", (err) => {
                if (err) console.error(err.message);
                else console.log('Successfully added created_by_technician_id.');
            });
        }

        // 3. Ensure any existing empty string ODP IDs are NULL
        db.run("UPDATE customers SET odp_id = NULL WHERE odp_id = ''", (err) => {
            if (err) console.error('Error cleaning odp_id:', err.message);
            else console.log('Cleaned empty odp_id values.');
        });
    });
});

// Close database after a delay to ensure all async commands finish
setTimeout(() => {
    db.close((err) => {
        if (err) console.error(err.message);
        console.log('Database connection closed.');
    });
}, 2000);
