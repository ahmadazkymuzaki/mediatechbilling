/**
 * FNMS Phase I — Google Earth KML/KMZ/GeoJSON Export & Infrastructure QR Code Routes.
 */
const express = require('express');
const router = express.Router();
const path = require('path');
const sqlite3 = require('sqlite3').verbose();
const { adminAuth } = require('./adminAuth');
const fnmsGisExport = require('../services/fnmsGisExportService');

const DB_PATH = path.join(__dirname, '../data/billing.db');

function withReadOnlyDb(fn) {
    return new Promise((resolve, reject) => {
        const db = new sqlite3.Database(DB_PATH, sqlite3.OPEN_READONLY, (err) => {
            if (err) return reject(err);
            Promise.resolve()
                .then(() => fn(db))
                .then(
                    (val) => db.close(() => resolve(val)),
                    (e) => db.close(() => reject(e))
                );
        });
    });
}

router.get('/api/fnms-export', adminAuth, async (req, res) => {
    try {
        const format = String(req.query.format || 'kmz').toLowerCase();
        const layers = req.query.layers
            ? String(req.query.layers).split(',').map(s => s.trim()).filter(Boolean)
            : fnmsGisExport.DEFAULT_EXPORT_LAYERS;
        const stamp = new Date().toISOString().slice(0, 10);

        if (format === 'geojson') {
            const fc = await withReadOnlyDb((db) => fnmsGisExport.exportLayersToGeoJson(db, layers));
            res.setHeader('Content-Disposition', `attachment; filename="mediatech-fnms-${stamp}.geojson"`);
            return res.json(fc);
        }
        if (format === 'kml') {
            const fc = await withReadOnlyDb((db) => fnmsGisExport.exportLayersToGeoJson(db, layers));
            const kml = fnmsGisExport.geoJsonToKml(fc, `MediaTech Billing FNMS (${stamp})`);
            res.setHeader('Content-Type', 'application/vnd.google-earth.kml+xml; charset=utf-8');
            res.setHeader('Content-Disposition', `attachment; filename="mediatech-fnms-${stamp}.kml"`);
            return res.send(kml);
        }
        const buf = await withReadOnlyDb((db) => fnmsGisExport.exportLayersToKmzBuffer(db, layers, `MediaTech Billing FNMS (${stamp})`));
        res.setHeader('Content-Type', 'application/vnd.google-earth.kmz');
        res.setHeader('Content-Disposition', `attachment; filename="mediatech-fnms-${stamp}.kmz"`);
        return res.send(buf);
    } catch (error) {
        console.error('FNMS export error:', error);
        res.status(500).json({ success: false, message: error.message });
    }
});

router.get('/api/fnms-qr/:type/:id', adminAuth, async (req, res) => {
    try {
        const { type, id } = req.params;
        const baseUrl = `${req.protocol}://${req.get('host')}`;
        const qr = await fnmsGisExport.generateInfraQrDataUrl(baseUrl, type, id);
        res.json({ success: true, ...qr });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

module.exports = router;
