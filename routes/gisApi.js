/**
 * API GIS Bridge (M1). Semua endpoint wajib login admin dan dibatasi laju.
 *  GET  /api/gis/health
 *  GET  /api/gis/layers
 *  GET  /api/gis/features?layer=&status=&bbox=w,s,e,n&updated_since=&limit=&cursor=
 *  GET  /api/gis/features/:uuid
 *  POST /api/gis/sync/billing            -> sinkron billing -> GIS (baca billing saja)
 *  POST /api/gis/import/preview          -> unggah file (dry-run, tidak menulis fitur)
 *  POST /api/gis/import/:batch/apply     -> terapkan batch preview
 *  POST /api/gis/import/:batch/cancel
 *  GET  /api/gis/import/batches
 *  GET  /api/gis/export?format=geojson|kml|kmz|csv&layer=&status=&bbox=
 *  GET  /api/gis/conflicts
 */
const express = require('express');
const multer = require('multer');
const { getGisDb } = require('../services/gis/db');
const { GisRepository, GisError } = require('../services/gis/repository');
const importService = require('../services/gis/importService');
const exportService = require('../services/gis/exportService');
const { syncFromBilling, ALL_LAYERS } = require('../services/gis/billingSource');
const { parseBbox } = require('../utils/mapLayers');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const LAYER_RE = /^[a-z0-9_-]{1,40}$/;

/**
 * @param {object} deps  { auth, limiter, readLimiter, getRepo, syncBilling }  (bisa diganti saat tes)
 */
function createGisRouter(deps = {}) {
    const router = express.Router();
    const auth = deps.auth || ((req, res, next) => next());
    const limiter = deps.limiter || ((req, res, next) => next());
    const importLimiter = deps.importLimiter || limiter;
    const getRepo = deps.getRepo || (async () => new GisRepository(await getGisDb()));
    const syncBilling = deps.syncBilling || syncFromBilling;
    const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: importService.MAX_FILE_BYTES, files: 1, fields: 10 } });

    const actorOf = (req) => (req.session && (req.session.adminUser || req.session.adminId)) ? String(req.session.adminUser || req.session.adminId) : 'admin';
    const wrap = (fn) => async (req, res) => {
        try { await fn(req, res); } catch (e) {
            const status = e.status || (e instanceof GisError ? e.status : 500);
            if (status >= 500) console.error('[GIS] error:', e.message);
            res.status(status).json({ success: false, code: e.code || 'ERROR', message: status >= 500 ? 'Terjadi kesalahan pada modul GIS' : e.message, details: status < 500 ? e.details || undefined : undefined });
        }
    };
    const layerList = (v) => {
        if (!v) return null;
        const list = String(v).split(',').map((s) => s.trim()).filter(Boolean);
        if (list.length > 20 || !list.every((l) => LAYER_RE.test(l))) throw new GisError('Parameter layer tidak valid', 'BAD_REQUEST', 400);
        return list;
    };

    router.use(auth, limiter);

    router.get('/health', wrap(async (req, res) => {
        const repo = await getRepo();
        const counts = await repo.counts();
        const meta = await repo.g.get(`SELECT value FROM gis_meta WHERE key='schema_version'`);
        res.json({ success: true, schema_version: meta ? Number(meta.value) : null, features: counts.total });
    }));

    router.get('/layers', wrap(async (req, res) => {
        const repo = await getRepo();
        const [layers, counts] = await Promise.all([repo.layers(), repo.counts()]);
        res.json({ success: true, layers: layers.map((l) => ({ ...l, count: counts.byLayer[l.layer_code] || 0 })), total: counts.total });
    }));

    router.get('/features', wrap(async (req, res) => {
        const repo = await getRepo();
        let bbox = null;
        if (req.query.bbox) {
            const b = parseBbox(String(req.query.bbox));
            if (!b) throw new GisError('Parameter bbox tidak valid (west,south,east,north)', 'BAD_REQUEST', 400);
            bbox = b;
        }
        if (req.query.updated_since && Number.isNaN(Date.parse(String(req.query.updated_since)))) throw new GisError('updated_since tidak valid', 'BAD_REQUEST', 400);
        const page = await repo.list({
            layers: layerList(req.query.layer), status: req.query.status ? String(req.query.status).slice(0, 50) : null, bbox,
            updatedSince: req.query.updated_since ? new Date(String(req.query.updated_since)).toISOString().replace('T', ' ').slice(0, 19) : null,
            limit: req.query.limit, cursor: req.query.cursor
        });
        res.json({ type: 'FeatureCollection', features: page.items, next_cursor: page.next_cursor });
    }));

    router.get('/features/:uuid', wrap(async (req, res) => {
        if (!UUID_RE.test(req.params.uuid)) throw new GisError('UUID tidak valid', 'BAD_REQUEST', 400);
        const f = await (await getRepo()).get(req.params.uuid);
        if (!f) throw new GisError('Fitur tidak ditemukan', 'NOT_FOUND', 404);
        res.json({ success: true, feature: f });
    }));

    router.post('/sync/billing', express.json({ limit: '10kb' }), wrap(async (req, res) => {
        const repo = await getRepo();
        const wanted = Array.isArray(req.body && req.body.layers) ? req.body.layers.filter((l) => ALL_LAYERS.includes(l)) : ALL_LAYERS;
        const report = await syncBilling(repo, { layers: wanted.length ? wanted : ALL_LAYERS, actor: actorOf(req) });
        res.json({ success: true, report });
    }));

    router.post('/import/preview', importLimiter, (req, res, next) => upload.single('file')(req, res, (err) => {
        if (err) return res.status(err.code === 'LIMIT_FILE_SIZE' ? 413 : 400).json({ success: false, message: err.code === 'LIMIT_FILE_SIZE' ? 'File terlalu besar (maks 20 MB)' : 'Unggahan tidak valid' });
        next();
    }), wrap(async (req, res) => {
        if (!req.file) throw new GisError('File belum dipilih', 'BAD_REQUEST', 400);
        let mapping = {};
        if (req.body && req.body.mapping) { try { mapping = JSON.parse(req.body.mapping); } catch (e) { throw new GisError('Pemetaan kolom bukan JSON valid', 'BAD_REQUEST', 400); } }
        const repo = await getRepo();
        let out;
        try {
            out = await importService.createPreview(repo, { filename: req.file.originalname, buffer: req.file.buffer, mapping, actor: actorOf(req) });
        } catch (e) { if (!e.status) e.status = 422; throw e; }
        res.json({ success: true, ...out });
    }));

    router.post('/import/:batch/apply', express.json({ limit: '10kb' }), wrap(async (req, res) => {
        if (!UUID_RE.test(req.params.batch)) throw new GisError('Batch tidak valid', 'BAD_REQUEST', 400);
        const out = await importService.applyBatch(await getRepo(), req.params.batch, { actor: actorOf(req) });
        res.json({ success: true, ...out });
    }));

    router.post('/import/:batch/cancel', wrap(async (req, res) => {
        if (!UUID_RE.test(req.params.batch)) throw new GisError('Batch tidak valid', 'BAD_REQUEST', 400);
        res.json({ success: true, ...(await importService.cancelBatch(await getRepo(), req.params.batch, actorOf(req))) });
    }));

    router.get('/import/batches', wrap(async (req, res) => {
        const repo = await getRepo();
        const rows = await repo.g.all(`SELECT batch_uuid, filename, format, total_features, new_features, updated_features, duplicate_features, invalid_features, status, imported_by, created_at, completed_at
            FROM gis_import_batches ORDER BY id DESC LIMIT 50`);
        res.json({ success: true, batches: rows });
    }));

    router.get('/export', wrap(async (req, res) => {
        let bbox = null;
        if (req.query.bbox) { bbox = parseBbox(String(req.query.bbox)); if (!bbox) throw new GisError('Parameter bbox tidak valid', 'BAD_REQUEST', 400); }
        const out = await exportService.exportFeatures(await getRepo(), {
            format: String(req.query.format || 'geojson').toLowerCase(), layers: layerList(req.query.layer),
            status: req.query.status ? String(req.query.status).slice(0, 50) : null, bbox, actor: actorOf(req)
        });
        res.setHeader('Content-Type', out.contentType);
        res.setHeader('Content-Disposition', `attachment; filename="${out.filename}"`);
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('Cache-Control', 'no-store');
        res.send(out.body);
    }));

    router.get('/conflicts', wrap(async (req, res) => {
        const repo = await getRepo();
        const rows = await repo.g.all(`SELECT id, feature_uuid, provider, local_revision, external_revision, conflict_fields_json, resolution_status, batch_uuid, created_at
            FROM gis_sync_conflicts WHERE resolution_status = ? ORDER BY id DESC LIMIT 200`, [req.query.status === 'resolved' ? 'resolved' : 'open']);
        res.json({ success: true, conflicts: rows.map((r) => ({ ...r, conflict_fields: JSON.parse(r.conflict_fields_json || '[]'), conflict_fields_json: undefined })) });
    }));

    return router;
}

module.exports = { createGisRouter };
