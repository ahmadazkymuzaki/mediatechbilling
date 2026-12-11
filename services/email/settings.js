// Pengaturan SMTP dan Email OTP. Password SMTP disimpan terenkripsi (AES-256-GCM) dengan
// kunci EMAIL_SECRET_KEY dari environment, tidak pernah dikirim ke browser atau ditulis ke log.
const { dbGet, dbRun } = require('../dbService');
const vault = require('../acslite/vault');

const KEY = 'EMAIL_SECRET_KEY';
const OLD_KEY = 'EMAIL_SECRET_KEY_OLD'; // saat mengganti kunci: password lama masih bisa dibaca
const AAD = 'smtp-password';
const PORTALS = ['customer', 'technician', 'admin'];

const DEFAULTS = {
    smtp: { enabled: false, provider: 'titan', host: 'smtp.titan.email', port: 465, security: 'ssl', user: '', passwordEnc: '', senderName: 'MediaTech Digital', senderEmail: '', replyTo: '' },
    otp: { enabled: false, length: 6, ttlMinutes: 5, cooldownSeconds: 60, maxAttempts: 5, maxPerAccountHour: 5, maxPerIpHour: 60, portals: { customer: true, technician: false, admin: false } },
    templates: {},
    logoUrl: '',
    lastTest: null,
};

let ready = null;
function ensureSchema() {
    if (!ready) {
        ready = dbRun('CREATE TABLE IF NOT EXISTS email_settings (id INTEGER PRIMARY KEY CHECK (id = 1), data TEXT NOT NULL)')
            .catch((e) => { ready = null; throw e; });
    }
    return ready;
}

async function get() {
    await ensureSchema();
    const row = await dbGet('SELECT data FROM email_settings WHERE id = 1');
    let saved = {};
    try { saved = row ? JSON.parse(row.data) : {}; } catch (_) { saved = {}; }
    return {
        ...DEFAULTS, ...saved,
        smtp: { ...DEFAULTS.smtp, ...saved.smtp },
        otp: { ...DEFAULTS.otp, ...saved.otp, portals: { ...DEFAULTS.otp.portals, ...saved.otp?.portals } },
    };
}

const store = (data) => dbRun('INSERT OR REPLACE INTO email_settings (id, data) VALUES (1, ?)', [JSON.stringify(data)]);

const password = (s) => (s.smtp.passwordEnc
    ? vault.open(s.smtp.passwordEnc, AAD, KEY) ?? vault.open(s.smtp.passwordEnc, AAD, OLD_KEY)
    : null);

/** Bentuk yang boleh dilihat browser: password hanya berupa tanda sudah/belum diisi. */
function publicView(s) {
    const { passwordEnc, ...smtp } = s.smtp;
    return {
        ...s,
        smtp: { ...smtp, hasPassword: Boolean(passwordEnc), passwordReadable: !passwordEnc || password(s) !== null },
        keyReady: vault.ready(KEY),
    };
}

const text = (v, max = 200) => String(v ?? '').replace(/[\r\n]+/g, ' ').trim().slice(0, max);
const int = (v, min, max, fallback) => (Number.isFinite(Number(v)) && v !== '' && v !== null ? Math.min(max, Math.max(min, Math.round(Number(v)))) : fallback);
const isEmail = (v) => /^[^\s@<>"',;]+@[^\s@<>"',;]+\.[A-Za-z]{2,}$/.test(String(v || '')) && String(v).length <= 254;

class SettingsError extends Error {
    constructor(message) { super(message); this.status = 400; }
}

async function save(input = {}) {
    const next = await get();
    if (input.smtp) {
        const i = input.smtp, s = next.smtp;
        const oldHost = s.host;
        s.enabled = Boolean(i.enabled);
        s.provider = text(i.provider, 40) || 'titan';
        s.host = text(i.host, 200);
        if (s.host && !/^[A-Za-z0-9.-]+$/.test(s.host)) throw new SettingsError('SMTP Host tidak valid.');
        s.port = int(i.port, 1, 65535, s.port);
        s.security = i.security === 'starttls' ? 'starttls' : 'ssl';
        s.user = text(i.user);
        s.senderName = text(i.senderName, 80);
        for (const field of ['senderEmail', 'replyTo']) {
            s[field] = text(i[field], 254);
            if (s[field] && !isEmail(s[field])) throw new SettingsError(`Alamat ${field === 'replyTo' ? 'Reply-To' : 'pengirim'} tidak valid.`);
        }
        if (i.password) {
            const sealed = vault.seal(String(i.password).slice(0, 256), AAD, KEY);
            if (!sealed) throw new SettingsError('EMAIL_SECRET_KEY belum diisi di .env server, jadi password tidak bisa disimpan dengan aman.');
            s.passwordEnc = sealed;
        } else if (i.clearPassword) {
            s.passwordEnc = '';
        } else if (s.passwordEnc && s.host !== oldHost) {
            // Password tersimpan tidak boleh ikut terkirim ke server lain tanpa diketik ulang.
            throw new SettingsError('SMTP Host berubah: isi ulang password mailbox.');
        }
    }
    if (input.otp) {
        const i = input.otp, o = next.otp;
        o.enabled = Boolean(i.enabled);
        o.length = int(i.length, 6, 8, o.length);
        o.ttlMinutes = int(i.ttlMinutes, 1, 30, o.ttlMinutes);
        o.cooldownSeconds = int(i.cooldownSeconds, 30, 600, o.cooldownSeconds);
        o.maxAttempts = int(i.maxAttempts, 3, 10, o.maxAttempts);
        o.maxPerAccountHour = int(i.maxPerAccountHour, 1, 20, o.maxPerAccountHour);
        o.maxPerIpHour = int(i.maxPerIpHour, 10, 1000, o.maxPerIpHour);
        for (const p of PORTALS) o.portals[p] = Boolean(i.portals?.[p]);
    }
    if (input.templates) {
        const types = Object.keys(require('./templates').DEFAULTS);
        for (const type of types) {
            const t = input.templates[type];
            if (!t) continue;
            const subject = text(t.subject, 150);
            const body = String(t.body ?? '').replace(/\r\n/g, '\n').trim().slice(0, 3000);
            if (!subject || !body.includes('{code}')) throw new SettingsError('Setiap template wajib punya subjek dan isi yang memuat {code}.');
            next.templates[type] = { subject, body };
        }
    }
    if (input.logoUrl !== undefined) {
        const url = text(input.logoUrl, 300);
        if (url && !/^https:\/\/[^\s"'<>]+$/.test(url)) throw new SettingsError('Alamat logo harus diawali https://');
        next.logoUrl = url;
    }
    await store(next);
    return next;
}

async function recordTest(result) {
    const s = await get();
    s.lastTest = { at: new Date().toISOString(), ...result };
    await store(s);
}

module.exports = { get, save, recordTest, password, publicView, isEmail, PORTALS, DEFAULTS };
