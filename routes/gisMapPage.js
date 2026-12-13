/**
 * Halaman peta web bersama (publik, bertoken, baca-saja).
 *   GET /gis/peta/:token
 * Token tidak valid / kedaluwarsa / dicabut / tujuan salah -> 404 seragam.
 */
const express = require('express');
const { getGisDb } = require('../services/gis/db');
const { GisRepository } = require('../services/gis/repository');
const tokenService = require('../services/gis/tokenService');
const { renderMapPage, googleKey, cspHeader } = require('../services/gis/mapPage');

function createGisMapPageRouter(deps = {}) {
    const router = express.Router();
    const limiter = deps.limiter || ((req, res, next) => next());
    const getRepo = deps.getRepo || (async () => new GisRepository(await getGisDb()));
    const env = deps.env || process.env;

    router.get('/peta/:token', limiter, async (req, res) => {
        const notFound = () => res.status(404).type('text/plain').send('Not found');
        try {
            const repo = await getRepo();
            const t = await tokenService.verifyToken(repo, req.params.token, 'google_maps');
            if (!t) return notFound();
            const rows = await repo.layers();
            const layers = t.layers.map((code) => rows.find((r) => r.layer_code === code)).filter(Boolean);
            res.setHeader('Content-Type', 'text/html; charset=utf-8');
            res.setHeader('Cache-Control', 'private, no-store');
            res.setHeader('X-Robots-Tag', 'noindex, nofollow');
            // 'origin': hanya domain (tanpa path/token) yang dikirim. OpenStreetMap mewajibkan Referer pada permintaan peta,
            // dan key Google yang dibatasi per domain juga membutuhkannya. Jangan ganti ke unsafe-url/no-referrer-when-downgrade (token ada di path).
            res.setHeader('Referrer-Policy', 'origin');
            res.setHeader('X-Content-Type-Options', 'nosniff');
            res.setHeader('Content-Security-Policy', cspHeader());
            res.send(renderMapPage({ token: req.params.token, layers, apiKey: googleKey(env) }));
        } catch (e) {
            console.error('[GIS] map-page:', e.message);
            res.status(500).type('text/plain').send('Error');
        }
    });

    return router;
}

module.exports = { createGisMapPageRouter };
