const cron = require('node-cron');
const billingManager = require('./billing');
const logger = require('./logger');
const auditService = require('../services/auditService');
const healthCheckService = require('../services/healthCheckService');
const { runWithContext } = require('../utils/requestContext');

class InvoiceScheduler {
    constructor() {
        this.jobs = {};
        this.initScheduler();
    }

    initScheduler() {
        logger.info('Initializing Invoice Scheduler...');
        
        // Initialize static jobs references
        this.staticJobs = {};

        // Initialize static jobs
        this.initStaticJobs();

        // Initialize dynamic jobs (suspension/restoration)
        this.initDynamicJobs();
        
        logger.info('Invoice Scheduler fully initialized');
    }

    async runScheduledTask(jobName, taskFn) {
        const startedAt = Date.now();
        return runWithContext({
            prefix: 'cron',
            actor: {
                actorType: 'scheduler',
                actorRole: 'Scheduler',
                actorId: jobName,
                actorName: `Scheduler (${jobName})`
            }
        }, async () => {
            try {
                const res = await taskFn();
                const durationMs = Date.now() - startedAt;
                healthCheckService.recordCronRun(jobName, 'Online', { durationMs });
                await auditService.logSystemEvent({
                    service: 'SCHEDULER',
                    category: 'BACKGROUND',
                    event: `CRON_${jobName.toUpperCase()}_OK`,
                    severity: 'INFO',
                    status: 'OK',
                    durationMs,
                    message: `Scheduled job ${jobName} selesai (${durationMs} ms)`
                }).catch(() => {});
                return res;
            } catch (error) {
                const durationMs = Date.now() - startedAt;
                healthCheckService.recordCronRun(jobName, 'Error', { durationMs, error: error.message });
                await auditService.logSystemEvent({
                    service: 'SCHEDULER',
                    category: 'BACKGROUND',
                    event: `CRON_${jobName.toUpperCase()}_FAILED`,
                    severity: 'ERROR',
                    errorCode: error?.code || 'CRON_ERROR',
                    status: 'FAILED',
                    durationMs,
                    message: `Scheduled job ${jobName} gagal: ${error.message}`,
                    stackTrace: error
                }).catch(() => {});
                throw error;
            }
        });
    }

    initStaticJobs() {
        const { getSetting, getBooleanSetting } = require('./settingsManager');
        const generationDay = parseInt(getSetting('billing_generation_day', 1));
        const autoGenerateEnabled = getBooleanSetting('billing_auto_generate_enabled', true);
        
        // Stop existing static jobs if any
        if (this.staticJobs.generation) this.staticJobs.generation.stop();
        if (this.staticJobs.reminders) this.staticJobs.reminders.stop();
        if (this.staticJobs.voucherCleanup) this.staticJobs.voucherCleanup.stop();
        if (this.staticJobs.summary) this.staticJobs.summary.stop();
        if (this.staticJobs.reset) this.staticJobs.reset.stop();
        if (this.staticJobs.voucherCleanupReq) this.staticJobs.voucherCleanupReq.stop();

        if (!autoGenerateEnabled) {
            logger.info('Automatic monthly invoice generation is currently disabled via settings');
        } else {
            logger.info(`Scheduling monthly invoice generation on day ${generationDay} of every month`);
        }

        // Schedule monthly invoice generation on configured day at 08:00
        this.staticJobs.generation = cron.schedule(`0 8 ${generationDay} * *`, async () => {
            try {
                if (!getBooleanSetting('billing_auto_generate_enabled', true)) {
                    logger.info('Skipping automatic invoice generation: disabled in settings');
                    return;
                }
                logger.info('Starting automatic monthly invoice generation (08:00)...');
                await this.runScheduledTask('monthly_invoice_generation', () => this.generateMonthlyInvoices());
                logger.info('Automatic monthly invoice generation completed');
            } catch (error) {
                logger.error('Error in automatic monthly invoice generation:', error);
            }
        }, {
            scheduled: true,
            timezone: "Asia/Jakarta"
        });

        // Schedule daily due date reminders - MOVED TO DYNAMIC JOBS
        
        // Schedule voucher cleanup every 6 hours
        this.staticJobs.voucherCleanup = cron.schedule('0 */6 * * *', async () => {
            try {
                logger.info('Starting voucher cleanup...');
                await this.cleanupExpiredVoucherInvoices();
                logger.info('Voucher cleanup completed');
            } catch (error) {
                logger.error('Error in voucher cleanup:', error);
            }
        }, {
            scheduled: true,
            timezone: "Asia/Jakarta"
        });

        // Schedule monthly summary generation on configured day at 23:59
        this.staticJobs.summary = cron.schedule(`59 23 ${generationDay} * *`, async () => {
            try {
                if (!getBooleanSetting('billing_auto_generate_enabled', true)) return;
                logger.info('Starting monthly summary generation...');
                await this.generateMonthlySummary();
                logger.info('Monthly summary generation completed');
            } catch (error) {
                logger.error('Error in monthly summary generation:', error);
            }
        }, {
            scheduled: true,
            timezone: "Asia/Jakarta"
        });

        // Schedule monthly reset on configured day at 00:01
        this.staticJobs.reset = cron.schedule(`1 0 ${generationDay} * *`, async () => {
            try {
                if (!getBooleanSetting('billing_auto_generate_enabled', true)) return;
                logger.info('Starting monthly reset process...');
                await this.performMonthlyReset();
                logger.info('Monthly reset process completed');
            } catch (error) {
                logger.error('Error in monthly reset process:', error);
            }
        }, {
            scheduled: true,
            timezone: "Asia/Jakarta"
        });

        // Schedule automatic voucher cleanup request every 6 hours (00:00, 06:00, 12:00, 18:00)
        this.staticJobs.voucherCleanupReq = cron.schedule('0 0,6,12,18 * * *', async () => {
            try {
                logger.info('Starting automatic voucher cleanup request...');
                const https = require('http');
                const options = {
                    hostname: 'localhost',
                    port: process.env.PORT || 3004,
                    path: '/voucher/cleanup-expired',
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' }
                };
                const req = https.request(options, (res) => {
                    let data = '';
                    res.on('data', (chunk) => { data += chunk; });
                    res.on('end', () => {
                        try {
                            const result = JSON.parse(data);
                            if (result.success) {
                                logger.info(`Automatic voucher cleanup completed: ${result.message}`);
                            } else {
                                logger.error('Automatic voucher cleanup failed:', result.message);
                            }
                        } catch (e) {
                            logger.error('Error parsing voucher cleanup response:', e);
                        }
                    });
                });
                req.on('error', (e) => { logger.error('Error in automatic voucher cleanup request:', e.message); });
                req.write(JSON.stringify({}));
                req.end();
            } catch (error) {
                logger.error('Error in automatic voucher cleanup:', error);
            }
        }, {
            scheduled: true,
            timezone: "Asia/Jakarta"
        });
    }

    initDynamicJobs() {
        const { getSetting, getBooleanSetting } = require('./settingsManager');
        
        // Stop existing dynamic jobs if any
        if (this.jobs.suspension) this.jobs.suspension.stop();
        if (this.jobs.restoration) this.jobs.restoration.stop();
        if (this.jobs.reminders) this.jobs.reminders.stop();

        // Get times from settings
        const suspensionTime = getSetting('auto_suspension_time', '10:00');
        const restorationTime = getSetting('auto_restoration_time', '11:00');
        const reminderTime = getSetting('billing_reminders_time', '09:00');
        
        const suspensionEnabled = getBooleanSetting('auto_suspension_enabled', true);
        const restorationEnabled = getBooleanSetting('auto_restoration_enabled', true);
        const remindersEnabled = getBooleanSetting('billing_reminders_enabled', true);

        const getCronTime = (timeStr) => {
            const [hour, minute] = timeStr.split(':');
            return `0 ${parseInt(minute)} ${parseInt(hour)} * * *`;
        };

        // Suspension job
        if (suspensionEnabled) {
            this.jobs.suspension = cron.schedule(getCronTime(suspensionTime), async () => {
                try {
                    logger.info(`Starting scheduled service suspension check (${suspensionTime})...`);
                    const serviceSuspension = require('./serviceSuspension');
                    await this.runScheduledTask('service_suspension', () => serviceSuspension.checkAndSuspendOverdueCustomers());
                    logger.info('Scheduled service suspension check completed');
                } catch (error) {
                    logger.error('Error in scheduled service suspension check:', error);
                }
            }, {
                scheduled: true,
                timezone: "Asia/Jakarta"
            });
        } else {
            logger.info('Scheduled service suspension check is currently disabled');
        }

        // Restoration job
        if (restorationEnabled) {
            this.jobs.restoration = cron.schedule(getCronTime(restorationTime), async () => {
                try {
                    logger.info(`Starting scheduled service restoration check (${restorationTime})...`);
                    const serviceSuspension = require('./serviceSuspension');
                    await this.runScheduledTask('service_restoration', () => serviceSuspension.checkAndRestorePaidCustomers());
                    logger.info('Scheduled service restoration check completed');
                } catch (error) {
                    logger.error('Error in scheduled service restoration check:', error);
                }
            }, {
                scheduled: true,
                timezone: "Asia/Jakarta"
            });
        } else {
            logger.info('Scheduled service restoration check is currently disabled');
        }

        // Reminders job
        if (remindersEnabled) {
            this.jobs.reminders = cron.schedule(getCronTime(reminderTime), async () => {
                try {
                    logger.info(`Starting scheduled payment reminders (${reminderTime})...`);
                    await this.runScheduledTask('payment_reminders', () => this.sendDueDateReminders());
                    logger.info('Scheduled payment reminders completed');
                } catch (error) {
                    logger.error('Error in scheduled payment reminders:', error);
                }
            }, {
                scheduled: true,
                timezone: "Asia/Jakarta"
            });
        } else {
            logger.info('Scheduled payment reminders are currently disabled');
        }

        logger.info(`Dynamic scheduler reloaded: Suspension at ${suspensionTime}, Restoration at ${restorationTime}, Reminders at ${reminderTime}`);

        // --- Granular Broadcast Scheduler ---
        const broadcastAutoEnabled = getBooleanSetting('broadcast_auto_enabled', false);
        if (this.jobs.broadcastGranular) this.jobs.broadcastGranular.stop();

        if (broadcastAutoEnabled) {
            // Cek setiap menit agar tidak miss jam pas restart
            this.jobs.broadcastGranular = cron.schedule('0 * * * *', async () => {
                try {
                    await this.checkAndRunGranularBroadcasts();
                } catch (error) {
                    logger.error('Error in granular broadcast scheduler:', error);
                }
            }, {
                scheduled: true,
                timezone: "Asia/Jakarta"
            });
            logger.info('Granular Broadcast Scheduler is ENABLED (Hourly check, timezone: Asia/Jakarta)');
        } else {
            logger.info('Granular Broadcast Scheduler is currently disabled');
        }
    }

    async checkAndRunGranularBroadcasts() {
        const { getSetting } = require('./settingsManager');

        // Gunakan waktu Jakarta eksplisit agar tidak bergantung timezone server OS
        const nowJakarta = new Date(new Date().toLocaleString('en-US', { timeZone: 'Asia/Jakarta' }));
        const currentHour = nowJakarta.getHours();
        const currentDay = nowJakarta.getDate();

        logger.info(`[AUTO-BROADCAST] Checking schedules at Jakarta time: ${nowJakarta.toLocaleString('id-ID')} (hour=${currentHour}, day=${currentDay})`);
        
        const categories = [
            { key: 'new', type: 'newInvoices', rule: 'day' },
            { key: 'unpaid', type: 'unpaidReminders', rule: 'day' },
            { key: 'h3', type: 'h3Reminders', rule: 'offset' },
            { key: 'today', type: 'todayReminders', rule: 'today' },
            { key: 'iso', type: 'isolatedCustomers', rule: 'day' }
        ];

        for (const cat of categories) {
            const enabledRaw = getSetting(`sch_on_${cat.key}`, false);
            // Handle string 'true'/'false' maupun boolean actual
            const enabled = enabledRaw === true || enabledRaw === 'true';
            if (!enabled) {
                logger.info(`[AUTO-BROADCAST] Category ${cat.type} is disabled, skipping.`);
                continue;
            }

            const schTime = getSetting(`sch_time_${cat.key}`, '08:00');
            const [targetHour] = schTime.split(':').map(Number);

            logger.info(`[AUTO-BROADCAST] Category ${cat.type}: scheduled at hour ${targetHour}, current hour ${currentHour}`);

            // Only run if hour matches
            if (currentHour !== targetHour) continue;

            let shouldRun = false;
            if (cat.rule === 'day') {
                const targetDay = parseInt(getSetting(`sch_day_${cat.key}`, 1));
                logger.info(`[AUTO-BROADCAST] Category ${cat.type}: scheduled on day ${targetDay}, current day ${currentDay}`);
                if (currentDay === targetDay) shouldRun = true;
            } else if (cat.rule === 'offset' || cat.rule === 'today') {
                // These run every day at the target hour
                shouldRun = true;
            }

            if (shouldRun) {
                logger.info(`[AUTO-BROADCAST] Triggering broadcast for category: ${cat.type}`);
                await this.executeBroadcastByCategory(cat.type);
            } else {
                logger.info(`[AUTO-BROADCAST] Category ${cat.type}: conditions not met (day mismatch), skipping.`);
            }
        }
    }

    async executeBroadcastByCategory(type) {
        try {
            const db = require('../services/database');
            const { getSetting } = require('./settingsManager');
            const { sendMessage } = require('./sendMessage');
            const { getQuickPayDirectLink } = require('./message-templates');
            const {
                UNPAID_STATUS_SQL,
                normalizeRecipientBillingAmounts,
                renderBroadcastTemplate
            } = require('../utils/billingBroadcastTemplate');
            
            // 1. Fetch Recipients (konsisten dengan routes/adminWhatsAppBroadcast.js)
            let sql = "";
            let params = [];
            const today = new Date();
            const monthFilter = `${today.getFullYear()}-${(today.getMonth() + 1).toString().padStart(2, '0')}`;
            const invoiceSelectClause = `
                SELECT i.*, c.name as customer_name, c.phone,
                       (SELECT COALESCE(SUM(MAX(0, prev_i.amount - COALESCE(prev_i.amount_paid, 0) - COALESCE(prev_i.discount, 0))), 0)
                        FROM invoices prev_i
                        WHERE prev_i.customer_id = i.customer_id
                          AND prev_i.status IN ${UNPAID_STATUS_SQL}
                          AND prev_i.id != i.id
                          AND prev_i.due_date < i.due_date) as arrears_amount,
                       (SELECT COALESCE(SUM(MAX(0, all_i.amount - COALESCE(all_i.amount_paid, 0) - COALESCE(all_i.discount, 0))), 0)
                        FROM invoices all_i
                        WHERE all_i.customer_id = i.customer_id
                          AND all_i.status IN ${UNPAID_STATUS_SQL}) as total_amount,
                       (SELECT prev_i.invoice_number
                        FROM invoices prev_i
                        WHERE prev_i.customer_id = i.customer_id
                          AND prev_i.status IN ${UNPAID_STATUS_SQL}
                          AND prev_i.id != i.id
                          AND prev_i.due_date < i.due_date
                        ORDER BY prev_i.due_date ASC LIMIT 1) as arrears_invoice_number
                FROM invoices i
                JOIN customers c ON i.customer_id = c.id
            `;
            
            if (type === 'newInvoices') {
                sql = `${invoiceSelectClause} WHERE i.status = 'unpaid' AND strftime('%Y-%m', i.due_date) = ?`;
                params = [monthFilter];
            } else if (type === 'unpaidReminders') {
                sql = `${invoiceSelectClause} WHERE i.status = 'unpaid' AND i.due_date < date('now', '+7 hours') AND strftime('%Y-%m', i.due_date) = ?`;
                params = [monthFilter];
            } else if (type === 'h3Reminders') {
                const offset = parseInt(getSetting('sch_offset_h3', 3));
                sql = `${invoiceSelectClause} WHERE i.status = 'unpaid' AND i.due_date = date('now', '+7 hours', '+${offset} days')`;
                params = [];
            } else if (type === 'todayReminders') {
                sql = `${invoiceSelectClause} WHERE i.status = 'unpaid' AND i.due_date = date('now', '+7 hours')`;
                params = [];
            } else if (type === 'isolatedCustomers') {
                sql = `
                    SELECT id, name as customer_name, phone,
                           (SELECT inv.invoice_number
                            FROM invoices inv
                            WHERE inv.customer_id = customers.id
                              AND inv.status IN ${UNPAID_STATUS_SQL}
                            ORDER BY inv.due_date DESC, inv.id DESC LIMIT 1) as invoice_number,
                           (SELECT inv.due_date
                            FROM invoices inv
                            WHERE inv.customer_id = customers.id
                              AND inv.status IN ${UNPAID_STATUS_SQL}
                            ORDER BY inv.due_date DESC, inv.id DESC LIMIT 1) as due_date,
                           (SELECT COALESCE(MAX(0, inv.amount - COALESCE(inv.amount_paid, 0) - COALESCE(inv.discount, 0)), 0)
                            FROM invoices inv
                            WHERE inv.customer_id = customers.id
                              AND inv.status IN ${UNPAID_STATUS_SQL}
                            ORDER BY inv.due_date DESC, inv.id DESC LIMIT 1) as amount,
                           (SELECT COALESCE(SUM(MAX(0, all_i.amount - COALESCE(all_i.amount_paid, 0) - COALESCE(all_i.discount, 0))), 0)
                            FROM invoices all_i
                            WHERE all_i.customer_id = customers.id
                              AND all_i.status IN ${UNPAID_STATUS_SQL}) as total_amount,
                           (SELECT old_i.invoice_number
                            FROM invoices old_i
                            WHERE old_i.customer_id = customers.id
                              AND old_i.status IN ${UNPAID_STATUS_SQL}
                            ORDER BY old_i.due_date ASC, old_i.id ASC LIMIT 1) as oldest_unpaid_invoice_number
                    FROM customers
                    WHERE status = 'suspended' OR status = 'inactive'
                `;
                params = [];
            }

            const recipients = await new Promise((resolve) => {
                db.all(sql, params, (err, rows) => resolve(rows || []));
            });

            if (recipients.length === 0) {
                logger.info(`[AUTO-BROADCAST] No recipients found for ${type}`);
                return;
            }

            // 2. Fetch Template
            const templateRow = await new Promise((resolve) => {
                db.get("SELECT template FROM whatsapp_templates WHERE id = ?", [`broadcast_${type}`], (err, row) => resolve(row));
            });

            const defaultTemplates = {
                newInvoices: `🏢 *{company_name}*\n\nHalo *{name}*,\nInvoice baru Anda telah terbit dengan nomor *{invoice_number}*.\nTotal Tagihan: *Rp {amount}*\nSilakan lakukan pembayaran melalui portal atau kolektor kami.{payment_link}\n\n_Pesan otomatis dari sistem billing._`,
                unpaidReminders: `🏢 *{company_name}*\n\nHalo *{name}*,\nKami mengingatkan bahwa tagihan Anda nomor *{invoice_number}* telah melewati jatuh tempo ({due_date}).\nMohon segera lakukan pembayaran untuk menghindari pemutusan layanan.{payment_link}\n\n_Pesan otomatis dari sistem billing._`,
                h3Reminders: `🏢 *{company_name}*\n\nHalo *{name}*,\nLayanan internet Anda akan memasuki masa jatuh tempo dalam 3 hari ({due_date}).\nSegera lakukan pembayaran untuk kenyamanan berinternet.{payment_link}\n\n_Pesan otomatis dari sistem billing._`,
                todayReminders: `🏢 *{company_name}*\n\n⚠️ *PEMBERITAHUAN JATUH TEMPO*\n\nHalo *{name}*,\nHari ini adalah batas akhir pembayaran tagihan Anda.\nMohon maaf, layanan akan diisolir otomatis besok pagi jika belum ada pembayaran.{payment_link}\n\n_Pesan otomatis dari sistem billing._`,
                isolatedCustomers: `🏢 *{company_name}*\n\n🚫 *NOTIFIKASI ISOLIR*\n\nHalo *{name}*,\nMohon maaf, layanan internet Anda saat ini diisolir karena tagihan belum dilunasi.\nSegera hubungi admin atau lakukan pembayaran untuk mengaktifkan kembali layanan.{payment_link}\n\n_Pesan otomatis dari sistem billing._`
            };

            const rawTemplate = templateRow ? templateRow.template : defaultTemplates[type];
            const companyName = getSetting('app_name') || getSetting('company_header') || getSetting('companyName', 'MediaTech');

            // 3. Enqueue into Persistent WhatsAppOutboundQueue (survives restart & updates last_broadcast_at only on real SENT)
            const interval = parseInt(getSetting('sch_interval', 3));
            const waQueue = require('../services/whatsappOutboundQueue');
            const { formatMessageWithHeaderFooter } = require('./sendMessage');
            if (interval > 0) {
                waQueue.cfg.broadcastGapMs = Math.max(1000, interval * 1000);
            }

            const preparedRecipients = recipients.map((raw) => {
                const r = normalizeRecipientBillingAmounts(raw, type, getQuickPayDirectLink);
                const message = renderBroadcastTemplate(rawTemplate, r, { companyName });
                return {
                    phone: r.phone,
                    name: r.customer_name || r.name || null,
                    text: formatMessageWithHeaderFooter(message),
                    meta: type === 'isolatedCustomers'
                        ? { customer_id: r.id }
                        : { invoice_id: r.id }
                };
            });

            const enq = await waQueue.enqueueBatch({
                recipients: preparedRecipients,
                kind: 'auto_broadcast',
                priority: waQueue.PRIORITY.BROADCAST,
                name: `Auto Broadcast: ${type}`,
                category: type,
                createdBy: 'scheduler'
            });
            logger.info(`[AUTO-BROADCAST] Enqueued persistent batch ${enq.batchId} for ${type}: ${enq.accepted} accepted, ${enq.rejected.length} rejected (interval=${interval}s)`);
        } catch (error) {
            logger.error(`[AUTO-BROADCAST] Error executing broadcast for ${type}:`, error);
        }
    }

    reloadDynamicSchedules() {
        logger.info('Reloading dynamic schedules...');
        this.initDynamicJobs();
    }

    reloadStaticSchedules() {
        logger.info('Reloading static schedules...');
        this.initStaticJobs();
    }

    async sendDueDateReminders() {
        try {
            const { getSetting } = require('./settingsManager');
            const dayOffset = parseInt(getSetting('billing_reminders_day_offset', 3));
            const remindersEnabled = getSetting('billing_reminders_enabled', true);

            if (!remindersEnabled) {
                logger.info('Skipping due date reminders: disabled in settings');
                return;
            }

            const whatsappNotifications = require('./whatsapp-notifications');
            const invoices = await billingManager.getInvoices();
            const today = new Date();
            const upcomingInvoices = invoices.filter(invoice => {
                if (invoice.status !== 'unpaid') return false;
                const dueDate = new Date(invoice.due_date);
                const daysUntilDue = Math.ceil((dueDate - today) / (1000 * 60 * 60 * 24));
                return daysUntilDue >= 0 && daysUntilDue <= dayOffset;
            });
            logger.info(`Found ${upcomingInvoices.length} invoices due in the next ${dayOffset} days`);
            for (const invoice of upcomingInvoices) {
                try {
                    await whatsappNotifications.sendDueDateReminder(invoice.id);
                    logger.info(`Due date reminder sent for invoice ${invoice.invoice_number}`);
                } catch (error) {
                    logger.error(`Error sending due date reminder for invoice ${invoice.invoice_number}:`, error);
                }
            }
        } catch (error) {
            logger.error('Error in sendDueDateReminders:', error);
            throw error;
        }
    }

    async generateMonthlyInvoices(targetDate = new Date(), options = {}) {
        try {
            const statusFilter = options.statusFilter || 'active'; // 'active', 'suspended', 'all'
            const dueFilter = options.dueFilter || 'all'; // 'all', 'due_only'

            const customers = await billingManager.getCustomers();
            const targetCustomers = customers.filter(customer => {
                if (!customer.package_id || customer.is_free === 1) return false;
                if (statusFilter === 'suspended') return customer.status === 'suspended';
                if (statusFilter === 'all') return ['active', 'suspended'].includes(customer.status);
                return customer.status === 'active';
            });
            logger.info(`Found ${targetCustomers.length} customers (status filter: ${statusFilter}, due filter: ${dueFilter}) for invoice generation for ${targetDate.toISOString()}`);
            
            let createdCount = 0;
            const startOfMonth = new Date(targetDate.getFullYear(), targetDate.getMonth(), 1);
            const endOfMonth = new Date(targetDate.getFullYear(), targetDate.getMonth() + 1, 0);
            const todayStr = new Date().toISOString().split('T')[0];

            for (const customer of targetCustomers) {
                try {
                    const billingDay = parseInt(customer.billing_day, 10) || 15;
                    const lastDayOfMonth = endOfMonth.getDate();
                    const targetDay = Math.min(Math.max(billingDay, 1), Math.min(28, lastDayOfMonth));
                    const dueDate = new Date(targetDate.getFullYear(), targetDate.getMonth(), targetDay);
                    const dueDateStr = dueDate.toISOString().split('T')[0];

                    // If dueFilter is 'due_only', skip customers whose calculated due date is in the future (> today)
                    if (dueFilter === 'due_only' && dueDateStr > todayStr) {
                        logger.info(`Skipping invoice for ${customer.username}: due date ${dueDateStr} has not passed yet.`);
                        continue;
                    }

                    const packageData = await billingManager.getPackageById(customer.package_id);
                    if (!packageData) continue;

                    // FIX: Convert Date objects to YYYY-MM-DD strings to ensure correct SQLite BETWEEN comparison.
                    // Sending raw Date objects caused timezone-offset string mismatches, making the
                    // duplicate check fail → invoices were re-created → duplicate invoices.
                    const startDateStr = `${targetDate.getFullYear()}-${String(targetDate.getMonth() + 1).padStart(2, '0')}-01`;
                    const endDateStr = `${targetDate.getFullYear()}-${String(targetDate.getMonth() + 1).padStart(2, '0')}-${String(endOfMonth.getDate()).padStart(2, '0')}`;
                    const existingInvoices = await billingManager.getInvoicesByCustomerAndDueDateRange(customer.username, startDateStr, endDateStr);
                    if (existingInvoices.length > 0) {
                        logger.info(`Skipping invoice for ${customer.username}: already has an invoice for this period.`);
                        continue;
                    }
                    
                    const basePrice = packageData.price;
                    const taxRate = (typeof packageData.tax_rate === 'number') ? packageData.tax_rate : 11.00;
                    const amountWithTax = billingManager.calculatePriceWithTax(basePrice, taxRate);

                    const arrears = await billingManager.getCustomerArrears(customer.id);
                    const totalAmount = amountWithTax;

                    const invoiceData = {
                        customer_id: customer.id,
                        package_id: customer.package_id,
                        amount: totalAmount,
                        base_amount: basePrice,
                        tax_rate: taxRate,
                        arrears_amount: arrears,
                        due_date: dueDateStr,
                        notes: `Tagihan bulanan ${targetDate.toLocaleDateString('id-ID', { month: 'long', year: 'numeric' })}`,
                        invoice_type: 'monthly'
                    };
                    const newInvoice = await billingManager.createInvoice(invoiceData);
                    createdCount++;

                    // AUTO-WALLET: Jika pelanggan punya saldo, otomatis bayar invoice baru dari saldo
                    // Ini menangani skenario "bayar lebih bulan lalu → saldo → invoice bulan ini lunas otomatis"
                    const freshCustomer = await billingManager.getCustomerById(customer.id);
                    const currentWallet = Number((freshCustomer || {}).wallet_balance || 0);
                    if (currentWallet > 0) {
                        try {
                            const walletResult = await billingManager.applyWalletBalance(newInvoice.id);
                            if (walletResult && walletResult.deduction > 0) {
                                logger.info(`[AUTO-WALLET] Rp ${walletResult.deduction} dari saldo dipakai bayar ${newInvoice.invoice_number} (${customer.username}). Sisa saldo: Rp ${walletResult.remainingWallet}`);
                            }
                        } catch (walletError) {
                            // Non-fatal: jangan gagalkan generate utama
                            logger.error(`[AUTO-WALLET] Error applying wallet for ${customer.username}:`, walletError);
                        }
                    }

                    try {

                        const whatsappNotifications = require('./whatsapp-notifications');
                        await whatsappNotifications.sendInvoiceCreatedNotification(customer.id, newInvoice.id);
                    } catch (notificationError) {
                        logger.error(`Failed to send WhatsApp notification for invoice ${newInvoice.invoice_number}:`, notificationError);
                    }
                } catch (error) {
                    logger.error(`Error creating invoice for customer ${customer.username}:`, error);
                }
            }
            return createdCount;
        } catch (error) {
            logger.error('Error in generateMonthlyInvoices:', error);
            throw error;
        }
    }

    async triggerMonthlyInvoices(targetDate = new Date(), options = {}) {
        try {
            logger.info(`Triggering monthly invoice generation manually for ${targetDate.toISOString()} with options:`, options);
            const count = await this.generateMonthlyInvoices(targetDate, options);
            return { success: true, message: 'Monthly invoices generated successfully', count };
        } catch (error) {
            logger.error('Error in manual monthly invoice generation:', error);
            throw error;
        }
    }

    async cleanupExpiredVoucherInvoices() {
        try {
            const result = await billingManager.cleanupExpiredVoucherInvoices();
            return result;
        } catch (error) {
            logger.error('Error in cleanupExpiredVoucherInvoices:', error);
            throw error;
        }
    }

    async generateMonthlySummary() {
        try {
            const result = await billingManager.generateMonthlySummary();
            return result;
        } catch (error) {
            logger.error('Error in generateMonthlySummary:', error);
            throw error;
        }
    }

    async performMonthlyReset() {
        try {
            const result = await billingManager.performMonthlyReset();
            return result;
        } catch (error) {
            logger.error('Error in performMonthlyReset:', error);
            throw error;
        }
    }
}

module.exports = new InvoiceScheduler();