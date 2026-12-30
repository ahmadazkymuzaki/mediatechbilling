/**
 * Integrasi ACS Lite (Tahap 1): status koneksi, sinkron, dan mapping perangkat <-> pelanggan.
 * Memakai sesi admin dan permission acs.* yang sudah ada. Browser tidak pernah menghubungi ACS Lite langsung.
 */
const { localDate } = require('../utils/billingPeriod');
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
const customerAudit = require('../services/acslite/customerAudit');
const { actorFromReq } = require('../services/acslite/auth');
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

// ---- Audit pelanggan terhadap ACS Lite (services/acslite/customerAudit.js) ----
router.get('/acslite/audit', adminAuth, (req, res) => {
    if (!can(req, 'acs.view')) return res.status(403).render('error', { message: 'Akses ditolak: butuh izin acs.view', error: { status: 403 } });
    const { getSettingsWithCache } = require('../config/settingsManager');
    const { getVersionInfo, getVersionBadge } = require('../config/version-utils');
    res.render('admin/acslite/audit', { title: 'Audit Customer ACS Lite', page: 'acslite_audit', settings: getSettingsWithCache(), versionInfo: getVersionInfo(), versionBadge: getVersionBadge(), canLink: can(req, 'acs.link') });
});
router.get(`${A}/audit/summary`, ...read, wrap(() => customerAudit.summary()));
router.get(`${A}/audit/rows`, ...read, wrap((req) => customerAudit.list(req.query)));
router.get(`${A}/audit/detail`, ...read, wrap((req) => customerAudit.detail(req.query.key)));
router.post(`${A}/audit/run`, ...write, wrap((req) => customerAudit.run({ source: 'admin', actor: actorFromReq(req).name })));
router.post(`${A}/audit/link`, ...write, wrap((req) => {
    const b = req.body || {};
    return customerAudit.connect(req, b.customerId, b.sn, { move: b.move === true, confirmMismatch: b.confirmMismatch === true });
}));
router.post(`${A}/audit/unlink`, ...write, wrap((req) => customerAudit.disconnect(req, (req.body || {}).customerId, (req.body || {}).sn)));

// berisi nomor HP pelanggan: hanya admin
router.get('/acslite/audit/export', adminAuth, requirePerm('acs.link'), writeLimit, async (req, res) => {
    try {
        const ExcelJS = require('exceljs');
        const columns = [['No', 6], ['ID Customer', 12], ['Nama Customer', 28], ['Username PPPoE', 22], ['Nomor HP', 18], ['SN Modem Billing', 22], ['SN Modem ACS Lite', 22],
            ['Model Modem', 20], ['Device ID', 22], ['Status Koneksi', 20], ['Keterangan', 52], ['Last Inform', 22], ['Last Audit', 22], ['Area', 18], ['ODP', 18]];
        // nilai yang diawali = + - @ tidak boleh dibaca Excel sebagai rumus
        const csv = req.query.format === 'csv';
        const safe = (v) => (csv && typeof v === 'string' && /^[=+\-@\t\r]/.test(v) ? "'" + v : v ?? '');
        const when = (v) => (v ? new Date(v).toLocaleString('id-ID', { timeZone: 'Asia/Jakarta' }) : '');
        const rows = (await customerAudit.exportRows(req.query)).map((r, i) => [i + 1, r.customer_id, r.name, r.pppoe_username, r.phone, r.billing_sn, r.acs_sn,
            r.model, r.acs_sn, r.status, r.reason, when(r.last_inform), when(r.checked_at), r.area, r.odp].map(safe));
        const book = new ExcelJS.Workbook();
        const sheet = book.addWorksheet('Audit ACS Lite');
        sheet.columns = columns.map(([header, width]) => ({ header, width }));
        sheet.getRow(1).font = { bold: true };
        sheet.addRows(rows);
        res.set('Cache-Control', 'no-store');
        res.attachment(`audit-acslite-${localDate(new Date())}.${csv ? 'csv' : 'xlsx'}`);
        if (csv) { res.write('\ufeff'); await book.csv.write(res); } else await book.xlsx.write(res);
        res.end();
    } catch (e) {
        require('../config/logger').error(`[ACSLITE-AUDIT] export: ${e.message}`);
        if (!res.headersSent) res.status(500).send('Export gagal.');
    }
});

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

// jeda lapor semua modem sekaligus
router.post(`${A}/inform-interval`, adminAuth, requirePerm('acs.action'), writeLimit, wrap(async (req) => {
    const seconds = Number((req.body || {}).seconds);
    if (!Number.isInteger(seconds) || seconds < 300 || seconds > 86400) throw Object.assign(new Error('Jeda lapor 300–86400 detik.'), { status: 400 });
    const result = await client.informInterval(seconds);
    await audit.log(req, 'ACSLITE_INFORM_INTERVAL', { detail: { seconds, queued: result.queued, failed: result.failed } });
    return result;
}));

// ---- URL ACS di modem -> alamat lokal, bertahap ----
const acsUrl = require('../services/acslite/acsUrl');
const urlRights = [adminAuth, requirePerm('acs.action'), writeLimit];
router.get(`${A}/acs-url`, adminAuth, requirePerm('acs.action'), readLimit, wrap(() => acsUrl.overview()));
router.post(`${A}/acs-url/read`, ...urlRights, wrap(async (req) => {
    const r = await acsUrl.read();
    await audit.log(req, 'ACSLITE_URL_READ', { detail: { queued: r.queued } });
    return r;
}));
router.post(`${A}/acs-url/move`, ...urlRights, wrap(async (req) => {
    const sn = String((req.body || {}).sn || '');
    const r = await acsUrl.move(actorFromReq(req).name, sn);
    await audit.log(req, 'ACSLITE_URL_MOVE', { deviceId: sn || null, detail: r });
    return r;
}));
router.post(`${A}/acs-url/dismiss`, ...urlRights, wrap(async (req) => {
    const sn = String((req.body || {}).sn || '');
    await acsUrl.dismiss(sn);
    await audit.log(req, 'ACSLITE_URL_DISMISS', { deviceId: sn });
    return { ok: true };
}));

// ---- Notifikasi Telegram modem down/up ----
const alerts = require('../services/acslite/alerts');
router.get(`${A}/alerts`, ...write, wrap(async () => alerts.settings()));
router.post(`${A}/alerts`, ...write, wrap(async (req) => {
    const saved = alerts.save(req.body || {});
    await audit.log(req, 'ACSLITE_ALERT_CONFIG', { detail: { enabled: saved.enabled, minutes: saved.minutes } });
    return saved;
}));
router.post(`${A}/alerts/test`, ...write, wrap(async (req) => {
    const text = '✅ Tes notifikasi modem ACS Lite dari Billing MediaTech.';
    const chat = String((req.body || {}).chatId || '').trim();
    // chat ID Telegram diisi: tes ke Telegram itu saja; kosong: tes ke semua tujuan (grup teknisi WhatsApp dan/atau Telegram)
    if (chat) { await alerts.send(text, chat); return { sent: true }; }
    return { sent: true, ...(await alerts.deliver(text)) };
}));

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
// status ACS diberi tanda sesi PPPoE: modem bisa online di MikroTik walau berhenti melapor ke ACS
router.get(`${A}/devices`, ...read, wrap(async (req) => {
    const out = await mapping.list({ q: req.query.q, filter: req.query.filter, status: req.query.status, page: req.query.page });
    return { ...out, items: await require('../services/acslite/summon').annotate(out.items) };
}));
router.get(`${A}/devices/:sn/history`, ...read, wrap((req) => mapping.historyOf(String(req.params.sn))));
router.get(`${A}/customers/search`, ...read, wrap((req) => mapping.searchCustomers(req.query.q)));
router.get(`${A}/auto`, ...read, wrap(() => mapping.preview()));
router.post(`${A}/auto`, ...write, wrap((req) => mapping.apply(req, (req.body || {}).pairs)));
router.post(`${A}/devices/:sn/link`, ...write, wrap((req) => {
    const b = req.body || {};
    return mapping.link(req, String(req.params.sn), b.customerId, { move: b.move === true });
}));
router.delete(`${A}/devices/:sn/link`, ...write, wrap((req) => mapping.unlink(req, String(req.params.sn))));
// hapus modem lama (sudah diganti) dari data Billing; tidak menyentuh panel ACS Lite
router.delete(`${A}/devices/:sn`, ...write, wrap((req) => mapping.remove(req, String(req.params.sn))));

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
        await keep(sn, payload);
        return { immediate: !!(r && r.immediate) };
    } catch (e) {
        await audit.log(req, name, { ...entry, result: 'gagal' });
        throw e;
    }
}));
modemAction('wifi', 'acs.wifi');
router.post(`${A}/devices/:sn/summon`, adminAuth, requirePerm('acs.action'), writeLimit, wrap(async (req) => {
    const sn = String(req.params.sn);
    const result = await require('../services/acslite/summon').summon(sn);
    await audit.log(req, 'ACSLITE_SUMMON', { deviceId: sn, detail: { active: result.active, answered: result.answered } });
    return result;
}));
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
