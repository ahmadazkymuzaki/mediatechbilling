/**
 * Konfigurasi integrasi ACS Lite: dari form di halaman ACS Lite, atau environment bila form belum pernah disimpan.
 * Token disimpan lewat penyimpanan rahasia (bukan settings.json) dan tidak pernah dikirim ke browser.
 */
const { X509Certificate } = require('crypto');

const LOOPBACK = ['localhost', '127.0.0.1', '[::1]'];
const on = (v) => v === true || /^(1|true|yes|on)$/i.test(String(v || ''));

// penyimpanan pengaturan bisa diganti saat pengujian supaya settings.json asli tidak tersentuh
let store = null;
const settings = () => store || (store = require('../../config/settingsManager'));
const useStore = (s) => { store = s; };

function describe(url, token) {
    let problem = '', host = '';
    try {
        const u = new URL(url);
        host = u.host;
        // HTTP hanya boleh ke mesin yang sama; ke server lain wajib HTTPS
        if (u.protocol !== 'https:' && !(u.protocol === 'http:' && LOOPBACK.includes(u.hostname))) problem = 'Alamat harus HTTPS bila panel ACS Lite berada di server lain.';
        if (u.username || u.password) problem = 'Alamat tidak boleh memuat username atau password.';
    } catch (_) { problem = 'Alamat ACS Lite belum diisi atau tidak valid.'; }
    if (!problem && token.length < 32) problem = 'Token minimal 32 karakter.';
    return { host, problem };
}

const clean = (url) => String(url || '').trim().replace(/\/+$/, '');

function getConfig() {
    const s = settings();
    const fromUi = !!s.getSetting('acslite_url', '');
    const url = clean(fromUi ? s.getSetting('acslite_url', '') : process.env.ACSLITE_URL);
    const token = String((fromUi && s.getSetting('acslite_token', '')) || process.env.ACSLITE_TOKEN || '');
    const enabled = on(fromUi ? s.getSetting('acslite_enabled', false) : process.env.ACSLITE_ENABLED);
    const { host, problem } = describe(url, token);
    return {
        enabled, url, token, host, problem, fromUi,
        ca: fromUi ? String(s.getSetting('acslite_ca', '') || '') : '',
        // pelanggan boleh mengganti WiFi dan restart dari portal; mati sampai admin menyalakan
        customerControl: fromUi && on(s.getSetting('acslite_customer_control', false)),
        ready: enabled && !problem,
        timeoutMs: Number(process.env.ACSLITE_TIMEOUT_MS) || 10000,
        syncIntervalMin: Math.max(1, Number((fromUi && s.getSetting('acslite_sync_interval_min', '')) || process.env.ACSLITE_SYNC_INTERVAL_MIN) || 5)
    };
}

/** Gabungkan isian form dengan nilai tersimpan. Melempar bila tidak sah. */
function candidate(input) {
    const now = getConfig();
    const url = clean(input.url);
    let token = String(input.token || '').trim();
    if (!token) {
        // token lama tidak boleh terkirim ke alamat lain
        let same = false;
        try { same = new URL(url).origin === new URL(now.url).origin; } catch (_) { /* alamat baru */ }
        if (!same && now.token) throw Object.assign(new Error('Alamat berubah: isi tokennya lagi.'), { status: 400 });
        token = now.token;
    }
    // sertifikat panel yang dibuat sendiri: dipercaya khusus untuk koneksi ini (bukan mematikan pemeriksaan TLS)
    const ca = input.ca === undefined ? now.ca : String(input.ca).trim();
    if (ca) {
        try { new X509Certificate(ca); } catch (_) { throw Object.assign(new Error('Sertifikat tidak valid. Tempel seluruh isi, dari BEGIN sampai END CERTIFICATE.'), { status: 400 }); }
    }
    const { host, problem } = describe(url, token);
    if (problem) throw Object.assign(new Error(problem), { status: 400 });
    const interval = Math.min(Math.max(Math.round(Number(input.syncIntervalMin)) || 5, 1), 1440);
    const customerControl = input.customerControl === undefined ? now.customerControl : on(input.customerControl);
    return { url, token, ca, customerControl, host, enabled: on(input.enabled), ready: true, timeoutMs: now.timeoutMs, syncIntervalMin: interval, problem: '' };
}

function save(input) {
    const c = candidate(input);
    const s = settings();
    const values = { acslite_url: c.url, acslite_enabled: c.enabled, acslite_sync_interval_min: c.syncIntervalMin, acslite_ca: c.ca, acslite_customer_control: c.customerControl };
    if (c.token !== process.env.ACSLITE_TOKEN || String(input.token || '').trim()) values.acslite_token = c.token;
    for (const [key, value] of Object.entries(values)) {
        if (s.setSetting(key, value) === false) throw Object.assign(new Error('Pengaturan gagal disimpan.'), { status: 500 });
    }
    return c;
}

module.exports = {
    settings, getConfig, candidate, save, useStore };
