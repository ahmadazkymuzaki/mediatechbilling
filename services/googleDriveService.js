const { google } = require('googleapis');
const logger = require('../config/logger');
const { getSetting } = require('../config/settingsManager');

class GoogleDriveService {
    /**
     * Get authenticated Drive client using OAuth2
     */
    async getDriveClient() {
        try {
            const clientId = getSetting('google_drive.client_id');
            const clientSecret = getSetting('google_drive.client_secret');
            const refreshToken = getSetting('google_drive.refresh_token');

            if (!clientId || !clientSecret || !refreshToken) {
                throw new Error('Konfigurasi Google OAuth2 belum lengkap (Client ID, Secret, atau Refresh Token kosong).');
            }

            const oauth2Client = new google.auth.OAuth2(
                clientId,
                clientSecret,
                'http://localhost:3000' // Redirect URI must match what user registered
            );

            oauth2Client.setCredentials({
                refresh_token: refreshToken
            });

            return google.drive({ version: 'v3', auth: oauth2Client });
        } catch (error) {
            logger.error('Google Drive Auth Error:', error.message);
            throw error;
        }
    }

    /**
     * Upload a file to Google Drive
     * @param {ReadableStream} fileStream 
     * @param {string} fileName 
     * @param {string} folderId 
     */
    async uploadFile(fileStream, fileName, folderId) {
        try {
            const drive = await this.getDriveClient();
            
            const fileMetadata = {
                name: fileName,
                parents: folderId ? [folderId] : []
            };

            const media = {
                mimeType: 'application/zip',
                body: fileStream
            };

            const response = await drive.files.create({
                requestBody: fileMetadata,
                media: media,
                fields: 'id, name',
                supportsAllDrives: true // Penting jika user menggunakan Shared Drive
            });

            logger.info(`File berhasil diunggah ke Google Drive: ${response.data.name} (ID: ${response.data.id})`);
            return response.data;
        } catch (error) {
            logger.error('Google Drive Upload Error:', error.message);
            throw error;
        }
    }

    /**
     * List files in a folder (for rotation)
     */
    async listFiles(folderId, pageSize = 20) {
        try {
            const safeFolderId = String(folderId || '').trim();
            if (!/^[a-zA-Z0-9_-]{1,128}$/.test(safeFolderId)) {
                throw new Error('Folder ID Google Drive tidak valid');
            }
            const drive = await this.getDriveClient();
            const response = await drive.files.list({
                q: `'${safeFolderId}' in parents and trashed = false`,
                fields: 'files(id, name, createdTime)',
                orderBy: 'createdTime desc',
                pageSize: pageSize,
                supportsAllDrives: true,
                includeItemsFromAllDrives: true
            });
            return response.data.files;
        } catch (error) {
            logger.error('Google Drive List Error:', error.message);
            throw error;
        }
    }

    /**
     * Delete a file from Google Drive
     */
    async deleteFile(fileId) {
        try {
            const drive = await this.getDriveClient();
            await drive.files.delete({
                fileId: fileId,
                supportsAllDrives: true
            });
            logger.info(`File berhasil dihapus dari Google Drive: ${fileId}`);
            return true;
        } catch (error) {
            logger.error('Google Drive Delete Error:', error.message);
            throw error;
        }
    }
}

module.exports = new GoogleDriveService();
