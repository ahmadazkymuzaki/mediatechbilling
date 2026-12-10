/**
 * Konfigurasi integrasi ACS Lite. Hanya dari environment; token tidak pernah dikirim ke browser.
 * Mati secara bawaan (ACSLITE_ENABLED=true untuk mengaktifkan). Modul GenieACS (services/acs) tidak terpengaruh.
 */
const LOOPBACK = ['localhost', '127.0.0.1', '[::1]'];

function getConfig() {
    const url = String(process.env.ACSLITE_URL || '').trim().replace(/\/+$/, '');
    const token = String(process.env.ACSLITE_TOKEN || '');
    const enabled = /^(1|true|yes|on)$/i.test(String(process.env.ACSLITE_ENABLED || ''));
    let problem = '', host = '';
    try {
        const u = new URL(url);
        host = u.host;
        // HTTP hanya boleh ke mesin yang sama; ke server lain wajib HTTPS
        if (u.protocol !== 'https:' && !(u.protocol === 'http:' && LOOPBACK.includes(u.hostname))) problem = 'ACSLITE_URL harus HTTPS bila panel berada di server lain.';
    } catch (_) { problem = 'ACSLITE_URL belum diisi atau tidak valid.'; }
    if (!problem && token.length < 32) problem = 'ACSLITE_TOKEN minimal 32 karakter.';
    return {
        enabled, url, token, host, problem,
        ready: enabled && !problem,
        timeoutMs: Number(process.env.ACSLITE_TIMEOUT_MS) || 10000,
        syncIntervalMin: Math.max(1, Number(process.env.ACSLITE_SYNC_INTERVAL_MIN) || 5)
    };
}

module.exports = { getConfig };
