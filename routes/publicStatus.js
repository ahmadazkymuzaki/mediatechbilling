const express = require('express');
const router = express.Router();
const billingManager = require('../config/billing');
const logger = require('../config/logger');

// GET /status - Public Status Page
router.get('/', async (req, res) => {
    try {
        const monitors = await new Promise((resolve, reject) => {
            billingManager.db.all(
                'SELECT name, type, current_status, last_checked FROM monitors WHERE is_public = 1 ORDER BY name ASC',
                [],
                (err, rows) => {
                    if (err) reject(err);
                    else resolve(rows || []);
                }
            );
        });

        const allUp = monitors.every(m => m.current_status === 'UP');
        const anyDown = monitors.some(m => m.current_status === 'DOWN');

        res.render('public/status', {
            title: 'System Status',
            monitors,
            allUp,
            anyDown,
            company_name: 'MediaTech Digital'
        });
    } catch (error) {
        logger.error('Public Status Page Error:', error);
        res.status(500).send('Service Temporarily Unavailable');
    }
});

module.exports = router;
