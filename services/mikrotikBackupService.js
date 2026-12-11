const { localDate } = require('../utils/billingPeriod');
const fs = require('fs');
const path = require('path');
const axios = require('axios');
const FormData = require('form-data');
const cron = require('node-cron');
const logger = require('../config/logger');
const { getSetting, updateSetting } = require('../config/settingsManager');
const { getMikrotikConnection } = require('../config/mikrotik');

const BACKUP_DIR = path.join(process.cwd(), 'tmp/backups');

class MikrotikBackupService {
    constructor() {
        this.ensureDir();
        this.jobs = {};
    }

    ensureDir() {
        if (!fs.existsSync(BACKUP_DIR)) {
            fs.mkdirSync(BACKUP_DIR, { recursive: true });
        }
    }

    /**
     * Reconstruct and export PPPoE Secrets to .rsc format
     */
    async exportPppoeSecrets(routerConfig = null) {
        try {
            const conn = await getMikrotikConnection(routerConfig);
            if (!conn) throw new Error('MikroTik connection failed');

            const secrets = await conn.write('/ppp/secret/print');
            let script = "# Reconstructed PPPoE Secrets Backup\n";
            script += "/ppp secret\n";

            secrets.forEach(s => {
                let cmd = `add name="${s.name}" password="${s.password || ''}" profile="${s.profile}" service=pppoe`;
                if (s.comment) cmd += ` comment="${s.comment}"`;
                if (s['remote-address']) cmd += ` remote-address=${s['remote-address']}`;
                if (s['local-address']) cmd += ` local-address=${s['local-address']}`;
                script += cmd + "\n";
            });

            const filename = `Secrets_Backup_${localDate(new Date())}.rsc`;
            const filePath = path.join(BACKUP_DIR, filename);
            fs.writeFileSync(filePath, script);
            return { filePath, filename };
        } catch (error) {
            logger.error('Failed to export PPPoE Secrets:', error);
            throw error;
        }
    }

    /**
     * Reconstruct and export PPPoE Profiles to .rsc format
     */
    async exportPppoeProfiles(routerConfig = null) {
        try {
            const conn = await getMikrotikConnection(routerConfig);
            if (!conn) throw new Error('MikroTik connection failed');

            const profiles = await conn.write('/ppp/profile/print');
            let script = "# Reconstructed PPPoE Profiles Backup\n";
            script += "/ppp profile\n";

            profiles.forEach(p => {
                if (p.name === 'default' || p.name === 'default-encryption') return;
                
                let cmd = `add name="${p.name}"`;
                if (p['local-address']) cmd += ` local-address=${p['local-address']}`;
                if (p['remote-address']) cmd += ` remote-address=${p['remote-address']}`;
                if (p.rate_limit) cmd += ` rate-limit=${p.rate_limit}`;
                if (p.dns_server) cmd += ` dns-server=${p.dns_server}`;
                if (p.comment) cmd += ` comment="${p.comment}"`;
                script += cmd + "\n";
            });

            const filename = `Profiles_Backup_${localDate(new Date())}.rsc`;
            const filePath = path.join(BACKUP_DIR, filename);
            fs.writeFileSync(filePath, script);
            return { filePath, filename };
        } catch (error) {
            logger.error('Failed to export PPPoE Profiles:', error);
            throw error;
        }
    }

    /**
     * Generate full binary backup on MikroTik and attempt to download if possible
     * (Currently focuses on reconstruction scripts for reliability)
     */
    async generateFullBackup(routerConfig = null) {
        try {
            const conn = await getMikrotikConnection(routerConfig);
            if (!conn) throw new Error('MikroTik connection failed');

            const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
            const name = `Full_Backup_${timestamp}`;
            const filename = `${name}.backup`;
            
            logger.info(`Generating full backup on MikroTik: ${filename}`);
            await conn.write('/system/backup/save', [`=name=${name}`]);
            
            // Wait a few seconds for backup to complete
            await new Promise(resolve => setTimeout(resolve, 3000));
            
            // Push to billing server via /tool/fetch
            let serverHost = getSetting('server_host');
            if (!serverHost || serverHost === 'localhost') {
                serverHost = '103.111.111.111'; // Fallback to provided example or common IP
            }
            const serverPort = getSetting('server_port', 8855);
            const rName = routerConfig ? routerConfig.name : 'Default';
            const { getMikrotikBackupToken } = require('../utils/securityConfig');
            const backupToken = encodeURIComponent(getMikrotikBackupToken());
            
            // Older ROS doesn't support 'upload=yes' for HTTP, so we use http-data-file
            const uploadUrl = `http://${serverHost}:${serverPort}/api/mikrotik/upload-backup?token=${backupToken}`;
            
            logger.info(`Running direct upload via /tool/fetch for ${filename}`);
            
            // Execute fetching in background on MikroTik using /execute
            // This prevents the API from hanging if the upload is slow
            const fetchCmd = `/tool fetch url="${uploadUrl}" http-method=post http-data-file="${filename}"`;
            await conn.write('/execute', [`=script=${fetchCmd}`]);
            
            // Cleanup script for the file on MikroTik (optional, maybe wait longer or let user handle)
            // But for now, just tell the user it's processing
            
            return { 
                name: filename, 
                message: 'Backup sedang di-upload dari MikroTik ke Server. Silakan cek Telegram beberapa saat lagi.' 
            };
        } catch (error) {
            logger.error('Failed to generate and push full backup:', error);
            throw error;
        }
    }

    /**
     * Send backup file to Telegram
     */
    async sendToTelegram(filePath, caption = 'MikroTik Backup') {
        try {
            const botToken = getSetting('telegram_bot.bot_token');
            const chatId = getSetting('telegram_bot.backup_chat_id');

            if (!botToken || !chatId) {
                throw new Error('Telegram configuration missing (Token or Chat ID)');
            }

            const form = new FormData();
            form.append('chat_id', chatId);
            form.append('document', fs.createReadStream(filePath));
            form.append('caption', `🛡️ ${caption}\n📅 Date: ${new Date().toLocaleString('id-ID')}`);

            const url = `https://api.telegram.org/bot${botToken}/sendDocument`;
            await axios.post(url, form, { headers: form.getHeaders() });
            
            logger.info(`Backup sent to Telegram: ${path.basename(filePath)}`);
            return true;
        } catch (error) {
            logger.error('Telegram send failed:', error.message);
            throw error;
        }
    }

    /**
     * Initialize/Reload Cron Jobs
     */
    initScheduler() {
        // Stop existing jobs
        Object.values(this.jobs).forEach(j => j.stop());
        this.jobs = {};

        const scheduleType = getSetting('mikrotik_backup_schedule', 'off'); // off, daily, weekly
        let cronExpr = '';

        if (scheduleType === 'daily') {
            cronExpr = '0 1 * * *'; // 01:00 AM daily
        } else if (scheduleType === 'weekly') {
            cronExpr = '0 1 * * 0'; // 01:00 AM every Sunday
        }

        if (cronExpr) {
            this.jobs.backup = cron.schedule(cronExpr, async () => {
                const { dbAll } = require('../services/dbService');
                logger.info(`Starting scheduled MikroTik backup (${scheduleType}) for all active routers...`);
                
                try {
                    const activeRouters = await dbAll('SELECT * FROM routers WHERE is_active = 1');
                    
                    for (const router of activeRouters) {
                        try {
                            logger.info(`Performing scheduled backup for router: ${router.name}`);
                            
                            const secret = await this.exportPppoeSecrets(router);
                            await this.sendToTelegram(secret.filePath, `Scheduled PPPoE Secrets Backup - Router: ${router.name}`);
                            fs.unlinkSync(secret.filePath);

                            const profile = await this.exportPppoeProfiles(router);
                            await this.sendToTelegram(profile.filePath, `Scheduled PPPoE Profiles Backup - Router: ${router.name}`);
                            fs.unlinkSync(profile.filePath);
                        } catch (routerErr) {
                            logger.error(`Scheduled backup failed for router ${router.name}:`, routerErr);
                        }
                    }
                } catch (e) {
                    logger.error('Scheduled backup error during router fetch:', e);
                }
            }, { timezone: "Asia/Jakarta" });
            logger.info(`MikroTik Auto-Backup initialized: ${scheduleType}`);
        }
    }
}

module.exports = new MikrotikBackupService();
