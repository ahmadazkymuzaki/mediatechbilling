/**
 * OLT Traffic Peak & History Statistics Service
 *
 * Menyimpan statistik puncak (Max Upstream & Max Downstream Mbps) per OLT & per PON
 * (harian + all-time) serta riwayat trafik periodik (5 menitan, retensi 30 hari)
 * ke SQLite untuk Dashboard OLT.
 */
const dbService = require('./dbService');
const logger = require('../config/logger');

const HISTORY_INTERVAL_MS = 5 * 60 * 1000; // simpan 1 titik grafik per OLT tiap 5 menit
const RETENTION_DAYS = 30;
const MAX_VALID_EPON_MBPS = 2500; // batas wajar EPON 1.25G/2.5G agar glitch counter tidak merusak peak

let tablesReady = null;
const lastHistoryWrite = new Map(); // olt_id -> timestamp ms
let samplerTimer = null;

function wibDateStr(d = new Date()) {
    const wib = new Date(d.getTime() + 7 * 3600 * 1000);
    return wib.toISOString().slice(0, 10); // YYYY-MM-DD (WIB)
}

function normalizePortKey(name) {
    if (!name) return null;
    const s = String(name).trim();
    const mz = s.match(/^gpon[_-]?(\d+\/\d+\/\d+)$/i);
    if (mz) return mz[1];
    const m = s.match(/^pon[^0-9]*(\d+)$/i);
    if (m) return `0/${m[1]}`;
    return s;
}

function sanitizeMbps(v) {
    const n = Number(v);
    if (!Number.isFinite(n) || n < 0 || n > MAX_VALID_EPON_MBPS) return null;
    return Number(n.toFixed(2));
}

function ensureTables() {
    if (tablesReady) return tablesReady;
    tablesReady = (async () => {
        await dbService.dbRun(`
            CREATE TABLE IF NOT EXISTS olt_pon_traffic_peaks (
                olt_id INTEGER NOT NULL,
                port_name TEXT NOT NULL,
                period_date TEXT NOT NULL,
                max_up_mbps REAL NOT NULL DEFAULT 0,
                max_up_at TEXT,
                max_down_mbps REAL NOT NULL DEFAULT 0,
                max_down_at TEXT,
                sum_up_mbps REAL NOT NULL DEFAULT 0,
                sum_down_mbps REAL NOT NULL DEFAULT 0,
                samples INTEGER NOT NULL DEFAULT 0,
                updated_at TEXT NOT NULL,
                PRIMARY KEY (olt_id, port_name, period_date)
            )
        `);
        await dbService.dbRun('CREATE INDEX IF NOT EXISTS idx_olt_peaks_date ON olt_pon_traffic_peaks(period_date, olt_id)');

        await dbService.dbRun(`
            CREATE TABLE IF NOT EXISTS logs_db.olt_traffic_history (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                olt_id INTEGER NOT NULL,
                up_mbps REAL NOT NULL DEFAULT 0,
                down_mbps REAL NOT NULL DEFAULT 0,
                cpu_percent REAL,
                ram_percent REAL,
                recorded_at TEXT NOT NULL
            )
        `);
        await dbService.dbRun('CREATE INDEX IF NOT EXISTS logs_db.idx_olt_hist_time ON olt_traffic_history(olt_id, recorded_at DESC)');
    })().catch((err) => {
        tablesReady = null;
        throw err;
    });
    return tablesReady;
}

async function upsertPeakRow(db, oltId, portName, periodDate, upMbps, downMbps, nowIso) {
    const up = upMbps != null ? upMbps : 0;
    const down = downMbps != null ? downMbps : 0;
    await db.run(`
        INSERT INTO olt_pon_traffic_peaks
            (olt_id, port_name, period_date, max_up_mbps, max_up_at, max_down_mbps, max_down_at, sum_up_mbps, sum_down_mbps, samples, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)
        ON CONFLICT(olt_id, port_name, period_date) DO UPDATE SET
            max_up_at = CASE WHEN excluded.max_up_mbps > olt_pon_traffic_peaks.max_up_mbps THEN excluded.max_up_at ELSE olt_pon_traffic_peaks.max_up_at END,
            max_up_mbps = MAX(olt_pon_traffic_peaks.max_up_mbps, excluded.max_up_mbps),
            max_down_at = CASE WHEN excluded.max_down_mbps > olt_pon_traffic_peaks.max_down_mbps THEN excluded.max_down_at ELSE olt_pon_traffic_peaks.max_down_at END,
            max_down_mbps = MAX(olt_pon_traffic_peaks.max_down_mbps, excluded.max_down_mbps),
            sum_up_mbps = olt_pon_traffic_peaks.sum_up_mbps + excluded.sum_up_mbps,
            sum_down_mbps = olt_pon_traffic_peaks.sum_down_mbps + excluded.sum_down_mbps,
            samples = olt_pon_traffic_peaks.samples + 1,
            updated_at = excluded.updated_at
    `, [oltId, portName, periodDate, up, up > 0 ? nowIso : null, down, down > 0 ? nowIso : null, up, down, nowIso]);
}

/**
 * Catat hasil pembacaan SNMP untuk 1 atau banyak OLT ke tabel peak & history.
 * @param {Array<Object>} oltStatsList Array hasil fetchOltSystemStats yang sudah dilengkapi `id`
 */
async function recordBatch(oltStatsList) {
    if (!Array.isArray(oltStatsList) || oltStatsList.length === 0) return;
    await ensureTables();

    const now = new Date();
    const nowIso = now.toISOString();
    const today = wibDateStr(now);

    let globalUp = 0;
    let globalDown = 0;
    let globalHasRate = false;

    const toRecord = [];
    for (const olt of oltStatsList) {
        if (!olt || !olt.online || !olt.id) continue;
        const ports = Array.isArray(olt.ports) ? olt.ports : [];
        const ponPorts = ports.filter((p) => p.kind === 'pon' && (p.upstream_mbps != null || p.downstream_mbps != null));
        if (ponPorts.length === 0) continue;

        const validPons = [];
        let oltUp = 0;
        let oltDown = 0;
        for (const p of ponPorts) {
            const up = sanitizeMbps(p.upstream_mbps);
            const down = sanitizeMbps(p.downstream_mbps);
            if (up === null && down === null) continue;
            const key = normalizePortKey(p.name);
            if (!key) continue;
            validPons.push({ key, up: up || 0, down: down || 0 });
            oltUp += up || 0;
            oltDown += down || 0;
        }
        if (validPons.length === 0) continue;

        oltUp = Number(oltUp.toFixed(2));
        oltDown = Number(oltDown.toFixed(2));
        globalUp += oltUp;
        globalDown += oltDown;
        globalHasRate = true;

        toRecord.push({
            oltId: Number(olt.id),
            oltUp,
            oltDown,
            cpu: olt.cpu_percent != null ? Number(olt.cpu_percent) : null,
            ram: olt.ram_percent != null ? Number(olt.ram_percent) : null,
            pons: validPons
        });
    }

    if (toRecord.length === 0) return;

    await dbService.dbTransaction(async (db) => {
        for (const item of toRecord) {
            // Peak per PON (hari ini + all-time)
            for (const p of item.pons) {
                await upsertPeakRow(db, item.oltId, p.key, today, p.up, p.down, nowIso);
                await upsertPeakRow(db, item.oltId, p.key, 'ALL', p.up, p.down, nowIso);
            }
            // Peak total per OLT (hari ini + all-time)
            await upsertPeakRow(db, item.oltId, 'TOTAL', today, item.oltUp, item.oltDown, nowIso);
            await upsertPeakRow(db, item.oltId, 'TOTAL', 'ALL', item.oltUp, item.oltDown, nowIso);

            // Titik riwayat grafik (throttled tiap 5 menit per OLT)
            const lastTs = lastHistoryWrite.get(item.oltId) || 0;
            if (now.getTime() - lastTs >= HISTORY_INTERVAL_MS) {
                await db.run(
                    'INSERT INTO olt_traffic_history (olt_id, up_mbps, down_mbps, cpu_percent, ram_percent, recorded_at) VALUES (?, ?, ?, ?, ?, ?)',
                    [item.oltId, item.oltUp, item.oltDown, item.cpu, item.ram, nowIso]
                );
                lastHistoryWrite.set(item.oltId, now.getTime());
            }
        }

        // Peak global gabungan semua OLT (olt_id = 0, port_name = 'GLOBAL')
        if (globalHasRate) {
            const gUp = Number(globalUp.toFixed(2));
            const gDown = Number(globalDown.toFixed(2));
            await upsertPeakRow(db, 0, 'GLOBAL', today, gUp, gDown, nowIso);
            await upsertPeakRow(db, 0, 'GLOBAL', 'ALL', gUp, gDown, nowIso);
        }
    });
}

/**
 * Ambil peak hari ini & all-time untuk semua OLT dan port PON.
 */
async function getPeaksSnapshot() {
    await ensureTables();
    const today = wibDateStr();
    const rows = await dbService.dbAll(
        'SELECT olt_id, port_name, period_date, max_up_mbps, max_up_at, max_down_mbps, max_down_at, sum_up_mbps, sum_down_mbps, samples FROM olt_pon_traffic_peaks WHERE period_date IN (?, ?)',
        [today, 'ALL']
    );

    const global = { today: null, allTime: null };
    const byOlt = {}; // oltId -> { today: { TOTAL, '0/1': ... }, allTime: { ... } }

    for (const r of rows) {
        const entry = {
            max_up_mbps: Number(r.max_up_mbps || 0),
            max_up_at: r.max_up_at || null,
            max_down_mbps: Number(r.max_down_mbps || 0),
            max_down_at: r.max_down_at || null,
            avg_up_mbps: r.samples > 0 ? Number((r.sum_up_mbps / r.samples).toFixed(2)) : 0,
            avg_down_mbps: r.samples > 0 ? Number((r.sum_down_mbps / r.samples).toFixed(2)) : 0,
            samples: Number(r.samples || 0)
        };
        if (Number(r.olt_id) === 0 && r.port_name === 'GLOBAL') {
            if (r.period_date === today) global.today = entry;
            else global.allTime = entry;
            continue;
        }
        const id = Number(r.olt_id);
        if (!byOlt[id]) byOlt[id] = { today: {}, allTime: {} };
        if (r.period_date === today) byOlt[id].today[r.port_name] = entry;
        else byOlt[id].allTime[r.port_name] = entry;
    }

    return { today, global, byOlt };
}

/**
 * Ambil data grafik riwayat trafik + rekap peak harian + perbandingan Hari Ini vs Kemarin.
 * Mendukung range: 1h, 6h, 12h, 24h, 7d, 30d.
 */
async function getTrafficHistory({ oltId = 'all', range = '24h' } = {}) {
    await ensureTables();
    const rangeHours = { '1h': 1, '6h': 6, '12h': 12, '24h': 24, '7d': 168, '30d': 720 };
    const hours = rangeHours[range] || 24;
    const sinceIso = new Date(Date.now() - hours * 3600 * 1000).toISOString();
    const numericOltId = oltId !== 'all' && /^\d+$/.test(String(oltId)) ? Number(oltId) : null;

    let seriesRows = [];
    if (numericOltId) {
        seriesRows = await dbService.dbAll(
            'SELECT recorded_at, up_mbps, down_mbps, cpu_percent, ram_percent FROM olt_traffic_history WHERE olt_id = ? AND recorded_at >= ? ORDER BY recorded_at ASC',
            [numericOltId, sinceIso]
        );
    } else {
        // Gabungkan semua OLT per bucket 5 menit
        seriesRows = await dbService.dbAll(`
            SELECT substr(recorded_at, 1, 16) || ':00.000Z' AS recorded_at,
                   ROUND(SUM(up_mbps), 2) AS up_mbps,
                   ROUND(SUM(down_mbps), 2) AS down_mbps,
                   ROUND(AVG(cpu_percent), 1) AS cpu_percent,
                   ROUND(AVG(ram_percent), 1) AS ram_percent
            FROM olt_traffic_history
            WHERE recorded_at >= ?
            GROUP BY substr(recorded_at, 1, 15)
            ORDER BY recorded_at ASC
        `, [sinceIso]);
    }

    const dailyLimit = range === '30d' ? 30 : 14;
    const dailyRows = numericOltId
        ? await dbService.dbAll(`
            SELECT period_date, max_up_mbps, max_up_at, max_down_mbps, max_down_at, sum_up_mbps, sum_down_mbps, samples
            FROM olt_pon_traffic_peaks
            WHERE olt_id = ? AND port_name = 'TOTAL' AND period_date != 'ALL'
            ORDER BY period_date DESC
            LIMIT ?
        `, [numericOltId, dailyLimit])
        : await dbService.dbAll(`
            SELECT period_date, max_up_mbps, max_up_at, max_down_mbps, max_down_at, sum_up_mbps, sum_down_mbps, samples
            FROM olt_pon_traffic_peaks
            WHERE olt_id = 0 AND port_name = 'GLOBAL' AND period_date != 'ALL'
            ORDER BY period_date DESC
            LIMIT ?
        `, [dailyLimit]);

    const daily = dailyRows.map((r) => ({
        date: r.period_date,
        max_up_mbps: Number(r.max_up_mbps || 0),
        max_up_at: r.max_up_at,
        max_down_mbps: Number(r.max_down_mbps || 0),
        max_down_at: r.max_down_at,
        avg_up_mbps: r.samples > 0 ? Number((r.sum_up_mbps / r.samples).toFixed(2)) : 0,
        avg_down_mbps: r.samples > 0 ? Number((r.sum_down_mbps / r.samples).toFixed(2)) : 0,
        samples: Number(r.samples || 0)
    }));

    // Perbandingan Hari Ini vs Kemarin (WIB)
    const todayStr = wibDateStr(new Date());
    const yesterdayStr = wibDateStr(new Date(Date.now() - 86400 * 1000));
    const todayRow = daily.find((d) => d.date === todayStr) || null;
    const yesterdayRow = daily.find((d) => d.date === yesterdayStr) || null;
    const pctDelta = (cur, prev) => {
        if (!cur || !prev || prev <= 0) return null;
        return Number((((cur - prev) / prev) * 100).toFixed(1));
    };
    const comparison = {
        today: todayRow,
        yesterday: yesterdayRow,
        down_delta_pct: (todayRow && yesterdayRow) ? pctDelta(todayRow.max_down_mbps, yesterdayRow.max_down_mbps) : null,
        up_delta_pct: (todayRow && yesterdayRow) ? pctDelta(todayRow.max_up_mbps, yesterdayRow.max_up_mbps) : null
    };

    // Ringkasan periode terpilih
    let maxDown = 0, maxUp = 0, sumDown = 0, sumUp = 0, peakTime = null;
    for (const pt of seriesRows) {
        const d = Number(pt.down_mbps || 0);
        const u = Number(pt.up_mbps || 0);
        if (d > maxDown) { maxDown = d; peakTime = pt.recorded_at; }
        if (u > maxUp) maxUp = u;
        sumDown += d;
        sumUp += u;
    }
    const summary = {
        max_down_mbps: Number(maxDown.toFixed(2)),
        max_up_mbps: Number(maxUp.toFixed(2)),
        avg_down_mbps: seriesRows.length ? Number((sumDown / seriesRows.length).toFixed(2)) : 0,
        avg_up_mbps: seriesRows.length ? Number((sumUp / seriesRows.length).toFixed(2)) : 0,
        peak_time: peakTime,
        points: seriesRows.length,
        has_sufficient_capacity_history: daily.length >= 7
    };

    return { series: seriesRows, daily, comparison, summary };
}

/**
 * Hapus data riwayat > 30 hari agar database tetap kecil & cepat.
 */
async function pruneOldHistory() {
    await ensureTables();
    const cutoffIso = new Date(Date.now() - RETENTION_DAYS * 86400 * 1000).toISOString();
    const cutoffDate = wibDateStr(new Date(Date.now() - RETENTION_DAYS * 86400 * 1000));
    await dbService.dbRun('DELETE FROM olt_traffic_history WHERE recorded_at < ?', [cutoffIso]);
    await dbService.dbRun("DELETE FROM olt_pon_traffic_peaks WHERE period_date != 'ALL' AND period_date < ?", [cutoffDate]);
}

/**
 * Sampler latar belakang ringan (tiap 60 detik, murni SNMP ~100ms/OLT)
 * agar Max Upstream/Downstream tetap tercatat 24/7 meski halaman Dashboard tidak dibuka.
 */
function startBackgroundSampler(intervalMs = 60000) {
    if (samplerTimer) return false;
    const runOnce = async () => {
        try {
            const oltService = require('./oltService');
            const hiosoSnmpService = require('./hiosoSnmpService');
            const olts = await oltService.getAllOlts();
            if (!olts || olts.length === 0) return;
            const list = await Promise.all(olts.map(async (olt) => {
                const stats = await hiosoSnmpService.fetchOltSystemStats(olt);
                return { id: olt.id, ...stats };
            }));
            await recordBatch(list);
        } catch (err) {
            logger.debug(`[OLT-TRAFFIC-SAMPLER] ${err.message}`);
        }
    };

    // Mulai pertama kali 20 detik setelah boot, lalu rutin tiap 60 detik
    const bootTimer = setTimeout(() => {
        runOnce();
        samplerTimer = setInterval(runOnce, intervalMs);
        if (samplerTimer.unref) samplerTimer.unref();
    }, 20000);
    if (bootTimer.unref) bootTimer.unref();

    // Bersihkan data > 30 hari tiap 12 jam
    const pruneTimer = setInterval(() => pruneOldHistory().catch(() => {}), 12 * 3600 * 1000);
    if (pruneTimer.unref) pruneTimer.unref();
    return true;
}

module.exports = {
    ensureTables,
    recordBatch,
    getPeaksSnapshot,
    getTrafficHistory,
    pruneOldHistory,
    startBackgroundSampler,
    _internal: { normalizePortKey, sanitizeMbps, wibDateStr }
};
