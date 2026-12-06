const fs = require('fs');
const path = require('path');
const archiver = require('../utils/archiverCompat');
const axios = require('axios');
const FormData = require('form-data');
const cron = require('node-cron');
const { getSetting } = require('../config/settingsManager');
const auditService = require('./auditService');
const healthCheckService = require('./healthCheckService');

const BACKUP_DIR = path.join(process.cwd(), 'tmp/backups');
const DB_PATH = path.join(process.cwd(), 'data/billing.db');

/**
 * Ensure backup directory exists
 */
function ensureBackupDir() {
    if (!fs.existsSync(BACKUP_DIR)) {
        fs.mkdirSync(BACKUP_DIR, { recursive: true });
    }
}

/**
 * Perform manual or automated backup
 */
async function performBackupForTelegram(isManual = false) {
    ensureBackupDir();
    
    const now = new Date();
    const dateStr = `${now.getDate().toString().padStart(2, '0')}-${(now.getMonth() + 1).toString().padStart(2, '0')}-${now.getFullYear()}`;
    const zipName = `Backup_MediaTech_${dateStr}.zip`;
    const zipPath = path.join(BACKUP_DIR, zipName);
    const dbCopyPath = path.join(BACKUP_DIR, 'billing_copy.db');

    try {
        // 1. Flush WAL into main SQLite file before copying for consistent snapshot
        const db = require('./database');
        await new Promise((resolve) => {
            db.run('PRAGMA wal_checkpoint(TRUNCATE)', () => resolve());
        });
        fs.copyFileSync(DB_PATH, dbCopyPath);

        // 2. Create ZIP
        await new Promise((resolve, reject) => {
            const output = fs.createWriteStream(zipPath);
            const archive = archiver('zip', { zlib: { level: 9 } });

            output.on('close', () => resolve());
            archive.on('error', (err) => reject(err));

            archive.pipe(output);
            archive.file(dbCopyPath, { name: 'billing.db' });
            archive.finalize();
        });

        // 3. Send to Telegram
        const botToken = getSetting('telegram_bot.bot_token') || process.env.TELEGRAM_BOT_TOKEN;
        const chatId = getSetting('telegram_bot.backup_chat_id') || process.env.TELEGRAM_CHAT_ID;

        if (!botToken || !chatId) {
            throw new Error('Telegram Bot Token or Chat ID is missing');
        }

        const form = new FormData();
        form.append('chat_id', chatId);
        form.append('document', fs.createReadStream(zipPath), { filename: zipName });
        form.append('caption', isManual ? "🛡️ [BACKUP Manual] Database MediaTech Digital berhasil dicadangkan." : "🛡️ [AUTO-BACKUP harian] Database MediaTech Digital berhasil dicadangkan.");

        const url = `https://api.telegram.org/bot${botToken}/sendDocument`;
        await axios.post(url, form, {
            headers: form.getHeaders()
        });

        console.log(`✅ Backup successfully sent to Telegram: ${zipName}`);

        // 4. Cleanup
        fs.unlinkSync(dbCopyPath);
        fs.unlinkSync(zipPath);

        auditService.logSystemEvent({
            service: 'BACKUP',
            category: 'DATABASE',
            event: isManual ? 'MANUAL_BACKUP_SUCCESS' : 'AUTO_BACKUP_SUCCESS',
            severity: 'INFO',
            status: 'OK',
            message: `${isManual ? 'Manual' : 'Automated'} SQLite backup berhasil (${zipName})`
        }).catch(() => {});
        if (!isManual) healthCheckService.recordCronRun('daily_db_backup', 'Online', { filename: zipName });

        return { success: true, filename: zipName };
    } catch (error) {
        console.error('❌ Backup Error:', error.message);
        auditService.logSystemEvent({
            service: 'BACKUP',
            category: 'DATABASE',
            event: isManual ? 'MANUAL_BACKUP_FAILED' : 'AUTO_BACKUP_FAILED',
            severity: 'ERROR',
            errorCode: error?.code || 'BACKUP_ERR',
            status: 'FAILED',
            message: `Database backup gagal: ${error.message}`,
            stackTrace: error
        }).catch(() => {});
        if (!isManual) healthCheckService.recordCronRun('daily_db_backup', 'Error', { error: error.message });
        // Cleanup on error
        if (fs.existsSync(dbCopyPath)) fs.unlinkSync(dbCopyPath);
        if (fs.existsSync(zipPath)) fs.unlinkSync(zipPath);
        return { success: false, error: error.message };
    }
}

/**
 * Initialize Cronjob
 */
function initBackupCron() {
    // Schedule: 23:59 every day
    cron.schedule('59 23 * * *', async () => {
        console.log('⏰ Starting scheduled daily backup...');
        await performBackupForTelegram(false);
    });
    console.log('🛡️ Auto-Backup Cronjob initialized (23:59 daily)');
}

module.exports = {
    performBackupForTelegram,
    initBackupCron
};
