/**
 * Task resmi GenieACS (NBI /devices/:id/tasks) dengan allowlist, log, dan rekonsiliasi status.
 * Status: pending -> running -> success | failed | timeout.
 *  - pending : task terkirim ke NBI, belum diproses (CPE belum merespons connection request)
 *  - running : task masih di antrean NBI dan sudah ada fault retry / sudah dicoba
 *  - success : task tidak lagi di antrean & tidak ada fault
 *  - failed  : ada fault untuk device pada task tsb, atau NBI menolak
 *  - timeout : melewati ACS_TASK_TIMEOUT_MS; task dihapus dari antrean NBI
 */
const crypto = require('crypto');
const dbService = require('../dbService');
const client = require('./acsClient');
const { ensureSchema } = require('./acsSchema');
const { getConfig, actionsAllowed } = require('./acsConfig');
const audit = require('./acsAuditService');
const cache = require('./acsCache');
const { actorFromReq } = require('./acsAuth');

const PATH_RE = /^[A-Za-z0-9_.\-]+$/;
const ROOT_RE = /^(InternetGatewayDevice|Device|VirtualParameters)(\.|$)/;
// Mencegah pengalihan ACS (dua ACS mengontrol satu ONU) & perubahan kredensial manajemen via set_parameter generik.
const SET_DENY = [/\.ManagementServer\./i, /\.ManagementServer$/i, /X_[A-Z_-]*(Telnet|SSH|Remote)/i, /\.Users?\./i, /\.UserInterface\./i, /Password$/i, /KeyPassphrase$/i, /PreSharedKey/i];
const TYPES = new Set(['xsd:string', 'xsd:boolean', 'xsd:int', 'xsd:unsignedInt']);

class AcsError extends Error { constructor(msg, status = 400) { super(msg); this.status = status; } }

function assertActionsAllowed() {
    if (!actionsAllowed()) throw new AcsError('Aksi tulis ke ACS lama dinonaktifkan (ACS_ALLOW_ACTIONS_LEGACY=false). Gunakan ACS baru.', 403);
}
function validPath(p) {
    if (typeof p !== 'string' || p.length > 300 || !PATH_RE.test(p) || !ROOT_RE.test(p)) throw new AcsError(`Path parameter tidak valid: ${String(p).slice(0, 60)}`);
    return p;
}
function validateParamValue(v, type) {
    if (!TYPES.has(type)) throw new AcsError('Tipe parameter tidak didukung');
    if (type === 'xsd:boolean') { if (typeof v !== 'boolean') throw new AcsError('Nilai boolean tidak valid'); return v; }
    if (type === 'xsd:int' || type === 'xsd:unsignedInt') { const n = Number(v); if (!Number.isInteger(n)) throw new AcsError('Nilai integer tidak valid'); return n; }
    if (typeof v !== 'string' || v.length > 256) throw new AcsError('Nilai string tidak valid');
    return v;
}

/** Bangun body task NBI dari definisi allowlist. Mengembalikan {task, summary}. */
function buildTask(kind, args = {}) {
    switch (kind) {
        case 'reboot': return { task: { name: 'reboot' }, summary: 'reboot' };
        case 'factory_reset': return { task: { name: 'factoryReset' }, summary: 'factory reset' };
        case 'refresh_object': {
            const p = args.objectName ? validPath(String(args.objectName)) : 'InternetGatewayDevice';
            return { task: { name: 'refreshObject', objectName: p }, summary: `refresh object ${p}` };
        }
        case 'refresh_parameter': {
            const names = (Array.isArray(args.parameterNames) ? args.parameterNames : []).slice(0, 50).map(validPath);
            if (!names.length) throw new AcsError('parameterNames kosong');
            return { task: { name: 'getParameterValues', parameterNames: names }, summary: `refresh ${names.length} parameter` };
        }
        case 'refresh_inform': {
            const p = validPath(args.probePath || 'InternetGatewayDevice.DeviceInfo.UpTime');
            return { task: { name: 'getParameterValues', parameterNames: [p] }, summary: 'refresh inform (connection request)' };
        }
        case 'set_parameter': {
            const list = Array.isArray(args.parameters) ? args.parameters : [];
            if (!list.length || list.length > 20) throw new AcsError('1-20 parameter');
            const pv = list.map((x) => {
                const path = validPath(x.path);
                if (!args._internalWifi && SET_DENY.some((re) => re.test(path))) throw new AcsError(`Parameter dilarang via set_parameter generik: ${path}`, 403);
                return [path, validateParamValue(x.value, x.type), x.type];
            });
            const summary = `set ${pv.length} parameter: ${pv.map((x) => (/pass|psk|key/i.test(x[0]) ? `${x[0]}=[REDACTED]` : `${x[0]}=${x[1]}`)).join(', ')}`;
            return { task: { name: 'setParameterValues', parameterValues: pv }, summary };
        }
        default: throw new AcsError('Jenis task tidak diizinkan');
    }
}

async function run(req, deviceId, kind, args = {}, { auditAction } = {}) {
    assertActionsAllowed();
    await ensureSchema();
    if (!deviceId || typeof deviceId !== 'string' || deviceId.length > 200) throw new AcsError('device id tidak valid');
    const { task, summary } = buildTask(kind, args);
    const a = actorFromReq(req);
    const ins = await dbService.dbRun(
        'INSERT INTO acs_task_log (device_id, task_name, status, params_summary, actor, actor_role, ip) VALUES (?,?,?,?,?,?,?)',
        [deviceId, task.name, 'pending', summary, a.name, a.role, a.ip]);
    const logId = ins.lastID;
    try {
        const r = await client.postTask(deviceId, task, { connectionRequest: true });
        const nbiId = r.task && r.task._id ? String(r.task._id) : null;
        const status = r.immediate ? 'success' : 'pending';
        await dbService.dbRun("UPDATE acs_task_log SET status=?, nbi_task_id=?, updated_at=datetime('now','+7 hours') WHERE id=?", [status, nbiId, logId]);
        await audit.log(req, auditAction || `TASK_${kind.toUpperCase()}`, { deviceId, detail: { summary, status } });
        cache.invalidateDevice(deviceId);
        return { id: logId, status, immediate: r.immediate };
    } catch (e) {
        await dbService.dbRun("UPDATE acs_task_log SET status='failed', error=?, updated_at=datetime('now','+7 hours') WHERE id=?", [String(e.message).slice(0, 300), logId]);
        await audit.log(req, auditAction || `TASK_${kind.toUpperCase()}`, { deviceId, detail: { summary }, result: 'failed' });
        throw e;
    }
}

/** Rekonsiliasi status task non-final. Dipanggil saat polling UI / background job. */
async function reconcile(deviceId = null) {
    await ensureSchema();
    const cfg = getConfig();
    const rows = deviceId
        ? await dbService.dbAll("SELECT * FROM acs_task_log WHERE status IN ('pending','running') AND device_id=? ORDER BY id LIMIT 50", [deviceId])
        : await dbService.dbAll("SELECT * FROM acs_task_log WHERE status IN ('pending','running') ORDER BY id LIMIT 200");
    for (const r of rows) {
        try {
            const age = Date.now() - new Date(String(r.created_at).replace(' ', 'T') + '+07:00').getTime();
            const queue = await client.listTasks({ device: r.device_id });
            const inQueue = r.nbi_task_id ? queue.find((t) => String(t._id) === r.nbi_task_id) : queue.find((t) => t.name === r.task_name);
            let status = null; let error = null;
            if (inQueue) {
                if (inQueue.fault) { status = 'failed'; error = String(inQueue.fault.message || inQueue.fault.code || 'fault').slice(0, 300); }
                else if (inQueue.retries && inQueue.retries > 0) status = 'running';
                else if (age > cfg.taskTimeoutMs) {
                    status = 'timeout'; error = 'Perangkat tidak merespons dalam batas waktu; task dibatalkan';
                    try { await client.deleteTask(inQueue._id); } catch (_) { /* biarkan */ }
                }
            } else {
                const faults = await client.listFaults({ device: r.device_id });
                const f = faults.find((x) => x.timestamp && new Date(x.timestamp).getTime() >= new Date(String(r.created_at).replace(' ', 'T') + '+07:00').getTime() - 60000);
                if (f) { status = 'failed'; error = String(f.message || f.code || 'fault').slice(0, 300); } else status = 'success';
            }
            if (status && status !== r.status) {
                await dbService.dbRun("UPDATE acs_task_log SET status=?, error=?, updated_at=datetime('now','+7 hours') WHERE id=?", [status, error, r.id]);
                if (status === 'success') cache.invalidateDevice(r.device_id);
            }
        } catch (_) { /* NBI sementara tidak tersedia: status dibiarkan */ }
    }
}

async function history(deviceId, limit = 50) {
    await ensureSchema();
    return dbService.dbAll('SELECT id, task_name, status, params_summary, error, actor, actor_role, created_at, updated_at FROM acs_task_log WHERE device_id=? ORDER BY id DESC LIMIT ?', [deviceId, Math.min(Number(limit) || 50, 200)]);
}

// --- Factory reset: konfirmasi berlapis (token sekali pakai, 60 dtk, terikat admin+device, wajib ketik serial) ---
const pendingReset = new Map();
function requestFactoryReset(req, deviceId, serial) {
    assertActionsAllowed();
    const a = actorFromReq(req);
    const token = crypto.randomBytes(16).toString('hex');
    for (const [k, v] of pendingReset) if (v.exp < Date.now()) pendingReset.delete(k);
    pendingReset.set(token, { deviceId, serial: String(serial || ''), actor: a.name, exp: Date.now() + 60000 });
    return { token, expiresInSec: 60, mustType: `RESET ${serial}` };
}
async function confirmFactoryReset(req, deviceId, token, typed) {
    const p = pendingReset.get(String(token));
    const a = actorFromReq(req);
    if (!p || p.exp < Date.now() || p.deviceId !== deviceId || p.actor !== a.name) throw new AcsError('Token konfirmasi tidak valid/kedaluwarsa', 403);
    if (String(typed || '').trim() !== `RESET ${p.serial}`) throw new AcsError('Teks konfirmasi tidak cocok', 400);
    pendingReset.delete(String(token));
    return run(req, deviceId, 'factory_reset', {}, { auditAction: 'FACTORY_RESET' });
}

module.exports = { run, buildTask, reconcile, history, requestFactoryReset, confirmFactoryReset, AcsError };
