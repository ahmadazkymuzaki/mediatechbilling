const db = require('../services/database');

async function migrate() {
    console.log('Starting push notification migration...');

    // 1. Add push_subscription to customers
    db.run("ALTER TABLE customers ADD COLUMN push_subscription TEXT", (err) => {
        if (err) {
            if (err.message.includes('duplicate column name')) {
                console.log('Column push_subscription already exists in customers');
            } else {
                console.error('Error adding push_subscription to customers:', err);
            }
        } else {
            console.log('Added push_subscription column to customers table');
        }
    });

    // 2. Add push settings to web_settings
    const settingsColumns = [
        { name: 'push_on_new_invoice', type: 'INTEGER', default: '1' },
        { name: 'push_on_payment_success', type: 'INTEGER', default: '1' },
        { name: 'push_on_ticket_update', type: 'INTEGER', default: '1' }
    ];

    for (const col of settingsColumns) {
        await new Promise((resolve) => {
            db.run(`ALTER TABLE web_settings ADD COLUMN ${col.name} ${col.type} DEFAULT ${col.default}`, (err) => {
                if (err) {
                    if (err.message.includes('duplicate column name')) {
                        console.log(`Column ${col.name} already exists in web_settings`);
                    } else {
                        console.error(`Error adding ${col.name} to web_settings:`, err);
                    }
                } else {
                    console.log(`Added ${col.name} column to web_settings table`);
                }
                resolve();
            });
        });
    }

    console.log('Migration completed.');
}

migrate().catch(err => {
    console.error('Migration failed:', err);
    process.exit(1);
});
