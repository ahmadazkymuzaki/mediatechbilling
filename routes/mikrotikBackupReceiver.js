const express = require('express');
const { getClientIp } = require('../utils/ipSecurityUtils');
const router = express.Router();
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const logger = require('../config/logger');
const mikrotikBackupService = require('../services/mikrotikBackupService');
const { getMikrotikBackupToken, timingSafeEqualStr, safePathResolve } = require('../utils/securityConfig');

const backupUploadDir = path.resolve('tmp/backups/uploads');
const backupTargetDir = path.resolve('tmp/backups');
if (!fs.existsSync(backupUploadDir)) fs.mkdirSync(backupUploadDir, { recursive: true });
if (!fs.existsSync(backupTargetDir)) fs.mkdirSync(backupTargetDir, { recursive: true });

const upload = multer({
    dest: backupUploadDir,
    limits: { fileSize: 50 * 1024 * 1024 }
});

// POST: Direct upload from MikroTik /tool/fetch (requires backup token)
router.post('/mikrotik/upload-backup', upload.single('file'), async (req, res) => {
    let tempPath = req.file ? req.file.path : null;
    let targetPath = null;
    try {
        const providedToken = req.headers['x-backup-token'] || req.query.token || req.body?.token;
        const expectedToken = getMikrotikBackupToken();
        if (!providedToken || !timingSafeEqualStr(String(providedToken), expectedToken)) {
            logger.warn(`[MIKROTIK-BACKUP] Unauthorized upload attempt from ${getClientIp(req)}`);
            return res.status(401).send('Unauthorized');
        }

        if (!req.file) return res.status(400).send('No file uploaded');
        
        const { router_name, caption } = req.body;
        const baseName = path.basename(String(req.file.originalname || '')).replace(/[^a-zA-Z0-9._-]/g, '_');
        const safeFileName = baseName || `Backup_${Date.now()}.backup`;
        targetPath = safePathResolve(backupTargetDir, safeFileName);
        if (!targetPath) {
            return res.status(400).send('Invalid filename');
        }
        
        // Move to final backup dir
        fs.renameSync(tempPath, targetPath);
        tempPath = null;
        
        logger.info(`Received backup file from MikroTik (${router_name}): ${safeFileName}`);
        
        // Send to Telegram
        await mikrotikBackupService.sendToTelegram(targetPath, caption || `Full Binary Backup - Router: ${router_name || 'Unknown'}`);
        
        res.send('OK');
    } catch (error) {
        logger.error('MikroTik backup upload error:', error);
        res.status(500).send('Internal Server Error');
    } finally {
        if (tempPath && fs.existsSync(tempPath)) fs.unlink(tempPath, () => {});
        if (targetPath && fs.existsSync(targetPath)) fs.unlink(targetPath, () => {});
    }
});

module.exports = router;
