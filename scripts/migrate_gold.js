const dbService = require('../services/dbService');

async function migrate() {
    console.log('🚀 Starting Gold Management Migration...');
    try {
        await dbService.dbRun(`
            CREATE TABLE IF NOT EXISTS gold_prices (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                current_spot_price DECIMAL(15,2) DEFAULT 0,
                current_buyback_price DECIMAL(15,2) DEFAULT 0,
                last_updated DATETIME DEFAULT CURRENT_TIMESTAMP
            )
        `);
        console.log('✅ Created gold_prices table');

        // Check if there's any record in gold_prices, if not insert default 0
        const count = await dbService.dbGet('SELECT count(*) as cnt FROM gold_prices');
        if (count.cnt === 0) {
            // E.g., setting dummy default values: Spot ~1.5m, Buyback ~1.4m
            await dbService.dbRun(`
                INSERT INTO gold_prices (current_spot_price, current_buyback_price)
                VALUES (1500000, 1400000)
            `);
            console.log('✅ Initialized gold_prices default values');
        }

        await dbService.dbRun(`
            CREATE TABLE IF NOT EXISTS gold_inventory (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                gold_type TEXT NOT NULL, 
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
        console.log('✅ Created gold_inventory table');

        console.log('🎉 Gold Migration completed successfully!');
        process.exit(0);
    } catch (error) {
        console.error('❌ Migration failed:', error);
        process.exit(1);
    }
}

migrate();
