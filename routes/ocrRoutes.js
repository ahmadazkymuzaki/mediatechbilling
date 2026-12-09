const express = require('express');
const { getClientIp } = require('../utils/ipSecurityUtils');
const crypto = require('crypto');
const router = express.Router();
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const ocrService = require('../services/ocrService');
const logger = require('../config/logger');
const { authManager } = require('./technicianAuth');

// Middleware to ensure directories exist
const ensureDir = (dir) => {
    if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
    }
};

// Temp folder for scanning (protected private_uploads folder matching app.js /uploads/ktp_temp)
const tempUploadDir = path.join(__dirname, '../private_uploads/ktp_temp');
ensureDir(tempUploadDir);

const storage = multer.diskStorage({
    destination: (req, file, cb) => {
        cb(null, tempUploadDir);
    },
    filename: (req, file, cb) => {
        const safeExt = path.extname(file.originalname).toLowerCase().replace(/[^a-z0-9.]/g, '') || '.jpg';
        const uniqueSuffix = Date.now() + '-' + crypto.randomBytes(6).toString('hex');
        cb(null, 'scan-' + uniqueSuffix + safeExt);
    }
});

const upload = multer({ 
    storage: storage,
    limits: { fileSize: 5 * 1024 * 1024 }, // 5MB
    fileFilter: (req, file, cb) => {
        const extOk = /\.(jpeg|jpg|png|webp)$/i.test(path.extname(file.originalname));
        const mimeOk = /^image\/(jpeg|jpg|png|webp)$/i.test(file.mimetype);
        if (mimeOk && extOk) return cb(null, true);
        cb(new Error('Format KTP harus gambar JPG, PNG, atau WEBP'));
    }
});

// Auth check middleware (verifies active admin or valid technician DB session)
const isAuth = async (req, res, next) => {
    if (req.session?.isAdmin) return next();
    if (req.session?.technicianSessionId) {
        try {
            const techSession = await authManager.validateSession(req.session.technicianSessionId);
            if (techSession) return next();
        } catch (_) {}
    }
    
    logger.warn(`Unauthorized OCR attempt from IP: ${getClientIp(req)}`);
    res.status(401).json({ success: false, message: 'Unauthorized: Sesi tidak valid' });
};

/**
 * POST /api/customers/scan-ktp
 * Scans KTP image and returns parsed data
 */
router.post('/scan-ktp', isAuth, upload.single('ktp_photo'), async (req, res) => {
    try {
        if (!req.file) {
            return res.status(400).json({ success: false, message: 'Tidak ada file yang diunggah' });
        }

        const filePath = req.file.path;
        const forceRescan = req.body?.force_rescan === true || req.body?.force_rescan === 'true';
        const scanResult = await ocrService.scanKTP(filePath, { forceRescan });

        // Check if we actually got something useful
        const hasData = scanResult.nik || scanResult.nama;
        
        if (!hasData && !scanResult.error) {
            scanResult.warning = 'Gambar berhasil diproses tetapi NIK atau Nama tidak ditemukan. Pastikan foto KTP jelas dan tidak silau.';
        }

        const { rawText, ...safeScanResult } = scanResult;

        // Return scan data and temp filename for preview
        res.json({
            success: true,
            warning: scanResult.warning,
            data: {
                ...safeScanResult,
                temp_filename: req.file.filename,
                temp_url: `/uploads/ktp_temp/${req.file.filename}`
            }
        });

    } catch (error) {
        logger.error('Scan KTP Error:', error);
        res.status(500).json({ success: false, message: 'Gagal melakukan scan KTP' });
    }
});

module.exports = router;
