/**
 * Audit pelanggan terhadap perangkat ACS Lite, memakai cache lokal. Audit tidak pernah mengubah
 * relasi, data pelanggan, atau modem; menghubungkan dan melepas hanya lewat tindakan admin.
 * Identitas: serial number (sama dengan Device ID ACS Lite), lalu MAC, lalu username PPPoE sebagai petunjuk.
 */
const dbService = require('../dbService');
const { ensureSchema } = require('./schema');
const { getConfig } = require('./config');
const mapping = require('./mapping');
const { actorFromReq } = require('./auth');

const ACTIVE = ['active', 'suspended', 'isolated']; // terisolir tetap pelanggan yang punya modem
const STATUSES = ['CONNECTED', 'NOT_REGISTERED', 'SERIAL_MISMATCH', 'DEVICE_UNMATCHED', 'DUPLICATE_DEVICE', 'INACTIVE_CUSTOMER', 'UNKNOWN'];
const KEEP_RUNS = 500;

const norm = (s) => String(s || '').trim().toUpperCase();
const isEponMacFormat = (s) => /^[0-9A-F]{2}([:\-][0-9A-F]{2}){5}$/i.test(String(s || '').trim());
const macOf = (s) => {
    const m = String(s || '').replace(/[^0-9a-fA-F]/g, '').toUpperCase();
    return m.length === 12 && !/^(0{12}|F{12})$/.test(m) ? m : '';
};
const fail = (message, status = 400) => Object.assign(new Error(message), { status });
const add = (map, key, value) => { if (key && value !== '') (map.get(key) || map.set(key, new Set()).get(key)).add(value); };

/** Apakah cache cukup segar untuk dipakai menyimpulkan sesuatu. */
async function sourceState() {
    await ensureSchema();
    const lastOk = await dbService.dbGet('SELECT finished_at, devices FROM acsl_sync_log WHERE ok = 1 ORDER BY id DESC LIMIT 1');
    if (!lastOk) return { state: 'AUDIT_PENDING', message: 'Sinkronisasi pertama belum selesai.' };
    const c = getConfig();
    const latest = await dbService.dbGet('SELECT ok, message FROM acsl_sync_log ORDER BY id DESC LIMIT 1');
    const unavailable = (message) => ({ state: 'SOURCE_UNAVAILABLE', message });
    if (!c.ready) return unavailable('Integrasi ACS Lite tidak aktif.');
    if (!latest.ok) return unavailable(latest.message || 'ACS Lite tidak bisa dihubungi.');
    if (Date.now() - new Date(lastOk.finished_at).getTime() > 3 * c.syncIntervalMin * 60000) return unavailable('Data sinkron sudah usang.');
    if (!lastOk.devices && (await dbService.dbGet('SELECT COUNT(*) n FROM acsl_device')).n) return unavailable('ACS Lite menjawab tanpa satu pun perangkat.');
    return { state: 'ok', message: '' };
}

/** Hasil yang seharusnya, dihitung dari data saat ini. Kunci: c:<id> untuk pelanggan, d:<sn> untuk perangkat. */
async function evaluate() {
    const customers = await dbService.dbAll('SELECT id, status, onu_sn, mac_address, pppoe_username FROM customers');
    const registered = await dbService.dbAll('SELECT serial_number, mac_address, customer_id FROM onu_devices WHERE customer_id IS NOT NULL').catch(() => []);
    const devices = await dbService.dbAll(`SELECT d.sn, d.pppoe, d.missing, n.mac FROM acsl_device d LEFT JOIN acsl_net n ON n.sn = d.sn`);
    const links = await dbService.dbAll('SELECT sn, customer_id FROM acsl_link');
    const ids = new Set(customers.map((c) => c.id));

    const serials = new Map(), macs = new Map(); // pelanggan -> identitas menurut Billing
    for (const c of customers) { add(serials, c.id, norm(c.onu_sn)); add(macs, c.id, macOf(c.mac_address)); }
    for (const o of registered) if (ids.has(o.customer_id)) { add(serials, o.customer_id, norm(o.serial_number)); add(macs, o.customer_id, macOf(o.mac_address)); }

    const bySn = new Map(), byMac = new Map(), byPppoe = new Map(), present = new Map();
    for (const d of devices) {
        if (d.missing) continue;
        present.set(norm(d.sn), d);
        add(bySn, norm(d.sn), d);
        add(byMac, macOf(d.mac), d);
        add(byPppoe, norm(d.pppoe), d);
    }
    // satu serial/PPPoE yang dipakai beberapa pelanggan
    const claimSn = new Map(), claimPppoe = new Map();
    const activeIds = new Set(customers.filter((c) => ACTIVE.includes(String(c.status).toLowerCase())).map((c) => c.id));
    for (const [id, set] of serials) if (activeIds.has(id)) for (const sn of set) add(claimSn, sn, id);
    for (const c of customers) if (activeIds.has(c.id)) add(claimPppoe, norm(c.pppoe_username), c.id);
    const linkedBy = new Map(), owner = new Map();
    for (const l of links) if (ids.has(l.customer_id)) { add(linkedBy, l.customer_id, l.sn); owner.set(norm(l.sn), l.customer_id); }

    const result = new Map(), shown = new Set();
    const put = (key, row) => result.set(key, { customer_id: null, sn: '', billing_sn: '', candidates: [], reason: '', ...row });

    for (const c of customers) {
        const status = String(c.status).toLowerCase();
        const mine = [...(serials.get(c.id) || [])];
        const linked = [...(linkedBy.get(c.id) || [])];
        const live = linked.filter((sn) => present.has(norm(sn)));
        // kandidat dari identitas, hanya yang belum dimiliki pelanggan lain
        let via = '', found = [];
        for (const [name, keys, index] of [['serial number', mine, bySn], ['MAC address', [...(macs.get(c.id) || [])], byMac], ['username PPPoE', [norm(c.pppoe_username)], byPppoe]]) {
            const hit = new Set(keys.flatMap((k) => [...(index.get(k) || [])]));
            if (hit.size) { via = name; found = [...hit].map((d) => d.sn); break; }
        }
        const candidates = found.filter((sn) => !owner.has(norm(sn)) || owner.get(norm(sn)) === c.id);
        const base = { customer_id: c.id, billing_sn: mine.join(', ') };
        const key = 'c:' + c.id;

        if (!activeIds.has(c.id)) {
            const kept = live.length ? live : candidates;
            if (status !== 'pending_approval' && kept.length) {
                put(key, { ...base, status: 'INACTIVE_CUSTOMER', sn: kept[0], candidates: kept, reason: 'Pelanggan tidak aktif, perangkatnya masih ada di ACS Lite.' });
                kept.forEach((sn) => shown.add(norm(sn)));
            }
            continue;
        }
        const shared = [...new Set([...mine, ...linked.map(norm)])].filter((sn) => (claimSn.get(sn) || new Set()).size > 1
            || (owner.has(sn) && owner.get(sn) !== c.id && mine.includes(sn))
            || [...(claimSn.get(sn) || [])].some((id) => id !== c.id && linked.map(norm).includes(sn)));
        if (shared.length) {
            put(key, { ...base, status: 'DUPLICATE_DEVICE', sn: live[0] || (present.get(shared[0]) || {}).sn || shared[0], candidates: shared, reason: `Serial number ${shared.join(', ')} dipakai lebih dari satu pelanggan.` });
            [...shared, ...live].forEach((sn) => shown.add(norm(sn)));
            continue;
        }
        const gponSns = mine.filter((x) => !isEponMacFormat(x));
        const hasEponMacOnly = mine.length > 0 && gponSns.length === 0;

        if (live.length) {
            const match = !gponSns.length || live.some((sn) => gponSns.includes(norm(sn)));
            const okReason = gponSns.length
                ? 'Serial number cocok.'
                : (hasEponMacOnly ? 'Terhubung (Billing mencatat MAC OLT EPON, ACS memakai SN TR-069).' : 'Terhubung; Billing belum mencatat serial number.');
            put(key, match ? { ...base, status: 'CONNECTED', sn: live[0], candidates: live, reason: okReason }
                : { ...base, status: 'SERIAL_MISMATCH', sn: live[0], candidates: live, reason: 'Serial number Billing berbeda dengan perangkat yang terhubung.' });
            live.forEach((sn) => shown.add(norm(sn)));
            continue;
        }
        if (linked.length) {
            put(key, { ...base, status: 'NOT_REGISTERED', sn: linked[0], reason: 'Perangkat yang tertaut tidak ada lagi di ACS Lite.' });
            continue;
        }
        if (candidates.length) {
            const ambiguous = candidates.length > 1 || (via === 'username PPPoE' && (claimPppoe.get(norm(c.pppoe_username)) || new Set()).size > 1);
            const differs = via === 'username PPPoE' && gponSns.length > 0;
            put(key, { ...base, status: differs ? 'SERIAL_MISMATCH' : 'UNKNOWN', sn: ambiguous ? '' : candidates[0], candidates,
                reason: differs ? 'Perangkat dengan PPPoE yang sama punya serial number berbeda.'
                    : ambiguous ? `Lebih dari satu kandidat menurut ${via}; tentukan manual.`
                        : `Ada di ACS Lite (cocok ${via}) tetapi belum dihubungkan.` });
            candidates.forEach((sn) => shown.add(norm(sn)));
            continue;
        }
        const identity = mine.length || (macs.get(c.id) || new Set()).size || norm(c.pppoe_username);
        put(key, identity ? { ...base, status: 'NOT_REGISTERED', reason: 'Tidak ada perangkat yang cocok di ACS Lite.' }
            : { ...base, status: 'UNKNOWN', reason: 'Billing belum mencatat serial number, MAC, atau username PPPoE.' });
    }
    for (const d of devices) {
        if (d.missing || owner.has(norm(d.sn)) || shown.has(norm(d.sn))) continue;
        put('d:' + d.sn, { sn: d.sn, status: 'DEVICE_UNMATCHED', candidates: [d.sn], reason: 'Tidak ada pelanggan yang cocok di Billing.' });
    }
    return result;
}

let running = null;

// touch: baris yang diubah admin, selalu masuk riwayat walau status dan SN-nya tetap
async function execute(source, actor, touch) {
    const now = new Date().toISOString();
    const log = async (state, changed, message) => {
        await dbService.dbRun('INSERT INTO acsl_audit_run (at, state, changed, message) VALUES (?,?,?,?)', [now, state, changed, message]);
        await dbService.dbRun('DELETE FROM acsl_audit_run WHERE id <= (SELECT MAX(id) FROM acsl_audit_run) - ?', [KEEP_RUNS]);
        return { state, changed, message };
    };
    const src = await sourceState();
    // sumber tidak bisa dipercaya: hasil terakhir dipertahankan. Tindakan admin tetap dihitung ulang.
    if (src.state !== 'ok' && !(source === 'manual' && src.state === 'SOURCE_UNAVAILABLE')) return log(src.state, 0, src.message);

    const next = await evaluate();
    const old = new Map((await dbService.dbAll('SELECT * FROM acsl_audit')).map((r) => [r.key, r]));
    let changed = 0;
    await dbService.dbTransaction(async (tx) => {
        const history = (before, after) => tx.run(`INSERT INTO acsl_audit_history (customer_id, sn_before, sn_after, status_before, status_after, source, actor, created_at) VALUES (?,?,?,?,?,?,?,?)`,
            [(after || before).customer_id, before ? before.sn : null, after ? after.sn : null, before ? before.status : null, after ? after.status : null, source, actor, now]);
        for (const [key, row] of next) {
            const was = old.get(key), candidates = JSON.stringify(row.candidates);
            const moved = !was || was.status !== row.status || was.sn !== row.sn;
            if (!moved && key !== touch && was.billing_sn === row.billing_sn && was.reason === row.reason && was.candidates === candidates) continue;
            await tx.run(`INSERT INTO acsl_audit (key, customer_id, sn, status, billing_sn, candidates, reason, changed_at, checked_at) VALUES (?,?,?,?,?,?,?,?,?)
                ON CONFLICT(key) DO UPDATE SET sn=excluded.sn, status=excluded.status, billing_sn=excluded.billing_sn, candidates=excluded.candidates, reason=excluded.reason, changed_at=excluded.changed_at`,
            [key, row.customer_id, row.sn, row.status, row.billing_sn, candidates, row.reason, moved ? now : was.changed_at, now]);
            if (moved || key === touch) await history(was, row);
            if (moved) changed++;
        }
        for (const [key, was] of old) {
            if (next.has(key)) continue;
            await history(was, null);
            await tx.run('DELETE FROM acsl_audit WHERE key = ?', [key]);
            changed++;
        }
        await tx.run('UPDATE acsl_audit SET checked_at = ?', [now]);
    });
    return log(src.state, changed, src.message);
}

/** Satu audit pada satu waktu; permintaan berikutnya mengantre supaya tindakan admin tidak terlewat. */
function run({ source = 'audit', actor = null, touch = null } = {}) {
    const job = (running || Promise.resolve()).catch(() => {}).then(() => ensureSchema()).then(() => execute(source, actor, touch));
    running = job;
    return job;
}

async function connect(req, customerId, sn, { move = false, confirmMismatch = false } = {}) {
    await ensureSchema();
    const id = Number(customerId), serial = String(sn || '').trim();
    const c = await dbService.dbGet('SELECT id, onu_sn FROM customers WHERE id = ?', [id]);
    if (!c) throw fail('Pelanggan tidak ditemukan.', 404);
    const row = await dbService.dbGet('SELECT billing_sn FROM acsl_audit WHERE key = ?', ['c:' + id]);
    const mine = String((row && row.billing_sn) || c.onu_sn || '').split(',').map(norm).filter(Boolean);
    const gponSns = mine.filter((x) => !isEponMacFormat(x));
    if (gponSns.length && !gponSns.includes(norm(serial)) && !confirmMismatch) throw fail(`Serial number di Billing (${gponSns.join(', ')}) berbeda dengan ${serial}. Centang konfirmasi bila memang benar.`, 409);
    const result = await mapping.link(req, serial, id, { move: move === true });
    await run({ source: 'manual', actor: actorFromReq(req).name, touch: result.unchanged ? null : 'c:' + id });
    return result;
}

async function disconnect(req, customerId, sn) {
    await ensureSchema();
    const link = await dbService.dbGet('SELECT customer_id FROM acsl_link WHERE sn = ?', [String(sn || '')]);
    if (!link || link.customer_id !== Number(customerId)) throw fail('Perangkat itu tidak terhubung ke pelanggan ini.', 404);
    await mapping.unlink(req, String(sn));
    await run({ source: 'manual', actor: actorFromReq(req).name, touch: 'c:' + Number(customerId) });
}

const FROM = `FROM acsl_audit a
    LEFT JOIN customers c ON c.id = a.customer_id
    LEFT JOIN acsl_device d ON d.sn = a.sn
    LEFT JOIN odps o ON o.id = c.odp_id
    LEFT JOIN coverage_areas v ON v.id = c.coverage_area_id`;
const SELECT = `SELECT a.key, a.customer_id, c.name, c.pppoe_username, c.phone, c.status AS customer_status, a.billing_sn, a.sn,
    d.sn AS acs_sn, d.model, d.last_inform, a.status, a.reason, a.changed_at, a.checked_at, o.name AS odp, v.name AS area ${FROM}`;
const SORT = { customer: 'a.customer_id', name: 'c.name COLLATE NOCASE', pppoe: 'c.pppoe_username COLLATE NOCASE', sn: 'a.sn', model: 'd.model', status: 'a.status', inform: 'd.last_inform', changed: 'a.changed_at' };
const like = (q) => `%${String(q).slice(0, 80).replace(/[\\%_]/g, (m) => `\\${m}`)}%`;

function where({ q, status, area, odp } = {}) {
    const parts = [], args = [];
    if (q) {
        const id = String(q).trim().replace(/^#/, '');
        parts.push(`(c.name LIKE ? ESCAPE '\\' OR a.sn LIKE ? ESCAPE '\\' OR a.billing_sn LIKE ? ESCAPE '\\'${/^\d+$/.test(id) ? ' OR a.customer_id = ?' : ''})`);
        args.push(like(q), like(q), like(q));
        if (/^\d+$/.test(id)) args.push(Number(id));
    }
    if (STATUSES.includes(status)) { parts.push('a.status = ?'); args.push(status); }
    else if (status === 'NOT_CONNECTED') parts.push("a.status IN ('NOT_REGISTERED','UNKNOWN')");
    if (Number(area)) { parts.push('c.coverage_area_id = ?'); args.push(Number(area)); }
    if (Number(odp)) { parts.push('c.odp_id = ?'); args.push(Number(odp)); }
    return { sql: parts.length ? 'WHERE ' + parts.join(' AND ') : '', args };
}
const order = ({ sort, dir } = {}) => `ORDER BY ${SORT[sort] || 'c.name COLLATE NOCASE'} ${dir === 'desc' ? 'DESC' : 'ASC'}, a.key`;

async function list(query = {}) {
    await ensureSchema();
    const w = where(query);
    const total = (await dbService.dbGet(`SELECT COUNT(*) n ${FROM} ${w.sql}`, w.args)).n;
    const size = Math.min(Math.max(Number(query.size) || 25, 10), 100);
    const pages = Math.max(1, Math.ceil(total / size));
    const page = Math.min(Math.max(Number(query.page) || 1, 1), pages);
    const items = await dbService.dbAll(`${SELECT} ${w.sql} ${order(query)} LIMIT ? OFFSET ?`, [...w.args, size, (page - 1) * size]);
    return { items, total, page, pages, size };
}

async function exportRows(query = {}) {
    await ensureSchema();
    const w = where(query);
    return dbService.dbAll(`${SELECT} ${w.sql} ${order(query)}`, w.args);
}

async function summary() {
    await ensureSchema();
    const marks = ACTIVE.map(() => '?').join(',');
    const active = (await dbService.dbGet(`SELECT COUNT(*) n FROM customers WHERE LOWER(status) IN (${marks})`, ACTIVE)).n;
    const counts = Object.fromEntries(STATUSES.map((s) => [s, 0]));
    for (const r of await dbService.dbAll('SELECT status, COUNT(*) n FROM acsl_audit GROUP BY status')) counts[r.status] = r.n;
    const audited = (await dbService.dbGet(`SELECT COUNT(*) n FROM acsl_audit a JOIN customers c ON c.id = a.customer_id WHERE LOWER(c.status) IN (${marks})`, ACTIVE)).n;
    const last = await dbService.dbGet('SELECT at, state, message FROM acsl_audit_run ORDER BY id DESC LIMIT 1');
    const ok = await dbService.dbGet("SELECT at FROM acsl_audit_run WHERE state = 'ok' ORDER BY id DESC LIMIT 1");
    const source = await sourceState();
    return {
        active, connected: counts.CONNECTED, notConnected: counts.NOT_REGISTERED + counts.UNKNOWN, mismatch: counts.SERIAL_MISMATCH,
        unmatchedDevices: counts.DEVICE_UNMATCHED, duplicate: counts.DUPLICATE_DEVICE, inactive: counts.INACTIVE_CUSTOMER, pending: Math.max(0, active - audited),
        coverage: active ? Math.round((counts.CONNECTED / active) * 1000) / 10 : 0,
        state: source.state, message: source.message, lastRun: last ? last.at : null, lastOk: ok ? ok.at : null,
        areas: await dbService.dbAll('SELECT id, name FROM coverage_areas ORDER BY name'),
        odps: await dbService.dbAll('SELECT id, name FROM odps WHERE id IN (SELECT DISTINCT odp_id FROM customers WHERE odp_id IS NOT NULL) ORDER BY name')
    };
}

/** Rincian satu baris: pelanggan, perangkat dari cache (tanpa password), kandidat, dan riwayat. */
async function detail(key) {
    await ensureSchema();
    const row = await dbService.dbGet(`${SELECT} WHERE a.key = ?`, [String(key)]);
    if (!row) throw fail('Data audit tidak ditemukan. Jalankan audit ulang.', 404);
    const stored = await dbService.dbGet('SELECT candidates FROM acsl_audit WHERE key = ?', [String(key)]);
    let serials = [];
    try { serials = JSON.parse(stored.candidates || '[]'); } catch (_) { /* rusak: abaikan */ }
    if (row.customer_id) {
        const linked = await dbService.dbAll('SELECT sn FROM acsl_link WHERE customer_id = ?', [row.customer_id]);
        serials = [...new Set([...linked.map((l) => l.sn), ...serials])];
    }
    const devices = [];
    for (const sn of serials.slice(0, 10)) {
        const d = await dbService.dbGet(`SELECT d.sn, d.model, d.vendor, d.software, d.online, d.last_inform, d.pppoe, d.ssid, d.rx, d.wan_ip, d.missing, d.synced_at, n.mac,
            l.customer_id AS owner_id, c.name AS owner_name FROM acsl_device d LEFT JOIN acsl_net n ON n.sn = d.sn LEFT JOIN acsl_link l ON l.sn = d.sn
            LEFT JOIN customers c ON c.id = l.customer_id WHERE d.sn = ? COLLATE NOCASE`, [sn]);
        if (d) devices.push(d);
    }
    const history = await dbService.dbAll(`SELECT sn_before, sn_after, status_before, status_after, source, actor, created_at FROM acsl_audit_history
        WHERE ${row.customer_id ? 'customer_id = ?' : 'customer_id IS NULL AND ? IN (sn_before, sn_after)'} ORDER BY id DESC LIMIT 50`, [row.customer_id || row.sn]);
    return { row, devices, history };
}

module.exports = { run, connect, disconnect, list, exportRows, summary, detail, sourceState, STATUSES };
