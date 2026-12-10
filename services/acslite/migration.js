/**
 * Legacy ACS Migration Audit: mengelompokkan konfigurasi autentikasi perangkat di GenieACS lama.
 * Hanya GET. Password tidak ikut diminta dari GenieACS, jadi tidak pernah dibaca atau ditampilkan.
 */
const dbService = require('../dbService');
const { ensureSchema } = require('./schema');

const ROOTS = ['InternetGatewayDevice.ManagementServer', 'Device.ManagementServer'];
const PROJECTION = ['_id', '_lastInform', '_deviceId', ...ROOTS.flatMap((r) => [`${r}.URL`, `${r}.Username`, `${r}.ConnectionRequestUsername`])];
const PAGE = 200;
const MAX_DEVICES = 10000;

const value = (node, key) => (node && node[key] && node[key]._value !== undefined ? String(node[key]._value) : '');
function host(url) {
    try { return new URL(url).host; } catch (_) { return ''; }
}

function summarize(devices, liteSerials = new Set(), now = Date.now()) {
    const total = { devices: devices.length, active24h: 0, usernameKnown: 0, usernameUnknown: 0, inAcsLite: 0 };
    const groups = new Map();
    for (const d of devices) {
        const tr098 = d.InternetGatewayDevice && d.InternetGatewayDevice.ManagementServer;
        const tr181 = d.Device && d.Device.ManagementServer;
        const node = tr098 || tr181;
        const id = d._deviceId || {};
        const sn = String(id._SerialNumber || '');
        const username = value(node, 'Username');
        const active = now - new Date(d._lastInform).getTime() < 24 * 3600 * 1000;
        const migrated = liteSerials.has(sn.toLowerCase());
        const g = {
            vendor: String(id._Manufacturer || '?'), model: String(id._ProductClass || '?'),
            dataModel: tr098 ? 'TR-098' : tr181 ? 'TR-181' : 'Unknown',
            username: username || null, acsHost: host(value(node, 'URL')) || null,
            connectionRequestUser: value(node, 'ConnectionRequestUsername') !== ''
        };
        const key = JSON.stringify(g);
        const row = groups.get(key) || { ...g, devices: 0, active24h: 0, inAcsLite: 0, samples: [] };
        row.devices++;
        if (active) { row.active24h++; total.active24h++; }
        if (migrated) { row.inAcsLite++; total.inAcsLite++; }
        if (row.samples.length < 3 && sn) row.samples.push(sn);
        total[username ? 'usernameKnown' : 'usernameUnknown']++;
        groups.set(key, row);
    }
    return { total, groups: [...groups.values()].sort((a, b) => b.active24h - a.active24h || b.devices - a.devices) };
}

async function audit(client = require('../acs/acsClient')) {
    const devices = [];
    let truncated = false;
    for (let skip = 0; ; skip += PAGE) {
        const { items } = await client.listDevices({ projection: PROJECTION, skip, limit: PAGE, sort: { _id: 1 } });
        devices.push(...items);
        if (items.length < PAGE) break;
        if (devices.length >= MAX_DEVICES) { truncated = true; break; }
    }
    await ensureSchema();
    const lite = await dbService.dbAll('SELECT sn FROM acsl_device WHERE missing = 0');
    return { ...summarize(devices, new Set(lite.map((r) => String(r.sn).toLowerCase()))), truncated, at: new Date().toISOString() };
}

module.exports = { audit, summarize, PROJECTION };
