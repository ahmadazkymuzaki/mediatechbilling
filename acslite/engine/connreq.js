/**
 * Connection Request: meminta ONU membuka sesi sekarang (HTTP GET dengan Digest atau Basic).
 * URL berasal dari perangkat, jadi dibatasi: hanya alamat IP jaringan privat/CGNAT atau IP asal sesinya.
 */
const http = require('http');
const https = require('https');
const crypto = require('crypto');
const net = require('net');

const md5 = s => crypto.createHash('md5').update(s).digest('hex');

function allowed(host, sourceIp, allowLoopback) {
    if (!net.isIPv4(host)) return false;
    const [a, b] = host.split('.').map(Number);
    if (a === 127) return !!allowLoopback;
    if (a === 0 || (a === 169 && b === 254) || a >= 224) return false;
    return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || host === String(sourceIp || '').replace(/^::ffff:/, '');
}

const get = (url, headers) => new Promise((resolve, reject) => {
    const req = (url.protocol === 'https:' ? https : http).request(url, { method: 'GET', headers, timeout: 5000, agent: false }, res => {
        res.resume();
        resolve({ status: res.statusCode, challenge: res.headers['www-authenticate'] || '' });
    });
    req.on('timeout', () => req.destroy(new Error('waktu habis')));
    req.on('error', reject);
    req.end();
});

function authorize(challenge, cred, url) {
    if (/^basic/i.test(challenge)) return 'Basic ' + Buffer.from(cred.username + ':' + cred.password).toString('base64');
    if (!/^digest/i.test(challenge)) return null;
    const p = {};
    for (const m of challenge.slice(6).matchAll(/(\w+)=(?:"([^"]*)"|([^\s,]+))/g)) p[m[1].toLowerCase()] = m[2] !== undefined ? m[2] : m[3];
    const uri = url.pathname + url.search, qop = /(^|,)\s*auth\s*(,|$)/.test(p.qop || '') ? 'auth' : '', nc = '00000001', cnonce = crypto.randomBytes(8).toString('hex');
    const ha1 = md5(`${cred.username}:${p.realm}:${cred.password}`), ha2 = md5('GET:' + uri);
    const response = qop ? md5(`${ha1}:${p.nonce}:${nc}:${cnonce}:${qop}:${ha2}`) : md5(`${ha1}:${p.nonce}:${ha2}`);
    return `Digest username="${cred.username}", realm="${p.realm}", nonce="${p.nonce}", uri="${uri}", response="${response}"` +
        (qop ? `, qop=auth, nc=${nc}, cnonce="${cnonce}"` : '') + (p.opaque ? `, opaque="${p.opaque}"` : '');
}

/** Hasil: { ok, reason } */
async function connect(raw, { cred, sourceIp, allowLoopback } = {}) {
    let url;
    try { url = new URL(raw); } catch { return { ok: false, reason: 'Perangkat belum melaporkan alamat Connection Request.' }; }
    if (!/^https?:$/.test(url.protocol) || !allowed(url.hostname, sourceIp, allowLoopback)) return { ok: false, reason: 'Alamat Connection Request tidak diizinkan.' };
    url.username = url.password = '';
    try {
        let r = await get(url, {});
        if (r.status === 401 && cred) {
            const header = authorize(r.challenge, cred, url);
            if (header) r = await get(url, { Authorization: header });
        }
        if (r.status === 200 || r.status === 204) return { ok: true };
        return { ok: false, status: r.status, reason: r.status === 401 ? (cred ? 'Kredensial Connection Request ditolak (401).' : 'Kredensial Connection Request belum diisi (401).') : 'Perangkat menjawab ' + r.status + '.' };
    } catch (e) { return { ok: false, reason: 'Perangkat tidak bisa dijangkau.' }; }
}

module.exports = { connect, allowed };
