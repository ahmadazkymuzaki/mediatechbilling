const express = require('express');
const router = express.Router();
const { adminAuth } = require('./adminAuth');
const mikrotikBackupService = require('../services/mikrotikBackupService');
const { getSettingsWithCache, updateSetting } = require('../config/settingsManager');
const { getVersionInfo, getVersionBadge } = require('../config/version-utils');
const logger = require('../config/logger');
const fs = require('fs');

// GET: Backup Page
router.get('/mikrotik/backup', adminAuth, async (req, res) => {
    const settings = getSettingsWithCache();
    const { dbAll } = require('../services/dbService');
    const activeRouters = await dbAll('SELECT * FROM routers WHERE is_active = 1');
    
    res.render('admin/mikrotik/backup', {
        settings,
        activeRouters,
        page: 'mikrotik-backup',
        versionInfo: getVersionInfo(),
        versionBadge: getVersionBadge()
    });
});

// POST: Trigger Manual Backup
router.post('/mikrotik/backup/trigger', adminAuth, async (req, res) => {
    const { type, router_id } = req.body; // 'secrets', 'profiles', 'full', router_id
    const { dbGet } = require('../services/dbService');
    
    try {
        let routerConfig = null;
        if (router_id) {
            routerConfig = await dbGet('SELECT * FROM routers WHERE id = ?', [router_id]);
        }
        
        const rName = routerConfig ? routerConfig.name : 'Default';
        let result = null;
        
        if (type === 'secrets') {
            const { filePath, filename } = await mikrotikBackupService.exportPppoeSecrets(routerConfig);
            await mikrotikBackupService.sendToTelegram(filePath, `Manual PPPoE Secrets Backup - Router: ${rName}`);
            if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
            result = { success: true, message: `Backup Secrets (${rName}) berhasil dikirim ke Telegram: ${filename}` };
        } else if (type === 'profiles') {
            const { filePath, filename } = await mikrotikBackupService.exportPppoeProfiles(routerConfig);
            await mikrotikBackupService.sendToTelegram(filePath, `Manual PPPoE Profiles Backup - Router: ${rName}`);
            if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
            result = { success: true, message: `Backup Profiles (${rName}) berhasil dikirim ke Telegram: ${filename}` };
        } else if (type === 'full') {
            const { name } = await mikrotikBackupService.generateFullBackup(routerConfig);
            result = { success: true, message: `Backup Binari (${rName}) berhasil dibuat di MikroTik: ${name}. Silakan download manual via Winbox.` };
        } else {
            throw new Error('Tipe backup tidak valid');
        }
        res.json(result);
    } catch (error) {
        logger.error(`Manual backup error (${type}):`, error);
        res.json({ success: false, message: error.message });
    }
});

// POST: Update Settings
router.post('/mikrotik/backup/settings', adminAuth, async (req, res) => {
    try {
        const { schedule, bot_token, chat_id } = req.body;
        
        await updateSetting('mikrotik_backup_schedule', schedule);
        await updateSetting('telegram_bot.bot_token', bot_token);
        await updateSetting('telegram_bot.backup_chat_id', chat_id);
        
        // Reload scheduler
        mikrotikBackupService.initScheduler();
        
        res.json({ success: true, message: 'Pengaturan backup berhasil disimpan' });
    } catch (error) {
        res.json({ success: false, message: error.message });
    }
});

module.exports = router;
