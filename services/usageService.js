const billingManager = require('../config/billing');
const mikrotik = require('../config/mikrotik');
const logger = require('../config/logger');
const { dbGet, dbAll, dbRun, dbTransaction } = require('./dbService');

class UsageService {
    constructor() {
        this.interval = 30 * 60 * 1000; // 30 minutes
        this.intervalId = null;
    }

    start() {
        if (this.intervalId) return;
        logger.info('📊 Usage Service started (30 minute interval)');
        this.intervalId = setInterval(() => this.collectAllUsage(), this.interval);
        // Initial delay to let routers stabilize
        setTimeout(() => this.collectAllUsage(), 5000);
    }

    stop() {
        if (this.intervalId) {
            clearInterval(this.intervalId);
            this.intervalId = null;
        }
    }

    async collectAllUsage() {
        try {
            const routers = await dbAll('SELECT * FROM routers WHERE is_active = 1');
            for (const router of routers) {
                await this.collectRouterUsage(router);
            }
        } catch (error) {
            logger.error('Usage collection error:', error.message);
        }
    }

    async collectRouterUsage(router) {
        try {
            const usageData = await mikrotik.getAllActiveUsage(router);
            if (!usageData || usageData.length === 0) return;

            const now = new Date();
            const year = now.getFullYear();
            const month = now.getMonth() + 1;

            for (const entry of usageData) {
                await this.updateCustomerUsage(entry, year, month);
            }
        } catch (error) {
            logger.error(`Error collecting usage for router ${router.name}:`, error.message);
        }
    }

    async updateCustomerUsage(entry, year, month) {
        try {
            const { username, bytes_in, bytes_out } = entry;
            const bIn = Number(bytes_in) || 0;
            const bOut = Number(bytes_out) || 0;
            const nowIso = new Date().toISOString();
            
            // 1. Find customer (case-insensitive & trimmed)
            const customer = await dbGet('SELECT id FROM customers WHERE LOWER(TRIM(pppoe_username)) = LOWER(TRIM(?))', [username]);
            if (!customer) return;

            await dbTransaction(async (db) => {
                // 2. Get existing usage for this month
                let usage = await db.get(
                    'SELECT * FROM customer_usage WHERE customer_id = ? AND year = ? AND month = ?',
                    [customer.id, year, month]
                );

                if (!usage) {
                    // Seed langsung dengan pemakaian sesi aktif saat ini (bukan 0 MB!)
                    const initDownMb = bOut / (1024 * 1024);
                    const initUpMb = bIn / (1024 * 1024);
                    await db.run(
                        'INSERT INTO customer_usage (customer_id, year, month, download_mb, upload_mb, last_session_bytes_down, last_session_bytes_up, last_updated) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
                        [customer.id, year, month, initDownMb, initUpMb, bOut, bIn, nowIso]
                    );
                } else {
                    // Calculate delta
                    let deltaDown = 0;
                    let deltaUp = 0;

                    if (Number(usage.download_mb || 0) === 0 && Number(usage.upload_mb || 0) === 0 && (bOut > 0 || bIn > 0)) {
                        // Pemulihan data lama yang sempat tersimpan 0 MB akibat bug insert pertama
                        deltaDown = bOut;
                        deltaUp = bIn;
                    } else {
                        if (bOut >= (usage.last_session_bytes_down || 0)) {
                            deltaDown = bOut - (usage.last_session_bytes_down || 0);
                        } else {
                            // Resumed or new session
                            deltaDown = bOut;
                        }

                        if (bIn >= (usage.last_session_bytes_up || 0)) {
                            deltaUp = bIn - (usage.last_session_bytes_up || 0);
                        } else {
                            deltaUp = bIn;
                        }
                    }

                    const downMb = deltaDown / (1024 * 1024);
                    const upMb = deltaUp / (1024 * 1024);

                    await db.run(
                        'UPDATE customer_usage SET download_mb = download_mb + ?, upload_mb = upload_mb + ?, last_session_bytes_down = ?, last_session_bytes_up = ?, last_updated = ? WHERE id = ?',
                        [downMb, upMb, bOut, bIn, nowIso, usage.id]
                    );
                }
            });
        } catch (error) {
            logger.error(`Error updating usage for ${entry.username}:`, error.message);
        }
    }

    async getMonthlyUsage(customerId) {
        const now = new Date();
        const year = now.getFullYear();
        const month = now.getMonth() + 1;
        
        return await dbGet(
            'SELECT download_mb, upload_mb FROM customer_usage WHERE customer_id = ? AND year = ? AND month = ?',
            [customerId, year, month]
        );
    }
}

module.exports = new UsageService();
