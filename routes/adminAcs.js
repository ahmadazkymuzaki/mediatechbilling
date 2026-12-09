/**
 * ACS Dashboard (GenieACS via NBI). Frontend hanya memanggil API ini; NBI tidak pernah diakses browser.
 * Auth admin (session) + permission acs.* + rate limit + audit. Password tidak pernah dikembalikan/dicatat.
 */
const express = require('express');
const router = express.Router();
const { adminAuth } = require('./adminAuth');
const { createRateLimiter } = require('../middleware/security');
const { getSettingsWithCache } = require('../config/settingsManager');
const { getVersionInfo, getVersionBadge } = require('../config/version-utils');
const cfg = require('../services/acs/acsConfig');
const { can, requirePerm } = require('../services/acs/acsAuth');
const devices = require('../services/acs/acsDeviceService');
const tasks = require('../services/acs/acsTaskService');
const wifi = require('../services/acs/acsWifiService');
const mapping = require('../services/acs/acsMappingService');
const prov = require('../services/acs/acsProvisioningService');
const audit = require('../services/acs/acsAuditService');

const readLimit = createRateLimiter({ windowMs: 60 * 1000, max: 240, keyPrefix: 'acs-read', message: 'Terlalu banyak permintaan ACS.' });
const writeLimit = createRateLimiter({ windowMs: 60 * 1000, max: 30, keyPrefix: 'acs-write', message: 'Terlalu banyak aksi ACS. Coba sesaat lagi.' });
const dangerLimit = createRateLimiter({ windowMs: 10 * 60 * 1000, max: 5, keyPrefix: 'acs-danger', message: 'Batas aksi berbahaya tercapai.' });

const wrap = (fn) => async (req, res) => {
    try { await fn(req, res); } catch (e) {
        const status = e.status && e.status >= 400 && e.status < 600 ? e.status : 500;
        if (status >= 500) require('../config/logger').error(`[ACS] ${req.method} ${req.path}: ${e.message}`);
        res.status(status).json({ success: false, message: status >= 500 && status !== 502 ? 'Terjadi kesalahan pada layanan ACS' : e.message });
    }
};
const did = (req) => String(req.params.id);

function page(view, title, extra = {}) {
    return (req, res) => {
        if (!can(req, 'acs.view')) return res.status(403).render('error', { message: 'Akses ditolak: butuh izin acs.view', error: { status: 403 } });
        res.render(view, {
            title, page: 'acs', settings: getSettingsWithCache(), acs: cfg.getPublicConfig(),
            perms: { wifi: can(req, 'acs.wifi'), action: can(req, 'acs.action'), link: can(req, 'acs.link'), provision: can(req, 'acs.provision'), factoryReset: can(req, 'acs.factory_reset') },
            deviceId: req.params.id || null, versionInfo: getVersionInfo(), versionBadge: getVersionBadge(), ...extra
        });
    };
}

// ---------- Halaman ----------
router.get('/acs', adminAuth, page('admin/acs/acs-dashboard', 'ACS Dashboard'));
router.get('/acs/onus', adminAuth, page('admin/acs/acs-onus', 'ONU Management (ACS)'));
router.get('/acs/onus/:id', adminAuth, page('admin/acs/acs-onu-detail', 'Detail ONU (ACS)'));
router.get('/acs/provisioning', adminAuth, page('admin/acs/acs-provisioning', 'Provisioning (ACS)'));

// ---------- API baca ----------
const A = '/acs/api';
router.get(`${A}/status`, adminAuth, requirePerm('acs.view'), readLimit, wrap(async (req, res) => {
    const out = { success: true, config: cfg.getPublicConfig() };
    if (cfg.isConfigured()) {
        try { out.nbi = await require('../services/acs/acsClient').ping(); } catch (e) { out.nbi = { ok: false, message: e.message }; }
    }
    res.json(out);
}));
router.get(`${A}/stats`, adminAuth, requirePerm('acs.view'), readLimit, wrap(async (req, res) => res.json({ success: true, data: await devices.stats() })));
router.get(`${A}/devices`, adminAuth, requirePerm('acs.view'), readLimit, wrap(async (req, res) => {
    const { q, status, model, linked, tag, sort, dir, page: pg, pageSize } = req.query;
    res.json({ success: true, ...(await devices.listDevices({ q, status, model, linked, tag, sort, dir, page: pg, pageSize })), models: await devices.modelOptions() });
}));
router.get(`${A}/devices/:id/summary`, adminAuth, requirePerm('acs.view'), readLimit, wrap(async (req, res) => {
    const s = await devices.cachedSummary(did(req));
    if (!s) return res.status(404).json({ success: false, message: 'Perangkat tidak ada di ringkasan lokal. Jalankan Sinkron.' });
    res.json({ success: true, data: s, link: await mapping.linkFor(did(req)) });
}));
router.get(`${A}/devices/:id/tab/:tab`, adminAuth, requirePerm('acs.view'), readLimit, wrap(async (req, res) => {
    res.json({ success: true, data: await devices.getTab(did(req), String(req.params.tab)) });
}));
router.get(`${A}/devices/:id/tasks`, adminAuth, requirePerm('acs.view'), readLimit, wrap(async (req, res) => {
    await tasks.reconcile(did(req));
    res.json({ success: true, data: await tasks.history(did(req)) });
}));
router.get(`${A}/devices/:id/events`, adminAuth, requirePerm('acs.view'), readLimit, wrap(async (req, res) => {
    res.json({ success: true, data: await devices.events(did(req)), audit: await audit.list({ deviceId: did(req), limit: 50 }) });
}));
router.get(`${A}/provisioning/overview`, adminAuth, requirePerm('acs.view'), readLimit, wrap(async (req, res) => res.json({ success: true, data: await prov.overview() })));
router.get(`${A}/provisioning/history`, adminAuth, requirePerm('acs.view'), readLimit, wrap(async (req, res) => res.json({ success: true, data: await prov.history() })));
router.get(`${A}/tasks/recent`, adminAuth, requirePerm('acs.view'), readLimit, wrap(async (req, res) => {
    const dbService = require('../services/dbService');
    await require('../services/acs/acsSchema').ensureSchema();
    res.json({ success: true, data: await dbService.dbAll('SELECT id, device_id, task_name, status, params_summary, error, actor, created_at FROM acs_task_log ORDER BY id DESC LIMIT 50') });
}));

// ---------- Aksi ----------
router.post(`${A}/sync`, adminAuth, requirePerm('acs.action'), writeLimit, wrap(async (req, res) => {
    const r = await devices.syncSummaries();
    await audit.log(req, 'SYNC', { detail: r });
    res.json({ success: true, data: r });
}));
router.post(`${A}/devices/:id/actions/:kind`, adminAuth, requirePerm('acs.action'), writeLimit, wrap(async (req, res) => {
    const kind = String(req.params.kind);
    if (!['reboot', 'refresh_inform', 'refresh_object', 'refresh_parameter', 'set_parameter'].includes(kind)) return res.status(400).json({ success: false, message: 'Aksi tidak dikenal' });
    res.json({ success: true, data: await tasks.run(req, did(req), kind, req.body || {}) });
}));
router.post(`${A}/devices/:id/factory-reset/request`, adminAuth, requirePerm('acs.factory_reset'), dangerLimit, wrap(async (req, res) => {
    const s = await devices.cachedSummary(did(req));
    if (!s || !s.serial_number) return res.status(404).json({ success: false, message: 'Serial perangkat tidak diketahui' });
    await audit.log(req, 'FACTORY_RESET_REQUESTED', { deviceId: did(req) });
    res.json({ success: true, data: tasks.requestFactoryReset(req, did(req), s.serial_number) });
}));
router.post(`${A}/devices/:id/factory-reset/confirm`, adminAuth, requirePerm('acs.factory_reset'), dangerLimit, wrap(async (req, res) => {
    res.json({ success: true, data: await tasks.confirmFactoryReset(req, did(req), req.body && req.body.token, req.body && req.body.typed) });
}));

// WiFi
router.get(`${A}/devices/:id/wifi`, adminAuth, requirePerm('acs.view'), readLimit, wrap(async (req, res) => res.json({ success: true, data: await wifi.list(did(req)) })));
router.post(`${A}/devices/:id/wifi/:index`, adminAuth, requirePerm('acs.wifi'), writeLimit, wrap(async (req, res) => {
    const b = req.body || {};
    res.json({ success: true, data: await wifi.apply(req, did(req), req.params.index, { ssid: b.ssid, password: b.password, enabled: b.enabled }) });
}));

// Mapping & integrasi Billing
router.get(`${A}/customers/search`, adminAuth, requirePerm('acs.view'), readLimit, wrap(async (req, res) => res.json({ success: true, data: await mapping.searchCustomers(req.query.q) })));
router.post(`${A}/devices/:id/link`, adminAuth, requirePerm('acs.link'), writeLimit, wrap(async (req, res) => {
    res.json({ success: true, data: await mapping.link(req, did(req), Number(req.body && req.body.customerId), 'manual') });
}));
router.delete(`${A}/devices/:id/link`, adminAuth, requirePerm('acs.link'), writeLimit, wrap(async (req, res) => { await mapping.unlink(req, did(req)); res.json({ success: true }); }));
router.post(`${A}/mapping/auto`, adminAuth, requirePerm('acs.link'), writeLimit, wrap(async (req, res) => {
    res.json({ success: true, data: await mapping.autoMatch(req, { apply: Boolean(req.body && req.body.apply) }) });
}));
router.get(`${A}/customers/:cid`, adminAuth, requirePerm('acs.view'), readLimit, wrap(async (req, res) => {
    const l = await mapping.deviceForCustomer(Number(req.params.cid));
    if (!l) return res.json({ success: true, linked: false });
    res.json({ success: true, linked: true, data: { ...l, online: require('../services/acs/acsParams').isOnline(l.last_inform, cfg.getConfig().onlineThresholdMs) } });
}));
router.get(`${A}/customers/:cid/wifi`, adminAuth, requirePerm('acs.view'), readLimit, wrap(async (req, res) => {
    const l = await mapping.deviceForCustomer(Number(req.params.cid));
    if (!l) return res.status(404).json({ success: false, message: 'Pelanggan belum tertaut ke ONU di ACS' });
    res.json({ success: true, deviceId: l.device_id, data: await wifi.list(l.device_id) });
}));
router.post(`${A}/customers/:cid/wifi/:index`, adminAuth, requirePerm('acs.wifi'), writeLimit, wrap(async (req, res) => {
    const l = await mapping.deviceForCustomer(Number(req.params.cid));
    if (!l) return res.status(404).json({ success: false, message: 'Pelanggan belum tertaut ke ONU di ACS' });
    const b = req.body || {};
    res.json({ success: true, data: await wifi.apply(req, l.device_id, req.params.index, { ssid: b.ssid, password: b.password, enabled: b.enabled }) });
}));

// Tag (satu device; pemicu preset yang sudah ada)
router.post(`${A}/devices/:id/tags`, adminAuth, requirePerm('acs.provision'), writeLimit, wrap(async (req, res) => { await prov.addTag(req, did(req), req.body && req.body.tag); res.json({ success: true }); }));
router.delete(`${A}/devices/:id/tags/:tag`, adminAuth, requirePerm('acs.provision'), writeLimit, wrap(async (req, res) => { await prov.removeTag(req, did(req), req.params.tag); res.json({ success: true }); }));

module.exports = router;
