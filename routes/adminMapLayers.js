/**
 * API layer peta terpusat (hanya membaca data).
 *  GET /admin/api/map/layers                -> daftar layer + jumlah fitur
 *  GET /admin/api/map/layer/:name?bbox=w,s,e,n&z=zoom -> GeoJSON ringkas per layer
 *  GET /admin/api/map/search?q=              -> pencarian ringan (min. 2 huruf)
 *  GET /admin/api/map/unplaced               -> OLT/AP tanpa koordinat
 *  PUT /admin/api/map/location/:type/:id     -> simpan koordinat OLT/AP (type: olt|ap)
 *  GET /admin/api/map/quality                -> laporan kualitas data (dry-run)
 *  GET /admin/api/map/quality/export?key=    -> CSV satu jenis temuan
 *  GET /admin/api/map/customer/:id          -> detail pelanggan (dimuat saat marker diklik)
 */
const express = require('express');
const router = express.Router();
const sqlite3 = require('sqlite3').verbose();
const path = require('path');
const { adminAuth } = require('./adminAuth');
const cacheManager = require('../config/cacheManager');
const { buildReport, getCheckRows, toCsv, CHECK_KEYS } = require('../utils/mapQuality');
const { LAYERS, parseBbox, loadLayer, toCollection, computeBounds, searchMap, listUnplaced, setDeviceLocation, DEVICE_TABLES } = require('../utils/mapLayers');

const DB_PATH = path.join(__dirname, '../data/billing.db');
const CACHE_TTL_MS = 15 * 1000;
const cacheKey = (layer) => `maplayer:${layer}`;

function withReadOnlyDb(fn) {
    return new Promise((resolve, reject) => {
        const db = new sqlite3.Database(DB_PATH, sqlite3.OPEN_READONLY, (openErr) => {
            if (openErr) return reject(openErr);
            Promise.resolve().then(() => fn(db)).then(
                (v) => db.close(() => resolve(v)),
                (e) => db.close(() => reject(e))
            );
        });
    });
}

async function getLayerFeatures(layer) {
    const cached = cacheManager.get(cacheKey(layer));
    if (cached) return cached;
    const features = await withReadOnlyDb((db) => loadLayer(db, layer));
    cacheManager.set(cacheKey(layer), features, CACHE_TTL_MS);
    return features;
}

router.get('/api/map/layers', adminAuth, async (req, res) => {
    try {
        const layers = [];
        const byLayer = {};
        for (const name of LAYERS) {
            const feats = await getLayerFeatures(name);
            byLayer[name] = feats;
            layers.push({ name, count: feats.length });
        }
        res.json({ success: true, layers, bounds: computeBounds(byLayer) });
    } catch (error) {
        console.error('Map layers error:', error.message);
        res.status(500).json({ success: false, message: 'Gagal memuat daftar layer peta' });
    }
});

router.get('/api/map/layer/:name', adminAuth, async (req, res) => {
    const name = req.params.name;
    if (!LAYERS.includes(name)) return res.status(404).json({ success: false, message: 'Layer tidak dikenal' });
    let bbox = null;
    if (req.query.bbox !== undefined) {
        bbox = parseBbox(String(req.query.bbox));
        if (!bbox) return res.status(400).json({ success: false, message: 'Parameter bbox tidak valid (w,s,e,n)' });
    }
    try {
        const features = await getLayerFeatures(name);
        res.set('Cache-Control', 'private, max-age=10');
        res.json({ success: true, layer: name, ...toCollection(features, { bbox, zoom: req.query.z }) });
    } catch (error) {
        console.error(`Map layer ${name} error:`, error.message);
        res.status(500).json({ success: false, message: 'Gagal memuat layer peta' });
    }
});

router.get('/api/map/search', adminAuth, async (req, res) => {
    const q = String(req.query.q || '');
    if (q.trim().length < 2) return res.json({ success: true, items: [] });
    try {
        const items = await withReadOnlyDb((db) => searchMap(db, q));
        res.json({ success: true, items });
    } catch (error) {
        console.error('Map search error:', error.message);
        res.status(500).json({ success: false, message: 'Pencarian gagal' });
    }
});

router.get('/api/map/unplaced', adminAuth, async (req, res) => {
    try {
        res.json({ success: true, items: await withReadOnlyDb((db) => listUnplaced(db)) });
    } catch (error) {
        console.error('Map unplaced error:', error.message);
        res.status(500).json({ success: false, message: 'Gagal memuat daftar perangkat' });
    }
});

router.put('/api/map/location/:type/:id', adminAuth, async (req, res) => {
    const { type } = req.params;
    const id = parseInt(req.params.id, 10);
    const lat = Number(req.body && req.body.latitude);
    const lng = Number(req.body && req.body.longitude);
    if (!DEVICE_TABLES[type] || !Number.isInteger(id) || id <= 0) {
        return res.status(400).json({ success: false, message: 'Perangkat tidak valid' });
    }
    let db;
    try {
        db = await new Promise((resolve, reject) => {
            const d = new sqlite3.Database(DB_PATH, sqlite3.OPEN_READWRITE, (e) => (e ? reject(e) : resolve(d)));
        });
        const ok = await setDeviceLocation(db, type, id, lat, lng);
        if (!ok) return res.status(404).json({ success: false, message: 'Perangkat tidak ditemukan' });
        cacheManager.del(cacheKey(type));
        cacheManager.del(cacheKey('backbone'));
        cacheManager.del('mapping:new_api_data');
        res.json({ success: true });
    } catch (error) {
        const bad = /tidak valid/.test(error.message);
        if (!bad) console.error('Map set location error:', error.message);
        res.status(bad ? 400 : 500).json({ success: false, message: bad ? error.message : 'Gagal menyimpan lokasi' });
    } finally {
        if (db) db.close();
    }
});

// Laporan kualitas data (dry-run: hanya membaca, tidak mengubah data)
router.get('/api/map/quality', adminAuth, async (req, res) => {
    try {
        res.json({ success: true, ...(await withReadOnlyDb((db) => buildReport(db))) });
    } catch (error) {
        console.error('Map quality error:', error.message);
        res.status(500).json({ success: false, message: 'Gagal membuat laporan kualitas data' });
    }
});

router.get('/api/map/quality/export', adminAuth, async (req, res) => {
    const key = String(req.query.key || '');
    if (!CHECK_KEYS.includes(key)) return res.status(400).json({ success: false, message: 'Jenis laporan tidak dikenal' });
    try {
        const rows = await withReadOnlyDb((db) => getCheckRows(db, key));
        res.set('Content-Type', 'text/csv; charset=utf-8');
        res.set('Content-Disposition', `attachment; filename="kualitas-peta-${key}.csv"`);
        res.send(toCsv(rows || []));
    } catch (error) {
        console.error('Map quality export error:', error.message);
        res.status(500).json({ success: false, message: 'Gagal mengekspor laporan' });
    }
});

router.get('/api/map/customer/:id', adminAuth, async (req, res) => {
    const id = parseInt(req.params.id, 10);
    if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ success: false, message: 'ID tidak valid' });
    try {
        const row = await withReadOnlyDb((db) => new Promise((resolve, reject) => {
            db.get(`SELECT c.id, c.name, c.phone, c.address, c.pppoe_username, c.status, c.join_date,
                           p.name as package_name, o.name as odp_name
                    FROM customers c
                    LEFT JOIN packages p ON c.package_id = p.id
                    LEFT JOIN odps o ON c.odp_id = o.id
                    WHERE c.id = ?`, [id], (e, r) => (e ? reject(e) : resolve(r)));
        }));
        if (!row) return res.status(404).json({ success: false, message: 'Pelanggan tidak ditemukan' });
        res.json({ success: true, data: row });
    } catch (error) {
        console.error('Map customer detail error:', error.message);
        res.status(500).json({ success: false, message: 'Gagal memuat detail pelanggan' });
    }
});

module.exports = router;
