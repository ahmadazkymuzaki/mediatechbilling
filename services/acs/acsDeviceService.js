/**
 * Layanan device ACS.
 *  - Daftar/pencarian/pagination dibaca dari tabel ringkasan lokal (acs_device_cache) yang diisi sync terjadwal
 *    secara berhalaman -> tabel 1.500 ONU tidak membebani NBI/MongoDB.
 *  - Detail dibaca langsung dari NBI dengan projection per tab + cache TTL.
 */
const dbService = require('../dbService');
const client = require('./acsClient');
const params = require('./acsParams');
const cache = require('./acsCache');
const { ensureSchema } = require('./acsSchema');
const { getConfig } = require('./acsConfig');

const TAB_PROJECTION = {
    overview: ['_id', '_lastInform', '_registered', '_lastBoot', '_lastBootstrap', '_tags', '_deviceId', 'VirtualParameters',
        'InternetGatewayDevice.DeviceInfo', 'InternetGatewayDevice.ManagementServer.ConnectionRequestURL', 'InternetGatewayDevice.ManagementServer.PeriodicInformInterval',
        'Device.DeviceInfo', 'Device.ManagementServer.ConnectionRequestURL', 'Device.ManagementServer.PeriodicInformInterval',
        'InternetGatewayDevice.WANDevice.1.X_GponInterafceConfig', 'InternetGatewayDevice.WANDevice.1.X_ZTE-COM_WANPONInterfaceConfig'],
    wan: ['_id', '_deviceId', 'InternetGatewayDevice.WANDevice', 'Device.IP.Interface', 'Device.PPP.Interface'],
    lan: ['_id', '_deviceId', 'InternetGatewayDevice.LANDevice.1.LANEthernetInterfaceConfig', 'InternetGatewayDevice.LANDevice.1.LANHostConfigManagement', 'InternetGatewayDevice.LANDevice.1.Hosts', 'Device.Ethernet.Interface', 'Device.Hosts'],
    wifi: ['_id', '_deviceId', 'InternetGatewayDevice.LANDevice.1.WLANConfiguration', 'Device.WiFi'],
    optical: ['_id', '_deviceId', 'VirtualParameters', 'InternetGatewayDevice.WANDevice.1.X_GponInterafceConfig', 'InternetGatewayDevice.WANDevice.1.X_ZTE-COM_WANPONInterfaceConfig'],
    statistics: ['_id', '_deviceId', 'InternetGatewayDevice.WANDevice', 'InternetGatewayDevice.LANDevice.1.LANEthernetInterfaceConfig', 'Device.IP.Interface', 'Device.PPP.Interface']
};

const SORTABLE = { last_inform: 'last_inform', serial_number: 'serial_number', model: 'model', rx_power: 'rx_power', pppoe_username: 'pppoe_username' };

async function upsertSummaries(items) {
    await ensureSchema();
    const now = new Date().toISOString();
    await dbService.dbTransaction(async (tx) => {
        for (const doc of items) {
            const s = params.summarize(doc);
            const args = [s.device_id, s.serial_number, s.manufacturer, s.product_class, s.oui, s.software_version, s.hardware_version, s.model,
                s.pppoe_username, s.ip_address, s.rx_power, s.ssid, JSON.stringify(s.tags), s.last_inform, s.registered, now];
            await tx.run(`INSERT INTO acs_device_cache (device_id, serial_number, manufacturer, product_class, oui, software_version, hardware_version, model,
                pppoe_username, ip_address, rx_power, ssid, tags, last_inform, registered, synced_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
                ON CONFLICT(device_id) DO UPDATE SET serial_number=excluded.serial_number, manufacturer=excluded.manufacturer, product_class=excluded.product_class,
                oui=excluded.oui, software_version=excluded.software_version, hardware_version=excluded.hardware_version, model=excluded.model,
                pppoe_username=excluded.pppoe_username, ip_address=excluded.ip_address, rx_power=excluded.rx_power, ssid=excluded.ssid, tags=excluded.tags,
                last_inform=excluded.last_inform, registered=excluded.registered, synced_at=excluded.synced_at`, args);
        }
    });
}

let syncing = false;
/** Sinkron ringkasan (read-only ke NBI), berhalaman, dengan jeda antar halaman. */
async function syncSummaries({ maxPages = 50 } = {}) {
    if (syncing) return { skipped: true };
    syncing = true;
    const cfg = getConfig();
    const started = Date.now();
    let total = 0;
    try {
        for (let page = 0; page < maxPages; page++) {
            const { items } = await client.listDevices({ projection: params.SUMMARY_PROJECTION, skip: page * cfg.syncPageSize, limit: cfg.syncPageSize, sort: { _id: 1 } });
            if (!items.length) break;
            await upsertSummaries(items);
            total += items.length;
            if (items.length < cfg.syncPageSize) break;
            await new Promise((r) => setTimeout(r, 200));
        }
        await recordEvents();
        return { synced: total, ms: Date.now() - started };
    } finally { syncing = false; }
}

/** Catat transisi online/offline sebagai event history (berdasar data aktual last inform). */
async function recordEvents() {
    const cfg = getConfig();
    const rows = await dbService.dbAll('SELECT device_id, last_inform FROM acs_device_cache');
    const last = await dbService.dbAll("SELECT device_id, event FROM acs_device_event WHERE id IN (SELECT MAX(id) FROM acs_device_event WHERE event IN ('online','offline') GROUP BY device_id)");
    const prev = new Map(last.map((r) => [r.device_id, r.event]));
    for (const r of rows) {
        const on = params.isOnline(r.last_inform, cfg.onlineThresholdMs);
        if (on === null) continue;
        const ev = on ? 'online' : 'offline';
        if (prev.get(r.device_id) !== ev) {
            await dbService.dbRun('INSERT INTO acs_device_event (device_id, event, detail) VALUES (?,?,?)', [r.device_id, ev, `last_inform=${r.last_inform}`]);
        }
    }
}

/** Daftar ONU dengan filter/cari/pagination (SQLite lokal). */
async function listDevices({ q, status, model, linked, tag, sort = 'last_inform', dir = 'desc', page = 1, pageSize = 25 } = {}) {
    await ensureSchema();
    const cfg = getConfig();
    const where = []; const args = [];
    if (q) {
        const like = `%${String(q).slice(0, 80).replace(/[%_]/g, (m) => `\\${m}`)}%`;
        where.push(`(d.serial_number LIKE ? ESCAPE '\\' OR d.device_id LIKE ? ESCAPE '\\' OR d.pppoe_username LIKE ? ESCAPE '\\' OR d.ssid LIKE ? ESCAPE '\\' OR d.ip_address LIKE ? ESCAPE '\\' OR c.name LIKE ? ESCAPE '\\' OR c.phone LIKE ? ESCAPE '\\')`);
        args.push(like, like, like, like, like, like, like);
    }
    const cutoff = new Date(Date.now() - cfg.onlineThresholdMs).toISOString();
    if (status === 'online') { where.push('d.last_inform >= ?'); args.push(cutoff); }
    else if (status === 'offline') { where.push('(d.last_inform IS NULL OR d.last_inform < ?)'); args.push(cutoff); }
    if (model) { where.push('d.model = ?'); args.push(model); }
    if (tag) { where.push('d.tags LIKE ?'); args.push(`%"${String(tag).replace(/["%_\\]/g, '')}"%`); }
    if (linked === 'yes') where.push('l.customer_id IS NOT NULL'); else if (linked === 'no') where.push('l.customer_id IS NULL');
    const w = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const col = SORTABLE[sort] || 'last_inform';
    const d = String(dir).toLowerCase() === 'asc' ? 'ASC' : 'DESC';
    const size = Math.min(Math.max(Number(pageSize) || 25, 5), 200);
    const pg = Math.max(Number(page) || 1, 1);
    const from = `FROM acs_device_cache d LEFT JOIN acs_customer_link l ON l.device_id = d.device_id LEFT JOIN customers c ON c.id = l.customer_id`;
    const total = (await dbService.dbGet(`SELECT COUNT(*) n ${from} ${w}`, args)).n;
    const rows = await dbService.dbAll(`SELECT d.*, l.customer_id, l.source AS link_source, c.name AS customer_name, c.phone AS customer_phone ${from} ${w} ORDER BY d.${col} ${d} LIMIT ? OFFSET ?`, [...args, size, (pg - 1) * size]);
    return {
        total, page: pg, pageSize: size,
        items: rows.map((r) => ({ ...r, tags: safeJson(r.tags), online: params.isOnline(r.last_inform, cfg.onlineThresholdMs) }))
    };
}
function safeJson(s) { try { return JSON.parse(s || '[]'); } catch (_) { return []; } }

async function stats() {
    await ensureSchema();
    const cfg = getConfig();
    const cutoff = new Date(Date.now() - cfg.onlineThresholdMs).toISOString();
    const r = await dbService.dbGet(`SELECT COUNT(*) total, SUM(CASE WHEN last_inform >= ? THEN 1 ELSE 0 END) online,
        SUM(CASE WHEN rx_power IS NOT NULL AND rx_power < -27 THEN 1 ELSE 0 END) weak_rx, MAX(synced_at) synced_at FROM acs_device_cache`, [cutoff]);
    const linked = (await dbService.dbGet('SELECT COUNT(*) n FROM acs_customer_link')).n;
    const models = await dbService.dbAll('SELECT model, COUNT(*) n FROM acs_device_cache GROUP BY model ORDER BY n DESC LIMIT 10');
    const tasks = await dbService.dbAll("SELECT status, COUNT(*) n FROM acs_task_log WHERE created_at >= datetime('now','+7 hours','-1 day') GROUP BY status");
    return { total: r.total || 0, online: r.online || 0, offline: (r.total || 0) - (r.online || 0), weak_rx: r.weak_rx || 0, linked, models, tasks24h: tasks, synced_at: r.synced_at };
}

async function modelOptions() {
    await ensureSchema();
    return (await dbService.dbAll("SELECT DISTINCT model FROM acs_device_cache WHERE model IS NOT NULL ORDER BY model")).map((r) => r.model);
}

/** Detail per tab, live dari NBI (projection selektif) + cache TTL. Data tidak ada => null/array kosong. */
async function getTab(deviceId, tab) {
    const proj = TAB_PROJECTION[tab];
    if (!proj) throw Object.assign(new Error('Tab tidak dikenal'), { status: 400 });
    return cache.remember(`dev:${deviceId}:${tab}`, async () => {
        const doc = await client.getDevice(deviceId, proj);
        if (!doc) throw Object.assign(new Error('Perangkat tidak ditemukan di ACS'), { status: 404 });
        switch (tab) {
            case 'overview': return { info: params.deviceInfo(doc), optical: params.opticalInfo(doc), online: params.isOnline(doc._lastInform, getConfig().onlineThresholdMs) };
            case 'wan': return { connections: params.wanConnections(doc) };
            case 'lan': return params.lanInfo(doc);
            case 'wifi': return { interfaces: params.wifiInterfaces(doc) };
            case 'optical': return params.opticalInfo(doc);
            case 'statistics': return params.statistics(doc);
            default: return {};
        }
    });
}

async function events(deviceId, limit = 100) {
    await ensureSchema();
    return dbService.dbAll('SELECT event, detail, created_at FROM acs_device_event WHERE device_id=? ORDER BY id DESC LIMIT ?', [deviceId, Math.min(Number(limit) || 100, 300)]);
}

async function cachedSummary(deviceId) {
    await ensureSchema();
    const r = await dbService.dbGet('SELECT * FROM acs_device_cache WHERE device_id=?', [deviceId]);
    return r ? { ...r, tags: safeJson(r.tags), online: params.isOnline(r.last_inform, getConfig().onlineThresholdMs) } : null;
}

module.exports = { syncSummaries, listDevices, stats, modelOptions, getTab, events, cachedSummary, upsertSummaries, TAB_PROJECTION };
