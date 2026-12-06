const express = require('express');
const router = express.Router();
const billingManager = require('../config/billing');
const logger = require('../config/logger');
const { getMikrotikWebhookSecret, timingSafeEqualStr } = require('../utils/securityConfig');

function verifyMikrotikWebhookSecret(req) {
    const provided = req.headers['x-webhook-secret'] || req.query.secret;
    const expected = getMikrotikWebhookSecret();
    return Boolean(provided && expected && timingSafeEqualStr(String(provided), String(expected)));
}

/**
 * Webhook for PPPoE Down event
 * GET /api/webhook/pppoe-down?user=username&secret=YOUR_SECRET_KEY
 */
router.get('/pppoe-down', async (req, res) => {
    const { user } = req.query;

    if (!user || (!req.query.secret && !req.headers['x-webhook-secret'])) {
        return res.status(400).send('Missing user or secret');
    }

    if (!verifyMikrotikWebhookSecret(req)) {
        logger.warn(`[WEBHOOK] Unauthorized access attempt for user ${user}`);
        return res.status(401).send('Unauthorized');
    }

    try {
        console.log(`[WEBHOOK] PPPoE DOWN: ${user}`);
        await billingManager.logPPPoEDown(user);
        res.status(200).send('OK');
    } catch (error) {
        logger.error(`[WEBHOOK] Error logging PPPoE down for ${user}: ${error.message}`);
        res.status(500).send('Internal Server Error');
    }
});

/**
 * Webhook for PPPoE Up event
 * GET /api/webhook/pppoe-up?user=username&secret=YOUR_SECRET_KEY
 */
router.get('/pppoe-up', async (req, res) => {
    const { user } = req.query;

    if (!user || (!req.query.secret && !req.headers['x-webhook-secret'])) {
        return res.status(400).send('Missing user or secret');
    }

    if (!verifyMikrotikWebhookSecret(req)) {
        logger.warn(`[WEBHOOK] Unauthorized access attempt for user ${user}`);
        return res.status(401).send('Unauthorized');
    }

    try {
        console.log(`[WEBHOOK] PPPoE UP: ${user}`);
        await billingManager.logPPPoEUp(user);
        res.status(200).send('OK');
    } catch (error) {
        logger.error(`[WEBHOOK] Error logging PPPoE up for ${user}: ${error.message}`);
        res.status(500).send('Internal Server Error');
    }
});

module.exports = router;
