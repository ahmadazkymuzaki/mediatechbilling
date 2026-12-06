const dbService = require('../services/dbService');

async function fixDatabase() {
    console.log('🚀 Starting Finance Database Repair...');
    try {
        // 1. Audit Logs (General Finance Tracking)
        await dbService.dbRun(`
            CREATE TABLE IF NOT EXISTS audit_logs (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                action TEXT NOT NULL,
                module TEXT,
                target_id INTEGER,
                details TEXT,
                admin_id INTEGER,
                timestamp DATETIME DEFAULT CURRENT_TIMESTAMP
            )
        `);
        console.log('✅ Checked audit_logs table');

        // 2. Transactions (Cash Book)
        await dbService.dbRun(`
            CREATE TABLE IF NOT EXISTS transactions (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                invoice_id INTEGER,
                type TEXT NOT NULL, -- Income, Expense
                category TEXT NOT NULL,
                amount DECIMAL(15,2) NOT NULL,
                payment_method TEXT NOT NULL,
                collector_id INTEGER,
                admin_id INTEGER,
                expense_id INTEGER,
                income_id INTEGER,
                customer_id INTEGER,
                status TEXT DEFAULT 'Verified',
                notes TEXT,
                timestamp DATETIME DEFAULT CURRENT_TIMESTAMP,
                FOREIGN KEY (invoice_id) REFERENCES invoices (id) ON DELETE SET NULL
            )
        `);
        console.log('✅ Checked transactions table');

        // 3. Finance Accounts (Cashflow)
        await dbService.dbRun(`
            CREATE TABLE IF NOT EXISTS finance_accounts (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                name TEXT NOT NULL,
                type TEXT NOT NULL DEFAULT 'bank', -- bank, cash, ewallet
                account_number TEXT,
                current_balance DECIMAL(15,2) DEFAULT 0,
                category TEXT DEFAULT 'asset', -- asset, liability
                is_active INTEGER DEFAULT 1,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
            )
        `);
        console.log('✅ Checked finance_accounts table');

        // 4. Finance Account Snapshots (Cashflow History)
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
        console.log('✅ Checked finance_account_snapshots table');

        // 5. Gold Inventory (Brankas MediaTech)
        await dbService.dbRun(`
            CREATE TABLE IF NOT EXISTS gold_inventory (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                gold_type TEXT NOT NULL, 
                gold_brand TEXT,
                weight_grams DECIMAL(10,3) NOT NULL,
                purchase_price_per_gram DECIMAL(15,2) NOT NULL,
                purchase_date TEXT NOT NULL,
                photo_path TEXT,
                cert_path TEXT,
                is_sold INTEGER DEFAULT 0,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
            )
        `);
        console.log('✅ Checked gold_inventory table');

        // 6. Gold Prices (Global Settings)
        await dbService.dbRun(`
            CREATE TABLE IF NOT EXISTS gold_prices (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                current_spot_price DECIMAL(15,2) DEFAULT 0,
                current_buyback_price DECIMAL(15,2) DEFAULT 0,
                last_updated DATETIME DEFAULT CURRENT_TIMESTAMP
            )
        `);
        console.log('✅ Checked gold_prices table');

        // 7. Gold Prices Multi (Per Brand Settings)
        await dbService.dbRun(`
            CREATE TABLE IF NOT EXISTS gold_prices_multi (
                brand TEXT PRIMARY KEY,
                current_sell_price DECIMAL(15,2) DEFAULT 0,
                current_buyback_price DECIMAL(15,2) DEFAULT 0,
                last_updated DATETIME DEFAULT CURRENT_TIMESTAMP
            )
        `);
        console.log('✅ Checked gold_prices_multi table');

        // --- SEED INITIAL DATA ---
        
        // Initial Gold Prices if empty
        const goldCount = await dbService.dbGet('SELECT count(*) as cnt FROM gold_prices');
        if (goldCount.cnt === 0) {
            await dbService.dbRun(`INSERT INTO gold_prices (current_spot_price, current_buyback_price) VALUES (1500000, 1400000)`);
            console.log('✅ Initialized default gold prices');
        }

        // Initial Account if empty
        const accountCount = await dbService.dbGet('SELECT COUNT(*) as count FROM finance_accounts');
        if (accountCount.count === 0) {
            await dbService.dbRun("INSERT INTO finance_accounts (name, type, account_number) VALUES ('Kas Utama', 'cash', 'CAS-001')");
            console.log('✅ Added default cash account');
        }

        console.log('\n🎉 ALL TABLES ARE READY! The Finance and Gold pages should now work.');
        process.exit(0);
    } catch (error) {
        console.error('❌ Migration failed:', error);
        process.exit(1);
    }
}

fixDatabase();
