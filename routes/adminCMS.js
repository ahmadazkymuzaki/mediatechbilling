const express = require('express');
const router = express.Router();
const billingManager = require('../config/billing');
const logger = require('../config/logger');
const { getSetting } = require('../config/settingsManager');
const { adminAuth } = require('./adminAuth');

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

// Route: Admin CMS Settings Page
router.get('/cms', adminAuth, getAppSettings, async (req, res) => {
    try {
        const webSettings = await billingManager.getWebSettings();
        res.render('admin/cms/settings', {
            title: 'Pengaturan Website',
            webSettings,
            page: 'cms',
            appSettings: req.appSettings
        });
    } catch (error) {
        logger.error('Error loading CMS settings:', error);
        res.status(500).send('Error loading CMS settings');
    }
});

// Route: Update CMS Settings
router.post('/cms', adminAuth, async (req, res) => {
    try {
        const result = await billingManager.updateWebSettings(req.body);
        if (result.success) {
            res.json({ success: true, message: 'Pengaturan website berhasil diperbarui' });
        } else {
            res.status(500).json({ success: false, message: 'Gagal memperbarui pengaturan' });
        }
    } catch (error) {
        logger.error('Error updating CMS settings:', error);
        res.status(500).json({ success: false, message: error.message });
    }
});

module.exports = router;
