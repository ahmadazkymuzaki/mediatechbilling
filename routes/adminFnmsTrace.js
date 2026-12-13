/**
 * FNMS Phase G — Fiber Trace Engine Routes.
 */
const express = require('express');
const router = express.Router();
const path = require('path');
const sqlite3 = require('sqlite3').verbose();
const { adminAuth } = require('./adminAuth');
const { getSetting } = require('../config/settingsManager');
const fnmsCable = require('../services/fnmsCableService');
const fnmsSplitter = require('../services/fnmsSplitterService');
const fiberTrace = require('../services/fiberTraceService');

const DB_PATH = path.join(__dirname, '../data/billing.db');

function withDb(fn) {
    return new Promise((resolve, reject) => {
        const db = new sqlite3.Database(DB_PATH, sqlite3.OPEN_READWRITE, (err) => {
            if (err) return reject(err);
            Promise.resolve()
                .then(() => fnmsSplitter.ensureTables(db, DB_PATH))
                .then(() => fn(db))
                .then(
                    (val) => db.close(() => resolve(val)),
                    (e) => db.close(() => reject(e))
                );
        });
    });
}

router.get('/fo-trace', adminAuth, async (req, res) => {
    try {
        const data = await withDb(async (db) => {
            const [cables, customers] = await Promise.all([
                fnmsCable.listCables(db),
                new Promise((ok) => db.all(`SELECT id, name, pppoe_username FROM customers ORDER BY name LIMIT 500`, [], (e, r) => ok(r || [])))
            ]);
            return { cables, customers };
        });
        res.render('admin/network/fo-trace', {
            title: 'Fiber Trace Engine',
            page: 'fo-trace',
            appSettings: req.appSettings || { company_header: getSetting('company_header', 'MediaTech Billing') },
            cables: data.cables,
            customers: data.customers,
            initialCustomerId: req.query.customer_id ? parseInt(req.query.customer_id, 10) : null
        });
    } catch (error) {
        console.error('Error loading fo-trace:', error);
        res.status(500).send('Gagal memuat halaman Fiber Trace: ' + error.message);
    }
});

router.get('/api/fo-trace/core/:coreId', adminAuth, async (req, res) => {
    try {
        const coreId = parseInt(req.params.coreId, 10);
        if (!coreId) return res.status(400).json({ success: false, message: 'ID core tidak valid' });
        const dir = String(req.query.dir || 'forward').toLowerCase();
        const data = await withDb((db) => dir === 'backward'
            ? fiberTrace.traceCoreBackward(db, coreId)
            : fiberTrace.traceCoreForward(db, coreId));
        res.json({ success: true, data });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

router.get('/api/fo-trace/customer/:customerId', adminAuth, async (req, res) => {
    try {
        const customerId = parseInt(req.params.customerId, 10);
        if (!customerId) return res.status(400).json({ success: false, message: 'ID pelanggan tidak valid' });
        const data = await withDb((db) => fiberTrace.traceCustomer(db, customerId));
        res.json({ success: true, data });
    } catch (error) {
        const notFound = /tidak ditemukan/i.test(error.message);
        res.status(notFound ? 404 : 500).json({ success: false, message: error.message });
    }
});

module.exports = router;
