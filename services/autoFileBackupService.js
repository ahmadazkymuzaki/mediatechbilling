const fs = require('fs');
const path = require('path');
const archiver = require('../utils/archiverCompat');
const googleDriveService = require('./googleDriveService');
const logger = require('../config/logger');
const { getSetting, updateSetting } = require('../config/settingsManager');

const UPLOADS_DIR = path.join(process.cwd(), 'public/uploads');
const TEMP_BACKUP_DIR = path.join(process.cwd(), 'tmp/backups');

class AutoFileBackupService {
    constructor() {
        this.ensureDir();
    }

    ensureDir() {
        if (!fs.existsSync(TEMP_BACKUP_DIR)) {
            fs.mkdirSync(TEMP_BACKUP_DIR, { recursive: true });
        }
    }

    /**
     * Perform the backup process
     * @param {boolean} isManual Whether this is a manual trigger
     */
    async performBackup(isManual = false) {
        const startTime = new Date();
        const dateStr = startTime.toISOString().replace(/[:.]/g, '-');
        const zipName = `Uploads_Backup_${dateStr}.zip`;
        const zipPath = path.join(TEMP_BACKUP_DIR, zipName);
        
        try {
            const enabled = getSetting('google_drive.enabled', false);
            const folderId = getSetting('google_drive.folder_id');
            const retention = parseInt(getSetting('google_drive.retention_count', 7));

            if (!isManual && !enabled) {
                logger.info('Auto-backup Google Drive dinonaktifkan.');
                return { success: false, message: 'Auto-backup dinonaktifkan.' };
            }

            if (!folderId) {
                throw new Error('ID Folder Google Drive belum dikonfigurasi.');
            }

            logger.info(`Memulai backup ke Google Drive: ${zipName}`);

            // 1. Create ZIP
            await new Promise((resolve, reject) => {
                const output = fs.createWriteStream(zipPath);
                const archive = archiver('zip', { zlib: { level: 9 } });

                output.on('close', () => resolve());
                archive.on('error', (err) => reject(err));

                archive.pipe(output);
                
                // Add public/uploads folder to archive
                if (fs.existsSync(UPLOADS_DIR)) {
                    archive.directory(UPLOADS_DIR, 'uploads');
                } else {
                    logger.warn('Folder uploads tidak ditemukan, membuat archive kosong.');
                }
                
                archive.finalize();
            });

            // 2. Upload to Google Drive
            const fileStream = fs.createReadStream(zipPath);
            await googleDriveService.uploadFile(fileStream, zipName, folderId);

            // 3. Cleanup temp file
            if (fs.existsSync(zipPath)) {
                fs.unlinkSync(zipPath);
            }

            // 4. Handle Rotation
            await this.handleRotation(folderId, retention);

            // 5. Update Status
            const endTime = new Date();
            const duration = ((endTime - startTime) / 1000).toFixed(2);
            
            await updateSetting('google_drive.last_backup_status', 'Success');
            await updateSetting('google_drive.last_backup_time', endTime.toISOString());
            await updateSetting('google_drive.last_backup_message', `Berhasil dalam ${duration} detik.`);

            logger.info(`Backup Google Drive selesai: ${zipName} (${duration}s)`);
            return { success: true, message: 'Backup berhasil diunggah ke Google Drive.' };

        } catch (error) {
            logger.error('AutoFileBackup Error:', error.message);
            
            // Cleanup on error
            if (fs.existsSync(zipPath)) {
                fs.unlinkSync(zipPath);
            }

            await updateSetting('google_drive.last_backup_status', 'Failed');
            await updateSetting('google_drive.last_backup_time', new Date().toISOString());
            await updateSetting('google_drive.last_backup_message', error.message);

            return { success: false, message: error.message };
        }
    }

    /**
     * Delete old backups based on retention setting
     */
    async handleRotation(folderId, retention) {
        try {
            const files = await googleDriveService.listFiles(folderId, 50);
            
            // Filter only Uploads_Backup_*.zip files
            const backupFiles = files.filter(f => f.name.startsWith('Uploads_Backup_') && f.name.endsWith('.zip'));
            
            if (backupFiles.length > retention) {
                const filesToDelete = backupFiles.slice(retention);
                for (const file of filesToDelete) {
                    logger.info(`Menghapus backup lama (rotasi): ${file.name}`);
                    await googleDriveService.deleteFile(file.id);
                }
            }
        } catch (error) {
            logger.error('Rotation Error:', error.message);
            // Don't fail the whole backup process if rotation fails
        }
    }
}

module.exports = new AutoFileBackupService();
