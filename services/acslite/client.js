/** Klien API integrasi panel ACS Lite (server ke server). Error tidak pernah memuat token. */
const https = require('https');
const axios = require('axios');
const { getConfig } = require('./config');

const fail = (message, status) => Object.assign(new Error(message), { status });

async function get(path, params, c = getConfig()) {
    if (!c.ready) throw fail(c.problem || 'Integrasi ACS Lite belum diaktifkan.', 503);
    try {
        const r = await axios.get(c.url + '/api/integrations/billing' + path, {
            ...(c.ca ? { httpsAgent: new https.Agent({ ca: c.ca }) } : {}),
            params, timeout: c.timeoutMs, maxRedirects: 0, maxContentLength: 5 * 1024 * 1024,
            headers: { Authorization: 'Bearer ' + c.token, Accept: 'application/json' }
        });
        return r.data;
    } catch (e) {
        if (!e.response && /CERT|ALTNAME|SELF_SIGNED|UNABLE_TO_VERIFY/.test(e.code || '')) throw fail(`Sertifikat panel ACS Lite belum dipercaya (${e.code}). Isi kolom Sertifikat panel.`, 502);
        if (!e.response) throw fail(`ACS Lite tidak bisa dihubungi (${e.code || 'error'}).`, 502);
        if (e.response.status === 401) throw fail('ACS Lite menolak token integrasi.', 502);
        throw fail(`ACS Lite menjawab ${e.response.status}.`, 502);
    }
}

/** Ubah WiFi atau restart. Panel menolak bila Billing belum diizinkan. */
async function action(sn, name, body, key, c = getConfig()) {
    if (!c.ready) throw fail(c.problem || 'Integrasi ACS Lite belum diaktifkan.', 503);
    try {
        const r = await axios.post(`${c.url}/api/integrations/billing/devices/${encodeURIComponent(sn)}/${name}`, body, {
            ...(c.ca ? { httpsAgent: new https.Agent({ ca: c.ca }) } : {}),
            timeout: Math.max(c.timeoutMs, 20000), maxRedirects: 0,
            headers: { Authorization: 'Bearer ' + c.token, 'Idempotency-Key': key }
        });
        return r.data;
    } catch (e) {
        if (!e.response) throw fail('Server modem tidak bisa dihubungi.', 502);
        const status = e.response.status;
        // pesan 409/429 dari panel aman dan berguna untuk pelanggan
        if ((status === 409 || status === 429) && e.response.data && e.response.data.error) throw fail(String(e.response.data.error), status);
        if ((status === 404 || status === 405) && name === 'summon') throw fail('Panel ACS Lite perlu diperbarui untuk memakai Summon.', 409);
        if (status === 403) throw fail('Pengaturan modem belum diizinkan. Hubungi admin.', 503);
        throw fail('Perintah ke modem gagal. Coba lagi atau hubungi admin.', 502);
    }
}

/** Perubahan massal; panel hanya menerima operasi yang ada di daftarnya. */
async function post(path, body, c = getConfig()) {
    if (!c.ready) throw fail(c.problem || 'Integrasi ACS Lite belum diaktifkan.', 503);
    try {
        const r = await axios.post(c.url + '/api/integrations/billing' + path, body, {
            ...(c.ca ? { httpsAgent: new https.Agent({ ca: c.ca }) } : {}),
            timeout: 180000, maxRedirects: 0, headers: { Authorization: 'Bearer ' + c.token }
        });
        return r.data;
    } catch (e) {
        if (!e.response) throw fail('Server modem tidak menjawab. Perintah mungkin masih berjalan; cek audit di panel ACS.', 502);
        const status = e.response.status;
        if (status === 404 || status === 405) throw fail('Panel ACS Lite perlu diperbarui.', 409);
        if (status === 403) throw fail('Billing belum diizinkan mengubah modem. Aktifkan di panel ACS: Integrasi Billing.', 403);
        if ((status === 400 || status === 409) && e.response.data && e.response.data.error) throw fail(String(e.response.data.error), status);
        throw fail(`ACS Lite menjawab ${status}.`, 502);
    }
}

module.exports = {
    informInterval: (seconds) => post('/inform-interval', { seconds }),
    acsTarget: () => get('/acs-url'),
    acsRead: () => post('/acs-url/read', {}),
    acsMove: (serials) => post('/acs-url/move', { serials }),
    action,
    health: (config) => get('/health', undefined, config),
    devices: (page, per = 500) => get('/devices', { page, per }),
    device: (sn) => get('/devices/' + encodeURIComponent(sn))
};
