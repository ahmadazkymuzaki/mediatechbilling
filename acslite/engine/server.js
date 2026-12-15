/**
 * Mesin ACS Lite: sesi CWMP + antrean tugas + API untuk panel. Hanya mendengarkan loopback;
 * modem masuk lewat panel/cwmp-gate.js (yang juga memeriksa autentikasi).
 *   ENGINE_API_KEY=... node server.js          (ENGINE_PORT 7560, ENGINE_DATA ./data)
 * API kompatibel dengan acslite lama: /api/devices, /api/tasks, /api/refresh, /api/stats.
 */
const http = require('http');
const path = require('path');
const crypto = require('crypto');
const soap = require('./soap');
const model = require('./model');
const { open } = require('./store');
const connreq = require('./connreq');

const MAX_BODY = 8 * 1024 * 1024;
const SESSION_MS = 90 * 1000;
const MAX_SESSIONS = 3000;
const REFRESH_MS = 10 * 60 * 1000;
const PUBLIC_TASKS = ['GetParameterValues', 'GetParameterNames', 'GetRPCMethods', 'SetParameterValues', 'SetParameterAttributes', 'AddObject', 'DeleteObject', 'Reboot', 'FactoryReset', 'Download'];

function create({ dataDir, apiKey, allowLoopbackCpe = false, log = console.log }) {
    if (!apiKey || apiKey.length < 16) throw new Error('ENGINE_API_KEY minimal 16 karakter.');
    const store = open(dataDir);
    const sessions = new Map(), bySocket = new WeakMap(), connectedAt = new Map();
    const keyHash = crypto.createHash('sha256').update(apiKey).digest();

    const send = (res, status, body, headers = {}) => {
        res.writeHead(status, { ...(body ? { 'Content-Type': 'text/xml; charset="utf-8"', 'Content-Length': Buffer.byteLength(body) } : { 'Content-Length': 0 }), ...headers });
        res.end(body || undefined);
    };
    const json = (res, status, value) => { const body = JSON.stringify(value); res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body), 'Cache-Control': 'no-store' }); res.end(body); };
    const readBody = req => new Promise((resolve, reject) => {
        const chunks = []; let size = 0;
        req.on('data', c => { size += c.length; if (size > MAX_BODY) { req.destroy(); return reject(new Error('terlalu besar')); } chunks.push(c); });
        req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
        req.on('error', reject);
    });
    // alamat modem diteruskan gerbang; koneksi ke mesin ini hanya dari loopback
    const sourceIp = req => String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim().replace(/^::ffff:/, '');

    /* ---------- CWMP ---------- */
    function onInform(inform, ip) {
        const now = new Date().toISOString(), old = store.device(inform.sn);
        const byName = Object.fromEntries(inform.params.map(p => [p.name, p.value]));
        const root = model.rootOf(Object.keys(byName)) || (old && old.root) || model.IGD;
        const get = suffix => byName[root + suffix];
        const events = inform.events.map(e => e.code);
        const software = get('DeviceInfo.SoftwareVersion') || (old && old.software) || '';
        const booted = events.includes('1 BOOT') || events.includes('0 BOOTSTRAP');
        // boot setelah perintah Reboot berarti berhasil, sekalipun jawabannya hilang; jangan diulang
        if (booted || events.includes('M Reboot')) for (const t of store.rebootTasks(inform.sn)) store.finish(t.id, 'completed', { result: { rebooted: true } });
        store.releaseDevice(inform.sn);
        store.upsertDevice({
            sn: inform.sn, manufacturer: inform.manufacturer, oui: inform.oui, product_class: inform.productClass, software,
            hardware: get('DeviceInfo.HardwareVersion') || (old && old.hardware) || '', ip, root,
            cr_url: get('ManagementServer.ConnectionRequestURL') || (old && old.cr_url) || '',
            first_seen: (old && old.first_seen) || now, last_inform: now, last_boot: booted ? now : (old && old.last_boot) || null
        });
        store.saveParams(inform.sn, inform.params);
        deviceCache.delete(inform.sn);

        const d = store.device(inform.sn);
        if (store.pendingInternal(inform.sn)) return;
        const stale = !d.discovered_at || Date.now() - d.discovered_at > 24 * 3600000;
        if (!old || old.software !== software || (booted && Date.now() - (d.discovered_at || 0) > 3600000) || (stale && events.includes('2 PERIODIC'))) {
            for (const sub of model.DISCOVERY[root]) store.addTask(inform.sn, 'GetParameterValues', { parameter_names: [root + sub] }, { internal: true });
            store.mark(inform.sn, 'discovered_at'); store.mark(inform.sn, 'refreshed_at');
        } else if (Date.now() - (d.refreshed_at || 0) > REFRESH_MS) {
            // hanya nilai yang cepat berubah (RX/suhu + daftar klien aktif), bukan seluruh pohon
            const derived = model.derive(store.paramsOf(inform.sn));
            const names = [derived.rx_power_path, derived.temperature_path].filter(Boolean);
            if (names.length) store.addTask(inform.sn, 'GetParameterValues', { parameter_names: names }, { internal: true });
            const hostsBranch = root === model.IGD ? model.IGD + 'LANDevice.1.Hosts.' : model.DEV + 'Hosts.';
            store.addTask(inform.sn, 'GetParameterValues', { parameter_names: [hostsBranch] }, { internal: true });
            store.mark(inform.sn, 'refreshed_at');
        }
    }

    function onResponse(session, message) {
        const t = session.current;
        if (!t) return;
        session.current = null;
        if (message.method === 'Fault') {
            const f = soap.readFault(message.msg);
            return store.finish(t.id, 'failed', { code: f.code, text: f.text });
        }
        if (message.method !== t.name + 'Response') return store.finish(t.id, 'failed', { text: 'Jawaban perangkat tidak sesuai: ' + message.method.slice(0, 60) });
        const { textOf, child, childrenOf } = require('./xml');
        const msg = message.msg;
        switch (t.name) {
            case 'GetParameterValues': {
                const list = soap.parameterList(msg);
                store.saveParams(t.sn, list, t.payload.parameter_names.filter(n => n.endsWith('.')));
                deviceCache.delete(t.sn);
                return store.finish(t.id, 'completed', { result: { count: list.length } });
            }
            case 'GetParameterNames': {
                const list = childrenOf(child(msg, 'ParameterList'), 'ParameterInfoStruct').slice(0, 2000).map(s => ({ name: textOf(s, 'Name'), writable: ['1', 'true'].includes(textOf(s, 'Writable')) }));
                return store.finish(t.id, 'completed', { result: { parameters: list } });
            }
            case 'GetRPCMethods':
                return store.finish(t.id, 'completed', { result: { methods: childrenOf(child(msg, 'MethodList'), 'string').map(s => s.text.trim()) } });
            case 'SetParameterValues': {
                const status = textOf(msg, 'Status');
                store.saveParams(t.sn, Object.entries(t.payload.parameters).map(([name, value]) => ({ name, value, type: store.typeOf(t.sn, name) })));
                deviceCache.delete(t.sn);
                return store.finish(t.id, 'completed', { result: { applied: status === '1' ? 'setelah reboot' : 'langsung' } });
            }
            case 'AddObject': {
                const inst = textOf(msg, 'InstanceNumber');
                store.finish(t.id, 'completed', { result: { instance: inst } });
                if (inst && t.payload.then) {
                    const ph = t.payload.placeholder || '{i}';
                    const follow = Array.isArray(t.payload.then) ? t.payload.then : [t.payload.then];
                    for (const f of follow) {
                        if (!PUBLIC_TASKS.includes(f.name)) continue;
                        const payload = JSON.parse(JSON.stringify(f.payload || {}).split(ph).join(inst));
                        store.addTask(t.sn, f.name, payload, { internal: false });
                    }
                }
                return;
            }
            case 'Reboot':
                return store.waitFor(t.id, 'boot'); // selesai setelah Inform "boot" datang
            case 'Download':
                return textOf(msg, 'Status') === '1' ? store.waitFor(t.id, 'transfer') : store.finish(t.id, 'completed');
            default:
                return store.finish(t.id, 'completed');
        }
    }

    // kirim tugas berikutnya, atau tutup sesi
    function next(session, res) {
        for (;;) {
            const t = store.takeTask(session.sn);
            if (!t) { sessions.delete(session.id); return send(res, 204); }
            try {
                const body = soap.rpc(t, session.ns, name => store.typeOf(t.sn, name));
                session.current = t;
                return send(res, 200, body);
            } catch (e) { store.finish(t.id, 'failed', { text: e.message }); }
        }
    }

    async function cwmp(req, res) {
        const body = await readBody(req);
        const cookie = (/(?:^|;\s*)cwmpsid=([a-f0-9]{32})/.exec(req.headers.cookie || '') || [])[1];
        let session = sessions.get(cookie) || sessions.get(bySocket.get(req.socket));
        if (session) session.at = Date.now();
        if (!body.trim()) return session ? next(session, res) : send(res, 204);

        let message;
        try { message = soap.read(body); } catch (e) { return send(res, 400); }
        if (message.method === 'Inform') {
            const inform = soap.readInform(message.msg);
            if (!inform.sn) return send(res, 200, soap.fault(message.ns, message.id, 8003, 'SerialNumber kosong'));
            if (sessions.size >= MAX_SESSIONS) return send(res, 503, null, { 'Retry-After': '60' });
            if (session) sessions.delete(session.id);
            onInform(inform, sourceIp(req));
            session = { id: crypto.randomBytes(16).toString('hex'), sn: inform.sn, ns: message.ns, current: null, at: Date.now() };
            sessions.set(session.id, session);
            bySocket.set(req.socket, session.id);
            return send(res, 200, soap.informResponse(message.ns, message.id), { 'Set-Cookie': `cwmpsid=${session.id}; Path=/; HttpOnly` });
        }
        if (!session) return send(res, 200, soap.fault(message.ns, message.id, 8003, 'Sesi tidak dikenal'));
        if (message.method === 'GetRPCMethods') return send(res, 200, soap.getRpcMethodsResponse(message.ns, message.id));
        if (message.method === 'TransferComplete') {
            const { textOf, child } = require('./xml');
            const code = textOf(child(message.msg, 'FaultStruct'), 'FaultCode'), text = textOf(child(message.msg, 'FaultStruct'), 'FaultString');
            const id = Number(textOf(message.msg, 'CommandKey'));
            const t = store.waitingTask(session.sn, 'transfer').find(x => x.id === id);
            if (t) store.finish(t.id, code && code !== '0' ? 'failed' : 'completed', code && code !== '0' ? { code, text } : {});
            return send(res, 200, soap.emptyResponse(message.ns, message.id, 'TransferComplete'));
        }
        if (message.method === 'AutonomousTransferComplete') return send(res, 200, soap.emptyResponse(message.ns, message.id, 'AutonomousTransferComplete'));
        if (message.method !== 'Fault' && !message.method.endsWith('Response')) return send(res, 200, soap.fault(message.ns, message.id, 8000, 'Metode tidak didukung'));
        onResponse(session, message);
        return next(session, res);
    }

    /* ---------- API ---------- */
    const deviceCache = new Map(); // sn -> hasil deviceJson (dihapus hanya saat sn berubah)
    const deviceJson = d => {
        const hit = deviceCache.get(d.sn);
        if (hit && hit.last_inform_time === d.last_inform) return hit;
        const parameters = store.paramsOf(d.sn);
        const obj = {
            serial_number: d.sn, oui: d.oui, product_class: d.product_class, manufacturer: d.manufacturer, ip_address: d.ip,
            software_version: d.software, hardware_version: d.hardware, last_inform_time: d.last_inform, first_seen: d.first_seen,
            connection_request_url: d.cr_url, ...model.derive(parameters), parameters
        };
        deviceCache.set(d.sn, obj);
        return obj;
    };
    const fail = (status, message) => { throw Object.assign(new Error(message), { status }); };

    async function connectionRequest(sn) {
        const d = store.device(sn) || fail(404, 'Perangkat tidak dikenal.');
        if (Date.now() - (connectedAt.get(sn) || 0) < 10000) return { ok: true }; // jangan membanjiri modem
        connectedAt.set(sn, Date.now());
        return connreq.connect(d.cr_url, { cred: store.credFor(d), sourceIp: d.ip, allowLoopback: allowLoopbackCpe });
    }

    async function api(req, res, url) {
        const given = crypto.createHash('sha256').update(String(req.headers['x-api-key'] || '')).digest();
        if (!crypto.timingSafeEqual(given, keyHash)) return json(res, 401, { error: 'tidak diizinkan' });
        const p = url.pathname.slice(4), q = url.searchParams, m = req.method;
        const body = async () => { try { return JSON.parse(await readBody(req) || '{}'); } catch { return fail(400, 'JSON tidak sah.'); } };
        let match;
        if (p === '/devices' && m === 'GET') {
            const per = Math.min(Math.max(Number(q.get('per_page')) || 100, 1), 500), page = Math.max(Number(q.get('page')) || 1, 1), total = store.countDevices();
            return json(res, 200, { data: store.listDevices(per, (page - 1) * per).map(deviceJson), meta: { page, per_page: per, total, total_pages: Math.max(Math.ceil(total / per), 1) } });
        }
        if ((match = /^\/devices\/([^/]+)$/.exec(p)) && m === 'GET') {
            let sn;
            try { sn = decodeURIComponent(match[1]); } catch { return json(res, 400, { error: 'URL tidak sah' }); }
            const d = store.device(sn);
            return d ? json(res, 200, deviceJson(d)) : json(res, 404, { error: 'tidak ditemukan' });
        }
        if (p === '/stats' && m === 'GET') return json(res, 200, { ...store.stats(), sessions: sessions.size, memory_mb: Math.round(process.memoryUsage().rss / 1048576), uptime_s: Math.round(process.uptime()) });
        if (p === '/tasks' && m === 'POST') {
            const sn = q.get('sn') || '', b = await body();
            if (!store.device(sn)) fail(404, 'Perangkat tidak dikenal.');
            if (!PUBLIC_TASKS.includes(b.name)) fail(400, 'Jenis tugas tidak dikenal.');
            try { soap.rpc({ id: 0, name: b.name, payload: b.payload }, 'urn:dslforum-org:cwmp-1-0'); } catch (e) { fail(400, e.message); }
            const key = req.headers['idempotency-key'] || b.idempotency_key || null;
            return json(res, 200, store.addTask(sn, b.name, b.payload, { idempotencyKey: key ? `${sn}:${String(key).slice(0, 100)}` : null }));
        }
        if (p === '/tasks' && m === 'GET') return json(res, 200, { data: store.listTasks({ sn: q.get('sn') || '', status: q.get('status') || '', limit: q.get('limit'), internal: q.get('internal') === '1' }) });
        if ((match = /^\/tasks\/(\d+)$/.exec(p))) {
            if (m === 'GET') { const t = store.getTask(Number(match[1])); return t ? json(res, 200, t) : json(res, 404, { error: 'tidak ditemukan' }); }
            if (m === 'DELETE') return store.cancel(Number(match[1])) ? json(res, 200, { ok: true }) : json(res, 409, { error: 'hanya tugas yang masih antre bisa dibatalkan' });
        }
        if (p === '/refresh' && m === 'POST') {
            const r = await connectionRequest(q.get('sn') || '');
            return json(res, r.ok ? 200 : 502, r);
        }
        if (p === '/cr-credentials') {
            if (m === 'GET') return json(res, 200, { data: store.listCreds() });
            const b = await body();
            if (m === 'POST') { try { store.setCred(b.scope, b.key, b.username, b.password); } catch (e) { fail(400, e.message); } return json(res, 200, { ok: true }); }
            if (m === 'DELETE') return json(res, 200, { ok: store.deleteCred(b.scope, b.key) });
        }
        return json(res, 404, { error: 'tidak ditemukan' });
    }

    const server = http.createServer((req, res) => {
        const url = new URL(req.url, 'http://localhost');
        const isApi = url.pathname.startsWith('/api/');
        const done = isApi ? api(req, res, url) : req.method === 'POST' && (url.pathname === '/' || url.pathname === '/acs') ? cwmp(req, res) : Promise.resolve(send(res, 404));
        done.catch(e => {
            const status = e.status || 500;
            if (status === 500) log('mesin: ' + e.message);
            if (!res.headersSent) json(res, status, { error: status === 500 ? 'kesalahan internal' : e.message });
        });
    });
    server.headersTimeout = 20000;
    server.requestTimeout = 60000;
    server.keepAliveTimeout = 65000;

    const timer = setInterval(() => {
        try {
            const now = Date.now();
            for (const [id, s] of sessions) if (now - s.at > SESSION_MS) { sessions.delete(id); store.releaseDevice(s.sn); }
            store.sweep(now);
            if (connectedAt.size > 10000) connectedAt.clear();
        } catch (e) { log('sweep: ' + e.message); }
    }, 30000);
    timer.unref();

    return { server, store, close: () => new Promise(r => { clearInterval(timer); server.close(() => { store.close(); r(); }); server.closeAllConnections(); }) };
}

if (require.main === module) {
    const port = parseInt(process.env.ENGINE_PORT, 10) || 7560;
    try {
        const engine = create({ dataDir: process.env.ENGINE_DATA || path.join(__dirname, 'data'), apiKey: process.env.ENGINE_API_KEY });
        engine.server.on('error', e => { console.error(e.message); process.exit(1); });
        engine.server.listen({ port, host: '127.0.0.1', backlog: 2048 }, () => console.log(`Mesin ACS Lite: http://127.0.0.1:${port}/`));
    } catch (e) { console.error(e.message); process.exit(1); }
}

module.exports = { create };
