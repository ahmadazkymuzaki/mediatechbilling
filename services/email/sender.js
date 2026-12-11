// Pengiriman lewat SMTP (Mail Titan atau lainnya). Pesan galat dari server tidak diteruskan
// apa adanya, supaya kredensial dan alamat tidak ikut tampil atau tercatat.
const nodemailer = require('nodemailer');
const { dbRun, dbAll } = require('../dbService');
const settings = require('./settings');

let factory = (options) => nodemailer.createTransport(options);
const setTransportFactory = (f) => { factory = f; }; // untuk pengujian

let ready = null;
function ensureSchema() {
    if (!ready) {
        ready = dbRun(`CREATE TABLE IF NOT EXISTS email_log (
            id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, type TEXT NOT NULL,
            recipient TEXT, ok INTEGER NOT NULL, error TEXT)`).catch((e) => { ready = null; throw e; });
    }
    return ready;
}

const mask = (email) => {
    const [name, domain] = String(email || '').split('@');
    return domain ? `${name.slice(0, 1)}*****@${domain}` : '';
};

function explain(error) {
    const code = error?.code || '';
    if (code === 'EAUTH' || error?.responseCode === 535) return 'Autentikasi SMTP ditolak. Periksa username dan password mailbox.';
    if (code === 'ETLS') return 'Sambungan terenkripsi gagal. Periksa port dan jenis enkripsi.';
    if (['ETIMEDOUT', 'ECONNECTION', 'ESOCKET', 'EDNS', 'ECONNREFUSED', 'ECONNRESET'].includes(code)) return 'Server SMTP tidak bisa dihubungi atau koneksi terputus.';
    if (code === 'EENVELOPE' || (error?.responseCode >= 550 && error?.responseCode < 560)) return 'Alamat ditolak server email (mailbox bermasalah).';
    return 'Pengiriman email gagal.';
}

const configured = (s) => Boolean(s.smtp.enabled && s.smtp.host && s.smtp.user && s.smtp.senderEmail && settings.password(s));

function transport(s) {
    return factory({
        host: s.smtp.host,
        port: s.smtp.port,
        secure: s.smtp.security === 'ssl',
        requireTLS: s.smtp.security === 'starttls', // tidak pernah turun ke teks biasa
        auth: { user: s.smtp.user, pass: settings.password(s) },
        // Titan bisa menunda salam pembuka lebih dari 20 detik setelah tersambung. Di nodemailer,
        // connectionTimeout ikut menghitung masa menunggu salam, jadi harus paling besar.
        connectionTimeout: 50000,
        greetingTimeout: 45000,
        socketTimeout: 45000,
    });
}

async function log(type, recipient, ok, error) {
    try {
        await ensureSchema();
        await dbRun('INSERT INTO email_log (at, type, recipient, ok, error) VALUES (?, ?, ?, ?, ?)',
            [new Date().toISOString(), type, mask(recipient), ok ? 1 : 0, error || null]);
        await dbRun('DELETE FROM email_log WHERE id <= (SELECT MAX(id) FROM email_log) - 500');
    } catch (_) { /* pencatatan tidak boleh menggagalkan login */ }
}

async function send(type, to, message) {
    const s = await settings.get();
    if (!configured(s)) return { ok: false, error: 'SMTP belum diaktifkan atau belum lengkap.' };
    try {
        const info = await transport(s).sendMail({
            from: { name: s.smtp.senderName, address: s.smtp.senderEmail },
            replyTo: s.smtp.replyTo || undefined,
            to: { name: '', address: to },
            ...message,
        });
        if (info?.rejected?.length) throw Object.assign(new Error('rejected'), { code: 'EENVELOPE' });
        await log(type, to, true);
        return { ok: true };
    } catch (e) {
        const error = explain(e);
        await log(type, to, false, error);
        return { ok: false, error };
    }
}

async function testConnection() {
    const s = await settings.get();
    let result;
    if (!settings.password(s) || !s.smtp.host || !s.smtp.user) result = { ok: false, message: 'Lengkapi host, username, dan password lalu simpan dulu.' };
    else {
        try {
            await transport(s).verify();
            result = { ok: true, message: 'Terhubung dan login SMTP berhasil.' };
        } catch (e) {
            result = { ok: false, message: explain(e) };
        }
    }
    await settings.recordTest(result);
    return result;
}

async function recent(limit = 20) {
    await ensureSchema();
    return dbAll('SELECT at, type, recipient, ok, error FROM email_log ORDER BY id DESC LIMIT ?', [limit]);
}

module.exports = { send, testConnection, recent, configured, mask, setTransportFactory };
