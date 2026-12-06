const express = require('express');
const router = express.Router();
const path = require('path');
const fs = require('fs');
const billingManager = require('../config/billing');
const mikrotikService = require('../config/mikrotik');
const logger = require('../config/logger');
const { getSetting, parseStrictBoolean } = require('../config/settingsManager');
const multer = require('multer');
const ExcelJS = require('exceljs');
const { adminAuth } = require('./adminAuth');

// Configure multer for generic file uploads (memory)
const upload = multer({ storage: multer.memoryStorage() });

// Configure multer for package images
const storage = multer.diskStorage({
    destination: function (req, file, cb) {
        const uploadPath = path.join(__dirname, '../public/img/packages');
        if (!fs.existsSync(uploadPath)) {
            fs.mkdirSync(uploadPath, { recursive: true });
        }
        cb(null, uploadPath);
    },
    filename: function (req, file, cb) {
        const uniqueSuffix = Date.now() + '-' + Math.round(Math.random() * 1E9);
        const ext = path.extname(file.originalname).toLowerCase();
        cb(null, file.fieldname + '-' + uniqueSuffix + ext);
    }
});

const fileFilter = (req, file, cb) => {
    if (['image/png', 'image/jpg', 'image/jpeg'].includes(file.mimetype)) {
        cb(null, true);
    } else {
        cb(new Error('Only PNG, JPG, and JPEG files are allowed'), false);
    }
};

const uploadPackageImage = multer({
    storage: storage,
    fileFilter: fileFilter,
    limits: { fileSize: 2 * 1024 * 1024 }
});

// Middleware for app settings
const getAppSettings = (req, res, next) => {
    req.appSettings = {
        companyHeader: getSetting('company_header', 'ISP Monitor'),
        footerInfo: getSetting('footer_info', ''),
        logoFilename: getSetting('logo_filename', 'logo.png'),
        version: '1.0.0'
    };
    next();
};

// Route: List all packages
router.get('/', getAppSettings, async (req, res) => {
    try {
        const packages = await billingManager.getPackages();
        const routers = await billingManager.getRouters();
        res.render('admin/layanan/packages/index', {
            title: 'Kelola Paket Internet',
            packages,
            routers,
            page: 'packages',
            appSettings: req.appSettings
        });
    } catch (error) {
        logger.error('Error loading packages:', error);
        res.status(500).send('Error loading packages');
    }
});

// Route: Create new package
router.post('/', uploadPackageImage.single('package_image'), async (req, res) => {
    try {
        const { name, speed, price, tax_rate, description, pppoe_profile, is_public, show_on_customer, router_id } = req.body;
        const packageData = {
            name: name.trim(),
            speed: speed.trim(),
            price: parseFloat(price),
            tax_rate: parseFloat(tax_rate) >= 0 ? parseFloat(tax_rate) : 0,
            description: description.trim(),
            pppoe_profile: pppoe_profile ? pppoe_profile.trim() : 'default',
            is_public: parseStrictBoolean(is_public, false) ? 1 : 0,
            show_on_customer: parseStrictBoolean(show_on_customer, false) ? 1 : 0,
            router_id: router_id ? parseInt(router_id) : null
        };

        if (req.file) packageData.image_filename = req.file.filename;

        if (!packageData.name || !packageData.speed || !packageData.price) {
            return res.status(400).json({ success: false, message: 'Data tidak lengkap' });
        }

        const newPackage = await billingManager.createPackage(packageData);
        res.json({ success: true, message: 'Paket berhasil ditambahkan', package: newPackage });
    } catch (error) {
        logger.error('Error creating package:', error);
        res.status(500).json({ success: false, message: error.message });
    }
});

// Route: Update package
router.put('/:id', uploadPackageImage.single('package_image'), async (req, res) => {
    try {
        const { id } = req.params;
        const { name, speed, price, tax_rate, description, pppoe_profile, is_public, show_on_customer, router_id } = req.body;
        const packageData = {
            name: name.trim(),
            speed: speed.trim(),
            price: parseFloat(price),
            tax_rate: parseFloat(tax_rate) >= 0 ? parseFloat(tax_rate) : 0,
            description: description.trim(),
            pppoe_profile: pppoe_profile ? pppoe_profile.trim() : 'default',
            is_public: parseStrictBoolean(is_public, false) ? 1 : 0,
            show_on_customer: parseStrictBoolean(show_on_customer, false) ? 1 : 0,
            router_id: router_id ? parseInt(router_id) : null
        };

        if (req.file) packageData.image_filename = req.file.filename;

        const updatedPackage = await billingManager.updatePackage(id, packageData);
        res.json({ success: true, message: 'Paket berhasil diupdate', package: updatedPackage });
    } catch (error) {
        logger.error('Error updating package:', error);
        res.status(500).json({ success: false, message: error.message });
    }
});

// Route: Bulk Delete packages
router.post('/bulk-delete', adminAuth, async (req, res) => {
    try {
        const { ids } = req.body;
        if (!ids || !Array.isArray(ids) || ids.length === 0) {
            return res.status(400).json({ success: false, message: 'Tidak ada paket yang dipilih' });
        }

        const result = await billingManager.deletePackagesBulk(ids);
        res.json({ success: true, message: `${result.count} Paket berhasil dihapus` });
    } catch (error) {
        logger.error('Error bulk deleting packages:', error);
        res.status(500).json({ success: false, message: error.message });
    }
});

// Route: Delete package
router.delete('/:id', async (req, res) => {
    try {
        await billingManager.deletePackage(req.params.id);
        res.json({ success: true, message: 'Paket berhasil dihapus' });
    } catch (error) {
        logger.error('Error deleting package:', error);
        res.status(500).json({ success: false, message: error.message });
    }
});

// API Route: Get PPPoE profiles by router_id (must be before /:id to avoid route clash)
router.get('/profiles/:router_id', async (req, res) => {
    try {
        const routerId = req.params.router_id;
        let routerConfig = null;

        if (routerId !== 'null' && routerId !== '') {
            const routers = await billingManager.getRouters();
            routerConfig = routers.find(r => r.id == routerId);
        }

        const profiles = await mikrotikService.getPPPoEProfiles(routerConfig);
        res.json(profiles);
    } catch (error) {
        logger.error('Error fetching router profiles:', error);
        res.status(500).json({ success: false, message: error.message });
    }
});

// Route: Package Detail View
router.get('/:id', getAppSettings, async (req, res) => {
    try {
        const { id } = req.params;
        const package = await billingManager.getPackageById(parseInt(id));
        if (!package) return res.status(404).send('Paket tidak ditemukan');

        const customers = await billingManager.getCustomersByPackage(parseInt(id));
        res.render('admin/layanan/packages/detail', {
            title: 'Detail Paket',
            package,
            customers,
            page: 'packages',
            appSettings: req.appSettings
        });
    } catch (error) {
        logger.error('Error loading package detail:', error);
        res.status(500).send('Error loading package detail');
    }
});

// API: Get package data for editing
router.get('/api/:id', async (req, res) => {
    try {
        const package = await billingManager.getPackageById(parseInt(req.params.id));
        if (!package) return res.status(404).json({ success: false, message: 'Not found' });
        res.json({ success: true, package });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

// Route: Export Packages XLSX
router.get('/export/packages.xlsx', adminAuth, async (req, res) => {
    try {
        const packages = await billingManager.getPackages();
        const workbook = new ExcelJS.Workbook();
        const worksheet = workbook.addWorksheet('Packages');

        worksheet.columns = [
            { header: 'ID', key: 'id', width: 10 },
            { header: 'Name', key: 'name', width: 30 },
            { header: 'Speed', key: 'speed', width: 20 },
            { header: 'Price', key: 'price', width: 15 },
            { header: 'Tax Rate', key: 'tax_rate', width: 10 },
            { header: 'Description', key: 'description', width: 40 },
            { header: 'PPPoE Profile', key: 'pppoe_profile', width: 20 },
            { header: 'Image Filename', key: 'image_filename', width: 30 },
            { header: 'Public', key: 'is_public', width: 10 },
            { header: 'Customer', key: 'show_on_customer', width: 10 },
            { header: 'Router ID', key: 'router_id', width: 10 }
        ];

        worksheet.getRow(1).font = { bold: true };

        packages.forEach(p => {
            worksheet.addRow({
                id: p.id,
                name: p.name,
                speed: p.speed,
                price: p.price,
                tax_rate: p.tax_rate || 0,
                description: p.description || '',
                pppoe_profile: p.pppoe_profile || 'default',
                image_filename: p.image_filename || '',
                is_public: p.is_public === 1 ? 'Yes' : 'No',
                show_on_customer: p.show_on_customer === 1 ? 'Yes' : 'No',
                router_id: p.router_id || ''
            });
        });

        res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
        res.setHeader('Content-Disposition', 'attachment; filename="packages.xlsx"');
        await workbook.xlsx.write(res);
        res.end();
    } catch (error) {
        logger.error('Error exporting packages XLSX:', error);
        res.status(500).send('Error exporting packages');
    }
});

// Route: Export Packages JSON
router.get('/export/packages.json', adminAuth, async (req, res) => {
    try {
        const packages = await billingManager.getPackages();
        res.setHeader('Content-Type', 'application/json');
        res.setHeader('Content-Disposition', 'attachment; filename="packages.json"');
        res.json(packages);
    } catch (error) {
        logger.error('Error exporting packages JSON:', error);
        res.status(500).send('Error exporting packages');
    }
});

// Route: Import Packages XLSX
router.post('/import/packages/xlsx', adminAuth, upload.single('file'), async (req, res) => {
    try {
        if (!req.file) return res.status(400).json({ success: false, message: 'No file uploaded' });

        const workbook = new ExcelJS.Workbook();
        await workbook.xlsx.load(req.file.buffer);
        const worksheet = workbook.worksheets[0];

        const headerRow = worksheet.getRow(1);
        const colMap = {};
        headerRow.eachCell((cell, colNumber) => {
            const key = String(cell.value || '').toLowerCase().trim();
            if (key) colMap[key] = colNumber;
        });

        // Indonesian Header Support
        const indonesianHeaderMap = {
            'nama': 'name',
            'nama paket': 'name',
            'kecepatan': 'speed',
            'harga': 'price',
            'harga digital': 'price',
            'harga dasar': 'price',
            'ppn': 'tax_rate',
            'tax rate': 'tax_rate',
            'deskripsi': 'description',
            'profile pppoe': 'pppoe_profile',
            'pppoe profile': 'pppoe_profile',
            'gambar': 'image_filename',
            'image filename': 'image_filename',
            'publik': 'is_public',
            'public': 'is_public',
            'tampilkan di pelanggan': 'show_on_customer',
            'customer': 'show_on_customer',
            'router id': 'router_id'
        };

        const unifiedColMap = {};
        Object.keys(colMap).forEach(key => {
            const normalizedKey = indonesianHeaderMap[key] || key;
            unifiedColMap[normalizedKey] = colMap[key];
        });

        let created = 0, updated = 0;
        const rows = [];
        worksheet.eachRow((row, rowNumber) => {
            if (rowNumber === 1) return;
            rows.push(row);
        });

        for (const row of rows) {
            const getVal = (key) => {
                const colNum = unifiedColMap[key];
                return colNum ? row.getCell(colNum).value : null;
            };

            const packageData = {
                name: String(getVal('name') || '').trim(),
                speed: String(getVal('speed') || '').trim(),
                price: parseFloat(getVal('price')) || 0,
                tax_rate: parseFloat(getVal('tax_rate')) || 0,
                description: String(getVal('description') || '').trim(),
                pppoe_profile: String(getVal('pppoe_profile') || 'default').trim(),
                image_filename: String(getVal('image_filename') || '').trim(),
                is_public: String(getVal('is_public') || '').toLowerCase().includes('yes') || getVal('is_public') === 1 ? 1 : 0,
                show_on_customer: String(getVal('show_on_customer') || '').toLowerCase().includes('yes') || getVal('show_on_customer') === 1 ? 1 : 0,
                router_id: parseInt(getVal('router_id')) || null
            };

            if (!packageData.name || !packageData.speed || !packageData.price) continue;

            const excelId = parseInt(getVal('id'));
            let existingPackage = null;

            if (excelId && !isNaN(excelId)) {
                existingPackage = await new Promise((resolve) => {
                    billingManager.db.get("SELECT id FROM packages WHERE id = ?", [excelId], (err, row) => {
                        resolve(row || null);
                    });
                });
            }

            if (existingPackage) {
                await billingManager.updatePackage(existingPackage.id, packageData);
                updated++;
            } else {
                await billingManager.createPackage(packageData);
                created++;
            }
        }

        res.json({ success: true, message: `Import complete: ${created} created, ${updated} updated` });
    } catch (error) {
        logger.error('Error importing packages XLSX:', error);
        res.status(500).json({ success: false, message: error.message });
    }
});

// Route: Import Packages JSON
router.post('/import/packages/json', adminAuth, upload.single('file'), async (req, res) => {
    try {
        if (!req.file) return res.status(400).json({ success: false, message: 'No file uploaded' });

        const data = JSON.parse(req.file.buffer.toString());
        const packages = Array.isArray(data) ? data : (data.packages || []);

        let created = 0, updated = 0;
        for (const p of packages) {
            const packageData = {
                name: String(p.name || '').trim(),
                speed: String(p.speed || '').trim(),
                price: parseFloat(p.price) || 0,
                tax_rate: parseFloat(p.tax_rate) || 0,
                description: String(p.description || '').trim(),
                pppoe_profile: String(p.pppoe_profile || 'default').trim(),
                image_filename: String(p.image_filename || '').trim(),
                is_public: p.is_public === 1 || p.is_public === '1' || p.is_public === true || String(p.is_public).toLowerCase() === 'yes' ? 1 : 0,
                show_on_customer: p.show_on_customer === 1 || p.show_on_customer === '1' || p.show_on_customer === true || String(p.show_on_customer).toLowerCase() === 'yes' ? 1 : 0,
                router_id: p.router_id ? parseInt(p.router_id) : null
            };

            if (!packageData.name || !packageData.speed || !packageData.price) continue;

            const jsonId = parseInt(p.id);
            let existingPackage = null;

            if (jsonId && !isNaN(jsonId)) {
                existingPackage = await new Promise((resolve) => {
                    billingManager.db.get("SELECT id FROM packages WHERE id = ?", [jsonId], (err, row) => {
                        resolve(row || null);
                    });
                });
            }

            if (existingPackage) {
                await billingManager.updatePackage(existingPackage.id, packageData);
                updated++;
            } else {
                await billingManager.createPackage(packageData);
                created++;
            }
        }

        res.json({ success: true, message: `Import complete: ${created} created, ${updated} updated` });
    } catch (error) {
        logger.error('Error importing packages JSON:', error);
        res.status(500).json({ success: false, message: error.message });
    }
});



module.exports = router;
