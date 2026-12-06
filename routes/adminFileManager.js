const express = require('express');
const router = express.Router();
const fs = require('fs').promises;
const path = require('path');
const crypto = require('crypto');
const multer = require('multer');
const { adminAuth } = require('./adminAuth');
const autoFileBackupService = require('../services/autoFileBackupService');
const { getSetting, getBooleanSetting, parseStrictBoolean, updateSetting, clearSettingsCache } = require('../config/settingsManager');
const { safePathResolve } = require('../utils/securityConfig');

// Configuration
const UPLOADS_BASE_PATH = path.resolve(__dirname, '../public/uploads');
const ALLOWED_UPLOAD_EXT = new Set(['.jpg', '.jpeg', '.png', '.webp', '.gif', '.pdf', '.txt', '.csv', '.xlsx', '.xls', '.zip', '.json']);

// Setup Multer for file uploads
const storage = multer.diskStorage({
    destination: async (req, file, cb) => {
        const relativePath = typeof req.query.path === 'string' ? req.query.path : '';
        const targetPath = safePathResolve(UPLOADS_BASE_PATH, relativePath);
        
        // Security check using path boundary
        if (!targetPath) {
            return cb(new Error('Invalid path'));
        }
        
        try {
            await fs.mkdir(targetPath, { recursive: true });
            cb(null, targetPath);
        } catch (err) {
            cb(err);
        }
    },
    filename: (req, file, cb) => {
        const safeBase = path.basename(String(file.originalname || 'file')).replace(/[^a-zA-Z0-9._-]/g, '_');
        const uniqueSuffix = Date.now() + '-' + crypto.randomBytes(4).toString('hex');
        cb(null, uniqueSuffix + '-' + safeBase);
    }
});

const upload = multer({
    storage: storage,
    limits: { fileSize: 25 * 1024 * 1024 },
    fileFilter: (req, file, cb) => {
        const ext = path.extname(String(file.originalname || '')).toLowerCase();
        if (!ALLOWED_UPLOAD_EXT.has(ext)) {
            return cb(new Error('Tipe file tidak diizinkan untuk keamanan'));
        }
        cb(null, true);
    }
});

/**
 * Helper to format file size
 */
function formatSize(bytes) {
    if (bytes === 0) return '0 Bytes';
    const k = 1024;
    const sizes = ['Bytes', 'KB', 'MB', 'GB', 'TB'];
    const i = Math.floor(Math.log(bytes) / Math.log(k));
    return parseFloat((bytes / Math.pow(k, i)).toFixed(2)) + ' ' + sizes[i];
}

/**
 * GET: Backup Settings
 */
router.get('/backup-settings', adminAuth, async (req, res) => {
    try {
        const rawSecret = getSetting('google_drive.client_secret', '');
        const rawRefresh = getSetting('google_drive.refresh_token', '');
        const settings = {
            enabled: getBooleanSetting('google_drive.enabled', false),
            folder_id: getSetting('google_drive.folder_id', ''),
            client_id: getSetting('google_drive.client_id', ''),
            client_secret: rawSecret ? '********' : '',
            refresh_token: rawRefresh ? '********' : '',
            has_client_secret: Boolean(rawSecret),
            has_refresh_token: Boolean(rawRefresh),
            retention_count: getSetting('google_drive.retention_count', 7),
            schedule: getSetting('google_drive.schedule', '0 2 * * *'),
            last_backup_status: getSetting('google_drive.last_backup_status', 'Never'),
            last_backup_time: getSetting('google_drive.last_backup_time', ''),
            last_backup_message: getSetting('google_drive.last_backup_message', '')
        };
        res.json(settings);
    } catch (error) {
        res.status(500).json({ success: false, message: 'Gagal memuat pengaturan backup' });
    }
});

/**
 * POST: Update Backup Settings
 */
router.post('/backup-settings', adminAuth, async (req, res) => {
    try {
        const { enabled, folder_id, client_id, client_secret, refresh_token, retention_count, schedule } = req.body;
        
        await updateSetting('google_drive.enabled', parseStrictBoolean(enabled, false));
        await updateSetting('google_drive.folder_id', folder_id);
        await updateSetting('google_drive.client_id', client_id);
        if (client_secret && !/^\*+$/.test(String(client_secret).trim())) {
            await updateSetting('google_drive.client_secret', client_secret);
        }
        if (refresh_token && !/^\*+$/.test(String(refresh_token).trim())) {
            await updateSetting('google_drive.refresh_token', refresh_token);
        }
        await updateSetting('google_drive.retention_count', parseInt(retention_count) || 7);
        await updateSetting('google_drive.schedule', schedule || '0 2 * * *');
        clearSettingsCache();
        
        const scheduledTasks = require('../config/scheduledTasks');
        scheduledTasks.reinitBackupTask();

        res.json({ success: true, message: 'Pengaturan berhasil disimpan' });
    } catch (error) {
        console.error('Save Settings Error:', error);
        res.status(500).json({ success: false, message: error.message });
    }
});

/**
 * POST: Trigger Manual Backup
 */
router.post('/backup-trigger', adminAuth, async (req, res) => {
    try {
        const result = await autoFileBackupService.performBackup(true);
        res.json(result);
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

/**
 * GET: File Manager UI
 */
router.get('/', adminAuth, async (req, res) => {
    try {
        const requestedPath = typeof req.query.path === 'string' ? req.query.path : '';
        const targetPath = safePathResolve(UPLOADS_BASE_PATH, requestedPath);

        // Security: Prevent path traversal
        if (!targetPath) {
            return res.status(403).render('error', { 
                message: 'Akses Ditolak: Path traversal terdeteksi.',
                error: {} 
            });
        }

        // Ensure directory exists
        try {
            const stats = await fs.stat(targetPath);
            if (!stats.isDirectory()) {
                throw new Error('Not a directory');
            }
        } catch (err) {
            // If not found or not a directory, fallback to base
            return res.redirect('/admin/file-manager');
        }

        const items = await fs.readdir(targetPath);
        const fileList = [];

        for (const item of items) {
            const itemPath = path.join(targetPath, item);
            const stats = await fs.stat(itemPath);
            const isDirectory = stats.isDirectory();

            fileList.push({
                name: item,
                type: isDirectory ? 'folder' : 'file',
                size: isDirectory ? '-' : formatSize(stats.size),
                extension: isDirectory ? '' : path.extname(item).toLowerCase(),
                createdAt: stats.birthtime,
                relativePath: path.relative(UPLOADS_BASE_PATH, itemPath).replace(/\\/g, '/')
            });
        }

        // Sort: Folders first, then alphabetically
        fileList.sort((a, b) => {
            if (a.type === b.type) return a.name.localeCompare(b.name);
            return a.type === 'folder' ? -1 : 1;
        });

        // Breadcrumbs logic
        const pathParts = requestedPath.split('/').filter(p => p);
        const breadcrumbs = [{ name: 'Home', url: '/admin/file-manager' }];
        let currentUrl = '/admin/file-manager?path=';
        pathParts.forEach((part, index) => {
            currentUrl += part;
            breadcrumbs.push({ name: part, url: currentUrl });
            if (index < pathParts.length - 1) currentUrl += '/';
        });

        res.render('admin/tools/file-manager', {
            title: 'File Manager',
            currentPath: requestedPath,
            breadcrumbs,
            files: fileList,
            error: null
        });

    } catch (error) {
        console.error('File Manager Error:', error);
        res.status(500).render('error', { 
            message: 'Terjadi kesalahan pada File Manager',
            error: process.env.NODE_ENV === 'development' ? error : {}
        });
    }
});

/**
 * POST: Upload File
 */
router.post('/upload', adminAuth, upload.array('files'), async (req, res) => {
    try {
        const requestedPath = typeof req.query.path === 'string' ? req.query.path : '';
        const resolved = safePathResolve(UPLOADS_BASE_PATH, requestedPath);
        const safeRel = resolved ? path.relative(UPLOADS_BASE_PATH, resolved).replace(/\\/g, '/') : '';
        res.redirect(`/admin/file-manager?path=${encodeURIComponent(safeRel)}`);
    } catch (error) {
        console.error('Upload Error:', error);
        res.status(500).json({ success: false, message: 'Gagal mengunggah file' });
    }
});

/**
 * DELETE: Remove File or Folder
 */
router.delete('/delete', adminAuth, async (req, res) => {
    try {
        const { itemPath } = req.body;
        if (!itemPath || typeof itemPath !== 'string') return res.status(400).json({ success: false, message: 'Path diperlukan' });

        const targetPath = safePathResolve(UPLOADS_BASE_PATH, itemPath);

        // Security check: reject outside UPLOADS_BASE_PATH or root dir itself
        if (!targetPath || targetPath === UPLOADS_BASE_PATH) {
            return res.status(403).json({ success: false, message: 'Akses Ditolak' });
        }

        const stats = await fs.stat(targetPath);
        if (stats.isDirectory()) {
            await fs.rm(targetPath, { recursive: true, force: true });
        } else {
            await fs.unlink(targetPath);
        }

        res.json({ success: true, message: 'Berhasil dihapus' });
    } catch (error) {
        console.error('Delete Error:', error);
        res.status(500).json({ success: false, message: error.message });
    }
});

module.exports = router;
