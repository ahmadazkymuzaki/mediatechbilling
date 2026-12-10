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

module.exports = {
    health: (config) => get('/health', undefined, config),
    devices: (page, per = 500) => get('/devices', { page, per }),
    device: (sn) => get('/devices/' + encodeURIComponent(sn))
};
