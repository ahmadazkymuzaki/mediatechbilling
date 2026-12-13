/**
 * FNMS Phase H — Fiber Outage & Impact Analysis Routes.
 */
const express = require('express');
const router = express.Router();
const path = require('path');
const sqlite3 = require('sqlite3').verbose();
const { adminAuth } = require('./adminAuth');
const { getSetting } = require('../config/settingsManager');
const cacheManager = require('../config/cacheManager');
const fnmsCable = require('../services/fnmsCableService');
const fnmsOutage = require('../services/fnmsOutageService');

const DB_PATH = path.join(__dirname, '../data/billing.db');

function withDb(fn) {
    return new Promise((resolve, reject) => {
        const db = new sqlite3.Database(DB_PATH, sqlite3.OPEN_READWRITE, (err) => {
            if (err) return reject(err);
            Promise.resolve()
                .then(() => fnmsOutage.ensureTables(db, DB_PATH))
                .then(() => fn(db))
                .then(
                    (val) => db.close(() => resolve(val)),
                    (e) => db.close(() => reject(e))
                );
        });
    });
}

function invalidateOutageCaches() {
    cacheManager.del('maplayer:outages');
    cacheManager.del('maplayer:backbone');
    cacheManager.del('maplayer:cables');
}

router.get('/fo-outages', adminAuth, async (req, res) => {
    try {
        const data = await withDb(async (db) => {
            const [outages, cables] = await Promise.all([
                fnmsOutage.listOutages(db),
                fnmsCable.listCables(db)
            ]);
            return { outages, cables };
        });
        res.render('admin/network/fo-outages', {
            title: 'Outage & Impact Analysis',
            page: 'fo-outages',
            appSettings: req.appSettings || { company_header: getSetting('company_header', 'MediaTech Billing') },
            outages: data.outages,
            cables: data.cables,
            outageTypes: fnmsOutage.OUTAGE_TYPES,
            severities: fnmsOutage.SEVERITIES
        });
    } catch (error) {
        console.error('Error loading fo-outages:', error);
        res.status(500).send('Gagal memuat halaman Outage Management: ' + error.message);
    }
});

router.post('/api/fo-outages/analyze', adminAuth, async (req, res) => {
    try {
        const result = await withDb((db) => fnmsOutage.analyzeImpact(db, req.body || {}));
        res.json({ success: true, data: result });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

router.get('/api/fo-outages', adminAuth, async (req, res) => {
    try {
        const data = await withDb((db) => fnmsOutage.listOutages(db));
        res.json({ success: true, data });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

router.get('/api/fo-outages/:id', adminAuth, async (req, res) => {
    try {
        const id = parseInt(req.params.id, 10);
        if (!id) return res.status(400).json({ success: false, message: 'ID outage tidak valid' });
        const data = await withDb((db) => fnmsOutage.getOutageDetail(db, id));
        if (!data) return res.status(404).json({ success: false, message: 'Outage tidak ditemukan' });
        res.json({ success: true, data });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

router.post('/api/fo-outages', adminAuth, async (req, res) => {
    try {
        const actor = (req.session && req.session.adminUsername) || 'admin';
        const data = await withDb((db) => fnmsOutage.createOutage(db, req.body || {}, actor));
        invalidateOutageCaches();
        res.status(201).json({ success: true, data });
    } catch (error) {
        const bad = /wajib/i.test(error.message);
        res.status(bad ? 400 : 500).json({ success: false, message: error.message });
    }
});

router.post('/api/fo-outages/:id/resolve', adminAuth, async (req, res) => {
    try {
        const id = parseInt(req.params.id, 10);
        if (!id) return res.status(400).json({ success: false, message: 'ID outage tidak valid' });
        const actor = (req.session && req.session.adminUsername) || 'admin';
        const data = await withDb((db) => fnmsOutage.resolveOutage(db, id, (req.body && req.body.repair_notes) || '', actor));
        if (!data) return res.status(404).json({ success: false, message: 'Outage tidak ditemukan' });
        invalidateOutageCaches();
        res.json({ success: true, data });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

module.exports = router;
