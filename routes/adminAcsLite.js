/**
 * Integrasi ACS Lite (Tahap 1): status koneksi, sinkron, dan mapping perangkat <-> pelanggan.
 * Memakai sesi admin dan permission acs.* yang sudah ada. Browser tidak pernah menghubungi ACS Lite langsung.
 */
const express = require('express');
const router = express.Router();
const { adminAuth } = require('./adminAuth');
const { createRateLimiter } = require('../middleware/security');
const { can, requirePerm } = require('../services/acslite/auth');
const config = require('../services/acslite/config');
const { getConfig } = config;
const client = require('../services/acslite/client');
const sync = require('../services/acslite/sync');
const mapping = require('../services/acslite/mapping');
const audit = require('../services/acslite/audit');
const { validate, keep } = require('../services/acslite/customer');
const cache = require('../services/acslite/cache');
const dbService = require('../services/dbService');

const readLimit = createRateLimiter({ windowMs: 60 * 1000, max: 240, keyPrefix: 'acslite-read', message: 'Terlalu banyak permintaan.' });
const writeLimit = createRateLimiter({ windowMs: 60 * 1000, max: 30, keyPrefix: 'acslite-write', message: 'Terlalu banyak aksi. Coba sesaat lagi.' });

const wrap = (fn) => async (req, res) => {
    try { res.json({ success: true, data: await fn(req) }); } catch (e) {
        const status = e.status && e.status >= 400 && e.status < 600 ? e.status : 500;
        if (status === 500) require('../config/logger').error(`[ACSLITE] ${req.method} ${req.path}: ${e.message}`);
        res.status(status).json({ success: false, message: status === 500 ? 'Terjadi kesalahan pada integrasi ACS Lite.' : e.message });
    }
};
const read = [adminAuth, requirePerm('acs.view'), readLimit];
const write = [adminAuth, requirePerm('acs.link'), writeLimit];
const A = '/acslite/api';
const modemRights = (req) => ({ canWifi: can(req, 'acs.wifi'), canReboot: can(req, 'acs.action') });

router.get('/acslite', adminAuth, (req, res) => {
    if (!can(req, 'acs.view')) return res.status(403).render('error', { message: 'Akses ditolak: butuh izin acs.view', error: { status: 403 } });
    const { getSettingsWithCache } = require('../config/settingsManager');
    const { getVersionInfo, getVersionBadge } = require('../config/version-utils');
    const c = getConfig();
    res.render('admin/acslite/index', {
        title: 'ACS Lite', page: 'acslite', settings: getSettingsWithCache(), versionInfo: getVersionInfo(), versionBadge: getVersionBadge(),
        acslite: { enabled: c.enabled, problem: c.problem, host: c.host }, canLink: can(req, 'acs.link'),
        ...(c.ready ? modemRights(req) : { canWifi: false, canReboot: false })
    });
});

// pengaturan integrasi dari UI (admin). Token hanya bisa diganti, tidak pernah dibaca balik.
router.get(`${A}/config`, ...write, wrap(async () => {
    const c = getConfig();
    return { enabled: c.enabled, url: c.url, syncIntervalMin: c.syncIntervalMin, tokenSet: !!c.token, ca: c.ca, customerControl: c.customerControl, fromUi: c.fromUi };
}));
router.post(`${A}/config/test`, ...write, wrap(async (req) => {
    const c = config.candidate(req.body || {});
    const h = await client.health(c);
    return { acs: !!(h.acs && h.acs.ok), devices: h.devices };
}));
router.post(`${A}/config`, ...write, wrap(async (req) => {
    const c = config.save(req.body || {});
    sync.restart();
    await require('../services/acslite/audit').log(req, 'ACSLITE_CONFIG', { detail: { host: c.host, enabled: c.enabled } });
    return { saved: true };
}));
router.get(`${A}/status`, ...read, wrap(async () => {
    const c = getConfig();
    let health = null, error = null;
    if (c.ready) {
        const started = Date.now();
        try { const h = await client.health(); health = { ms: Date.now() - started, acs: !!(h.acs && h.acs.ok), devices: h.devices }; } catch (e) { error = e.message; }
    }
    return { enabled: c.enabled, problem: c.problem, host: c.host, health, error, sync: sync.state, cache: await mapping.summary() };
}));
router.post(`${A}/sync`, ...write, wrap(() => sync.sync()));
// tab "Perangkat ACS" di detail pelanggan: dari cache, jadi tetap tampil saat ACS Lite mati
router.get(`${A}/customers/:cid/devices`, ...read, wrap(async (req) => {
    const c = getConfig();
    if (!c.enabled) return { enabled: false };
    const limit = Date.now() - 3 * c.syncIntervalMin * 60000;
    const devices = (await mapping.forCustomer(req.params.cid)).map((d) => ({ ...d, stale: new Date(d.syncedAt).getTime() < limit }));
    return { enabled: true, ready: c.ready, canLink: can(req, 'acs.link'), ...modemRights(req), devices };
}));
router.get(`${A}/devices/:sn/live`, ...read, wrap(async (req) => {
    const sn = String(req.params.sn);
    if (!(await mapping.exists(sn))) throw Object.assign(new Error('Perangkat tidak dikenal.'), { status: 404 });
    return client.device(sn);
}));
router.get(`${A}/devices`, ...read, wrap((req) => mapping.list({ q: req.query.q, filter: req.query.filter, page: req.query.page })));
router.get(`${A}/devices/:sn/history`, ...read, wrap((req) => mapping.historyOf(String(req.params.sn))));
router.get(`${A}/customers/search`, ...read, wrap((req) => mapping.searchCustomers(req.query.q)));
router.get(`${A}/auto`, ...read, wrap(() => mapping.preview()));
router.post(`${A}/auto`, ...write, wrap((req) => mapping.apply(req, (req.body || {}).pairs)));
router.post(`${A}/devices/:sn/link`, ...write, wrap((req) => {
    const b = req.body || {};
    return mapping.link(req, String(req.params.sn), b.customerId, { move: b.move === true });
}));
router.delete(`${A}/devices/:sn/link`, ...write, wrap((req) => mapping.unlink(req, String(req.params.sn))));

// WiFi dan restart oleh admin. Panel ACS Lite tetap yang menentukan apakah Billing boleh mengubah modem.
const modemAction = (action, perm) => router.post(`${A}/devices/:sn/${action}`, adminAuth, requirePerm(perm), writeLimit, wrap(async (req) => {
    const sn = String(req.params.sn);
    if (!(await mapping.exists(sn))) throw Object.assign(new Error('Perangkat tidak dikenal.'), { status: 404 });
    const payload = validate(action, req.body || {});
    // password sengaja tidak ikut dicatat
    const entry = { deviceId: sn, detail: action === 'wifi' ? { ssid: payload.ssid || null, passwordChanged: !!payload.password } : null };
    const name = action === 'wifi' ? 'ACSLITE_ADMIN_WIFI' : 'ACSLITE_ADMIN_REBOOT';
    try {
        const r = await client.action(sn, action, payload, require('crypto').randomUUID());
        await audit.log(req, name, entry);
        if (payload.password) await keep(sn, payload.password);
        return { immediate: !!(r && r.immediate) };
    } catch (e) {
        await audit.log(req, name, { ...entry, result: 'gagal' });
        throw e;
    }
}));
modemAction('wifi', 'acs.wifi');
modemAction('reboot', 'acs.action');
// password WiFi yang pernah dikirim dari Billing ke modem ini, untuk pemilik yang sekarang
router.post(`${A}/devices/:sn/password`, adminAuth, requirePerm('acs.wifi'), writeLimit, wrap(async (req) => {
    const sn = String(req.params.sn);
    if (!(await mapping.exists(sn))) throw Object.assign(new Error('Perangkat tidak dikenal.'), { status: 404 });
    const link = await dbService.dbGet('SELECT customer_id FROM acsl_link WHERE sn = ?', [sn]);
    const list = await cache.passwords(sn, link ? link.customer_id : 0);
    await audit.log(req, 'ACSLITE_ADMIN_PASSWORD_VIEW', { deviceId: sn, customerId: link ? link.customer_id : null });
    return list;
}));

module.exports = router;
