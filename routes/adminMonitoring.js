const express = require('express');
const router = express.Router();
const billingManager = require('../config/billing');
const { adminAuth } = require('./adminAuth');
const logger = require('../config/logger');
const { parseStrictBoolean } = require('../config/settingsManager');

// Middleware check admin
router.use(adminAuth);

// GET /admin/monitoring - Dashboard Monitoring
router.get('/', async (req, res) => {
    try {
        const monitors = await new Promise((resolve, reject) => {
            billingManager.db.all('SELECT * FROM monitors ORDER BY name ASC', [], (err, rows) => {
                if (err) reject(err);
                else resolve(rows || []);
            });
        });

        res.render('admin/monitoring/index', {
            title: 'Server & Network Monitoring',
            monitors,
            user: req.session.admin_username,
            page_title: 'Monitoring'
        });
    } catch (error) {
        logger.error('Admin Monitoring Index Error:', error);
        res.status(500).send('Internal Server Error');
    }
});

// POST /admin/monitoring/add - Add New Monitor
router.post('/add', async (req, res) => {
    const { name, target, type, interval_minutes, is_public } = req.body;
    try {
        const sql = `
            INSERT INTO monitors (name, target, type, interval_minutes, is_public, current_status) 
            VALUES (?, ?, ?, ?, ?, 'UP')
        `;
        await new Promise((resolve, reject) => {
            billingManager.db.run(sql, [name, target, type, interval_minutes || 5, parseStrictBoolean(is_public, false) ? 1 : 0], function(err) {
                if (err) reject(err);
                else resolve(this.lastID);
            });
        });
        res.redirect('/admin/monitoring');
    } catch (error) {
        logger.error('Add Monitor Error:', error);
        res.redirect('/admin/monitoring?error=failed_to_add');
    }
});

// POST /admin/monitoring/edit/:id - Edit Monitor
router.post('/edit/:id', async (req, res) => {
    const { id } = req.params;
    const { name, target, type, interval_minutes, is_public, current_status } = req.body;
    try {
        const sql = `
            UPDATE monitors 
            SET name = ?, target = ?, type = ?, interval_minutes = ?, is_public = ?, current_status = ?, updated_at = DATETIME('now')
            WHERE id = ?
        `;
        await new Promise((resolve, reject) => {
            billingManager.db.run(sql, [
                name, target, type, interval_minutes || 5, 
                parseStrictBoolean(is_public, false) ? 1 : 0, 
                current_status, id
            ], (err) => {
                if (err) reject(err);
                else resolve();
            });
        });
        res.redirect('/admin/monitoring');
    } catch (error) {
        logger.error('Edit Monitor Error:', error);
        res.redirect('/admin/monitoring?error=failed_to_edit');
    }
});

// POST /admin/monitoring/delete/:id - Delete Monitor
router.post('/delete/:id', async (req, res) => {
    const { id } = req.params;
    try {
        await new Promise((resolve, reject) => {
            billingManager.db.run('DELETE FROM monitors WHERE id = ?', [id], (err) => {
                if (err) reject(err);
                else resolve();
            });
        });
        res.redirect('/admin/monitoring');
    } catch (error) {
        logger.error('Delete Monitor Error:', error);
        res.redirect('/admin/monitoring?error=failed_to_delete');
    }
});

// GET /admin/monitoring/api/status - AJAX status update
router.get('/api/status', async (req, res) => {
    try {
        const monitors = await new Promise((resolve, reject) => {
            billingManager.db.all('SELECT id, current_status, last_checked FROM monitors', [], (err, rows) => {
                if (err) reject(err);
                else resolve(rows || []);
            });
        });
        res.json({ success: true, monitors });
    } catch (error) {
        res.json({ success: false, error: error.message });
    }
});

// GET /admin/monitoring/pppoe/status - Status PPPoE Monitor
router.get('/pppoe/status', (req, res) => {
    try {
        const pppoeMonitor = require('../config/pppoe-monitor');
        const status = pppoeMonitor.getMonitoringStatus();
        const autoEnabled = pppoeMonitor.isAutoScheduleEnabled();
        res.json({
            success: true,
            isAutoScheduleEnabled: autoEnabled,
            isRunning: status.isRunning,
            notificationsEnabled: status.notificationsEnabled,
            interval: status.interval,
            activeConnections: status.activeConnections
        });
    } catch (error) {
        res.json({ success: false, error: error.message });
    }
});

// POST /admin/monitoring/pppoe/toggle - Toggle auto-schedule ON/OFF
router.post('/pppoe/toggle', (req, res) => {
    try {
        const { enable } = req.body;
        const pppoeMonitor = require('../config/pppoe-monitor');
        const result = pppoeMonitor.toggleAutoSchedule(parseStrictBoolean(enable, false));
        logger.info(`[API] PPPoE monitor auto-schedule toggled to ${result.enabled} by ${req.session.admin_username}`);
        res.json({ success: true, enabled: result.enabled });
    } catch (error) {
        logger.error('PPPoE Toggle Error:', error);
        res.json({ success: false, error: error.message });
    }
});

// POST /admin/monitoring/pppoe/check-now - Jalankan pengecekan PPPoE on-demand
router.post('/pppoe/check-now', async (req, res) => {
    try {
        const pppoeMonitor = require('../config/pppoe-monitor');
        const result = await pppoeMonitor.runOnDemandCheck(`WEB:${req.session.admin_username}`);
        res.json(result);
    } catch (error) {
        logger.error('PPPoE On-Demand Check Error:', error);
        res.json({ success: false, error: error.message });
    }
});

module.exports = router;
