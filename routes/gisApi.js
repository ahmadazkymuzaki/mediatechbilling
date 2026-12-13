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
 *  GET  /api/gis/google-maps/geojson     -> GeoJSON untuk Maps JS Data Layer (login admin ATAU token google_maps)
 *  GET  /api/gis/conflicts/:id, POST /api/gis/conflicts/:id/resolve {decision}
 *  GET  /api/gis/jobs, POST /api/gis/jobs/sync, POST /api/gis/jobs/:uuid/retry
 *  GET/POST/DELETE /api/gis/tokens       -> kelola token akses baca-saja
 */
const express = require('express');
const multer = require('multer');
const { getGisDb } = require('../services/gis/db');
const { GisRepository, GisError } = require('../services/gis/repository');
const importService = require('../services/gis/importService');
const exportService = require('../services/gis/exportService');
const { syncFromBilling, ALL_LAYERS } = require('../services/gis/billingSource');
const { parseBbox } = require('../utils/mapLayers');
const tokenService = require('../services/gis/tokenService');
const permissions = require('../services/gis/permissions');
const conflictService = require('../services/gis/conflictService');
const { JobQueue } = require('../services/gis/queueService');
const { navLinks } = require('../services/gis/navigation');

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

    // Penegakan izin GIS per rute. assumeRole hanya untuk tes (tanpa sesi); produksi selalu lewat sesi admin.
    const need = (perm) => async (req, res, next) => {
        try {
            if (await permissions.can(await getRepo(), req.session, perm, deps.assumeRole || null)) return next();
            return res.status(403).json({ success: false, code: 'FORBIDDEN', message: 'Anda tidak memiliki izin GIS untuk tindakan ini (' + perm + ')' });
        } catch (e) { return res.status(500).json({ success: false, message: 'Terjadi kesalahan pada modul GIS' }); }
    };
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

    // Endpoint GeoJSON untuk Google Maps: login admin ATAU token (Authorization: Bearer / ?token=).
    // Akses token selalu baca-saja, dibatasi layer-nya, dan nama pelanggan disamarkan.
    router.get('/google-maps/geojson', limiter, async (req, res, next) => {
        try {
            const bearer = String(req.headers.authorization || '');
            const raw = bearer.startsWith('Bearer ') ? bearer.slice(7).trim() : (typeof req.query.token === 'string' ? req.query.token : '');
            if (!raw) return auth(req, res, () => need('gis.view')(req, res, () => { req.gisAccess = { admin: true }; next(); }));
            const repo = await getRepo();
            const t = await tokenService.verifyToken(repo, raw, 'google_maps');
            if (!t) return res.status(401).json({ success: false, message: 'Token tidak valid' });
            req.gisAccess = { token: t };
            return next();
        } catch (e) { return res.status(500).json({ success: false, message: 'Terjadi kesalahan pada modul GIS' }); }
    }, wrap(async (req, res) => {
        const repo = await getRepo();
        const access = req.gisAccess;
        let bbox = null;
        if (req.query.bbox) { bbox = parseBbox(String(req.query.bbox)); if (!bbox) throw new GisError('Parameter bbox tidak valid (west,south,east,north)', 'BAD_REQUEST', 400); }
        if (req.query.updated_since && Number.isNaN(Date.parse(String(req.query.updated_since)))) throw new GisError('updated_since tidak valid', 'BAD_REQUEST', 400);
        let layers = layerList(req.query.layer);
        if (access.token) {
            layers = layers ? layers.filter((l) => access.token.layers.includes(l)) : access.token.layers;
            if (!layers.length) throw new GisError('Layer tidak diizinkan untuk token ini', 'FORBIDDEN', 403);
        }
        const page = await repo.list({
            layers, status: req.query.status ? String(req.query.status).slice(0, 50) : null, bbox,
            updatedSince: req.query.updated_since ? new Date(String(req.query.updated_since)).toISOString().replace('T', ' ').slice(0, 19) : null,
            limit: Math.min(parseInt(req.query.limit, 10) || 500, 2000), cursor: req.query.cursor
        });
        const features = page.items.map((f) => {
            const p = { ...f.properties };
            if (access.token && p.layer === 'customers') p.name = 'Pelanggan';
            if (access.token) { delete p.source_id; delete p.billing_id; delete p.odp_id; }
            const rep = f.geometry && f.geometry.type === 'Point' ? { lat: f.geometry.coordinates[1], lng: f.geometry.coordinates[0] } : null;
            if (rep) p.navigate_url = navLinks(rep.lat, rep.lng).directions;
            return { ...f, properties: p };
        });
        res.setHeader('Cache-Control', access.token ? 'private, no-store' : 'private, max-age=30');
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.type('application/geo+json').send(JSON.stringify({ type: 'FeatureCollection', features, next_cursor: page.next_cursor }));
    }));

    router.use(auth, limiter);

    router.get('/health', need('gis.view'), wrap(async (req, res) => {
        const repo = await getRepo();
        const counts = await repo.counts();
        const meta = await repo.g.get(`SELECT value FROM gis_meta WHERE key='schema_version'`);
        res.json({ success: true, schema_version: meta ? Number(meta.value) : null, features: counts.total });
    }));

    router.get('/layers', need('gis.view'), wrap(async (req, res) => {
        const repo = await getRepo();
        const [layers, counts] = await Promise.all([repo.layers(), repo.counts()]);
        res.json({ success: true, layers: layers.map((l) => ({ ...l, count: counts.byLayer[l.layer_code] || 0 })), total: counts.total });
    }));

    router.get('/features', need('gis.view'), wrap(async (req, res) => {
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

    router.get('/features/:uuid', need('gis.view'), wrap(async (req, res) => {
        if (!UUID_RE.test(req.params.uuid)) throw new GisError('UUID tidak valid', 'BAD_REQUEST', 400);
        const f = await (await getRepo()).get(req.params.uuid);
        if (!f) throw new GisError('Fitur tidak ditemukan', 'NOT_FOUND', 404);
        const g = f.geometry && f.geometry.type === 'Point' ? { lat: f.geometry.coordinates[1], lng: f.geometry.coordinates[0] } : null;
        res.json({ success: true, feature: f, navigation: g ? navLinks(g.lat, g.lng) : null });
    }));

    router.post('/sync/billing', need('gis.sync'), express.json({ limit: '10kb' }), wrap(async (req, res) => {
        const repo = await getRepo();
        const wanted = Array.isArray(req.body && req.body.layers) ? req.body.layers.filter((l) => ALL_LAYERS.includes(l)) : ALL_LAYERS;
        const report = await syncBilling(repo, { layers: wanted.length ? wanted : ALL_LAYERS, actor: actorOf(req) });
        res.json({ success: true, report });
    }));

    router.post('/import/preview', need('gis.import'), importLimiter, (req, res, next) => upload.single('file')(req, res, (err) => {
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

    router.post('/import/:batch/apply', need('gis.import'), express.json({ limit: '10kb' }), wrap(async (req, res) => {
        if (!UUID_RE.test(req.params.batch)) throw new GisError('Batch tidak valid', 'BAD_REQUEST', 400);
        const out = await importService.applyBatch(await getRepo(), req.params.batch, { actor: actorOf(req) });
        res.json({ success: true, ...out });
    }));

    router.post('/import/:batch/cancel', need('gis.import'), wrap(async (req, res) => {
        if (!UUID_RE.test(req.params.batch)) throw new GisError('Batch tidak valid', 'BAD_REQUEST', 400);
        res.json({ success: true, ...(await importService.cancelBatch(await getRepo(), req.params.batch, actorOf(req))) });
    }));

    router.get('/import/batches', need('gis.view'), wrap(async (req, res) => {
        const repo = await getRepo();
        const rows = await repo.g.all(`SELECT batch_uuid, filename, format, total_features, new_features, updated_features, duplicate_features, invalid_features, status, imported_by, created_at, completed_at
            FROM gis_import_batches ORDER BY id DESC LIMIT 50`);
        res.json({ success: true, batches: rows });
    }));

    router.get('/export', need('gis.export'), wrap(async (req, res) => {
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

    // ---------- konflik (keputusan selalu dari manusia) ----------
    router.get('/conflicts', need('gis.view'), wrap(async (req, res) => {
        const st = ['open', 'accepted_external', 'kept_local', 'ignored'].includes(req.query.status) ? req.query.status : 'open';
        res.json({ success: true, conflicts: await conflictService.listConflicts(await getRepo(), { status: st }) });
    }));
    router.get('/conflicts/:id', need('gis.view'), wrap(async (req, res) => {
        res.json({ success: true, conflict: await conflictService.getConflict(await getRepo(), req.params.id) });
    }));
    router.post('/conflicts/:id/resolve', need('gis.conflict.resolve'), express.json({ limit: '10kb' }), wrap(async (req, res) => {
        res.json({ success: true, ...(await conflictService.resolveConflict(await getRepo(), req.params.id, req.body && req.body.decision, actorOf(req))) });
    }));

    // ---------- antrean job ----------
    router.get('/jobs', need('gis.view'), wrap(async (req, res) => {
        const q = new JobQueue((await getRepo()).g);
        res.json({ success: true, stats: await q.stats(), jobs: await q.list({ status: req.query.status, limit: req.query.limit }) });
    }));
    router.post('/jobs/sync', need('gis.sync'), express.json({ limit: '10kb' }), wrap(async (req, res) => {
        const q = new JobQueue((await getRepo()).g);
        const wanted = Array.isArray(req.body && req.body.layers) ? req.body.layers.filter((l) => ALL_LAYERS.includes(l)) : [];
        const bucket = Math.floor(Date.now() / 60000);
        const out = await q.enqueue({ operation: 'billing_sync', payload: wanted.length ? { layers: wanted } : {}, idempotencyKey: `manual:billing_sync:${wanted.sort().join(',') || 'all'}:${bucket}` });
        res.status(out.duplicate ? 200 : 202).json({ success: true, ...out, note: 'Job dijalankan oleh worker GIS (proses terpisah).' });
    }));
    router.post('/jobs/:uuid/retry', need('gis.sync'), wrap(async (req, res) => {
        if (!UUID_RE.test(req.params.uuid)) throw new GisError('UUID tidak valid', 'BAD_REQUEST', 400);
        const ok = await new JobQueue((await getRepo()).g).retryDead(req.params.uuid);
        if (!ok) throw new GisError('Job tidak ditemukan atau tidak berstatus dead', 'NOT_FOUND', 404);
        res.json({ success: true, job_uuid: req.params.uuid, status: 'pending' });
    }));

    // ---------- izin GIS ----------
    router.get('/permissions/me', wrap(async (req, res) => {
        const repo = await getRepo();
        const identity = permissions.identityOf(req.session) || (deps.assumeRole ? { subject: 'test', role: deps.assumeRole } : null);
        res.json({ success: true, role: identity && identity.role, permissions: [...await permissions.effective(repo, identity)], all: permissions.PERMISSIONS });
    }));
    router.get('/permissions', need('gis.permissions.manage'), wrap(async (req, res) => {
        res.json({ success: true, defaults: permissions.ROLE_DEFAULTS, overrides: await (await getRepo()).g.all('SELECT subject, permission, allowed, updated_by, updated_at FROM gis_permission_overrides ORDER BY subject, permission') });
    }));
    router.put('/permissions', need('gis.permissions.manage'), express.json({ limit: '10kb' }), wrap(async (req, res) => {
        const b = req.body || {};
        await permissions.setOverride(await getRepo(), { subject: String(b.subject || ''), permission: String(b.permission || ''), allowed: b.allowed === null ? null : !!b.allowed, actor: actorOf(req) });
        res.json({ success: true });
    }));

    // ---------- token akses baca-saja ----------
    const baseOf = (req) => {
        const env = process.env.GIS_PUBLIC_BASE_URL;
        if (env && /^https?:\/\/[^\s/]+$/.test(env.replace(/\/+$/, ''))) return env.replace(/\/+$/, '');
        return `${req.protocol}://${req.get('host')}`;
    };
    router.get('/tokens', need('gis.token.manage'), wrap(async (req, res) => {
        res.json({ success: true, tokens: await tokenService.listTokens(await getRepo()), default_layers: tokenService.DEFAULT_LAYERS, allowed_layers: tokenService.ALLOWED_LAYERS });
    }));
    router.post('/tokens', need('gis.token.manage'), express.json({ limit: '10kb' }), wrap(async (req, res) => {
        const b = req.body || {};
        const out = await tokenService.createToken(await getRepo(), { label: b.label, purpose: b.purpose, layers: Array.isArray(b.layers) ? b.layers : null, days: b.days, actor: actorOf(req) });
        const base = baseOf(req);
        // Token asli hanya ditampilkan sekali di respons ini
        res.status(201).json({ success: true, ...out,
            network_link_url: out.purpose === 'google_earth' ? `${base}/api/gis/google-earth/network-link/${out.token}.kml` : null,
            map_url: out.purpose === 'google_maps' ? `${base}/gis/peta/${out.token}` : null,
            geojson_url: out.purpose === 'google_maps' ? `${base}/api/gis/google-maps/geojson?token=${out.token}` : null,
            warning: 'Simpan tautan ini sekarang; token tidak dapat ditampilkan lagi. Siapa pun yang memegang tautan dapat melihat data layer terpilih (nama pelanggan disamarkan).' });
    }));
    router.delete('/tokens/:id', need('gis.token.manage'), wrap(async (req, res) => {
        res.json({ success: true, ...(await tokenService.revokeToken(await getRepo(), req.params.id, actorOf(req))) });
    }));

    return router;
}

module.exports = { createGisRouter };
