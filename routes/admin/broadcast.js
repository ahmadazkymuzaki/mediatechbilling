const express = require('express');
const router = express.Router();
const broadcastController = require('../../controllers/broadcastController');
const { adminAuth } = require('../adminAuth');

/**
 * Broadcast Notification Routes
 */

// GET: Render Broadcast UI
router.get('/', adminAuth, broadcastController.renderBroadcastPage);

// POST: Send mass push notifications
router.post('/send', adminAuth, broadcastController.sendBroadcast);

module.exports = router;
