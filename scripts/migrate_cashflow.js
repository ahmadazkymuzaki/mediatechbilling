const dbService = require('../services/dbService');

async function migrate() {
    console.log('🚀 Starting Finance Cashflow Migration...');
    try {
        await dbService.dbRun(`
            CREATE TABLE IF NOT EXISTS finance_accounts (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                name TEXT NOT NULL,
                type TEXT NOT NULL DEFAULT 'bank', -- bank, cash, ewallet
                account_number TEXT,
                current_balance DECIMAL(15,2) DEFAULT 0,
                is_active INTEGER DEFAULT 1,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
            )
        `);
        console.log('✅ Created finance_accounts table');

        await dbService.dbRun(`
            CREATE TABLE IF NOT EXISTS finance_account_snapshots (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                account_id INTEGER NOT NULL,
                balance DECIMAL(15,2) NOT NULL,
                notes TEXT,
                admin_id INTEGER,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                FOREIGN KEY (account_id) REFERENCES finance_accounts(id) ON DELETE CASCADE
            )
        `);
        console.log('✅ Created finance_account_snapshots table');

        // Optional: Pre-fill some defaults if empty
        const count = await dbService.dbGet('SELECT COUNT(*) as count FROM finance_accounts');
        if (count.count === 0) {
            await dbService.dbRun("INSERT INTO finance_accounts (name, type, account_number) VALUES ('Kas Utama', 'cash', 'CAS-001')");
            console.log('✅ Added default cash account');
        }

        console.log('🎉 Migration completed successfully!');
        process.exit(0);
    } catch (error) {
        console.error('❌ Migration failed:', error);
        process.exit(1);
    }
}

migrate();
