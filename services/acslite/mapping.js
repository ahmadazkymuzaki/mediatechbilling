/**
 * Mapping perangkat ACS Lite <-> pelanggan. Satu perangkat hanya milik satu pelanggan; pelanggan boleh punya beberapa.
 * Auto-match hanya kecocokan tunggal (serial terdaftar, lalu PPPoE). Kandidat ganda diserahkan ke admin.
 */
const dbService = require('../dbService');
const { ensureSchema } = require('./schema');
const audit = require('./audit');
const { actorFromReq } = require('./auth');

const norm = (s) => String(s || '').trim().toUpperCase();
const fail = (message, status = 400) => Object.assign(new Error(message), { status });
const like = (q) => `%${String(q).slice(0, 80).replace(/[\\%_]/g, (m) => `\\${m}`)}%`;

async function history(sn, action, from, to, source, actor) {
    await dbService.dbRun('INSERT INTO acsl_link_history (sn, action, from_customer, to_customer, source, actor) VALUES (?,?,?,?,?,?)', [sn, action, from, to, source, actor]);
}

/** move=true wajib bila perangkat sudah milik pelanggan lain. */
async function link(req, sn, customerId, { move = false, source = 'manual' } = {}) {
    await ensureSchema();
    const id = Number(customerId);
    if (!Number.isInteger(id) || id < 1) throw fail('Pelanggan tidak valid.');
    const device = await dbService.dbGet('SELECT sn FROM acsl_device WHERE sn = ?', [String(sn || '')]);
    if (!device) throw fail('Perangkat tidak ada di data ACS Lite. Sinkronkan dulu.', 404);
    if (!(await dbService.dbGet('SELECT id FROM customers WHERE id = ?', [id]))) throw fail('Pelanggan tidak ditemukan.', 404);
    // tautan ke pelanggan yang sudah dihapus dianggap tidak ada
    const current = await dbService.dbGet('SELECT l.customer_id, c.id AS alive FROM acsl_link l LEFT JOIN customers c ON c.id = l.customer_id WHERE l.sn = ?', [device.sn]);
    if (current && current.customer_id === id) return { unchanged: true };
    if (current && current.alive && !move) throw fail('Perangkat sudah terhubung ke pelanggan lain. Gunakan "Pindahkan".', 409);
    const actor = actorFromReq(req).name;
    if (current) {
        await dbService.dbRun("UPDATE acsl_link SET customer_id = ?, source = ?, linked_by = ?, linked_at = datetime('now','+7 hours') WHERE sn = ?", [id, source, actor, device.sn]);
    } else {
        await dbService.dbRun('INSERT INTO acsl_link (sn, customer_id, source, linked_by) VALUES (?,?,?,?)', [device.sn, id, source, actor]);
    }
    const action = current ? 'move' : 'link';
    await history(device.sn, action, current ? current.customer_id : null, id, source, actor);
    await audit.log(req, current ? 'ACSLITE_MOVE' : 'ACSLITE_LINK', { deviceId: device.sn, customerId: id, detail: { source, from: current ? current.customer_id : null } });
    return { action };
}

async function unlink(req, sn) {
    await ensureSchema();
    const current = await dbService.dbGet('SELECT customer_id FROM acsl_link WHERE sn = ?', [sn]);
    if (!current) throw fail('Perangkat tidak terhubung.', 404);
    await dbService.dbRun('DELETE FROM acsl_link WHERE sn = ?', [sn]);
    await history(sn, 'unlink', current.customer_id, null, 'manual', actorFromReq(req).name);
    await audit.log(req, 'ACSLITE_UNLINK', { deviceId: sn, customerId: current.customer_id });
}

// semua data per modem di cache Billing; riwayat tautan dan audit log sengaja disimpan
const DEVICE_TABLES = ['acsl_net', 'acsl_wifi', 'acsl_pending', 'acsl_url', 'acsl_move', 'acsl_interval', 'acsl_alert', 'acsl_device'];

/**
 * Hapus modem dari data Billing, misalnya karena sudah diganti. Tautan ke pelanggan ikut dilepas.
 * ACS Lite tidak punya fitur hapus, jadi modem dicatat di acsl_removed supaya sinkron tidak
 * memasukkannya lagi; ia muncul kembali hanya bila benar-benar melapor ke ACS lagi.
 */
async function remove(req, sn) {
    await ensureSchema();
    const d = await dbService.dbGet('SELECT sn, online, missing, last_inform FROM acsl_device WHERE sn = ?', [String(sn || '')]);
    if (!d) throw fail('Perangkat tidak ditemukan.', 404);
    if (d.online && !d.missing) throw fail('Modem ini masih melapor ke ACS, jadi tidak bisa dihapus. Hapus hanya modem yang sudah tidak dipakai.', 409);
    const actor = actorFromReq(req).name;
    const current = await dbService.dbGet('SELECT customer_id FROM acsl_link WHERE sn = ?', [d.sn]);
    const owner = current ? current.customer_id : null;
    await dbService.dbTransaction(async (tx) => {
        if (current) await tx.run('DELETE FROM acsl_link WHERE sn = ?', [d.sn]);
        await tx.run('INSERT INTO acsl_link_history (sn, action, from_customer, to_customer, source, actor) VALUES (?,?,?,?,?,?)', [d.sn, 'remove', owner, null, 'manual', actor]);
        await tx.run(`INSERT INTO acsl_removed (sn, last_inform, customer_id, actor, removed_at) VALUES (?,?,?,?,?)
            ON CONFLICT(sn) DO UPDATE SET last_inform = excluded.last_inform, customer_id = excluded.customer_id, actor = excluded.actor, removed_at = excluded.removed_at`,
        [d.sn, d.last_inform || '', owner, actor, new Date().toISOString()]);
        for (const table of DEVICE_TABLES) await tx.run(`DELETE FROM ${table} WHERE sn = ?`, [d.sn]);
    });
    await audit.log(req, 'ACSLITE_REMOVE', { deviceId: d.sn, customerId: owner, detail: { lastInform: d.last_inform || null } });
    // audit pelanggan ikut diperbarui tanpa menunggu sinkron berikutnya
    require('./customerAudit').run({ source: 'admin', actor }).catch((e) => require('../../config/logger').warn(`[ACSLITE-AUDIT] ${e.message}`));
    return { removed: true, unlinked: !!current };
}

async function historyOf(sn) {
    await ensureSchema();
    return dbService.dbAll(`SELECT h.action, h.source, h.actor, h.created_at, f.name AS from_name, t.name AS to_name
        FROM acsl_link_history h LEFT JOIN customers f ON f.id = h.from_customer LEFT JOIN customers t ON t.id = h.to_customer
        WHERE h.sn = ? ORDER BY h.id DESC LIMIT 50`, [sn]);
}

/** Usulan mapping untuk perangkat yang belum terhubung. Tidak mengubah apa pun. */
async function preview() {
    await ensureSchema();
    const devices = await dbService.dbAll(`SELECT d.sn, d.pppoe FROM acsl_device d
        WHERE d.missing = 0 AND NOT EXISTS (SELECT 1 FROM acsl_link l JOIN customers c ON c.id = l.customer_id WHERE l.sn = d.sn)`);
    const customers = await dbService.dbAll('SELECT id, name, onu_sn, pppoe_username FROM customers');
    const registered = await dbService.dbAll('SELECT serial_number, customer_id FROM onu_devices WHERE customer_id IS NOT NULL AND serial_number IS NOT NULL').catch(() => []);
    const taken = new Set((await dbService.dbAll('SELECT customer_id FROM acsl_link')).map((r) => r.customer_id));
    const names = new Map(customers.map((c) => [c.id, c.name]));
    const index = () => new Map();
    const add = (m, k, v) => { if (k) (m.get(k) || m.set(k, new Set()).get(k)).add(v); };
    const bySn = index(), byPppoe = index();
    for (const c of customers) { add(bySn, norm(c.onu_sn), c.id); add(byPppoe, norm(c.pppoe_username), c.id); }
    for (const o of registered) if (names.has(o.customer_id)) add(bySn, norm(o.serial_number), o.customer_id);

    const found = [], ambiguous = [];
    let unmatched = 0;
    for (const d of devices) {
        let source = 'serial', set = bySn.get(norm(d.sn));
        if (!set) { source = 'pppoe'; set = byPppoe.get(norm(d.pppoe)); }
        if (!set) { unmatched++; continue; }
        const candidates = [...set].map((id) => ({ id, name: names.get(id) }));
        if (candidates.length > 1) ambiguous.push({ sn: d.sn, pppoe: d.pppoe, source, reason: 'Beberapa pelanggan cocok', candidates });
        else found.push({ sn: d.sn, pppoe: d.pppoe, source, customerId: candidates[0].id, customer: candidates[0].name, candidates });
    }
    // dua perangkat untuk satu pelanggan, atau pelanggan sudah punya perangkat: perlu keputusan admin
    const claims = new Map();
    for (const m of found) claims.set(m.customerId, (claims.get(m.customerId) || 0) + 1);
    const matched = [];
    for (const m of found) {
        if (claims.get(m.customerId) > 1) ambiguous.push({ ...m, reason: 'Beberapa perangkat cocok dengan pelanggan yang sama' });
        else if (taken.has(m.customerId)) ambiguous.push({ ...m, reason: 'Pelanggan sudah punya perangkat' });
        else matched.push(m);
    }
    return { matched, ambiguous, unmatched };
}

/** Hanya pasangan yang dilihat admin DAN masih cocok saat ini yang disimpan. */
async function apply(req, pairs) {
    if (!Array.isArray(pairs) || !pairs.length || pairs.length > 2000) throw fail('Tidak ada pasangan untuk disimpan.');
    const valid = new Map((await preview()).matched.map((m) => [m.sn, m]));
    let linked = 0, skipped = 0;
    for (const p of pairs) {
        const m = p && valid.get(p.sn);
        if (!m || m.customerId !== Number(p.customerId)) { skipped++; continue; }
        await link(req, m.sn, m.customerId, { source: 'auto:' + m.source });
        linked++;
    }
    return { linked, skipped };
}

/** Daftar perangkat dari cache + pelanggan, berhalaman. */
async function list({ q, filter, status, page = 1, pageSize = 25 } = {}) {
    await ensureSchema();
    const where = [], args = [];
    if (q) {
        where.push(`(d.sn LIKE ? ESCAPE '\\' OR d.pppoe LIKE ? ESCAPE '\\' OR d.model LIKE ? ESCAPE '\\' OR c.name LIKE ? ESCAPE '\\')`);
        args.push(like(q), like(q), like(q), like(q));
    }
    if (filter === 'linked') where.push('c.id IS NOT NULL');
    if (filter === 'unlinked') where.push('c.id IS NULL');
    if (status === 'online') where.push('d.missing = 0 AND d.online = 1');
    if (status === 'offline') where.push('d.missing = 0 AND d.seen = 1 AND d.online = 0');
    const from = 'FROM acsl_device d LEFT JOIN acsl_link l ON l.sn = d.sn LEFT JOIN customers c ON c.id = l.customer_id';
    const w = where.length ? 'WHERE ' + where.join(' AND ') : '';
    const total = (await dbService.dbGet(`SELECT COUNT(*) n ${from} ${w}`, args)).n;
    const size = Math.min(Math.max(Number(pageSize) || 25, 5), 100);
    const pages = Math.max(1, Math.ceil(total / size));
    const pg = Math.min(Math.max(Number(page) || 1, 1), pages);
    // newer_sn: modem lain dengan PPPoE sama (atau milik pelanggan yang sama) yang melapor lebih baru,
    // tanda modem ini kemungkinan sudah diganti
    const items = await dbService.dbAll(`SELECT d.sn, d.vendor, d.model, d.pppoe, d.online, d.seen, d.last_inform, d.rx, d.ssid, d.missing, d.synced_at,
        c.id AS customer_id, c.name AS customer_name, c.pppoe_username, l.source AS link_source,
        CASE WHEN d.online = 0 THEN (SELECT s.sn FROM acsl_device s WHERE s.sn != d.sn AND s.missing = 0 AND s.last_inform > COALESCE(d.last_inform, '')
            AND ((d.pppoe != '' AND s.pppoe = d.pppoe COLLATE NOCASE) OR s.sn IN (SELECT l2.sn FROM acsl_link l2 WHERE l2.customer_id = l.customer_id))
            ORDER BY s.last_inform DESC LIMIT 1) END AS newer_sn
        ${from} ${w} ORDER BY d.sn LIMIT ? OFFSET ?`, [...args, size, (pg - 1) * size]);
    const counts = await dbService.dbGet(`SELECT COALESCE(SUM(online = 1), 0) AS online, COALESCE(SUM(seen = 1 AND online = 0), 0) AS offline FROM acsl_device WHERE missing = 0`);
    return { items, total, page: pg, pages, counts };
}

/** Perangkat terhubung milik pelanggan aktif di area tertentu (portal teknisi), dari cache. Tanpa password. */
async function listForAreas(areaIds = []) {
    await ensureSchema();
    const ids = areaIds.map(Number).filter(Number.isInteger);
    if (!ids.length) return [];
    return dbService.dbAll(`SELECT d.sn, d.vendor, d.model, d.pppoe, d.online, d.last_inform, d.rx, d.ssid, d.clients,
        c.id AS customer_id, c.name AS customer_name, c.address AS customer_address, c.pppoe_username
        FROM acsl_link l JOIN acsl_device d ON d.sn = l.sn JOIN customers c ON c.id = l.customer_id
        WHERE d.missing = 0 AND LOWER(COALESCE(c.status, 'active')) = 'active' AND c.coverage_area_id IN (${ids.map(() => '?').join(',')}) ORDER BY d.online DESC, c.name`, ids);
}

/** Perangkat milik satu pelanggan, dari cache. */
async function forCustomer(customerId) {
    await ensureSchema();
    const rows = await dbService.dbAll('SELECT d.* FROM acsl_link l JOIN acsl_device d ON d.sn = l.sn WHERE l.customer_id = ? ORDER BY d.sn', [Number(customerId) || 0]);
    return rows.map((r) => {
        let problems = [];
        try { problems = JSON.parse(r.problems || '[]'); } catch (_) { /* cache rusak: abaikan */ }
        return {
            sn: r.sn, vendor: r.vendor, model: r.model, hardware: r.hardware, software: r.software, online: !!r.online, seen: !!r.seen, lastInform: r.last_inform,
            ip: r.ip, wanIp: r.wan_ip, pppoe: r.pppoe, ssid: r.ssid, clients: r.clients, rx: r.rx, temp: r.temp, problems, missing: !!r.missing, syncedAt: r.synced_at
        };
    });
}

async function exists(sn) {
    await ensureSchema();
    return !!(await dbService.dbGet('SELECT 1 AS x FROM acsl_device WHERE sn = ?', [sn]));
}

async function summary() {
    await ensureSchema();
    return dbService.dbGet(`SELECT COUNT(*) total, COUNT(c.id) linked, MAX(d.synced_at) synced_at
        FROM acsl_device d LEFT JOIN acsl_link l ON l.sn = d.sn LEFT JOIN customers c ON c.id = l.customer_id WHERE d.missing = 0`);
}

/** Angka kartu ACS di Dashboard Utama, dari cache (tidak memanggil ACS). */
async function dashboardCounts() {
    await ensureSchema();
    return dbService.dbGet(`SELECT COUNT(*) AS total, COALESCE(SUM(online = 1), 0) AS online,
        COALESCE(SUM(seen = 1 AND online = 0), 0) AS offline, COALESCE(SUM(seen = 0 AND online = 0), 0) AS unseen,
        MAX(synced_at) AS syncedAt FROM acsl_device WHERE missing = 0`);
}

async function searchCustomers(q, limit = 10) {
    const like = `%${String(q || '').slice(0, 60).replace(/[%_]/g, (m) => `\\${m}`)}%`;
    return dbService.dbAll(`SELECT id, name, phone, username, pppoe_username FROM customers
        WHERE name LIKE ? ESCAPE '\\' OR phone LIKE ? ESCAPE '\\' OR username LIKE ? ESCAPE '\\' OR pppoe_username LIKE ? ESCAPE '\\' ORDER BY name LIMIT ?`, [like, like, like, like, Math.min(limit, 25)]);
}

module.exports = { searchCustomers, link, unlink, remove, historyOf, preview, apply, list, summary, dashboardCounts, forCustomer, listForAreas, exists };
