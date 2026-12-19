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
const LOGS_DB_PATH = path.join(process.cwd(), 'data/logs.db');

/**
 * Ensure backup directory exists
 */
function ensureBackupDir() {
    if (!fs.existsSync(BACKUP_DIR)) {
        fs.mkdirSync(BACKUP_DIR, { recursive: true });
    }
}

function createSingleFileZip(sourceFile, entryName, zipPath) {
    return new Promise((resolve, reject) => {
        const output = fs.createWriteStream(zipPath);
        const archive = archiver('zip', { zlib: { level: 9 } });
        output.on('close', () => resolve());
        archive.on('error', (err) => reject(err));
        archive.pipe(output);
        archive.file(sourceFile, { name: entryName });
        archive.finalize();
    });
}

/**
 * Perform manual or automated backup (billing.db + logs.db) to Telegram
 */
async function performBackupForTelegram(isManual = false) {
    ensureBackupDir();
    
    const now = new Date();
    const dateStr = `${now.getDate().toString().padStart(2, '0')}-${(now.getMonth() + 1).toString().padStart(2, '0')}-${now.getFullYear()}`;
    const zipName = `Backup_MediaTech_${dateStr}.zip`;
    const zipPath = path.join(BACKUP_DIR, zipName);
    const dbCopyPath = path.join(BACKUP_DIR, 'billing_copy.db');

    const logsZipName = `Backup_Logs_${dateStr}.zip`;
    const logsZipPath = path.join(BACKUP_DIR, logsZipName);
    const logsCopyPath = path.join(BACKUP_DIR, 'logs_copy.db');

    try {
        // 1. Flush WAL into both billing.db & logs.db before copying for consistent snapshots
        const db = require('./database');
        await new Promise((resolve) => {
            db.run('PRAGMA main.wal_checkpoint(TRUNCATE)', () => {
                db.run('PRAGMA logs_db.wal_checkpoint(TRUNCATE)', () => resolve());
            });
        });
        fs.copyFileSync(DB_PATH, dbCopyPath);

        // 2. Create ZIP for billing.db (pelanggan, invoice, transaksi)
        await createSingleFileZip(dbCopyPath, 'billing.db', zipPath);

        // 3. Send billing.db ZIP to Telegram
        const botToken = getSetting('telegram_bot.bot_token') || process.env.TELEGRAM_BOT_TOKEN;
        const chatId = getSetting('telegram_bot.backup_chat_id') || process.env.TELEGRAM_CHAT_ID;

        if (!botToken || !chatId) {
            throw new Error('Telegram Bot Token or Chat ID is missing');
        }

        const url = `https://api.telegram.org/bot${botToken}/sendDocument`;
        const form = new FormData();
        form.append('chat_id', chatId);
        form.append('document', fs.createReadStream(zipPath), { filename: zipName });
        form.append('caption', isManual
            ? "🛡️ [BACKUP Manual] Database Pelanggan & Billing (billing.db) berhasil dicadangkan."
            : "🛡️ [AUTO-BACKUP harian] Database Pelanggan & Billing (billing.db) berhasil dicadangkan.");

        await axios.post(url, form, {
            headers: form.getHeaders(),
            maxContentLength: Infinity,
            maxBodyLength: Infinity
        });

        console.log(`✅ Backup billing.db successfully sent to Telegram: ${zipName}`);

        // 4. Also backup logs.db to Telegram (if present and compressed size <= 49 MB Telegram limit)
        let logsSent = false;
        if (fs.existsSync(LOGS_DB_PATH)) {
            try {
                fs.copyFileSync(LOGS_DB_PATH, logsCopyPath);
                await createSingleFileZip(logsCopyPath, 'logs.db', logsZipPath);
                const logsZipBytes = fs.statSync(logsZipPath).size;
                if (logsZipBytes <= 49 * 1024 * 1024) {
                    const logsForm = new FormData();
                    logsForm.append('chat_id', chatId);
                    logsForm.append('document', fs.createReadStream(logsZipPath), { filename: logsZipName });
                    logsForm.append('caption', isManual
                        ? "📊 [BACKUP Manual] Database Log & Monitoring (logs.db) berhasil dicadangkan."
                        : "📊 [AUTO-BACKUP harian] Database Log & Monitoring (logs.db) berhasil dicadangkan.");
                    await axios.post(url, logsForm, {
                        headers: logsForm.getHeaders(),
                        maxContentLength: Infinity,
                        maxBodyLength: Infinity
                    });
                    logsSent = true;
                    console.log(`✅ Backup logs.db successfully sent to Telegram: ${logsZipName}`);
                } else {
                    console.warn(`⚠️ Backup logs.db (${(logsZipBytes / 1048576).toFixed(1)} MB) melebihi batas 50 MB Telegram; tetap dicadangkan ke Google Drive.`);
                }
            } catch (logsErr) {
                console.warn(`⚠️ Gagal mengirim backup logs.db ke Telegram: ${logsErr.message}`);
            }
        }

        // 5. Cleanup
        [dbCopyPath, zipPath, logsCopyPath, logsZipPath].forEach((p) => {
            try { if (fs.existsSync(p)) fs.unlinkSync(p); } catch (_) {}
        });

        auditService.logSystemEvent({
            service: 'BACKUP',
            category: 'DATABASE',
            event: isManual ? 'MANUAL_BACKUP_SUCCESS' : 'AUTO_BACKUP_SUCCESS',
            severity: 'INFO',
            status: 'OK',
            message: `${isManual ? 'Manual' : 'Automated'} SQLite backup berhasil (${zipName}${logsSent ? ' + ' + logsZipName : ''})`
        }).catch(() => {});
        if (!isManual) healthCheckService.recordCronRun('daily_db_backup', 'Online', { filename: zipName, logsFilename: logsSent ? logsZipName : null });

        return { success: true, filename: zipName, logsFilename: logsSent ? logsZipName : null };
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
        [dbCopyPath, zipPath, logsCopyPath, logsZipPath].forEach((p) => {
            try { if (fs.existsSync(p)) fs.unlinkSync(p); } catch (_) {}
        });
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
