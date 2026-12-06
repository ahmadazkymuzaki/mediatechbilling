const dbService = require('../services/dbService');

async function migrate() {
    console.log('🚀 Starting Finance Liabilities Migration...');
    try {
        // Add category column to finance_accounts
        // SQLite doesn't support ADD COLUMN IF NOT EXISTS in old versions, but we can check if it exists or just try it.
        // A better way is to check the table info.
        const columns = await dbService.dbAll("PRAGMA table_info(finance_accounts)");
        const hasCategory = columns.some(c => c.name === 'category');
        
        if (!hasCategory) {
            await dbService.dbRun("ALTER TABLE finance_accounts ADD COLUMN category TEXT DEFAULT 'asset'");
            console.log('✅ Added category column to finance_accounts');
        } else {
            console.log('ℹ️ category column already exists in finance_accounts');
        }

        console.log('🎉 Migration completed successfully!');
        process.exit(0);
    } catch (error) {
        console.error('❌ Migration failed:', error);
        process.exit(1);
    }
}

migrate();
