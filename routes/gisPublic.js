/**
 * Endpoint publik baca-saja untuk Google Earth (tanpa login, memakai token).
 *  GET /api/gis/google-earth/network-link/:token.kml   -> dokumen induk (buka di Earth Pro: File > Open)
 *  GET /api/gis/google-earth/data/:token.kml?layer=&BBOX=w,s,e,n  -> data per layer
 * Semua kegagalan token menghasilkan 404 yang sama (tidak membedakan salah/kedaluwarsa/dicabut).
 */
const express = require('express');
const { getGisDb } = require('../services/gis/db');
const { GisRepository } = require('../services/gis/repository');
const tokenService = require('../services/gis/tokenService');
const earth = require('../services/gis/earthService');
const { parseBbox } = require('../utils/mapLayers');

const LAYER_RE = /^[a-z0-9_-]{1,40}$/;

function baseUrlOf(req) {
    const env = process.env.GIS_PUBLIC_BASE_URL;
    if (env && /^https?:\/\/[^\s/]+$/.test(env.replace(/\/+$/, ''))) return env.replace(/\/+$/, '');
    return `${req.protocol}://${req.get('host')}`;
}

function createGisPublicRouter(deps = {}) {
    const router = express.Router();
    const limiter = deps.limiter || ((req, res, next) => next());
    const getRepo = deps.getRepo || (async () => new GisRepository(await getGisDb()));
    const notFound = (res) => res.status(404).type('text/plain').send('Not found');
    const sendKml = (res, body) => {
        res.setHeader('Content-Type', 'application/vnd.google-earth.kml+xml; charset=utf-8');
        res.setHeader('Content-Disposition', 'inline; filename="mediatech-gis.kml"');
        res.setHeader('X-Content-Type-Options', 'nosniff');
        // no-store: tautan yang dicabut harus langsung berhenti bekerja (tidak ada salinan cache)
        res.setHeader('Cache-Control', 'private, no-store');
        res.setHeader('Referrer-Policy', 'no-referrer');
        res.setHeader('X-Robots-Tag', 'noindex, nofollow');
        res.send(body);
    };

    router.use(limiter);

    router.get('/network-link/:token.kml', async (req, res) => {
        try {
            const repo = await getRepo();
            const t = await tokenService.verifyToken(repo, req.params.token, 'google_earth');
            if (!t) return notFound(res);
            const layerRows = await repo.layers();
            sendKml(res, earth.buildNetworkLinkKml({ baseUrl: baseUrlOf(req), token: req.params.token, layers: t.layers, layerRows }));
        } catch (e) { console.error('[GIS] network-link:', e.message); res.status(500).type('text/plain').send('Error'); }
    });

    router.get('/data/:token.kml', async (req, res) => {
        try {
            const repo = await getRepo();
            const t = await tokenService.verifyToken(repo, req.params.token, 'google_earth');
            if (!t) return notFound(res);
            const layer = String(req.query.layer || '');
            if (!LAYER_RE.test(layer) || !t.layers.includes(layer)) return notFound(res);
            const bboxRaw = req.query.BBOX || req.query.bbox;
            let bbox = null;
            if (bboxRaw) { bbox = parseBbox(String(bboxRaw)); if (!bbox) return res.status(400).type('text/plain').send('Bad bbox'); }
            const page = await repo.list({ layers: [layer], bbox, limit: earth.MAX_FEATURES });
            const layerRows = await repo.layers();
            sendKml(res, earth.buildDataKml(page.items, layerRows, { truncated: !!page.next_cursor, name: (layerRows.find((l) => l.layer_code === layer) || {}).layer_name || layer }));
        } catch (e) { console.error('[GIS] earth-data:', e.message); res.status(500).type('text/plain').send('Error'); }
    });

    return router;
}

module.exports = { createGisPublicRouter, baseUrlOf };
