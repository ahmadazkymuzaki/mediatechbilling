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
            
            // 1. Find customer
            const customer = await dbGet('SELECT id FROM customers WHERE pppoe_username = ?', [username]);
            if (!customer) return;

            await dbTransaction(async (db) => {
                // 2. Get existing usage for this month
                let usage = await db.get(
                    'SELECT * FROM customer_usage WHERE customer_id = ? AND year = ? AND month = ?',
                    [customer.id, year, month]
                );

                if (!usage) {
                    // Create new record
                    await db.run(
                        'INSERT INTO customer_usage (customer_id, year, month, download_mb, upload_mb, last_session_bytes_down, last_session_bytes_up) VALUES (?, ?, ?, ?, ?, ?, ?)',
                        [customer.id, year, month, 0, 0, bytes_out, bytes_in]
                    );
                } else {
                    // Calculate delta
                    let deltaDown = 0;
                    let deltaUp = 0;

                    if (bytes_out >= usage.last_session_bytes_down) {
                        deltaDown = bytes_out - usage.last_session_bytes_down;
                    } else {
                        // Resumed or new session
                        deltaDown = bytes_out;
                    }

                    if (bytes_in >= usage.last_session_bytes_up) {
                        deltaUp = bytes_in - usage.last_session_bytes_up;
                    } else {
                        deltaUp = bytes_in;
                    }

                    const downMb = deltaDown / (1024 * 1024);
                    const upMb = deltaUp / (1024 * 1024);

                    await db.run(
                        'UPDATE customer_usage SET download_mb = download_mb + ?, upload_mb = upload_mb + ?, last_session_bytes_down = ?, last_session_bytes_up = ?, last_updated = CURRENT_TIMESTAMP WHERE id = ?',
                        [downMb, upMb, bytes_out, bytes_in, usage.id]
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
