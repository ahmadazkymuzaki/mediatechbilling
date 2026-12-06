const dbService = require('../services/dbService');
const logger = require('../config/logger');

async function syncMissingCommissions() {
    console.log('--- Starting Collector Commission Expenses Sync ---');
    try {
        // Fetch all completed collector payments with commission > 0
        const payments = await dbService.dbAll(`
            SELECT 
                cp.id as payment_id,
                cp.collector_id,
                cp.customer_id,
                cp.invoice_id,
                cp.payment_amount,
                cp.commission_amount,
                cp.payment_method,
                cp.notes,
                cp.collected_at,
                cp.created_at,
                c.name as collector_name
            FROM collector_payments cp
            JOIN collectors c ON cp.collector_id = c.id
            WHERE cp.commission_amount > 0 AND cp.status = 'completed'
            ORDER BY cp.created_at ASC
        `);

        console.log(`Total completed collector payments with commission: ${payments.length}`);

        let insertedCount = 0;
        let skippedCount = 0;

        for (const cp of payments) {
            const collectorName = cp.collector_name || 'Kolektor';
            const invoiceId = cp.invoice_id;
            
            // Check if an expense entry already exists for this invoice & collector
            const existingExpense = await dbService.dbGet(`
                SELECT id FROM expenses 
                WHERE notes LIKE ? AND description LIKE ?
            `, [`%${invoiceId}%`, `%${collectorName}%`]);

            if (existingExpense) {
                skippedCount++;
                continue;
            }

            // Extract date (YYYY-MM-DD)
            const dateSource = cp.collected_at || cp.created_at || new Date().toISOString();
            const expenseDate = dateSource.split(' ')[0].split('T')[0];

            // Insert missing expense row
            await dbService.dbRun(`
                INSERT INTO expenses (
                    description, amount, category, expense_date, 
                    payment_method, notes, purchase_source, created_at, updated_at
                ) VALUES (?, ?, 'Operasional', ?, ?, ?, 'Collector Verification', ?, ?)
            `, [
                `Komisi Kolektor - ${collectorName}`,
                cp.commission_amount,
                expenseDate,
                cp.payment_method || 'Transfer Bank',
                `Komisi dari invoice ${invoiceId} via ${collectorName}`,
                cp.created_at || (new Date().toISOString()),
                cp.created_at || (new Date().toISOString())
            ]);

            insertedCount++;
        }

        console.log(`--- Sync Completed ---`);
        console.log(`Inserted: ${insertedCount} missing commission expenses`);
        console.log(`Skipped (already exists): ${skippedCount}`);
    } catch (err) {
        console.error('Error syncing commissions:', err);
    }
}

syncMissingCommissions().then(() => process.exit(0));
