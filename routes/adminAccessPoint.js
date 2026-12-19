const express = require('express');
const router = express.Router();
const apService = require('../services/accessPointService');
const apSnmpMonitor = require('../services/apSnmpMonitorService');
const { createProxyMiddleware } = require('http-proxy-middleware');
const { adminAuth } = require('./adminAuth');
const logger = require('../config/logger');

// GET all APs - Render Dashboard & Management View
router.get('/', adminAuth, async (req, res) => {
    try {
        const aps = await apService.getAllAPs();
        res.render('admin/network/access-points/index', {
            title: 'Monitoring & Access Point',
            aps,
            page: 'ap_management'
        });
    } catch (error) {
        logger.error('[AP] Error fetching APs:', error);
        res.status(500).send('Terjadi kesalahan pada server');
    }
});

// SNMP Monitoring API Routes (must come before /:id routes)
router.get('/api/monitor/live', adminAuth, async (req, res) => {
    try {
        const force = req.query.force === '1' || req.query.force === 'true';
        const data = await apSnmpMonitor.pollAllAps({ force });
        res.json({ success: true, data });
    } catch (error) {
        logger.error('[AP-SNMP] live poll error:', error);
        res.status(500).json({ success: false, message: error.message });
    }
});

router.get('/api/monitor/history', adminAuth, async (req, res) => {
    try {
        const apId = req.query.ap_id ? Number(req.query.ap_id) : null;
        const range = req.query.range || '24h';
        const data = await apSnmpMonitor.getHistory({ apId, range });
        res.json({ success: true, data });
    } catch (error) {
        logger.error('[AP-SNMP] history error:', error);
        res.status(500).json({ success: false, message: error.message });
    }
});

router.post('/api/monitor/reset-peaks', adminAuth, async (req, res) => {
    try {
        const apId = req.body && req.body.ap_id ? Number(req.body.ap_id) : null;
        await apSnmpMonitor.resetPeaks(apId);
        res.json({ success: true, message: 'Max Peak AP berhasil direset.' });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

// GET AP Embedded (Iframe View) - Render View
router.get('/embedded/:id', adminAuth, async (req, res) => {
    try {
        const ap = await apService.getAPById(req.params.id);
        if (!ap) return res.status(404).send('Access Point not found');

        res.render('admin/network/access-points/embedded', {
            title: `Web Management - ${ap.name}`,
            ap,
            page: 'ap_management'
        });
    } catch (error) {
        logger.error('[AP] Error loading embedded AP view:', error);
        res.status(500).send('Terjadi kesalahan pada server');
    }
});

// API Routes
router.get('/api', adminAuth, async (req, res) => {
    try {
        const aps = await apService.getAllAPs();
        res.json({ success: true, data: aps });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

router.post('/api', adminAuth, async (req, res) => {
    try {
        const ap = await apService.createAP(req.body);
        res.json({ success: true, data: ap });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

router.put('/api/:id', adminAuth, async (req, res) => {
    try {
        const ap = await apService.updateAP(req.params.id, req.body);
        res.json({ success: true, data: ap });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

router.delete('/api/:id', adminAuth, async (req, res) => {
    try {
        await apService.deleteAP(req.params.id);
        res.json({ success: true, message: 'Access Point deleted successfully' });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

// --- REMOTE PROXY ---

router.use('/remote/:id', adminAuth, async (req, res, next) => {
    try {
        const ap = await apService.getAPById(req.params.id);
        if (!ap) return res.status(404).send('Access Point not found');

        const target = `http://${ap.ip_address}:${ap.web_port || 80}`;
        
        const proxy = createProxyMiddleware({
            target: target,
            changeOrigin: true,
            pathRewrite: (path) => {
                // Change path from /admin/network/ap/remote/4 to /
                return path.replace(/^\/admin\/network\/ap\/remote\/[^\/]+/, '') || '/';
            },
            onError: (err, req, res) => {
                logger.error('[AP PROXY] Proxy Error:', err);
                res.status(502).send('Error connecting to Access Point via proxy');
            }
        });

        return proxy(req, res, next);
    } catch (error) {
        logger.error('[AP PROXY] Router Error:', error);
        res.status(500).send('Internal Server Error in AP Proxy');
    }
});

module.exports = router;
