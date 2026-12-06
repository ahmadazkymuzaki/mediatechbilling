const express = require('express');
const router = express.Router();
const { adminAuth } = require('./adminAuth');
const adminNotificationService = require('../services/adminNotificationService');
const { getSettingsWithCache } = require('../config/settingsManager');
const logger = require('../config/logger');

// GET: All notifications (Admin Notification Center)
router.get('/', adminAuth, async (req, res) => {
    try {
        const notifications = await adminNotificationService.getAllNotifications(100);
        res.render('admin/notifications/index', {
            title: 'Pusat Notifikasi',
            notifications,
            appSettings: getSettingsWithCache()
        });
    } catch (error) {
        logger.error('[ADMIN-NOTIF-ROUTE] Error rendering notifications:', error);
        res.status(500).send('Internal Server Error');
    }
});

// POST: Mark all as read
router.post('/mark-all-read', adminAuth, async (req, res) => {
    try {
        await adminNotificationService.markAllAsRead();
        res.json({ success: true });
    } catch (error) {
        logger.error('[ADMIN-NOTIF-ROUTE] Error marking all as read:', error);
        res.status(500).json({ success: false, message: error.message });
    }
});

// POST: Mark single as read
router.post('/mark-read/:id', adminAuth, async (req, res) => {
    try {
        await adminNotificationService.markAsRead(req.params.id);
        res.json({ success: true });
    } catch (error) {
        logger.error('[ADMIN-NOTIF-ROUTE] Error marking as read:', error);
        res.status(500).json({ success: false, message: error.message });
    }
});

module.exports = router;
