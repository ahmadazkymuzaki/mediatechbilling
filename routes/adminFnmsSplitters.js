/**
 * FNMS Phase F — ODC/ODP Splitter & Customer Fiber Connection Routes.
 */
const express = require('express');
const router = express.Router();
const path = require('path');
const sqlite3 = require('sqlite3').verbose();
const { adminAuth } = require('./adminAuth');
const { getSetting } = require('../config/settingsManager');
const cacheManager = require('../config/cacheManager');
const fnmsCable = require('../services/fnmsCableService');
const fnmsSplitter = require('../services/fnmsSplitterService');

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

function invalidateSplitterCache() {
    cacheManager.del('maplayer:splitters');
    cacheManager.del('maplayer:odp');
    cacheManager.del('maplayer:odc');
}

router.get('/fo-splitters', adminAuth, async (req, res) => {
    try {
        const data = await withDb(async (db) => {
            const [splitters, links, cables, catalog, customers] = await Promise.all([
                fnmsSplitter.listSplitters(db),
                fnmsSplitter.listCustomerLinks(db),
                fnmsCable.listCables(db),
                fnmsCable.listEndpointCatalog(db),
                new Promise((ok) => db.all(`SELECT id, name, pppoe_username, odp_id FROM customers ORDER BY name LIMIT 500`, [], (e, r) => ok(r || [])))
            ]);
            return { splitters, links, cables, catalog, customers };
        });
        res.render('admin/network/fo-splitters', {
            title: 'Splitter & Koneksi Fiber Pelanggan',
            page: 'fo-splitters',
            appSettings: req.appSettings || { company_header: getSetting('company_header', 'MediaTech Billing') },
            splitters: data.splitters,
            links: data.links,
            cables: data.cables,
            catalog: data.catalog,
            customers: data.customers,
            ratios: fnmsSplitter.SPLITTER_RATIOS
        });
    } catch (error) {
        console.error('Error loading fo-splitters:', error);
        res.status(500).send('Gagal memuat halaman Splitter: ' + error.message);
    }
});

router.get('/api/fo-splitters', adminAuth, async (req, res) => {
    try {
        const data = await withDb((db) => fnmsSplitter.listSplitters(db));
        res.json({ success: true, data });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

router.get('/api/fo-splitters/:id', adminAuth, async (req, res) => {
    try {
        const id = parseInt(req.params.id, 10);
        if (!id) return res.status(400).json({ success: false, message: 'ID splitter tidak valid' });
        const data = await withDb((db) => fnmsSplitter.getSplitterWithPorts(db, id));
        if (!data) return res.status(404).json({ success: false, message: 'Splitter tidak ditemukan' });
        res.json({ success: true, data });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

router.post('/api/fo-splitters', adminAuth, async (req, res) => {
    try {
        const data = await withDb((db) => fnmsSplitter.createSplitter(db, req.body || {}));
        invalidateSplitterCache();
        res.status(201).json({ success: true, data });
    } catch (error) {
        const bad = /wajib|UNIQUE/i.test(error.message);
        res.status(bad ? 400 : 500).json({ success: false, message: error.message });
    }
});

router.delete('/api/fo-splitters/:id', adminAuth, async (req, res) => {
    try {
        const id = parseInt(req.params.id, 10);
        if (!id) return res.status(400).json({ success: false, message: 'ID splitter tidak valid' });
        const ok = await withDb((db) => fnmsSplitter.deleteSplitter(db, id));
        if (!ok) return res.status(404).json({ success: false, message: 'Splitter tidak ditemukan' });
        invalidateSplitterCache();
        res.json({ success: true });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

router.get('/api/fo-customer-links', adminAuth, async (req, res) => {
    try {
        const data = await withDb((db) => fnmsSplitter.listCustomerLinks(db, req.query.q || ''));
        res.json({ success: true, data });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

router.get('/api/fo-customer-links/:customerId', adminAuth, async (req, res) => {
    try {
        const customerId = parseInt(req.params.customerId, 10);
        if (!customerId) return res.status(400).json({ success: false, message: 'ID pelanggan tidak valid' });
        const data = await withDb((db) => fnmsSplitter.getCustomerLink(db, customerId));
        res.json({ success: true, data });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

router.put('/api/fo-customer-links/:customerId', adminAuth, async (req, res) => {
    try {
        const customerId = parseInt(req.params.customerId, 10);
        if (!customerId) return res.status(400).json({ success: false, message: 'ID pelanggan tidak valid' });
        const actor = (req.session && req.session.adminUsername) || 'admin';
        const data = await withDb((db) => fnmsSplitter.upsertCustomerLink(db, customerId, req.body || {}, actor));
        invalidateSplitterCache();
        res.json({ success: true, data });
    } catch (error) {
        const conflict = /sudah digunakan/i.test(error.message);
        const bad = /tidak valid|tidak ditemukan|Kapasitas/i.test(error.message);
        res.status(conflict ? 409 : (bad ? 400 : 500)).json({ success: false, message: error.message });
    }
});

module.exports = router;
