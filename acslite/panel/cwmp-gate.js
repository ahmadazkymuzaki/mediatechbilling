/**
 * Gerbang CWMP: satu-satunya pintu dari jaringan modem ke acslite.
 * Hanya meneruskan POST ke "/" atau "/acs"; /web, /api, dan lainnya ditolak.
 * Autentikasi ONU diperiksa di sini sesuai aturan di cwmp.db (lihat cwmpauth.js). Tanpa aturan: diteruskan apa adanya.
 *   node cwmp-gate.js <IP-LAN-komputer>      mis. node cwmp-gate.js 192.168.80.228
 */
const http = require('http');
const path = require('path');
const crypto = require('crypto');
const cwmp = require('./cwmpauth');

const listenHost = process.argv[2];
const listenPort = parseInt(process.env.GATE_PORT, 10) || 7547;
const upstreamPort = parseInt(process.env.GATE_UPSTREAM_PORT, 10) || 7547;
const MAX_BODY = 8 * 1024 * 1024; // jawaban GetParameterValues satu subtree bisa besar
const SESSION_MS = 10 * 60 * 1000;
if (!listenHost) { console.error('Pakai: node cwmp-gate.js <IP-LAN>'); process.exit(1); }

// Aturan yang tidak bisa dibaca tidak boleh diam-diam dianggap "terbuka": gagal start
const auth = cwmp.store(process.env.CWMP_DB || path.join(process.env.PANEL_DATA || path.join(__dirname, 'data'), 'cwmp.db'));
auth.heartbeat();
setInterval(() => { try { auth.heartbeat(); } catch (e) { console.error('cwmp.db:', e.message); } }, 30000).unref();

// Satu koneksi ke acslite per koneksi modem, supaya sesi CWMP tidak tercampur
const agents = new WeakMap();
function agentFor(socket) {
    let a = agents.get(socket);
    if (!a) {
        a = new http.Agent({ keepAlive: true, maxSockets: 1 });
        agents.set(socket, a);
        socket.once('close', () => a.destroy());
    }
    return a;
}

// Sesi yang sudah lolos: per koneksi, plus cookie bila modem membuka koneksi baru di tengah sesi
const sockets = new WeakSet(), cookies = new Map();
const cookieOf = req => (/(?:^|;\s*)acsgate=([a-f0-9]{32})/.exec(req.headers.cookie || '') || [])[1];
const knownCookie = req => cookies.get(cookieOf(req)) > Date.now();

function forward(req, res, body, extraCookie) {
    const headers = { ...req.headers };
    delete headers['x-api-key'];
    delete headers.connection;
    delete headers.authorization; // password ONU tidak diteruskan ke acslite
    headers["x-forwarded-for"] = String(req.socket.remoteAddress || "").replace(/^::ffff:/, ""); // nilai dari modem ditimpa
    if (body !== null) { delete headers['transfer-encoding']; delete headers.expect; headers['content-length'] = body.length; }
    const up = http.request({ host: 'localhost', port: upstreamPort, method: 'POST', path: req.url, headers, agent: agentFor(req.socket), timeout: 30000 }, r => {
        const out = { ...r.headers };
        if (extraCookie) out['set-cookie'] = [...(out['set-cookie'] || []), extraCookie];
        res.writeHead(r.statusCode, out);
        r.pipe(res);
    });
    up.on('timeout', () => up.destroy());
    up.on('error', () => { if (!res.headersSent) { res.writeHead(502, { Connection: 'close' }); res.end('Ditolak'); } else res.destroy(); });
    if (body !== null) return up.end(body);
    let size = 0;
    req.on('data', c => { size += c.length; if (size > MAX_BODY) { up.destroy(); req.destroy(); } });
    req.pipe(up);
}

const readBody = req => new Promise((resolve, reject) => {
    const chunks = []; let size = 0;
    req.on('data', c => { size += c.length; if (size > MAX_BODY) { req.destroy(); return reject(new Error('isi terlalu besar')); } chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
});

async function handle(req, res) {
    const deny = (status, headers = {}) => { res.writeHead(status, { 'Content-Type': 'text/plain', Connection: 'close', ...headers }); res.end('Ditolak'); };
    if (req.method !== 'POST' || (req.url !== '/' && req.url !== '/acs')) return deny(404);
    if (Number(req.headers['content-length'] || 0) > MAX_BODY) return deny(413);
    if (!auth.active()) return forward(req, res, null);

    const body = await readBody(req);
    const info = cwmp.parseInform(body.toString('utf8'));
    const enforced = auth.enforced();
    if (!info) {
        // lanjutan sesi: bila ada mode wajib, hanya sesi yang sudah lolos Inform
        if (enforced && !sockets.has(req.socket) && !knownCookie(req)) return deny(401, { 'WWW-Authenticate': cwmp.REALM });
        return forward(req, res, body);
    }
    sockets.delete(req.socket);
    if (info.ambiguous) return enforced ? deny(400) : forward(req, res, body);
    const d = await auth.decide(info, req.headers.authorization, req.socket.remoteAddress || '');
    // koneksi dibiarkan terbuka supaya modem bisa langsung mengulang dengan kredensial
    if (!d.ok) { res.writeHead(d.status, { 'Content-Type': 'text/plain', ...(d.status === 401 ? { 'WWW-Authenticate': cwmp.REALM } : {}) }); return res.end('Ditolak'); }
    sockets.add(req.socket);
    if (!enforced) return forward(req, res, body); // tanpa cookie tambahan: sesi acslite tidak disentuh
    const id = crypto.randomBytes(16).toString('hex');
    if (cookies.size > 10000) for (const [k, until] of cookies) if (until < Date.now()) cookies.delete(k);
    cookies.set(id, Date.now() + SESSION_MS);
    forward(req, res, body, `acsgate=${id}; Path=/; HttpOnly`);
}

const server = http.createServer((req, res) => handle(req, res).catch(e => {
    console.error('gerbang:', e.message);
    if (!res.headersSent) { res.writeHead(503, { Connection: 'close' }); res.end('Ditolak'); }
}));
server.headersTimeout = 20000;
server.requestTimeout = 60000;
server.maxConnections = 2000;
server.on('error', e => {
    console.error(e.code === 'EADDRINUSE'
        ? `Port ${listenPort} di ${listenHost} masih dipakai. Jalankan dulu uji-modem.ps1 (menghapus portproxy lama).`
        : e.message);
    process.exit(1);
});
server.listen({ port: listenPort, host: listenHost, backlog: 2048 }, () => console.log(`Gerbang CWMP: http://${listenHost}:${listenPort}/  (hanya lalu lintas modem)`));
