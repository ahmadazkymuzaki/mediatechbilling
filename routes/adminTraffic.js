const express = require('express');
const router = express.Router();
const billingManager = require('../config/billing');
const usageService = require('../services/usageService');
const logger = require('../config/logger');
const { dbAll, dbGet } = require('../services/dbService');

// Format Bytes to human readable
function formatBytes(bytes) {
    if (bytes === 0) return '0 Bytes';
    const k = 1024;
    const sizes = ['Bytes', 'KB', 'MB', 'GB', 'TB'];
    const i = Math.floor(Math.log(bytes) / Math.log(k));
    return parseFloat((bytes / Math.pow(k, i)).toFixed(2)) + ' ' + sizes[i];
}

// 1. Render Traffic View Dashboard
router.get('/traffic', async (req, res) => {
    try {
        // Fetch simple summary
        const now = new Date();
        const year = now.getFullYear();
        const month = now.getMonth() + 1;

        const summary = await dbGet(`
            SELECT 
                SUM(download_mb) as total_dl_mb, 
                SUM(upload_mb) as total_ul_mb 
            FROM customer_usage 
            WHERE year = ? AND month = ?
        `, [year, month]);

        res.render('admin/network/traffic', {
            path: '/admin/network/traffic',
            totalDownload: summary?.total_dl_mb ? (summary.total_dl_mb / 1024).toFixed(2) + ' GB' : '0 GB',
            totalUpload: summary?.total_ul_mb ? (summary.total_ul_mb / 1024).toFixed(2) + ' GB' : '0 GB',
            currentMonth: new Date().toLocaleString('id-ID', { month: 'long', year: 'numeric' })
        });
    } catch (error) {
        logger.error(`Error loading traffic view: ${error.message}`);
        res.status(500).send('Internal Server Error');
    }
});

// 2. Fetch Traffic Data (JSON for DataTables)
router.get('/traffic/api/data', async (req, res) => {
    try {
        const now = new Date();
        const year = req.query.year || now.getFullYear();
        const month = req.query.month || now.getMonth() + 1;

        const query = `
            SELECT 
                c.id, 
                c.name, 
                c.pppoe_username, 
                c.status,
                p.name as package_name,
                p.price,
                cu.download_mb, 
                cu.upload_mb, 
                cu.last_updated
            FROM customers c
            LEFT JOIN customer_usage cu ON c.id = cu.customer_id AND cu.year = ? AND cu.month = ?
            LEFT JOIN packages p ON c.package_id = p.id
            WHERE c.status != 'deleted' AND c.pppoe_username IS NOT NULL AND c.pppoe_username != ''
            ORDER BY (COALESCE(cu.download_mb, 0) + COALESCE(cu.upload_mb, 0)) DESC
        `;

        const data = await dbAll(query, [year, month]);
        
        const normalizeUtcIso = (ts) => {
            if (!ts) return '-';
            const s = String(ts).trim();
            if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(s)) {
                return s.replace(' ', 'T') + 'Z';
            }
            return s;
        };

        // Transform the data slightly if needed
        const formattedData = data.map(item => ({
            id: item.id,
            name: item.name,
            pppoe_username: item.pppoe_username,
            package_name: item.package_name || '-',
            status: item.status,
            download_val: item.download_mb || 0,
            upload_val: item.upload_mb || 0,
            download_formatted: item.download_mb ? (item.download_mb > 1024 ? (item.download_mb/1024).toFixed(2) + ' GB' : item.download_mb.toFixed(2) + ' MB') : '0 MB',
            upload_formatted: item.upload_mb ? (item.upload_mb > 1024 ? (item.upload_mb/1024).toFixed(2) + ' GB' : item.upload_mb.toFixed(2) + ' MB') : '0 MB',
            total_formatted: ((item.download_mb || 0) + (item.upload_mb || 0)) > 1024 ? (((item.download_mb || 0) + (item.upload_mb || 0))/1024).toFixed(2) + ' GB' : ((item.download_mb || 0) + (item.upload_mb || 0)).toFixed(2) + ' MB',
            last_updated: normalizeUtcIso(item.last_updated)
        }));

        res.json({ data: formattedData });
    } catch (error) {
        logger.error(`Error fetching traffic data: ${error.message}`);
        res.status(500).json({ error: error.message });
    }
});

// 3. Manual Sync (Trigger usageService)
router.post('/traffic/api/sync', async (req, res) => {
    try {
        await usageService.collectAllUsage();
        res.json({ success: true, message: 'Sinkronisasi traffic berhasil diselesaikan.' });
    } catch (error) {
        logger.error(`Error manual syncing traffic: ${error.message}`);
        res.status(500).json({ success: false, message: error.message });
    }
});

module.exports = router;
