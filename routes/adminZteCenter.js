'use strict';
/**
 * ZTE Center — halaman & API di /admin/network/zte-center.
 * Dipasang di app.js setelah blockTechnicianAccess + adminAuth.
 * Aksi tulis: hanya super_admin/admin (bukan NOC), hanya bila setting zte_center_write_enabled aktif,
 * wajib planHash dari pratinjau, dan token konfirmasi untuk aksi berisiko tinggi.
 */

const express = require('express');
const logger = require('../config/logger');
const zc = require('../services/zteCenterService');

const router = express.Router();
const BASE = '/zte-center';

function adminOf(req) {
    const s = req.session || {};
    return {
        id: s.adminId || null,
        username: s.adminUsername || s.admin_username || (s.adminUser && (s.adminUser.username || s.adminUser.name)) || (typeof s.adminUser === 'string' ? s.adminUser : null) || s.username || 'admin',
        role: String(s.adminRole || '').toLowerCase()
    };
}

function canWrite(req) {
    const s = req.session || {};
    if (!s.isAdmin && !s.adminId) return false;
    if (s.isNoc) return false;
    const role = String(s.adminRole || '').toLowerCase();
    return role === '' || role === 'super_admin' || role === 'admin' || role === 'superadmin';
}

function requireWriteRole(req, res, next) {
    if (!canWrite(req)) return res.status(403).json({ success: false, message: 'Hanya Super Admin / Admin yang boleh menjalankan aksi tulis ZTE Center' });
    return next();
}

/** Rate limit sederhana per admin (in-memory). */
function rateLimit(name, max, windowMs) {
    const hits = new Map();
    return (req, res, next) => {
        const key = `${name}:${adminOf(req).id || req.ip}`;
        const now = Date.now();
        const arr = (hits.get(key) || []).filter((t) => now - t < windowMs);
        if (arr.length >= max) return res.status(429).json({ success: false, message: 'Terlalu banyak permintaan, tunggu sebentar' });
        arr.push(now);
        hits.set(key, arr);
        return next();
    };
}

const handle = (fn) => async (req, res) => {
    try {
        const data = await fn(req, res);
        if (!res.headersSent) res.json({ success: true, data });
    } catch (e) {
        const status = e.status || (e.name === 'ZteCliError' ? 400 : 500);
        if (status >= 500) logger.error(`[ZTE-CENTER] ${req.method} ${req.originalUrl}: ${e.message}`);
        if (!res.headersSent) res.status(status).json({ success: false, message: e.message, field: e.field || undefined });
    }
};

const oltId = (req) => {
    const n = Number(req.params.oltId);
    if (!Number.isInteger(n) || n <= 0) throw Object.assign(new zc.ZteCliError('ID OLT tidak valid'), { status: 400 });
    return n;
};
const force = (req) => req.query.force === '1' || req.query.force === 'true';

// ------------------------------------------------------------------ halaman

router.get(BASE, async (req, res) => {
    try {
        const olts = await zc.listZteOlts();
        res.render('admin/network/zte-center', {
            title: 'ZTE Center',
            page: 'zte_center',
            olts,
            selectedOltId: Number(req.query.olt) || (olts[0] && olts[0].id) || null,
            canWrite: canWrite(req),
            writeEnabled: zc.writeEnabled()
        });
    } catch (e) {
        logger.error(`[ZTE-CENTER] render: ${e.message}`);
        res.status(500).send('Terjadi kesalahan pada server');
    }
});

// ------------------------------------------------------------------ baca

router.get(`${BASE}/api/olts`, handle(async () => zc.listZteOlts()));
router.get(`${BASE}/api/customers/search`, handle(async (req) => zc.searchCustomers(req.query.q)));
router.get(`${BASE}/api/customers/:id/credentials`, requireWriteRole, handle(async (req) => {
    const c = await zc.customerSecret(req.params.id);
    if (!c) throw Object.assign(new zc.ZteCliError('Pelanggan tidak ditemukan'), { status: 404 });
    return { id: c.id, name: c.name, pppoe_username: c.pppoe_username, pppoe_password: c.pppoe_password };
}));
router.get(`${BASE}/api/audit`, handle(async (req) => zc.listAudit({
    oltId: req.query.oltId, action: req.query.action, status: req.query.status, admin: req.query.admin, search: req.query.search, limit: req.query.limit
})));

router.get(`${BASE}/api/:oltId/header`, handle(async (req) => zc.header(oltId(req), { force: force(req) })));
router.get(`${BASE}/api/:oltId/chassis`, handle(async (req) => zc.chassis(oltId(req), { force: force(req) })));
router.get(`${BASE}/api/:oltId/uplinks`, handle(async (req) => zc.uplinks(oltId(req), { force: force(req) })));
router.get(`${BASE}/api/:oltId/pons`, handle(async (req) => zc.ponPorts(oltId(req), { force: force(req) })));
router.get(`${BASE}/api/:oltId/profiles`, handle(async (req) => zc.profiles(oltId(req), { force: force(req) })));
router.get(`${BASE}/api/:oltId/uncfg`, handle(async (req) => zc.uncfg(oltId(req))));
router.get(`${BASE}/api/:oltId/next-onu-id`, handle(async (req) => zc.nextFreeId(oltId(req), req.query.pon)));

// Pemetaan ONU ↔ pelanggan: scan lewat job 'mapping', hasil terakhir dibaca di sini. Simpan hanya ke billing.
router.get(`${BASE}/api/:oltId/mapping`, handle(async (req) => zc.lastMapping(oltId(req))));
router.post(`${BASE}/api/:oltId/mapping`, requireWriteRole, rateLimit('mapping', 20, 60000), handle(async (req) => zc.saveMappings(oltId(req), (req.body || {}).items, adminOf(req))));

// Template provisioning (nilai bawaan wizard; tanpa rahasia). Ubah/hapus hanya role tulis.
router.get(`${BASE}/api/:oltId/templates`, handle(async (req) => zc.listTemplates(oltId(req))));
router.post(`${BASE}/api/:oltId/templates`, requireWriteRole, handle(async (req) => zc.saveTemplate(oltId(req), req.body || {}, adminOf(req))));
router.delete(`${BASE}/api/templates/:id`, requireWriteRole, handle(async (req) => zc.deleteTemplate(req.params.id)));
router.get(`${BASE}/api/:oltId/onus`, handle(async (req) => zc.explorer(oltId(req), req.query)));
router.get(`${BASE}/api/:oltId/onu/diagnostics`, handle(async (req) => zc.onuDiagnostics(oltId(req), req.query.onu)));
router.get(`${BASE}/api/:oltId/optical/summary`, handle(async (req) => zc.opticalSummary(oltId(req))));
router.get(`${BASE}/api/:oltId/optical/pon`, handle(async (req) => zc.opticalPon(oltId(req), req.query.pon)));
router.get(`${BASE}/api/:oltId/batch/name-candidates`, handle(async (req) => zc.nameCandidates(oltId(req))));
router.get(`${BASE}/api/:oltId/batch/dead-candidates`, handle(async (req) => zc.deadCandidates(oltId(req), req.query.days)));

// ------------------------------------------------------------------ backup & audit

router.get(`${BASE}/api/:oltId/snapshots`, handle(async (req) => zc.listSnapshots(oltId(req))));
router.post(`${BASE}/api/:oltId/snapshots`, rateLimit('snapshot', 6, 60000), handle(async (req) => zc.snapshot(oltId(req), adminOf(req), req.body && req.body.note)));
router.get(`${BASE}/api/:oltId/snapshots/diff`, handle(async (req) => zc.diffSnapshots(oltId(req), req.query.a, req.query.b)));
router.get(`${BASE}/api/:oltId/snapshots/:id/download`, async (req, res) => {
    try {
        const snap = await zc.getSnapshot(oltId(req), req.params.id);
        const stamp = String(snap.created_at || '').replace(/[^0-9]/g, '').slice(0, 14);
        res.setHeader('Content-Type', 'text/plain; charset=utf-8');
        res.setHeader('Content-Disposition', `attachment; filename="zte-olt${snap.olt_id}-${stamp || snap.id}.cfg"`);
        res.send(snap.content);
    } catch (e) {
        res.status(e.status || 500).json({ success: false, message: e.message });
    }
});

// ------------------------------------------------------------------ job latar belakang (operasi lama)

router.post(`${BASE}/api/:oltId/jobs`, rateLimit('jobs', 20, 60000), handle(async (req) => {
    const { kind, params } = req.body || {};
    return zc.startJob(oltId(req), String(kind || ''), params || {}, adminOf(req));
}));
router.get(`${BASE}/api/jobs/:id`, handle(async (req) => zc.getJob(req.params.id)));

// ------------------------------------------------------------------ tulis

router.post(`${BASE}/api/:oltId/dry-run`, handle(async (req) => {
    const { action, params } = req.body || {};
    return zc.dryRun(oltId(req), String(action || ''), params || {});
}));

router.post(`${BASE}/api/:oltId/execute`, requireWriteRole, rateLimit('execute', 20, 60000), handle(async (req) => {
    const { action, params, planHash, confirmText } = req.body || {};
    return zc.execute(oltId(req), String(action || ''), params || {}, { admin: adminOf(req), planHash, confirmText });
}));

router.post(`${BASE}/api/:oltId/console`, rateLimit('console', 30, 60000), handle(async (req) => {
    const cmd = req.body && req.body.command;
    if (!zc.guard.isReadOnlyCommand(cmd) && !canWrite(req)) {
        throw Object.assign(new zc.ZteCliError('Role Anda hanya boleh menjalankan perintah show'), { status: 403 });
    }
    return zc.consoleExec(oltId(req), cmd, { admin: adminOf(req) });
}));

module.exports = router;
module.exports._internals = { canWrite, adminOf };
