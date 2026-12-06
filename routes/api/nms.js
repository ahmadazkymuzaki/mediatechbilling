const express = require('express');
const net = require('net');
const router = express.Router();
const oltNmsService = require('../../services/oltNmsService');
const billingManager = require('../../config/billing');
const { adminAuth } = require('../adminAuth');
const logger = require('../../config/logger');

// Middleware to check admin session
router.use(adminAuth);

/**
 * GET ONU Status
 * GET /api/nms/status/:customerId
 */
router.get('/status/:customerId', async (req, res) => {
    try {
        const customer = await billingManager.getCustomerById(req.params.customerId);
        if (!customer) return res.status(404).json({ error: 'Customer not found' });
        if (!customer.olt_id) return res.status(400).json({ error: 'Customer is not linked to any OLT' });

        const status = await oltNmsService.getOnuStatus(customer.olt_id, customer.pon_id, customer.onu_id, customer.onu_index);
        res.json(status);
    } catch (error) {
        logger.error(`[API-NMS] Status Error: ${error.message}`);
        res.status(500).json({ error: error.message });
    }
});

/**
 * GET Optical Power
 * GET /api/nms/power/:customerId
 */
router.get('/power/:customerId', async (req, res) => {
    try {
        const customer = await billingManager.getCustomerById(req.params.customerId);
        if (!customer) return res.status(404).json({ error: 'Customer not found' });
        if (!customer.olt_id) return res.status(400).json({ error: 'Customer is not linked to any OLT' });

        const power = await oltNmsService.getOpticalPower(customer.olt_id, customer.pon_id, customer.onu_id, customer.onu_index);
        res.json(power);
    } catch (error) {
        logger.error(`[API-NMS] Power Error: ${error.message}`);
        res.status(500).json({ error: error.message });
    }
});

/**
 * POST Reboot ONU
 * POST /api/nms/reboot/:customerId
 */
router.post('/reboot/:customerId', async (req, res) => {
    try {
        const customer = await billingManager.getCustomerById(req.params.customerId);
        if (!customer) return res.status(404).json({ error: 'Customer not found' });
        if (!customer.olt_id) return res.status(400).json({ error: 'Customer is not linked to any OLT' });

        const result = await oltNmsService.rebootOnu(customer.olt_id, customer.pon_id, customer.onu_id, customer.onu_index);
        res.json(result);
    } catch (error) {
        logger.error(`[API-NMS] Reboot Error: ${error.message}`);
        res.status(500).json({ error: error.message });
    }
});

/**
 * GET OLT Status (Ping/NMS Status)
 * GET /api/nms/olt-status/:id
 */
router.get('/olt-status/:id', async (req, res) => {
    try {
        const oltId = req.params.id;
        const status = await oltNmsService.checkOltStatus(oltId);
        res.json({ success: true, data: status });
    } catch (error) {
        logger.error(`[API-NMS] OLT Status Error: ${error.message}`);
        res.status(500).json({ success: false, error: error.message });
    }
});

/**
 * GET All ONUs for specific OLT
 * GET /api/nms/olt-onus/:id
 */
router.get('/olt-onus/:id', async (req, res) => {
    try {
        const onus = await oltNmsService.getAllOnus(req.params.id);
        res.json({ success: true, data: onus });
    } catch (error) {
        logger.error(`[API-NMS] OLT ONUs Error: ${error.message}`);
        res.status(500).json({ success: false, error: error.message });
    }
});

/**
 * GET Ping Status for any IP
 * GET /api/nms/ping/:ip
 */
router.get('/ping/:ip', async (req, res) => {
    try {
        const ip = String(req.params.ip || '').trim();
        const port = parseInt(req.query.port, 10) || 80;
        if (!Number.isInteger(port) || port < 1 || port > 65535) {
            return res.status(400).json({ success: false, error: 'Port tidak valid' });
        }
        const isIp = net.isIP(ip) !== 0;
        const isSafeHost = /^[a-zA-Z0-9.-]{1,120}$/.test(ip) && !ip.includes('..');
        if (!isIp && !isSafeHost) {
            return res.status(400).json({ success: false, error: 'Target host/IP tidak valid' });
        }
        const lower = ip.toLowerCase();
        if (
            lower === 'localhost' ||
            lower === '::1' ||
            lower === '0.0.0.0' ||
            lower.startsWith('127.') ||
            lower.startsWith('169.254.')
        ) {
            return res.status(403).json({ success: false, error: 'Target loopback/metadata tidak diizinkan' });
        }
        const result = await oltNmsService.checkPing(ip, port);
        res.json(result);
    } catch (error) {
        res.status(500).json({ success: false, error: 'Gagal memeriksa konektivitas host' });
    }
});

module.exports = router;
