/**
 * Rekap downtime PPPoE per pelanggan, tersimpan di database (tabel downtime_logs) dan tahan MikroTik restart.
 *
 * Tanpa webhook dan tanpa mengubah script on-up/on-down di profil PPPoE: server billing membaca MikroTik secara
 * berkala (hanya print: /ppp/active, /ppp/secret, /system/resource) lalu merekonsiliasi dengan log:
 *   - pelanggan aktif + ada baris terbuka  -> baris ditutup; waktu tersambung = awal sesi (sekarang - uptime), bukan waktu poll
 *   - pelanggan tidak aktif + belum ada baris -> baris dibuka; waktu putus = last-logged-out dari router bila masuk akal
 *   - putus singkat di antara dua poll / router restart -> dicatat sebagai baris tertutup
 *   - router tidak terjangkau -> dilewati, tidak ada pelanggan yang salah ditandai putus
 * Semua waktu disimpan sebagai jam dinding WIB ('YYYY-MM-DD HH:MM:SS') seperti tabel yang sudah ada.
 * Baris lama (webhook, kolom source NULL) tidak diubah; hanya baris source='poll' yang dikelola di sini.
 */
const logger = require('../config/logger');

const deps = { db: null, now: () => Date.now(), readRouters: null, getSetting: null };
const WIB_MS = 7 * 3600 * 1000;
const MIN_FLAP_SEC = 20;
const MONTHS = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };

const db = () => deps.db || require('./dbService');
const setting = (key, def) => {
    try { return (deps.getSetting || require('../config/settingsManager').getSetting)(key, def); } catch (_) { return def; }
};

const wib = (ms) => new Date(ms + WIB_MS).toISOString().slice(0, 19).replace('T', ' ');
const fromWib = (s) => { const t = Date.parse(String(s || '').replace(' ', 'T') + 'Z'); return Number.isFinite(t) ? t - WIB_MS : null; };
const key = (u) => String(u || '').trim().toLowerCase();

/** "1w2d3h4m5s" atau "02:03:04" (RouterOS) -> detik. */
function parseUptime(value) {
    const s = String(value || '').trim();
    if (!s) return null;
    const hms = s.match(/^(?:(\d+)d)?\s*(\d{1,2}):(\d{2}):(\d{2})$/);
    if (hms) return (+(hms[1] || 0)) * 86400 + (+hms[2]) * 3600 + (+hms[3]) * 60 + (+hms[4]);
    let total = 0, matched = false;
    const re = /(\d+)(w|d|h|m|s)/g; let m;
    while ((m = re.exec(s))) { matched = true; total += +m[1] * { w: 604800, d: 86400, h: 3600, m: 60, s: 1 }[m[2]]; }
    return matched ? total : null;
}

/** "dec/12/2026 19:30:00" (jam router, zona = offset router) -> epoch ms; null bila tidak terbaca. */
function parseRouterTime(value, offsetHours = 7) {
    const m = String(value || '').match(/^([a-z]{3})\/(\d{1,2})\/(\d{4})\s+(\d{1,2}):(\d{2}):(\d{2})$/i);
    if (!m || !(m[1].toLowerCase() in MONTHS)) return null;
    return Date.UTC(+m[3], MONTHS[m[1].toLowerCase()], +m[2], +m[4], +m[5], +m[6]) - offsetHours * 3600 * 1000;
}

/* ------------------------------ skema ------------------------------ */
let ready = null;
function ensureSchema() {
    if (!ready) {
        ready = (async () => {
            const d = db();
            const cols = (await d.dbAll('PRAGMA table_info(downtime_logs)')).map((c) => c.name);
            if (!cols.length) throw new Error('tabel downtime_logs belum ada');
            for (const [name, type] of [['reason', 'TEXT'], ['source', 'TEXT'], ['duration_seconds', 'INTEGER'], ['router_reason', 'TEXT']]) {
                if (!cols.includes(name)) await d.dbRun(`ALTER TABLE downtime_logs ADD COLUMN ${name} ${type}`);
            }
            await d.dbRun('CREATE INDEX IF NOT EXISTS idx_downtime_user_time ON downtime_logs(username, disconnect_time)');
            await d.dbRun('CREATE TABLE IF NOT EXISTS pppoe_downtime_state (username TEXT PRIMARY KEY, online INTEGER NOT NULL, seen_at TEXT NOT NULL, router TEXT)');
            await d.dbRun('CREATE TABLE IF NOT EXISTS pppoe_downtime_meta (key TEXT PRIMARY KEY, value TEXT)');
            await d.dbRun(`CREATE TABLE IF NOT EXISTS pppoe_downtime_monthly (
                period TEXT NOT NULL, username TEXT NOT NULL, customer_id INTEGER, name TEXT, phone TEXT,
                outages INTEGER, down_seconds INTEGER, longest_seconds INTEGER, isolir_seconds INTEGER, uptime_pct REAL, created_at TEXT,
                PRIMARY KEY (period, username))`);
        })().catch((e) => { ready = null; throw e; });
    }
    return ready;
}

async function meta(k) { const r = await db().dbGet('SELECT value FROM pppoe_downtime_meta WHERE key = ?', [k]); return r ? r.value : null; }
async function setMeta(k, v) { await db().dbRun('INSERT INTO pppoe_downtime_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', [k, String(v)]); }

/* ---------------------------- pembacaan router ---------------------------- */
const withTimeout = (p, ms) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), ms))]);

/** Baca semua router aktif. Hasil per router: { router, ok, active: Map, secrets: Map, uptimeSec } */
async function readFromRouters() {
    const { dbAll } = db();
    const getConn = require('../config/mikrotik').getMikrotikConnection;
    const routers = await dbAll('SELECT id, name FROM routers WHERE is_active = 1 ORDER BY id').catch(() => []);
    const targets = routers.length ? routers : [null];
    const out = [];
    for (const router of targets) {
        const label = router ? router.name : 'MikroTik';
        try {
            const conn = await withTimeout(getConn(router), 15000);
            if (!conn) throw new Error('tidak terhubung');
            const [activeRows, secretRows, res] = [
                await withTimeout(conn.write('/ppp/active/print', ['=.proplist=name,uptime']), 20000),
                await withTimeout(conn.write('/ppp/secret/print', ['=.proplist=name,disabled,last-logged-out,last-disconnect-reason']), 20000),
                await withTimeout(conn.write('/system/resource/print', ['=.proplist=uptime']), 10000).catch(() => [])
            ];
            out.push({
                router: label, ok: true,
                active: new Map(activeRows.map((r) => [key(r.name), { uptimeSec: parseUptime(r.uptime) }])),
                secrets: new Map(secretRows.map((r) => [key(r.name), { name: r.name, disabled: r.disabled === 'true', lastLogout: r['last-logged-out'] || '', reason: r['last-disconnect-reason'] || '' }])),
                uptimeSec: parseUptime(res[0] && res[0].uptime)
            });
        } catch (error) {
            logger.warn(`[PPPOE-DOWNTIME] router ${label}: ${error.message}`);
            out.push({ router: label, ok: false });
        }
    }
    return out;
}

/* ------------------------------ rekonsiliasi ------------------------------ */
const ISOLIR = new Set(['suspended', 'isolir', 'nonaktif', 'inactive']);

async function insertRow(d, { username, customerId, disconnectMs, reconnectMs, reason, routerReason }) {
    const closed = reconnectMs != null;
    const sec = closed ? Math.max(0, Math.round((reconnectMs - disconnectMs) / 1000)) : null;
    await d.dbRun(
        `INSERT INTO downtime_logs (customer_id, username, disconnect_time, reconnect_time, duration_minutes, duration_seconds, reason, source, router_reason)
         VALUES (?,?,?,?,?,?,?,?,?)`,
        [customerId || null, username, wib(disconnectMs), closed ? wib(reconnectMs) : null, closed ? Math.floor(sec / 60) : null, sec, reason, 'poll', routerReason || null]);
}

/**
 * Satu putaran rekonsiliasi dari hasil baca router. Murni terhadap `snapshots`, hanya menulis ke DB.
 * Mengembalikan ringkasan { opened, closed, missed, skippedRouters }.
 */
async function reconcile(snapshots, now = deps.now()) {
    await ensureSchema();
    const d = db();
    const offsetHours = Number(setting('pppoe_downtime_router_utc_offset', 7)) || 7;
    if (!(await meta('started_at'))) await setMeta('started_at', wib(now));

    const customers = new Map((await d.dbAll(`SELECT id, name, status, pppoe_username FROM customers WHERE pppoe_username IS NOT NULL AND TRIM(pppoe_username) <> ''`))
        .map((c) => [key(c.pppoe_username), c]));
    const openRows = new Map();
    for (const r of await d.dbAll(`SELECT id, username, disconnect_time FROM downtime_logs WHERE source = 'poll' AND reconnect_time IS NULL ORDER BY id`)) openRows.set(key(r.username), r);
    const state = new Map((await d.dbAll('SELECT username, online, seen_at FROM pppoe_downtime_state')).map((s) => [s.username, s]));

    const sum = { opened: 0, closed: 0, missed: 0, skippedRouters: 0 };
    const newlyDisconnected = [];
    for (const snap of snapshots) {
        if (!snap || !snap.ok) { sum.skippedRouters += 1; continue; }
        const lastPollMs = Number(await meta(`last_poll_${snap.router}`)) || null;
        const restarted = Boolean(snap.uptimeSec != null && lastPollMs && snap.uptimeSec * 1000 < now - lastPollMs - 5000);

        for (const [k, secret] of snap.secrets) {
            const cust = customers.get(k);
            if (!cust) continue;
            const st = state.get(k);
            const seenMs = st ? fromWib(st.seen_at) : null;
            const open = openRows.get(k);
            const lastLogout = parseRouterTime(secret.lastLogout, offsetHours);
            const isolir = secret.disabled || ISOLIR.has(String(cust.status || '').toLowerCase());
            const reason = isolir ? 'isolir' : 'gangguan';
            const act = snap.active.get(k);

            if (act) {
                const sessionStart = act.uptimeSec != null ? now - act.uptimeSec * 1000 : now;
                if (open) {
                    const disc = fromWib(open.disconnect_time);
                    const reconnect = Math.max(disc, Math.min(now, sessionStart));
                    const sec = Math.round((reconnect - disc) / 1000);
                    await d.dbRun('UPDATE downtime_logs SET reconnect_time = ?, duration_minutes = ?, duration_seconds = ? WHERE id = ?', [wib(reconnect), Math.floor(sec / 60), sec, open.id]);
                    openRows.delete(k); sum.closed += 1;
                } else if (st && st.online === 1 && seenMs != null && sessionStart > seenMs + 5000) {
                    // sempat putus dan tersambung lagi di antara dua poll, atau router restart
                    let disc = null, why = reason, rr = secret.reason;
                    if (lastLogout != null && lastLogout >= seenMs - 5000 && sessionStart - lastLogout >= MIN_FLAP_SEC * 1000) disc = lastLogout;
                    else if (restarted) { disc = seenMs; why = 'router_restart'; rr = 'router restart'; }
                    if (disc != null) {
                        const dup = await d.dbGet('SELECT id FROM downtime_logs WHERE source = ? AND username = ? AND disconnect_time = ?', ['poll', secret.name, wib(disc)]);
                        if (!dup) { await insertRow(d, { username: secret.name, customerId: cust.id, disconnectMs: disc, reconnectMs: sessionStart, reason: why, routerReason: rr }); sum.missed += 1; }
                    }
                }
                await d.dbRun('INSERT INTO pppoe_downtime_state (username, online, seen_at, router) VALUES (?,?,?,?) ON CONFLICT(username) DO UPDATE SET online = 1, seen_at = excluded.seen_at, router = excluded.router', [k, 1, wib(now), snap.router]);
                state.set(k, { username: k, online: 1, seen_at: wib(now) });
            } else {
                if (!open) {
                    const wasOnline = Boolean(st && st.online === 1 && seenMs != null);
                    const floor = wasOnline ? seenMs - 5000 : now - 24 * 3600 * 1000;
                    let disc = now, why = reason;
                    if (lastLogout != null && lastLogout <= now && lastLogout >= floor) disc = lastLogout;
                    else if (wasOnline) { disc = seenMs; if (restarted && !isolir) why = 'router_restart'; } // terakhir terlihat online; router/server sempat tak terbaca
                    await insertRow(d, { username: secret.name, customerId: cust.id, disconnectMs: disc, reconnectMs: null, reason: why, routerReason: secret.reason });
                    const fresh = await d.dbGet(`SELECT id, username, disconnect_time FROM downtime_logs WHERE source = 'poll' AND reconnect_time IS NULL AND username = ? ORDER BY id DESC LIMIT 1`, [secret.name]);
                    if (fresh) openRows.set(k, fresh);
                    if (wasOnline && !isolir) newlyDisconnected.push(secret.name);
                    sum.opened += 1;
                }
                await d.dbRun('INSERT INTO pppoe_downtime_state (username, online, seen_at, router) VALUES (?,?,?,?) ON CONFLICT(username) DO UPDATE SET online = 0, router = excluded.router', [k, 0, wib(now), snap.router]);
                state.set(k, { username: k, online: 0, seen_at: st ? st.seen_at : wib(now) });
            }
        }
        await setMeta(`last_poll_${snap.router}`, now);
    }
    if (newlyDisconnected.length > 0) {
        const notifier = deps.notifyDisconnect
            || (!deps.db && !require('./pppoeAlertService').isEnabled() ? require('./pppoeDisconnectPushService').notifyAssignedTechniciansOnDisconnect : null); // peringatan baru (masa tunggu, gabungan) menggantikan push per-logout
        if (typeof notifier === 'function') {
            Promise.resolve(notifier(newlyDisconnected)).catch((e) => {
                logger.warn(`[PPPOE-DOWNTIME] Gagal kirim push disconnect teknisi: ${e.message}`);
            });
        }
    }
    return sum;
}

/* --------------------------------- rekap --------------------------------- */
const periodRange = (period) => {
    const m = String(period || '').match(/^(\d{4})-(\d{2})$/);
    if (!m || +m[2] < 1 || +m[2] > 12) return null;
    const start = Date.UTC(+m[1], +m[2] - 1, 1) - WIB_MS; // awal bulan WIB
    const end = Date.UTC(+m[1], +m[2], 1) - WIB_MS;
    return { start, end };
};
const currentPeriod = (now = deps.now()) => wib(now).slice(0, 7);

/** Potongan tiap baris terhadap bulan: gangguan dan isolir dipisah. Baris webhook lama hanya dipakai sebelum pemantauan dimulai. */
async function monthlyRows(period, now = deps.now()) {
    await ensureSchema();
    const range = periodRange(period);
    if (!range) throw new Error('periode tidak valid (YYYY-MM)');
    const d = db();
    const startedAt = fromWib(await meta('started_at'));
    const rows = await d.dbAll(
        `SELECT id, username, customer_id, disconnect_time, reconnect_time, COALESCE(reason, 'gangguan') AS reason, source
         FROM downtime_logs WHERE disconnect_time < ? AND (reconnect_time IS NULL OR reconnect_time > ?)`,
        [wib(range.end), wib(range.start)]);
    const limit = Math.min(now, range.end);
    const out = [];
    for (const r of rows) {
        const disc = fromWib(r.disconnect_time);
        let rec = r.reconnect_time ? fromWib(r.reconnect_time) : null;
        if (disc == null) continue;
        if (r.source !== 'poll') {
            if (rec == null) continue; // baris lama menggantung: tidak bisa dipercaya
            if (startedAt != null && disc >= startedAt) continue; // sesudah pemantauan dimulai, sumbernya poll
        } else if (rec == null) rec = now;
        const s = Math.max(disc, range.start), e = Math.min(rec, limit);
        out.push({ ...r, legacy: r.source !== 'poll', startMs: disc, endMs: rec, seconds: Math.max(0, Math.round((e - s) / 1000)), inMonthStart: disc >= range.start });
    }
    return { range, limit, rows: out };
}

async function monthly(period, now = deps.now()) {
    const { range, limit, rows } = await monthlyRows(period, now);
    const monthSecs = Math.max(1, Math.round((limit - range.start) / 1000));
    const byUser = new Map();
    for (const r of rows) {
        const k = key(r.username);
        const o = byUser.get(k) || { username: r.username, outages: 0, down_seconds: 0, longest_seconds: 0, isolir_seconds: 0, legacy: false, ongoing: false };
        if (r.reason === 'isolir') o.isolir_seconds += r.seconds;
        else {
            if (r.inMonthStart) o.outages += 1;
            o.down_seconds += r.seconds;
            o.longest_seconds = Math.max(o.longest_seconds, r.seconds);
        }
        if (r.legacy) o.legacy = true;
        if (!r.endMs || (r.source === 'poll' && !r.reconnect_time)) o.ongoing = true;
        byUser.set(k, o);
    }
    const custs = new Map((await db().dbAll(`SELECT id, name, phone, status, pppoe_username FROM customers WHERE pppoe_username IS NOT NULL`)).map((c) => [key(c.pppoe_username), c]));
    const list = [...byUser.entries()].map(([k, o]) => {
        const c = custs.get(k);
        return { ...o, customer_id: c ? c.id : null, name: c ? c.name : '', phone: c ? c.phone : '', status: c ? c.status : '',
            uptime_pct: Math.max(0, Math.round((100 - (o.down_seconds / monthSecs) * 100) * 100) / 100) };
    }).filter((o) => o.down_seconds > 0 || o.outages > 0 || o.isolir_seconds > 0)
      .sort((a, b) => b.down_seconds - a.down_seconds || b.outages - a.outages);
    return { period, live: true, month_seconds: monthSecs, rows: list };
}

async function snapshotFor(period) {
    await ensureSchema();
    const rows = await db().dbAll('SELECT * FROM pppoe_downtime_monthly WHERE period = ? ORDER BY down_seconds DESC, outages DESC', [period]);
    return rows.length ? rows : null;
}

/** Bekukan rekap bulan lalu sekali, setelah pergantian bulan, hanya bila pemantauan sudah berjalan sepanjang bulan itu. */
async function ensureSnapshot(now = deps.now()) {
    await ensureSchema();
    const cur = currentPeriod(now);
    const [y, m] = cur.split('-').map(Number);
    const prev = m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, '0')}`;
    if (await snapshotFor(prev)) return null;
    const startedAt = fromWib(await meta('started_at'));
    const range = periodRange(prev);
    if (startedAt == null || startedAt > range.start + 3600 * 1000) return null; // data bulan itu tidak lengkap
    const data = await monthly(prev, now);
    for (const r of data.rows) {
        await db().dbRun(`INSERT OR REPLACE INTO pppoe_downtime_monthly (period, username, customer_id, name, phone, outages, down_seconds, longest_seconds, isolir_seconds, uptime_pct, created_at)
            VALUES (?,?,?,?,?,?,?,?,?,?,?)`, [prev, r.username, r.customer_id, r.name, r.phone, r.outages, r.down_seconds, r.longest_seconds, r.isolir_seconds, r.uptime_pct, wib(now)]);
    }
    await setMeta(`snapshot_${prev}`, wib(now));
    return { period: prev, rows: data.rows.length };
}

/** Rekap untuk tampilan: bulan lalu memakai snapshot beku bila ada, selain itu dihitung langsung. */
async function report(period, now = deps.now()) {
    if (period < currentPeriod(now)) {
        const snap = await snapshotFor(period);
        if (snap) return { period, live: false, frozen_at: await meta(`snapshot_${period}`), rows: snap.map((r) => ({ ...r, legacy: false, ongoing: false })) };
    }
    return monthly(period, now);
}

/** Rincian putus satu pelanggan pada satu bulan. */
async function detail(username, period, now = deps.now()) {
    const { rows } = await monthlyRows(period, now);
    return rows.filter((r) => key(r.username) === key(username)).sort((a, b) => b.startMs - a.startMs)
        .map((r) => ({ disconnect_time: r.disconnect_time, reconnect_time: r.reconnect_time, seconds: r.seconds, reason: r.reason, legacy: r.legacy, ongoing: !r.reconnect_time }));
}

/* -------------------------------- penjadwal -------------------------------- */
let timer = null; let busy = false;
const runtime = { lastRunAt: null, lastResult: null, lastError: null };

async function tick() {
    if (busy) return null;
    if (setting('pppoe_downtime_enabled', true) === false || String(setting('pppoe_downtime_enabled', true)).toLowerCase() === 'false') return null;
    busy = true;
    try {
        const snaps = await (deps.readRouters || readFromRouters)();
        const result = await reconcile(snaps);
        await ensureSnapshot().catch((e) => logger.warn(`[PPPOE-DOWNTIME] snapshot: ${e.message}`));
        runtime.lastRunAt = new Date().toISOString(); runtime.lastResult = result; runtime.lastError = null;
        return result;
    } catch (error) {
        runtime.lastError = error.message;
        logger.warn(`[PPPOE-DOWNTIME] ${error.message}`);
        return null;
    } finally { busy = false; }
}

function start() {
    if (timer) return;
    const sec = Math.max(60, Math.min(600, Number(setting('pppoe_downtime_interval_sec', 120)) || 120));
    setTimeout(() => tick().catch(() => {}), 30 * 1000).unref();
    timer = setInterval(() => tick().catch(() => {}), sec * 1000);
    timer.unref();
}
function stop() { if (timer) { clearInterval(timer); timer = null; } }

module.exports = { deps, parseUptime, parseRouterTime, wib, fromWib, ensureSchema, reconcile, monthly, report, detail, ensureSnapshot, snapshotFor, currentPeriod, periodRange, tick, start, stop, runtime, readFromRouters };
