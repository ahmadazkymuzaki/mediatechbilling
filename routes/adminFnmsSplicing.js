/**
 * FNMS Phase E — Joint Closure & Hybrid Splicing Routes.
 */
const express = require('express');
const router = express.Router();
const path = require('path');
const sqlite3 = require('sqlite3').verbose();
const { adminAuth } = require('./adminAuth');
const { getSetting } = require('../config/settingsManager');
const cacheManager = require('../config/cacheManager');
const fnmsCable = require('../services/fnmsCableService');
const fnmsSplice = require('../services/fnmsSpliceService');

const DB_PATH = path.join(__dirname, '../data/billing.db');

function withDb(fn) {
    return new Promise((resolve, reject) => {
        const db = new sqlite3.Database(DB_PATH, sqlite3.OPEN_READWRITE, (err) => {
            if (err) return reject(err);
            Promise.resolve()
                .then(() => fnmsSplice.ensureTables(db, DB_PATH))
                .then(() => fn(db))
                .then(
                    (val) => db.close(() => resolve(val)),
                    (e) => db.close(() => reject(e))
                );
        });
    });
}

function invalidateClosureCache() {
    cacheManager.del('maplayer:closures');
    cacheManager.del('maplayer:outages');
}

router.get('/fo-splicing', adminAuth, async (req, res) => {
    try {
        const data = await withDb(async (db) => {
            const [closures, splices, cables, catalog] = await Promise.all([
                fnmsSplice.listClosures(db),
                fnmsSplice.listSplices(db),
                fnmsCable.listCables(db),
                fnmsCable.listEndpointCatalog(db)
            ]);
            return { closures, splices, cables, catalog };
        });
        res.render('admin/network/fo-splicing', {
            title: 'Joint Closure & Hybrid Splicing',
            page: 'fo-splicing',
            appSettings: req.appSettings || { company_header: getSetting('company_header', 'MediaTech Billing') },
            closures: data.closures,
            splices: data.splices,
            cables: data.cables,
            catalog: data.catalog,
            spliceTypes: fnmsSplice.SPLICE_TYPES,
            terminationTargets: fnmsSplice.TERMINATION_TARGETS,
            closureTypes: fnmsSplice.CLOSURE_TYPES,
            closureStatuses: fnmsSplice.CLOSURE_STATUSES
        });
    } catch (error) {
        console.error('Error loading fo-splicing:', error);
        res.status(500).send('Gagal memuat halaman Joint Closure & Splicing: ' + error.message);
    }
});

// Closures API
router.get('/api/fo-closures', adminAuth, async (req, res) => {
    try {
        const data = await withDb((db) => fnmsSplice.listClosures(db));
        res.json({ success: true, data });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

router.post('/api/fo-closures', adminAuth, async (req, res) => {
    try {
        const created = await withDb((db) => fnmsSplice.createClosure(db, req.body || {}));
        invalidateClosureCache();
        res.status(201).json({ success: true, data: created });
    } catch (error) {
        const bad = /wajib|UNIQUE/i.test(error.message);
        res.status(bad ? 400 : 500).json({ success: false, message: error.message });
    }
});

router.put('/api/fo-closures/:id', adminAuth, async (req, res) => {
    try {
        const id = parseInt(req.params.id, 10);
        if (!id) return res.status(400).json({ success: false, message: 'ID closure tidak valid' });
        const updated = await withDb((db) => fnmsSplice.updateClosure(db, id, req.body || {}));
        if (!updated) return res.status(404).json({ success: false, message: 'Closure tidak ditemukan' });
        invalidateClosureCache();
        res.json({ success: true, data: updated });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

router.delete('/api/fo-closures/:id', adminAuth, async (req, res) => {
    try {
        const id = parseInt(req.params.id, 10);
        if (!id) return res.status(400).json({ success: false, message: 'ID closure tidak valid' });
        const ok = await withDb((db) => fnmsSplice.deleteClosure(db, id));
        if (!ok) return res.status(404).json({ success: false, message: 'Closure tidak ditemukan' });
        invalidateClosureCache();
        res.json({ success: true });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

// Splices API
router.get('/api/fo-splices', adminAuth, async (req, res) => {
    try {
        const data = await withDb((db) => fnmsSplice.listSplices(db, {
            closureId: req.query.closure_id ? parseInt(req.query.closure_id, 10) : null,
            cableId: req.query.cable_id ? parseInt(req.query.cable_id, 10) : null
        }));
        res.json({ success: true, data });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

router.post('/api/fo-splices', adminAuth, async (req, res) => {
    try {
        const actor = (req.session && req.session.adminUsername) || 'admin';
        const created = await withDb((db) => fnmsSplice.createSplice(db, req.body || {}, actor));
        res.status(201).json({ success: true, data: created });
    } catch (error) {
        const conflict = /sudah memiliki|sudah menerima/i.test(error.message);
        const bad = /wajib|tidak sesuai|tidak valid|tidak boleh sama/i.test(error.message);
        res.status(conflict ? 409 : (bad ? 400 : 500)).json({ success: false, message: error.message });
    }
});

router.delete('/api/fo-splices/:id', adminAuth, async (req, res) => {
    try {
        const id = parseInt(req.params.id, 10);
        if (!id) return res.status(400).json({ success: false, message: 'ID sambungan tidak valid' });
        const actor = (req.session && req.session.adminUsername) || 'admin';
        const ok = await withDb((db) => fnmsSplice.deleteSplice(db, id, actor));
        if (!ok) return res.status(404).json({ success: false, message: 'Sambungan tidak ditemukan' });
        res.json({ success: true });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

module.exports = router;
