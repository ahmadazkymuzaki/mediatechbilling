/**
 * Peringatan PPPoE untuk teknisi (push Firebase + notifikasi aplikasi) yang tidak membanjiri HP.
 *
 * Menggantikan "satu putus, satu push". Sumber kebenaran adalah rekap downtime (downtime_logs, diisi
 * services/pppoeDowntime.js), jadi isolir, nonaktif, dan router restart tidak pernah ikut.
 *   1. Masa tunggu: pelanggan baru dilaporkan bila masih offline setelah N menit (restart modem dan flapping hilang).
 *   2. Gangguan massal: bila >= M pelanggan satu area offline, kirim SATU peringatan, tahan push individu area itu,
 *      perbarui hanya bila jumlahnya naik jauh (dan sudah lewat jeda), lalu kirim satu kabar "pulih".
 *   3. Putus tunggal digabung per teknisi dalam satu push per jendela batch.
 *   4. Jam tenang (WIB): hanya gangguan massal yang berbunyi; sisanya menunggu dan dikirim sebagai rekap.
 * Hanya membaca database dan mengirim notifikasi; tidak menyentuh MikroTik.
 */
const logger = require('../config/logger');

const WIB_MS = 7 * 3600 * 1000;
const DEFAULTS = { enabled: true, grace_minutes: 10, mass_threshold: 5, update_minutes: 30, batch_minutes: 15, quiet_enabled: true, quiet_start: 22, quiet_end: 6 };
const BOUNDS = { grace_minutes: [1, 120], mass_threshold: [2, 200], update_minutes: [5, 720], batch_minutes: [1, 240], quiet_start: [0, 23], quiet_end: [0, 23] };
const BAD_STATUS = "('inactive','deleted','rejected','suspended','isolir','nonaktif')";

const deps = { db: null, now: () => Date.now(), getSetting: null, deliver: null };
const db = () => deps.db || require('./dbService');
const setting = (k, d) => (deps.getSetting ? deps.getSetting(k, d) : require('../config/settingsManager').getSetting(k, d));
const fromWib = (s) => { const t = Date.parse(String(s || '').replace(' ', 'T') + 'Z'); return Number.isFinite(t) ? t - WIB_MS : null; };
const iso = (ms) => new Date(ms).toISOString();

let ready = null, lastBatchAt = 0, timer = null, startTimer = null, busy = false;

function config() {
    const out = {};
    for (const [k, def] of Object.entries(DEFAULTS)) {
        const raw = setting(`pppoe_alert.${k}`, undefined);
        if (typeof def === 'boolean') {
            const s = String(raw === undefined || raw === null || raw === '' ? def : raw).trim().toLowerCase();
            out[k] = !['false', '0', 'off', 'no', 'tidak'].includes(s);
        } else {
            const n = Number(raw);
            const [lo, hi] = BOUNDS[k];
            out[k] = raw !== undefined && raw !== null && raw !== '' && Number.isFinite(n) && n >= lo && n <= hi ? Math.round(n) : def;
        }
    }
    return out;
}
const isEnabled = () => { try { return config().enabled; } catch (_) { return false; } };

/** Simpan sebagian pengaturan dengan validasi rentang; menolak kunci asing dan tipe salah. */
function save(patch, set = (k, v) => require('../config/settingsManager').setSetting(k, v)) {
    const errors = [], clean = {};
    for (const [k, v] of Object.entries(patch || {})) {
        if (!(k in DEFAULTS)) { errors.push(`${k}: pengaturan tidak dikenal`); continue; }
        if (typeof DEFAULTS[k] === 'boolean') { if (typeof v !== 'boolean') errors.push(`${k}: harus true/false`); else clean[k] = v; continue; }
        const n = Number(v), [lo, hi] = BOUNDS[k];
        if (v === '' || v === null || typeof v === 'boolean' || !Number.isInteger(n) || n < lo || n > hi) errors.push(`${k}: harus bilangan bulat ${lo}-${hi}`); else clean[k] = n;
    }
    if (errors.length) return { ok: false, errors };
    for (const [k, v] of Object.entries(clean)) set(`pppoe_alert.${k}`, v);
    return { ok: true, config: config() };
}

function isQuiet(now, cfg) {
    if (!cfg.quiet_enabled || cfg.quiet_start === cfg.quiet_end) return false;
    const h = new Date(now + WIB_MS).getUTCHours();
    return cfg.quiet_start > cfg.quiet_end ? (h >= cfg.quiet_start || h < cfg.quiet_end) : (h >= cfg.quiet_start && h < cfg.quiet_end);
}

function ensureTables() {
    if (!ready) {
        ready = (async () => {
            const d = db();
            await d.dbRun('CREATE TABLE IF NOT EXISTS pppoe_alert_sent (downtime_id INTEGER PRIMARY KEY, kind TEXT NOT NULL, sent_at TEXT NOT NULL)');
            await d.dbRun(`CREATE TABLE IF NOT EXISTS pppoe_alert_incidents (
                id INTEGER PRIMARY KEY AUTOINCREMENT, area_id INTEGER NOT NULL, area_name TEXT, opened_at TEXT NOT NULL,
                last_notified_at TEXT NOT NULL, last_count INTEGER NOT NULL, peak INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'open', recovered_at TEXT)`);
            await d.dbRun('CREATE INDEX IF NOT EXISTS idx_pppoe_alert_inc_area ON pppoe_alert_incidents(area_id, status)');
        })().catch((e) => { ready = null; throw e; });
    }
    return ready;
}

async function techniciansOf(areaIds) {
    if (!areaIds.length) return new Map();
    const rows = await db().dbAll(
        `SELECT DISTINCT tca.technician_id, tca.coverage_area_id FROM technician_coverage_areas tca
         INNER JOIN technicians t ON t.id = tca.technician_id
         WHERE COALESCE(t.is_active, 1) = 1 AND tca.coverage_area_id IN (${areaIds.map(() => '?').join(',')})`, areaIds);
    const map = new Map();
    for (const r of rows) { const a = Number(r.coverage_area_id); if (!map.has(a)) map.set(a, new Set()); map.get(a).add(Number(r.technician_id)); }
    return map;
}

async function deliver(technicianId, title, body, data) {
    if (deps.deliver) return deps.deliver(technicianId, title, body, data);
    return require('./userNotificationService').addNotification(technicianId, 'Teknisi', title, body, false, {
        notificationType: 'pppoe_disconnect', url: '/technician/monitoring', triggeredBy: 'pppoe_alert', data
    });
}

const nameOf = (r) => String(r.name || r.username || 'Pelanggan').toUpperCase();
const preview = (rows, n = 3) => `${rows.slice(0, n).map(nameOf).join(', ')}${rows.length > n ? ` dan ${rows.length - n} lainnya` : ''}`;
const minutesSince = (ms, now) => Math.max(0, Math.round((now - ms) / 60000));

async function openRows(now, cfg) {
    const rows = await db().dbAll(
        `SELECT d.id, d.username, d.disconnect_time, c.name, c.coverage_area_id AS area_id, ca.name AS area_name
         FROM downtime_logs d
         INNER JOIN customers c ON c.id = d.customer_id
         LEFT JOIN coverage_areas ca ON ca.id = c.coverage_area_id
         WHERE d.source = 'poll' AND d.reconnect_time IS NULL AND d.reason = 'gangguan'
           AND c.coverage_area_id IS NOT NULL AND COALESCE(LOWER(c.status), 'active') NOT IN ${BAD_STATUS}`);
    const sent = new Set((await db().dbAll('SELECT downtime_id FROM pppoe_alert_sent')).map((r) => r.downtime_id));
    return rows.map((r) => ({ ...r, since: fromWib(r.disconnect_time), sent: sent.has(r.id) }))
        .filter((r) => r.since != null && now - r.since >= cfg.grace_minutes * 60000);
}

async function mark(rows, kind, now) {
    for (const r of rows) await db().dbRun('INSERT OR REPLACE INTO pppoe_alert_sent (downtime_id, kind, sent_at) VALUES (?,?,?)', [r.id, kind, iso(now)]);
}

/** Satu putaran. Mengembalikan ringkasan agar mudah diuji. */
async function tick(now = deps.now()) {
    const out = { massal: 0, pembaruan: 0, pulih: 0, individu: 0, ditahan_jam_tenang: 0, dilewati: null };
    const cfg = config();
    if (!cfg.enabled) { out.dilewati = 'fitur dimatikan'; return out; }
    await ensureTables();
    const d = db();
    const rows = await openRows(now, cfg);
    const byArea = new Map();
    for (const r of rows) { const a = Number(r.area_id); if (!byArea.has(a)) byArea.set(a, []); byArea.get(a).push(r); }
    const incidents = await d.dbAll(`SELECT * FROM pppoe_alert_incidents WHERE status = 'open'`);
    const incByArea = new Map(incidents.map((i) => [Number(i.area_id), i]));
    const techs = await techniciansOf([...new Set([...byArea.keys(), ...incByArea.keys()])]);
    const send = async (areaId, title, body, data) => { for (const t of techs.get(areaId) || []) { try { await deliver(t, title, body, data); } catch (e) { logger.warn(`[PPPoE-ALERT] gagal kirim ke teknisi #${t}: ${e.message}`); } } };

    for (const [areaId, list] of byArea) {
        const inc = incByArea.get(areaId);
        const areaName = list[0].area_name || `Area ${areaId}`;
        if (list.length >= cfg.mass_threshold) {
            if (!inc) {
                await d.dbRun('INSERT INTO pppoe_alert_incidents (area_id, area_name, opened_at, last_notified_at, last_count, peak) VALUES (?,?,?,?,?,?)', [areaId, areaName, iso(now), iso(now), list.length, list.length]);
                await send(areaId, `Gangguan massal — ${areaName}`, `${list.length} pelanggan offline lebih dari ${cfg.grace_minutes} menit (${preview(list)}). Kemungkinan gangguan jaringan di area ini.`, { event: 'pppoe_mass', area: areaName, count: String(list.length) });
                out.massal++;
            } else {
                const grew = list.length >= inc.last_count + Math.max(5, Math.ceil(inc.last_count * 0.5));
                if (grew && now - Date.parse(inc.last_notified_at) >= cfg.update_minutes * 60000) {
                    await send(areaId, `Update gangguan — ${areaName}`, `Kini ${list.length} pelanggan offline (sebelumnya ${inc.last_count}).`, { event: 'pppoe_mass_update', area: areaName, count: String(list.length) });
                    await d.dbRun('UPDATE pppoe_alert_incidents SET last_notified_at = ?, last_count = ?, peak = MAX(peak, ?) WHERE id = ?', [iso(now), list.length, list.length, inc.id]);
                    out.pembaruan++;
                } else {
                    await d.dbRun('UPDATE pppoe_alert_incidents SET peak = MAX(peak, ?) WHERE id = ?', [list.length, inc.id]);
                }
            }
            await mark(list.filter((r) => !r.sent), 'mass', now);
        } else if (inc) {
            await mark(list.filter((r) => !r.sent), 'mass', now); // bagian dari gangguan yang sedang berjalan
        }
    }

    // pulih: kasus terbuka yang tidak punya pelanggan offline lagi
    for (const inc of incidents) {
        if (byArea.has(Number(inc.area_id))) continue;
        await send(Number(inc.area_id), `Pulih — ${inc.area_name}`, `Semua pelanggan yang tadi offline di area ini sudah online kembali (puncak ${inc.peak} pelanggan).`, { event: 'pppoe_mass_recovered', area: inc.area_name || '', peak: String(inc.peak) });
        await d.dbRun(`UPDATE pppoe_alert_incidents SET status = 'recovered', recovered_at = ? WHERE id = ?`, [iso(now), inc.id]);
        out.pulih++;
    }

    // putus tunggal: gabung per teknisi, satu push per jendela batch, ditahan saat jam tenang
    const pending = rows.filter((r) => !r.sent && !incByArea.has(Number(r.area_id)) && (byArea.get(Number(r.area_id)) || []).length < cfg.mass_threshold);
    if (pending.length) {
        if (isQuiet(now, cfg)) out.ditahan_jam_tenang = pending.length;
        else if (now - lastBatchAt >= cfg.batch_minutes * 60000) {
            const perTech = new Map();
            for (const r of pending) for (const t of techs.get(Number(r.area_id)) || []) { if (!perTech.has(t)) perTech.set(t, []); perTech.get(t).push(r); }
            for (const [t, list] of perTech) {
                const oldest = Math.min(...list.map((r) => r.since));
                const long = now - oldest >= 3 * 3600000;
                const title = list.length === 1 ? `PPPoE offline — ${list[0].area_name || 'wilayah Anda'}` : `${list.length} pelanggan offline`;
                const body = list.length === 1
                    ? `${nameOf(list[0])} offline sejak ${minutesSince(list[0].since, now)} menit lalu.`
                    : `${preview(list)} ${long ? 'masih offline' : 'offline'} (terlama ${minutesSince(oldest, now)} menit).`;
                try { await deliver(t, title, body, { event: 'pppoe_disconnect_batch', count: String(list.length) }); } catch (e) { logger.warn(`[PPPoE-ALERT] gagal kirim ke teknisi #${t}: ${e.message}`); }
            }
            await mark(pending, 'single', now);
            lastBatchAt = now;
            out.individu = pending.length;
        }
    }

    await d.dbRun(`DELETE FROM pppoe_alert_sent WHERE sent_at < ?`, [iso(now - 7 * 86400000)]);
    return out;
}

async function safeTick() {
    if (busy) return null;
    busy = true;
    try { return await tick(); } catch (e) { logger.warn(`[PPPoE-ALERT] ${e.message}`); return null; } finally { busy = false; }
}

function start() {
    if (timer || startTimer) return;
    startTimer = setTimeout(() => { startTimer = null; safeTick(); timer = setInterval(safeTick, 2 * 60 * 1000); if (timer.unref) timer.unref(); }, 90 * 1000);
    if (startTimer.unref) startTimer.unref();
    logger.info('[PPPoE-ALERT] peringatan PPPoE (masa tunggu, gabungan massal, jam tenang) aktif');
}
function stop() { clearTimeout(startTimer); clearInterval(timer); timer = startTimer = null; }
const reset = () => { lastBatchAt = 0; ready = null; };

module.exports = { deps, DEFAULTS, BOUNDS, save, config, isEnabled, isQuiet, tick, start, stop, reset };
