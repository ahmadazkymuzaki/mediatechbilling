/**
 * Enkripsi password WiFi (AES-256-GCM). Kunci hanya dari environment ACSLITE_CACHE_KEY
 * (32 byte: 64 karakter hex atau base64), tidak pernah disimpan di database atau kode.
 * Tanpa kunci yang sah password tidak disimpan sama sekali.
 */
const crypto = require('crypto');

function key(name = 'ACSLITE_CACHE_KEY') {
    const raw = String(process.env[name] || '').trim();
    const k = /^[0-9a-fA-F]{64}$/.test(raw) ? Buffer.from(raw, 'hex') : Buffer.from(raw, 'base64');
    return k.length === 32 ? k : null;
}

const ready = (name) => !!key(name);

/** aad mengikat hasil ke satu perangkat dan pelanggan: baris yang disalin ke tempat lain tidak bisa dibuka. */
function seal(text, aad, name) {
    const k = key(name);
    if (!k) return null;
    const iv = crypto.randomBytes(12);
    const c = crypto.createCipheriv('aes-256-gcm', k, iv);
    c.setAAD(Buffer.from(aad));
    const data = Buffer.concat([c.update(String(text), 'utf8'), c.final()]);
    return ['v1', iv.toString('base64'), c.getAuthTag().toString('base64'), data.toString('base64')].join(':');
}

/** null bila kunci tidak ada/berbeda atau data diubah. */
function open(sealed, aad, name) {
    const k = key(name);
    const [v, iv, tag, data] = String(sealed || '').split(':');
    if (!k || v !== 'v1' || !data) return null;
    try {
        const d = crypto.createDecipheriv('aes-256-gcm', k, Buffer.from(iv, 'base64'), { authTagLength: 16 });
        d.setAAD(Buffer.from(aad));
        d.setAuthTag(Buffer.from(tag, 'base64'));
        return Buffer.concat([d.update(Buffer.from(data, 'base64')), d.final()]).toString('utf8');
    } catch (_) { return null; }
}

module.exports = { ready, seal, open };
