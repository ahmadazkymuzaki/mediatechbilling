// System Management → Email & SMTP Settings. Hanya super admin atau akun berizin security_manage.
const express = require('express');
const router = express.Router();
const settings = require('../services/email/settings');
const sender = require('../services/email/sender');
const templates = require('../services/email/templates');
const otp = require('../services/email/otp');
const { dbAll, dbGet } = require('../services/dbService');
const { requireInteractiveAdmin, requireSecurityManagePermission } = require('./adminSecurity');
const { actionLimiter } = require('../middleware/authGuard');
const { getSettingsWithCache } = require('../config/settingsManager');
const { getVersionInfo, getVersionBadge } = require('../config/version-utils');
const { normalizePhone } = require('../utils/phone');
const { resolveTrustedClientIp } = require('../utils/ipSecurityUtils');

router.use(requireInteractiveAdmin, requireSecurityManagePermission);

// Akun internal yang boleh punya email pemulihan (portal yang memakai OTP).
const ACCOUNTS = {
    technician: 'SELECT id, name, phone FROM technicians WHERE is_active = 1',
    admin: 'SELECT id, username AS name, NULL AS phone FROM admins',
};

const json = (handler) => async (req, res) => {
    try {
        res.set('Cache-Control', 'no-store');
        res.json({ success: true, ...(await handler(req)) });
    } catch (e) {
        if (!e.status) console.error('[EMAIL-ADMIN]', e.message);
        res.status(e.status || 500).json({ success: false, message: e.status ? e.message : 'Terjadi kesalahan sistem.' });
    }
};
const fail = (status, message) => Object.assign(new Error(message), { status });

async function accounts() {
    const verified = new Map((await otp.listVerified()).map((v) => [`${v.role}:${v.account_id}`, v.email]));
    const out = [];
    for (const [role, sql] of Object.entries(ACCOUNTS)) {
        for (const a of await dbAll(sql).catch(() => [])) out.push({ role, id: a.id, name: a.name, email: verified.get(`${role}:${a.id}`) || '' });
    }
    return out;
}

async function account(role, id) {
    if (!ACCOUNTS[role]) throw fail(400, 'Jenis akun tidak dikenal.');
    const row = await dbGet(`SELECT * FROM (${ACCOUNTS[role]}) WHERE id = ?`, [id]);
    if (!row) throw fail(404, 'Akun tidak ditemukan.');
    return row;
}

router.get('/', async (req, res) => {
    res.render('admin/settings/email', {
        settings: getSettingsWithCache(), page: 'email', versionInfo: getVersionInfo(), versionBadge: getVersionBadge(),
    });
});

router.get('/api', json(async () => {
    const s = await settings.get();
    return {
        config: settings.publicView(s),
        templates: Object.entries(templates.DEFAULTS).map(([type, d]) => ({ type, label: templates.LABELS[type], ...(s.templates[type] || d) })),
        log: await sender.recent(),
        accounts: await accounts(),
    };
}));

router.post('/api', json(async (req) => {
    const before = await settings.get();
    const next = await settings.save(req.body || {});
    // Catatan perubahan menyebut bidang yang berubah, tanpa nilai rahasia.
    const changed = ['smtp', 'otp'].flatMap((group) => Object.keys(next[group])
        .filter((k) => JSON.stringify(before[group][k]) !== JSON.stringify(next[group][k]))
        .map((k) => `${group}.${k === 'passwordEnc' ? 'password' : k}`));
    if (JSON.stringify(before.templates) !== JSON.stringify(next.templates)) changed.push('templates');
    if (changed.length) await otp.audit(req, 'EMAIL_SETTINGS_CHANGED', 'admin', req.session.adminId, `Diubah: ${changed.join(', ')}`);
    if (before.otp.enabled !== next.otp.enabled) await otp.audit(req, next.otp.enabled ? 'EMAIL_OTP_ENABLED' : 'EMAIL_OTP_DISABLED', 'admin', req.session.adminId, 'Status Email OTP diubah');
    return { config: settings.publicView(next), message: 'Pengaturan disimpan.' };
}));

const limitSend = actionLimiter({ actionType: 'OTP_SEND', portal: 'admin', targetField: 'none', maxPerTarget: 0, maxPerIp: 10 });

router.post('/api/test', limitSend, json(async () => ({ result: await sender.testConnection() })));

router.post('/api/test-send', limitSend, json(async (req) => {
    const to = String(req.body?.to || '').trim();
    if (!settings.isEmail(to)) throw fail(400, 'Alamat tujuan tidak valid.');
    const sent = await sender.send('test', to, templates.render('otp_login', await settings.get(), { code: '000000', minutes: 5 }));
    if (!sent.ok) throw fail(502, sent.error);
    return { message: 'Email uji terkirim. Periksa kotak masuk atau spam.' };
}));

router.post('/api/preview', json(async (req) => {
    const s = await settings.get();
    const { type, subject, body } = req.body || {};
    if (!templates.DEFAULTS[type]) throw fail(400, 'Template tidak dikenal.');
    const draft = { ...s, templates: { [type]: { subject: String(subject || ''), body: String(body || '').replace(/\r\n/g, '\n') } } };
    return { preview: templates.render(type, draft, { code: '123456', minutes: s.otp.ttlMinutes }) };
}));

// Email pemulihan akun internal: hanya diatur di sini, dan harus dibuktikan dengan kode di kotak masuknya.
router.post('/api/accounts/send', limitSend, json(async (req) => {
    const { role, id } = req.body || {};
    const email = String(req.body?.email || '').trim().toLowerCase();
    if (!settings.isEmail(email)) throw fail(400, 'Alamat email tidak valid.');
    const target = await account(role, id);
    const current = await otp.getVerified(role, target.id);
    const sent = await otp.emailCode({ template: current ? 'change_email' : 'verify_email', purpose: 'email_set', role, accountId: target.id, email, ip: resolveTrustedClientIp(req), req });
    if (!sent.ok) throw fail(sent.reason === 'limit' ? 429 : 502, sent.error);
    return { message: 'Kode dikirim ke alamat tersebut. Minta pemilik akun menyebutkan kodenya.' };
}));

router.post('/api/accounts/confirm', json(async (req) => {
    const { role, id, code } = req.body || {};
    const email = String(req.body?.email || '').trim().toLowerCase();
    const target = await account(role, id);
    const result = await otp.verify({ purpose: 'email_set', role, accountId: target.id, code, req });
    if (!result.ok || result.target !== email) throw fail(400, 'Kode salah atau sudah kedaluwarsa.');
    await otp.setVerified(role, target.id, email, target.phone ? normalizePhone(target.phone) : null, req);
    return { message: 'Email akun terverifikasi.', accounts: await accounts() };
}));

router.post('/api/accounts/remove', json(async (req) => {
    const { role, id } = req.body || {};
    const target = await account(role, id);
    await otp.removeVerified(role, target.id, req);
    return { message: 'Email akun dihapus.', accounts: await accounts() };
}));

module.exports = router;
