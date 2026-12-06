const db = require('../services/database');

async function migratePackages() {
    console.log('Migrating packages table to add router_id...');
    return new Promise((resolve, reject) => {
        db.run('ALTER TABLE packages ADD COLUMN router_id INTEGER REFERENCES routers(id)', (err) => {
            if (err) {
                if (err.message.includes('duplicate column name')) {
                    console.log('Column router_id already exists in packages table.');
                    resolve();
                } else {
                    console.error('Error adding router_id to packages:', err.message);
                    reject(err);
                }
            } else {
                console.log('Successfully added router_id to packages table.');
                resolve();
            }
        });
    });
}

migratePackages()
    .then(() => {
        console.log('Migration completed.');
        process.exit(0);
    })
    .catch(err => {
        console.error('Migration failed:', err);
        process.exit(1);
    });
