/**
 * Gerbang CWMP: satu-satunya pintu dari jaringan modem ke acslite.
 * Hanya meneruskan POST ke "/" atau "/acs"; /web, /api, dan lainnya ditolak.
 *   node cwmp-gate.js <IP-LAN-komputer>      mis. node cwmp-gate.js 192.168.80.228
 */
const http = require('http');

const listenHost = process.argv[2];
const listenPort = parseInt(process.env.GATE_PORT, 10) || 7547;
const upstreamPort = parseInt(process.env.GATE_UPSTREAM_PORT, 10) || 7547;
const MAX_BODY = 2 * 1024 * 1024;
if (!listenHost) { console.error('Pakai: node cwmp-gate.js <IP-LAN>'); process.exit(1); }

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

const server = http.createServer((req, res) => {
    const deny = status => { res.writeHead(status, { 'Content-Type': 'text/plain', Connection: 'close' }); res.end('Ditolak'); };
    if (req.method !== 'POST' || (req.url !== '/' && req.url !== '/acs')) return deny(404);
    if (Number(req.headers['content-length'] || 0) > MAX_BODY) return deny(413);

    const headers = { ...req.headers };
    delete headers['x-api-key'];
    delete headers.connection;
    const up = http.request({ host: 'localhost', port: upstreamPort, method: 'POST', path: req.url, headers, agent: agentFor(req.socket), timeout: 30000 }, r => {
        res.writeHead(r.statusCode, r.headers);
        r.pipe(res);
    });
    up.on('timeout', () => up.destroy());
    up.on('error', () => { if (!res.headersSent) deny(502); else res.destroy(); });
    let size = 0;
    req.on('data', c => { size += c.length; if (size > MAX_BODY) { up.destroy(); req.destroy(); } });
    req.pipe(up);
});
server.headersTimeout = 20000;
server.requestTimeout = 60000;
server.maxConnections = 2000;
server.on('error', e => {
    console.error(e.code === 'EADDRINUSE'
        ? `Port ${listenPort} di ${listenHost} masih dipakai. Jalankan dulu uji-modem.ps1 (menghapus portproxy lama).`
        : e.message);
    process.exit(1);
});
server.listen(listenPort, listenHost, () => console.log(`Gerbang CWMP: http://${listenHost}:${listenPort}/  (hanya lalu lintas modem)`));
