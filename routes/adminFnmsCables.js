/**
 * FNMS Phase C — Routes for Centralized Fiber Cable & Segment Inventory.
 * Mounted at /admin/cable-network alongside existing adminCableNetwork routes.
 */
const express = require('express');
const router = express.Router();
const path = require('path');
const sqlite3 = require('sqlite3').verbose();
const { adminAuth } = require('./adminAuth');
const { getSetting } = require('../config/settingsManager');
const cacheManager = require('../config/cacheManager');
const fnmsCable = require('../services/fnmsCableService');
const fnmsCore = require('../services/fnmsCoreService');

const DB_PATH = path.join(__dirname, '../data/billing.db');

function withDb(fn) {
    return new Promise((resolve, reject) => {
        const db = new sqlite3.Database(DB_PATH, sqlite3.OPEN_READWRITE, (err) => {
            if (err) return reject(err);
            Promise.resolve()
                .then(() => fnmsCore.ensureTables(db, DB_PATH))
                .then(() => fn(db))
                .then(
                    (val) => db.close(() => resolve(val)),
                    (e) => db.close(() => reject(e))
                );
        });
    });
}

function invalidateMapCaches() {
    cacheManager.del('maplayer:backbone');
    cacheManager.del('maplayer:cables');
    cacheManager.del('maplayer:outages');
    cacheManager.del('mapping:new_api_data');
}

router.get('/fo-cables', adminAuth, async (req, res) => {
    try {
        const data = await withDb(async (db) => {
            const [cables, catalog] = await Promise.all([
                fnmsCable.listCables(db),
                fnmsCable.listEndpointCatalog(db)
            ]);
            return { cables, catalog };
        });
        res.render('admin/network/fo-cables', {
            title: 'Inventaris Kabel FO & Segmen',
            page: 'fo-cables',
            appSettings: req.appSettings || { company_header: getSetting('company_header', 'MediaTech Billing') },
            cables: data.cables,
            catalog: data.catalog,
            categories: fnmsCable.CABLE_CATEGORIES,
            statuses: fnmsCable.CABLE_STATUSES,
            cableTypes: fnmsCable.CABLE_TYPES,
            coreStatuses: fnmsCore.CORE_STATUSES
        });
    } catch (error) {
        console.error('Error loading fo-cables page:', error);
        res.status(500).send('Gagal memuat halaman Inventaris Kabel FO: ' + error.message);
    }
});

router.get('/api/fo-cables', adminAuth, async (req, res) => {
    try {
        const cables = await withDb((db) => fnmsCable.listCables(db, {
            category: req.query.category || '',
            status: req.query.status || '',
            q: req.query.q || ''
        }));
        res.json({ success: true, data: cables });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

router.get('/api/fo-cables/catalog', adminAuth, async (req, res) => {
    try {
        const catalog = await withDb((db) => fnmsCable.listEndpointCatalog(db));
        res.json({ success: true, data: catalog });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

router.post('/api/fo-cables/import-legacy', adminAuth, async (req, res) => {
    try {
        const actor = (req.session && req.session.adminUsername) || 'admin';
        const result = await withDb((db) => fnmsCable.importLegacyConnections(db, actor));
        invalidateMapCaches();
        res.json({ success: true, ...result });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

router.get('/api/fo-cables/:id', adminAuth, async (req, res) => {
    try {
        const id = parseInt(req.params.id, 10);
        if (!id) return res.status(400).json({ success: false, message: 'ID kabel tidak valid' });
        const cable = await withDb((db) => fnmsCable.getCableWithSegments(db, id));
        if (!cable) return res.status(404).json({ success: false, message: 'Kabel tidak ditemukan' });
        res.json({ success: true, data: cable });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

router.post('/api/fo-cables', adminAuth, async (req, res) => {
    try {
        const actor = (req.session && req.session.adminUsername) || 'admin';
        const cable = await withDb(async (db) => {
            const c = await fnmsCable.createCable(db, req.body || {}, actor);
            await fnmsCore.ensureCoresForCable(db, c.id);
            return c;
        });
        invalidateMapCaches();
        res.status(201).json({ success: true, data: cable });
    } catch (error) {
        const bad = /wajib|UNIQUE/i.test(error.message);
        res.status(bad ? 400 : 500).json({ success: false, message: error.message });
    }
});

router.put('/api/fo-cables/:id', adminAuth, async (req, res) => {
    try {
        const id = parseInt(req.params.id, 10);
        if (!id) return res.status(400).json({ success: false, message: 'ID kabel tidak valid' });
        const cable = await withDb(async (db) => {
            const c = await fnmsCable.updateCable(db, id, req.body || {});
            if (c) await fnmsCore.ensureCoresForCable(db, c.id);
            return c;
        });
        if (!cable) return res.status(404).json({ success: false, message: 'Kabel tidak ditemukan' });
        invalidateMapCaches();
        res.json({ success: true, data: cable });
    } catch (error) {
        const bad = /wajib|UNIQUE/i.test(error.message);
        res.status(bad ? 400 : 500).json({ success: false, message: error.message });
    }
});

router.delete('/api/fo-cables/:id', adminAuth, async (req, res) => {
    try {
        const id = parseInt(req.params.id, 10);
        if (!id) return res.status(400).json({ success: false, message: 'ID kabel tidak valid' });
        const ok = await withDb((db) => fnmsCable.deleteCable(db, id));
        if (!ok) return res.status(404).json({ success: false, message: 'Kabel tidak ditemukan' });
        invalidateMapCaches();
        res.json({ success: true });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

router.get('/api/fo-cables/:id/segments', adminAuth, async (req, res) => {
    try {
        const id = parseInt(req.params.id, 10);
        if (!id) return res.status(400).json({ success: false, message: 'ID kabel tidak valid' });
        const cable = await withDb((db) => fnmsCable.getCableWithSegments(db, id));
        if (!cable) return res.status(404).json({ success: false, message: 'Kabel tidak ditemukan' });
        res.json({ success: true, data: cable.segments });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

router.post('/api/fo-cables/:id/segments', adminAuth, async (req, res) => {
    try {
        const id = parseInt(req.params.id, 10);
        if (!id) return res.status(400).json({ success: false, message: 'ID kabel tidak valid' });
        const seg = await withDb((db) => fnmsCable.addSegment(db, id, req.body || {}));
        invalidateMapCaches();
        res.status(201).json({ success: true, data: seg });
    } catch (error) {
        const bad = /tidak ditemukan/i.test(error.message);
        res.status(bad ? 404 : 500).json({ success: false, message: error.message });
    }
});

router.put('/api/fo-segments/:segId', adminAuth, async (req, res) => {
    try {
        const segId = parseInt(req.params.segId, 10);
        if (!segId) return res.status(400).json({ success: false, message: 'ID segmen tidak valid' });
        const seg = await withDb((db) => fnmsCable.updateSegment(db, segId, req.body || {}));
        if (!seg) return res.status(404).json({ success: false, message: 'Segmen tidak ditemukan' });
        invalidateMapCaches();
        res.json({ success: true, data: seg });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

router.delete('/api/fo-segments/:segId', adminAuth, async (req, res) => {
    try {
        const segId = parseInt(req.params.segId, 10);
        if (!segId) return res.status(400).json({ success: false, message: 'ID segmen tidak valid' });
        const ok = await withDb((db) => fnmsCable.deleteSegment(db, segId));
        if (!ok) return res.status(404).json({ success: false, message: 'Segmen tidak ditemukan' });
        invalidateMapCaches();
        res.json({ success: true });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

// ===== Phase D: Fiber Core Management =====
router.get('/api/fo-cables/:id/cores', adminAuth, async (req, res) => {
    try {
        const id = parseInt(req.params.id, 10);
        if (!id) return res.status(400).json({ success: false, message: 'ID kabel tidak valid' });
        const result = await withDb(async (db) => {
            const cable = await fnmsCable.getCableWithSegments(db, id);
            if (!cable) return null;
            const cores = await fnmsCore.ensureCoresForCable(db, id);
            const stats = await fnmsCore.getCoreStatsByCable(db, id);
            return { cable, cores, stats };
        });
        if (!result) return res.status(404).json({ success: false, message: 'Kabel tidak ditemukan' });
        res.json({ success: true, ...result });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

router.put('/api/fo-cores/:coreId', adminAuth, async (req, res) => {
    try {
        const coreId = parseInt(req.params.coreId, 10);
        if (!coreId) return res.status(400).json({ success: false, message: 'ID core tidak valid' });
        const actor = (req.session && req.session.adminUsername) || 'admin';
        const updated = await withDb((db) => fnmsCore.allocateCore(db, coreId, req.body || {}, actor));
        res.json({ success: true, data: updated });
    } catch (error) {
        const conflict = /sedang digunakan/i.test(error.message);
        const notFound = /tidak ditemukan/i.test(error.message);
        res.status(conflict ? 409 : (notFound ? 404 : 500)).json({ success: false, message: error.message });
    }
});

router.post('/api/fo-cores/:coreId/release', adminAuth, async (req, res) => {
    try {
        const coreId = parseInt(req.params.coreId, 10);
        if (!coreId) return res.status(400).json({ success: false, message: 'ID core tidak valid' });
        const actor = (req.session && req.session.adminUsername) || 'admin';
        const updated = await withDb((db) => fnmsCore.releaseCore(db, coreId, actor));
        res.json({ success: true, data: updated });
    } catch (error) {
        const notFound = /tidak ditemukan/i.test(error.message);
        res.status(notFound ? 404 : 500).json({ success: false, message: error.message });
    }
});

module.exports = router;
