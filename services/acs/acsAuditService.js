/** Audit log ACS. Password/secret TIDAK PERNAH disimpan: nilai kunci sensitif di-redact. */
const dbService = require('../dbService');
const { ensureSchema } = require('./acsSchema');
const { actorFromReq } = require('./acsAuth');

const SENSITIVE = /(pass|pwd|psk|secret|token|key|credential|authorization)/i;

function redact(obj) {
    if (obj === null || obj === undefined) return obj;
    if (Array.isArray(obj)) return obj.map(redact);
    if (typeof obj === 'object') {
        const o = {};
        for (const [k, v] of Object.entries(obj)) o[k] = SENSITIVE.test(k) ? '[REDACTED]' : redact(v);
        return o;
    }
    return obj;
}

async function log(req, action, { deviceId = null, customerId = null, detail = null, result = 'ok' } = {}) {
    try {
        await ensureSchema();
        const a = actorFromReq(req);
        await dbService.dbRun(
            'INSERT INTO acs_audit_log (action, device_id, customer_id, detail, actor, actor_role, ip, result) VALUES (?,?,?,?,?,?,?,?)',
            [action, deviceId, customerId, detail ? JSON.stringify(redact(detail)).slice(0, 2000) : null, a.name, a.role, a.ip, result]);
    } catch (e) {
        require('../../config/logger').error(`[ACS-AUDIT] gagal menulis audit: ${e.message}`);
    }
}

async function list({ deviceId, limit = 100 } = {}) {
    await ensureSchema();
    const lim = Math.min(Number(limit) || 100, 500);
    return deviceId
        ? dbService.dbAll('SELECT * FROM acs_audit_log WHERE device_id = ? ORDER BY id DESC LIMIT ?', [deviceId, lim])
        : dbService.dbAll('SELECT * FROM acs_audit_log ORDER BY id DESC LIMIT ?', [lim]);
}

module.exports = { log, list, redact };
