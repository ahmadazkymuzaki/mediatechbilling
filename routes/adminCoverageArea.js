const express = require('express');
const router = express.Router();
const coverageAreaService = require('../services/coverageAreaService');
const logger = require('../config/logger');

const ExcelJS = require('exceljs');
const multer = require('multer');
const { getSetting } = require('../config/settingsManager');
const upload = multer();

// GET: Display all coverage areas
router.get('/', async (req, res) => {
    try {
        const areas = await coverageAreaService.getAll();
        res.render('admin/layanan/coverage/index', {
            areas,
            title: 'Coverage Area Management'
        });
    } catch (error) {
        logger.error('[Coverage] List error:', error);
        res.status(500).send('Error loading coverage areas');
    }
});

// GET: Export coverage areas to XLSX
router.get('/export/xlsx', async (req, res) => {
    try {
        const areas = await coverageAreaService.getAll();
        const workbook = new ExcelJS.Workbook();
        const worksheet = workbook.addWorksheet('Coverage Areas');

        worksheet.columns = [
            { header: 'ID', key: 'id', width: 10 },
            { header: 'Nama Area', key: 'name', width: 30 },
            { header: 'Kode Area', key: 'code', width: 15 },
            { header: 'Deskripsi', key: 'description', width: 40 },
            { header: 'Latitude', key: 'latitude', width: 15 },
            { header: 'Longitude', key: 'longitude', width: 15 },
            { header: 'Radius (Meter)', key: 'radius_meters', width: 15 }
        ];

        // Style header
        worksheet.getRow(1).font = { bold: true };
        worksheet.getRow(1).fill = {
            type: 'pattern',
            pattern: 'solid',
            fgColor: { argb: 'FFE0E0E0' }
        };

        areas.forEach(area => {
            worksheet.addRow({
                id: area.id,
                name: area.name,
                code: area.code || '',
                description: area.description || '',
                latitude: area.latitude || '',
                longitude: area.longitude || '',
                radius_meters: area.radius_meters || 100
            });
        });

        res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
        res.setHeader('Content-Disposition', 'attachment; filename=coverage_areas.xlsx');

        await workbook.xlsx.write(res);
        res.end();
    } catch (error) {
        logger.error('[Coverage] Export XLSX error:', error);
        res.status(500).send('Error exporting coverage areas');
    }
});

// GET: Export coverage areas to JSON
router.get('/export/json', async (req, res) => {
    try {
        const areas = await coverageAreaService.getAll();
        res.setHeader('Content-Type', 'application/json');
        res.setHeader('Content-Disposition', 'attachment; filename=coverage_areas.json');
        res.json(areas);
    } catch (error) {
        logger.error('[Coverage] Export JSON error:', error);
        res.status(500).send('Error exporting coverage areas');
    }
});

// POST: Import coverage areas from XLSX
router.post('/import/xlsx', upload.single('file'), async (req, res) => {
    try {
        if (!req.file) return res.status(400).json({ success: false, message: 'No file uploaded' });

        const workbook = new ExcelJS.Workbook();
        await workbook.xlsx.load(req.file.buffer);
        const worksheet = workbook.getWorksheet(1);

        const headerMap = {
            'nama area': 'name',
            'kode area': 'code',
            'deskripsi': 'description',
            'latitude': 'latitude',
            'longitude': 'longitude',
            'radius (meter)': 'radius_meters',
            'radius': 'radius_meters',
            'name': 'name',
            'code': 'code',
            'description': 'description',
            'radius_meters': 'radius_meters'
        };

        const indonesianHeaderMap = {};
        const firstRow = worksheet.getRow(1);
        firstRow.eachCell((cell, colNumber) => {
            const header = String(cell.value || '').toLowerCase().trim();
            if (headerMap[header]) {
                indonesianHeaderMap[headerMap[header]] = colNumber;
            }
        });

        const getVal = (row, key) => {
            const col = indonesianHeaderMap[key];
            return col ? (row.getCell(col).value ?? '') : '';
        };

        const existingAreas = await coverageAreaService.getAll();
        const existingMap = {};
        existingAreas.forEach(a => {
            existingMap[a.name.toLowerCase().trim()] = a.id;
            if (a.code) existingMap[a.code.toLowerCase().trim()] = a.id;
        });

        let created = 0, updated = 0;
        const rows = [];
        worksheet.eachRow((row, rowNumber) => {
            if (rowNumber === 1) return;
            rows.push(row);
        });

        for (const row of rows) {
            const name = String(getVal(row, 'name') || '').trim();
            const code = String(getVal(row, 'code') || '').trim();
            if (!name) continue;

            const areaData = {
                name,
                code: code || null,
                description: String(getVal(row, 'description') || '').trim(),
                latitude: getVal(row, 'latitude') ? Number(getVal(row, 'latitude')) : null,
                longitude: getVal(row, 'longitude') ? Number(getVal(row, 'longitude')) : null,
                radius_meters: getVal(row, 'radius_meters') ? Number(getVal(row, 'radius_meters')) : 100
            };

            const existingId = existingMap[name.toLowerCase()] || (code ? existingMap[code.toLowerCase()] : null);

            if (existingId) {
                await coverageAreaService.update(existingId, areaData);
                updated++;
            } else {
                await coverageAreaService.create(areaData);
                created++;
            }
        }

        res.json({ success: true, message: `Import berhasil: ${created} baru, ${updated} diperbarui` });
    } catch (error) {
        logger.error('[Coverage] Import XLSX error:', error);
        res.status(500).json({ success: false, message: error.message });
    }
});

// POST: Import coverage areas from JSON
router.post('/import/json', upload.single('file'), async (req, res) => {
    try {
        if (!req.file) return res.status(400).json({ success: false, message: 'No file uploaded' });

        const data = JSON.parse(req.file.buffer.toString());
        const items = Array.isArray(data) ? data : (data.areas || []);

        const existingAreas = await coverageAreaService.getAll();
        const existingMap = {};
        existingAreas.forEach(a => {
            existingMap[a.name.toLowerCase().trim()] = a.id;
            if (a.code) existingMap[a.code.toLowerCase().trim()] = a.id;
        });

        let created = 0, updated = 0;
        for (const item of items) {
            const name = String(item.name || '').trim();
            const code = String(item.code || '').trim();
            if (!name) continue;

            const areaData = {
                name,
                code: code || null,
                description: String(item.description || '').trim(),
                latitude: item.latitude ? Number(item.latitude) : null,
                longitude: item.longitude ? Number(item.longitude) : null,
                radius_meters: item.radius_meters ? Number(item.radius_meters) : 100
            };

            const existingId = existingMap[name.toLowerCase()] || (code ? existingMap[code.toLowerCase()] : null);

            if (existingId) {
                await coverageAreaService.update(existingId, areaData);
                updated++;
            } else {
                await coverageAreaService.create(areaData);
                created++;
            }
        }

        res.json({ success: true, message: `Import berhasil: ${created} baru, ${updated} diperbarui` });
    } catch (error) {
        logger.error('[Coverage] Import JSON error:', error);
        res.status(500).json({ success: false, message: error.message });
    }
});

// GET: Get all areas as JSON for map
router.get('/api', async (req, res) => {
    try {
        const areas = await coverageAreaService.getAll();
        res.json({ success: true, data: areas });
    } catch (error) {
        logger.error('[Coverage] API List error:', error);
        res.status(500).json({ success: false, message: error.message });
    }
});

// POST: Create new area
router.post('/api', async (req, res) => {
    try {
        const result = await coverageAreaService.create(req.body);
        res.json({ success: true, message: 'Area berhasil dibuat', data: result });
    } catch (error) {
        logger.error('[Coverage] API Create error:', error);
        res.status(500).json({ success: false, message: error.message });
    }
});

// PUT: Update existing area
router.put('/api/:id', async (req, res) => {
    try {
        const result = await coverageAreaService.update(req.params.id, req.body);
        res.json({ success: true, message: 'Area berhasil diperbarui', data: result });
    } catch (error) {
        logger.error('[Coverage] API Update error:', error);
        res.status(500).json({ success: false, message: error.message });
    }
});

// POST: Bulk delete areas
router.post('/api/bulk-delete', async (req, res) => {
    try {
        const { ids } = req.body;
        if (!ids || !Array.isArray(ids) || ids.length === 0) {
            return res.status(400).json({ success: false, message: 'Tidak ada area yang dipilih' });
        }
        
        const result = await coverageAreaService.deleteBulk(ids);
        res.json({ success: true, message: `${result.count} Area berhasil dihapus` });
    } catch (error) {
        logger.error('[Coverage] API Bulk Delete error:', error);
        res.status(500).json({ success: false, message: error.message });
    }
});

// DELETE: Delete area
router.delete('/api/:id', async (req, res) => {
    try {
        await coverageAreaService.delete(req.params.id);
        res.json({ success: true, message: 'Area berhasil dihapus' });
    } catch (error) {
        logger.error('[Coverage] API Delete error:', error);
        res.status(500).json({ success: false, message: error.message });
    }
});
// POST: Broadcast WhatsApp to all customers in an area
router.post('/api/:id/broadcast', async (req, res) => {
    try {
        const areaId = req.params.id;
        const { message } = req.body;
        
        if (!message) {
            return res.status(400).json({ success: false, message: 'Pesan tidak boleh kosong' });
        }

        const dbService = require('../services/dbService');
        const whatsappNotifications = require('../config/whatsapp-notifications');

        // Get area info
        const area = await dbService.dbGet('SELECT name FROM coverage_areas WHERE id = ?', [areaId]);
        if (!area) return res.status(404).json({ success: false, message: 'Wilayah tidak ditemukan' });

        // Get all active customers in this area with valid phone numbers
        const customers = await dbService.dbAll(`
            SELECT name, phone FROM customers 
            WHERE coverage_area_id = ? AND status != 'terminated' AND phone IS NOT NULL AND phone != ''
        `, [areaId]);

        if (customers.length === 0) {
            return res.status(400).json({ success: false, message: 'Tidak ada pelanggan aktif dengan nomor WA di wilayah ini' });
        }

        // Process broadcasts asynchronously (fire and forget)
        let successCount = 0;
        
        // Loop over each customer and send msg
        for (const cust of customers) {
            // Replace templates
            let fixMsg = message
                .replace(/{{nama}}/ig, cust.name)
                .replace(/{{area}}/ig, area.name);

            // Send via WA
            await whatsappNotifications.sendText(cust.phone, fixMsg);

            // Dynamic delay from settings (in seconds, convert to ms)
            const broadcastDelay = parseFloat(getSetting('whatsapp_rate_limit.delayBetweenMessages', 2)) * 1000;
            await new Promise(r => setTimeout(r, broadcastDelay)); 
            
            successCount++;
        }

        logger.info(`[Broadcast] Sent ${successCount} messages to area ${area.name}`);
        res.json({ success: true, message: `Berhasil memulai pengiriman ke ${successCount} pelanggan.` });
    } catch (error) {
        logger.error('[Coverage] API Broadcast error:', error);
        res.status(500).json({ success: false, message: error.message });
    }
});

module.exports = router;
