const sqlite3 = require('sqlite3').verbose();
const path = require('path');

const dbPath = path.join(__dirname, '../data/billing.db');
const db = new sqlite3.Database(dbPath);

db.serialize(() => {
    // Creating HRIS tables in billing.db
    db.run(`
        CREATE TABLE IF NOT EXISTS attendances (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            user_id INTEGER,
            date DATE,
            clock_in DATETIME,
            clock_out DATETIME,
            photo_in VARCHAR,
            lat_in VARCHAR,
            lng_in VARCHAR,
            status VARCHAR
        )
    `);

    db.run(`
        CREATE TABLE IF NOT EXISTS schedules (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            user_id INTEGER,
            date DATE,
            shift VARCHAR,
            assigned_area VARCHAR
        )
    `);

    db.run(`
        CREATE TABLE IF NOT EXISTS payrolls (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            user_id INTEGER,
            month INTEGER,
            year INTEGER,
            basic_salary DECIMAL,
            allowance DECIMAL,
            deduction DECIMAL,
            net_salary DECIMAL,
            status VARCHAR
        )
    `);
    
    // Check if base_salary exists in technicians table, if not add it
    db.all("PRAGMA table_info(technicians)", [], (err, columns) => {
        if (!err && columns) {
            const hasBaseSalary = columns.some(c => c.name === 'base_salary');
            if (!hasBaseSalary) {
                db.run("ALTER TABLE technicians ADD COLUMN base_salary DECIMAL DEFAULT 0", () => {
                    console.log('Added base_salary to technicians table');
                });
            }
        }
    });

    console.log('Tables created in billing.db successfully!');
});

// Close database after some time just to be safe
setTimeout(() => {
    db.close();
}, 2000);
