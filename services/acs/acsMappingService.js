/**
 * Mapping ONU(ACS) <-> pelanggan Billing. Tanpa duplikasi: 1 device = 1 pelanggan (PRIMARY KEY device_id, UNIQUE customer_id).
 * Auto-match hanya untuk kecocokan EKSAK & UNIK; ambigu dilewati dan dilaporkan.
 * Prioritas: customers.onu_sn == serial  >  onu_devices.serial_number  >  pppoe_username.
 */
const dbService = require('../dbService');
const { ensureSchema } = require('./acsSchema');
const audit = require('./acsAuditService');

const norm = (s) => String(s || '').trim().toUpperCase();

async function linkFor(deviceId) {
    await ensureSchema();
    return dbService.dbGet(`SELECT l.*, c.name AS customer_name, c.phone AS customer_phone, c.username AS customer_username, c.pppoe_username
        FROM acs_customer_link l JOIN customers c ON c.id = l.customer_id WHERE l.device_id = ?`, [deviceId]);
}
async function deviceForCustomer(customerId) {
    await ensureSchema();
    return dbService.dbGet(`SELECT l.device_id, l.source, d.serial_number, d.model, d.last_inform, d.rx_power, d.ssid, d.ip_address
        FROM acs_customer_link l LEFT JOIN acs_device_cache d ON d.device_id = l.device_id WHERE l.customer_id = ?`, [customerId]);
}

async function link(req, deviceId, customerId, source = 'manual') {
    await ensureSchema();
    const cust = await dbService.dbGet('SELECT id FROM customers WHERE id = ?', [customerId]);
    if (!cust) throw Object.assign(new Error('Pelanggan tidak ditemukan'), { status: 404 });
    const a = require('./acsAuth').actorFromReq(req);
    const existingDev = await dbService.dbGet('SELECT customer_id FROM acs_customer_link WHERE device_id = ?', [deviceId]);
    if (existingDev && existingDev.customer_id !== Number(customerId)) throw Object.assign(new Error('Perangkat sudah ditautkan ke pelanggan lain. Lepas tautan lebih dulu.'), { status: 409 });
    const existingCust = await dbService.dbGet('SELECT device_id FROM acs_customer_link WHERE customer_id = ?', [customerId]);
    if (existingCust && existingCust.device_id !== deviceId) throw Object.assign(new Error('Pelanggan sudah memiliki perangkat ACS lain. Lepas tautan lebih dulu.'), { status: 409 });
    await dbService.dbRun('INSERT OR IGNORE INTO acs_customer_link (device_id, customer_id, source, linked_by) VALUES (?,?,?,?)', [deviceId, customerId, source, a.name]);
    await audit.log(req, 'LINK_CUSTOMER', { deviceId, customerId: Number(customerId), detail: { source } });
    return linkFor(deviceId);
}
async function unlink(req, deviceId) {
    await ensureSchema();
    const cur = await linkFor(deviceId);
    await dbService.dbRun('DELETE FROM acs_customer_link WHERE device_id = ?', [deviceId]);
    await audit.log(req, 'UNLINK_CUSTOMER', { deviceId, customerId: cur ? cur.customer_id : null });
    return true;
}

/** Hitung usulan mapping otomatis. apply=true => simpan hanya yang eksak & unik. */
async function autoMatch(req, { apply = false } = {}) {
    await ensureSchema();
    const devices = await dbService.dbAll(`SELECT d.device_id, d.serial_number, d.pppoe_username FROM acs_device_cache d
        LEFT JOIN acs_customer_link l ON l.device_id = d.device_id WHERE l.device_id IS NULL`);
    const customers = await dbService.dbAll(`SELECT c.id, c.onu_sn, c.pppoe_username FROM customers c
        LEFT JOIN acs_customer_link l ON l.customer_id = c.id WHERE l.customer_id IS NULL`);
    const onuDev = await dbService.dbAll('SELECT serial_number, customer_id FROM onu_devices WHERE customer_id IS NOT NULL AND serial_number IS NOT NULL');
    const bySn = new Map(); const byPppoe = new Map(); const byOnuDev = new Map();
    const add = (m, k, v) => { if (!k) return; (m.get(k) || m.set(k, new Set()).get(k)).add(v); };
    for (const c of customers) { add(bySn, norm(c.onu_sn), c.id); add(byPppoe, norm(c.pppoe_username), c.id); }
    for (const o of onuDev) add(byOnuDev, norm(o.serial_number), o.customer_id);
    const usedCustomers = new Set();
    const result = { matched: [], ambiguous: [], unmatched: 0 };
    for (const d of devices) {
        const tries = [['olt_sn', bySn.get(norm(d.serial_number))], ['onu_devices', byOnuDev.get(norm(d.serial_number))], ['pppoe', byPppoe.get(norm(d.pppoe_username))]];
        let done = false;
        for (const [src, set] of tries) {
            if (!set || !set.size) continue;
            if (set.size > 1) { result.ambiguous.push({ device_id: d.device_id, source: src, customers: [...set] }); done = true; break; }
            const cid = [...set][0];
            if (usedCustomers.has(cid)) { result.ambiguous.push({ device_id: d.device_id, source: src, customers: [cid] }); done = true; break; }
            usedCustomers.add(cid);
            result.matched.push({ device_id: d.device_id, customer_id: cid, source: src });
            done = true; break;
        }
        if (!done) result.unmatched++;
    }
    if (apply) {
        for (const m of result.matched) {
            await dbService.dbRun('INSERT OR IGNORE INTO acs_customer_link (device_id, customer_id, source, linked_by) VALUES (?,?,?,?)', [m.device_id, m.customer_id, `auto:${m.source}`, 'system']);
        }
        await audit.log(req, 'AUTO_LINK', { detail: { linked: result.matched.length, ambiguous: result.ambiguous.length } });
    }
    return result;
}

async function searchCustomers(q, limit = 10) {
    const like = `%${String(q || '').slice(0, 60).replace(/[%_]/g, (m) => `\\${m}`)}%`;
    return dbService.dbAll(`SELECT id, name, phone, username, pppoe_username FROM customers
        WHERE name LIKE ? ESCAPE '\\' OR phone LIKE ? ESCAPE '\\' OR username LIKE ? ESCAPE '\\' OR pppoe_username LIKE ? ESCAPE '\\' ORDER BY name LIMIT ?`, [like, like, like, like, Math.min(limit, 25)]);
}

module.exports = { linkFor, deviceForCustomer, link, unlink, autoMatch, searchCustomers };
