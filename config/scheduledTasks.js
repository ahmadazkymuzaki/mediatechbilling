const logger = require('./logger');
const whatsappNotifications = require('./whatsapp-notifications');
const billingManager = require('./billing');
const pppoeMonitor = require('./pppoe-monitor');
const troubleReport = require('./troubleReport');
const { getSetting } = require('./settingsManager');

class ScheduledTasksManager {
    constructor() {
        this.isRunning = false;
        this.tasks = [];
    }

    /**
     * Initialize scheduled tasks
     */
    initialize() {
        if (this.isRunning) {
            logger.warn('Scheduled tasks already running');
            return;
        }

        logger.info('Initializing scheduled tasks...');

        // Schedule due date reminder task (runs daily at 8 AM)
        this.scheduleTask('0 8 * * *', async () => {
            await this.sendDueDateReminders();
        });

        // OLT Auto-Sync and Down Notification (runs every 10 minutes)
        this.scheduleTask('*/10 * * * *', async () => {
            const syncEnabled = getSetting('olt.sync_enabled', true);
            if (!syncEnabled) {
                logger.info('[OLT-MONITOR] OLT Auto-Sync is disabled, skipping scheduled task.');
                return;
            }
            const oltMonitoringService = require('../services/oltMonitoringService');
            await oltMonitoringService.runOltMonitoring();
        });

        // PPPoE Hourly Disconnect Report (runs every hour)
        this.scheduleTask('0 * * * *', async () => {
            logger.info('Running hourly PPPoE disconnect report task...');
            await pppoeMonitor.generateHourlyDisconnectReport();
            
            logger.info('Running hourly Trouble Report summary task...');
            await troubleReport.generateHourlyTroubleReport();
            
            logger.info('Checking SLA warnings for Trouble Reports...');
            await troubleReport.checkSlaWarnings();
        });

        // Google Drive Auto-Backup
        this.initBackupTask();

        this.isRunning = true;
        logger.info('Scheduled tasks initialized successfully');
    }

    /**
     * Schedule a task using node-cron syntax
     * @param {string} cronExpression - Cron expression (minute hour day month dayOfWeek)
     * @param {Function} task - Task function to execute
     */
    scheduleTask(cronExpression, task) {
        const CronJob = require('cron').CronJob;
        const job = new CronJob(cronExpression, task, null, true, 'Asia/Jakarta');
        job.start();
        this.tasks.push(job);
        logger.info(`Scheduled task: ${cronExpression}`);
    }

    /**
     * Send due date reminders for invoices
     */
    async sendDueDateReminders() {
        try {
            logger.info('Running due date reminder task...');

            // Get all unpaid invoices that are due within the next 7 days
            const db = require('./billing').db;
            const today = new Date();
            const sevenDaysLater = new Date(today);
            sevenDaysLater.setDate(today.getDate() + 7);

            const invoices = await new Promise((resolve, reject) => {
                db.all(`
                    SELECT i.*, c.name as customer_name, c.phone as customer_phone, p.name as package_name, p.speed as package_speed
                    FROM invoices i
                    JOIN customers c ON i.customer_id = c.id
                    JOIN packages p ON i.package_id = p.id
                    WHERE i.status = 'unpaid'
                    AND i.due_date >= ?
                    AND i.due_date <= ?
                    ORDER BY i.due_date ASC
                `, [today.toISOString().split('T')[0], sevenDaysLater.toISOString().split('T')[0]], (err, rows) => {
                    if (err) reject(err);
                    else resolve(rows);
                });
            });

            logger.info(`Found ${invoices.length} invoices due in the next 7 days`);

            // Send reminder for each invoice
            for (const invoice of invoices) {
                try {
                    const result = await whatsappNotifications.sendDueDateReminder(invoice.id);
                    if (result.success) {
                        logger.info(`Due date reminder sent for invoice ${invoice.invoice_number} to ${invoice.customer_name}`);
                    } else {
                        logger.error(`Failed to send due date reminder for invoice ${invoice.invoice_number}: ${result.error}`);
                    }
                } catch (error) {
                    logger.error(`Error sending due date reminder for invoice ${invoice.invoice_number}:`, error);
                }
            }

            logger.info('Due date reminder task completed');
        } catch (error) {
            logger.error('Error in due date reminder task:', error);
        }
    }

    /**
     * Initialize/Re-initialize Google Drive Backup Task
     */
    initBackupTask() {
        // Remove existing backup task if any
        if (this.backupJob) {
            this.backupJob.stop();
            this.tasks = this.tasks.filter(t => t !== this.backupJob);
        }

        const enabled = getSetting('google_drive.enabled', false);
        const schedule = getSetting('google_drive.schedule', '0 2 * * *'); // Default 02:00 AM

        if (enabled) {
            logger.info(`Initializing Google Drive auto-backup with schedule: ${schedule}`);
            try {
                const CronJob = require('cron').CronJob;
                this.backupJob = new CronJob(schedule, async () => {
                    logger.info('Starting scheduled Google Drive backup...');
                    const autoFileBackupService = require('../services/autoFileBackupService');
                    await autoFileBackupService.performBackup(false);
                }, null, true, 'Asia/Jakarta');
                
                this.tasks.push(this.backupJob);
            } catch (cronError) {
                logger.error(`❌ Gagal inisialisasi Google Drive Backup (Jadwal tidak valid: "${schedule}"):`, cronError.message);
                // Jangan push ke this.tasks agar tidak mencoba stop job yang tidak ada
            }
        } else {
            logger.info('Google Drive auto-backup is disabled');
        }
    }

    /**
     * Public method to re-initialize backup task when settings change
     */
    reinitBackupTask() {
        this.initBackupTask();
    }

    /**
     * Stop all scheduled tasks
     */
    stop() {
        if (!this.isRunning) {
            return;
        }

        logger.info('Stopping all scheduled tasks...');
        this.tasks.forEach(task => task.stop());
        this.tasks = [];
        this.isRunning = false;
        logger.info('All scheduled tasks stopped');
    }
}

module.exports = new ScheduledTasksManager();
