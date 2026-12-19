/**
 * OLT ONU State & Offline Event Tracking
 *
 * Melacak transisi status ONU (Online <-> Offline) dari hasil polling OLT yang sudah ada,
 * mencatat histori diskoneksi, serta menentukan indikasi penyebab offline berdasarkan EVIDENCE:
 *
 *   power_down     : vendor melaporkan DyingGasp / power-off (bukti langsung)
 *   los            : vendor melaporkan LOS / loss of signal (bukti langsung)
 *   fo_cut_indicated: pola — banyak ONU pada PON yang sama offline bersamaan (BUKAN bukti pasti)
 *   unknown        : offline tetapi penyebab tidak dapat dipastikan dari telemetry yang ada
 *
 * Prinsip:
 *  - Tabel baru terpisah dari cache `olt_onus` (cache ditimpa setiap sync, jadi histori tidak boleh di sana).
 *  - Last Disconnect hanya berubah pada transisi Online -> Offline (bukan karena polling ulang).
 *  - Tidak ada histori palsu: ONU yang pertama kali dipantau dalam keadaan offline tidak diberi waktu
 *    diskoneksi; hanya `down_since` (waktu pertama teramati) dengan penanda `down_since_exact = 0`.
 *  - Kegagalan polling OLT tidak mengubah status ONU (status dianggap stale, bukan offline).
 */
const dbService = require('./dbService');
const logger = require('../config/logger');

const FO_CUT_MIN_ONUS = Number(process.env.OLT_FO_CUT_MIN_ONUS) || 3;
const FO_CUT_MIN_RATIO = Number(process.env.OLT_FO_CUT_MIN_RATIO) || 0.6;

let tablesReady = null;

function ensureTables() {
    if (tablesReady) return tablesReady;
    tablesReady = (async () => {
        await dbService.dbRun(`
            CREATE TABLE IF NOT EXISTS olt_onu_state (
                olt_id INTEGER NOT NULL,
                onu_index TEXT NOT NULL,
                sn TEXT,
                pon_port TEXT,
                status TEXT NOT NULL,
                first_seen_at TEXT NOT NULL,
                status_since TEXT NOT NULL,
                last_seen_at TEXT NOT NULL,
                last_online_at TEXT,
                last_disconnect_at TEXT,
                down_since_exact INTEGER NOT NULL DEFAULT 0,
                last_downtime_seconds INTEGER,
                down_reason TEXT,
                down_evidence TEXT,
                last_valid_rx REAL,
                rx_before_disconnect REAL,
                PRIMARY KEY (olt_id, onu_index)
            )`);
        await dbService.dbRun('CREATE INDEX IF NOT EXISTS idx_olt_onu_state_status ON olt_onu_state(olt_id, status)');
        await dbService.dbRun('CREATE INDEX IF NOT EXISTS idx_olt_onu_state_pon ON olt_onu_state(olt_id, pon_port, status)');
        await dbService.dbRun(`
            CREATE TABLE IF NOT EXISTS logs_db.olt_onu_events (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                olt_id INTEGER NOT NULL,
                onu_index TEXT NOT NULL,
                sn TEXT,
                pon_port TEXT,
                customer_id INTEGER,
                event_type TEXT NOT NULL,
                reason TEXT,
                evidence TEXT,
                duration_seconds INTEGER,
                occurred_at TEXT NOT NULL
            )`);
        await dbService.dbRun('CREATE INDEX IF NOT EXISTS logs_db.idx_olt_onu_events_olt_time ON olt_onu_events(olt_id, occurred_at DESC)');
        await dbService.dbRun('CREATE INDEX IF NOT EXISTS logs_db.idx_olt_onu_events_onu ON olt_onu_events(olt_id, onu_index, occurred_at DESC)');
        await dbService.dbRun(`
            CREATE TABLE IF NOT EXISTS olt_pon_events (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                olt_id INTEGER NOT NULL,
                pon_port TEXT NOT NULL,
                event_type TEXT NOT NULL,
                onus_affected INTEGER NOT NULL,
                onus_total INTEGER NOT NULL,
                started_at TEXT NOT NULL,
                resolved_at TEXT,
                evidence TEXT
            )`);
        await dbService.dbRun('CREATE INDEX IF NOT EXISTS idx_olt_pon_events_open ON olt_pon_events(olt_id, pon_port, resolved_at)');
        await dbService.dbRun(`
            CREATE TABLE IF NOT EXISTS olt_poll_status (
                olt_id INTEGER PRIMARY KEY,
                last_poll_at TEXT,
                last_success_at TEXT,
                last_error TEXT,
                onu_count INTEGER
            )`);
    })().catch((err) => { tablesReady = null; throw err; });
    return tablesReady;
}

/* ----------------------------- helpers ----------------------------- */

const nowIso = () => new Date().toISOString();

function isUp(status) {
    const s = String(status || '').toLowerCase();
    return s === 'up' || s === 'online';
}

/** "0/4:9" -> "0/4"; "gpon-onu_1/1/3:5" -> "1/1/3"; format tak dikenal -> null */
function parsePon(onuIndex) {
    if (!onuIndex) return null;
    const clean = String(onuIndex).replace(/^gpon-onu_|^epon-onu_/i, '');
    const idx = clean.indexOf(':');
    if (idx <= 0) return null;
    const pon = clean.slice(0, idx);
    return /^[\d/]+$/.test(pon) ? pon : null;
}

function parseRx(value) {
    const n = parseFloat(value);
    if (!Number.isFinite(n)) return null;
    // Rentang optik wajar; nilai di luar rentang (mis. -40 dBm / 0 / 0.10 placeholder) dianggap tidak valid
    if (n >= 0 || n < -45) return null;
    return n;
}

/**
 * Evidence langsung dari telemetry vendor. Mengembalikan {reason, evidence} atau null bila tidak ada bukti.
 * - ZTE: phase_state dari `show gpon onu state` (DyingGasp / LOS / ...).
 * - Adapter vendor lain dapat mengisi `onu.down_reason` ('power_down' | 'los') + `onu.down_evidence`.
 */
function evidenceFromVendor(onu) {
    if (onu.down_reason === 'power_down' || onu.down_reason === 'los') {
        return { reason: onu.down_reason, evidence: onu.down_evidence || 'vendor-reported' };
    }
    const phase = String(onu.phase_state || '').toLowerCase();
    if (!phase) return null;
    if (phase.includes('dyinggasp') || phase.includes('dying') || phase.includes('powerdown') || phase.includes('power-off')) {
        return { reason: 'power_down', evidence: `phase_state=${onu.phase_state}` };
    }
    if (phase === 'los' || phase.includes('los') || phase.includes('losi') || phase.includes('lofi')) {
        return { reason: 'los', evidence: `phase_state=${onu.phase_state}` };
    }
    return null;
}

/* ----------------------------- core ----------------------------- */

/**
 * Proses hasil polling OLT yang SUKSES. `freshOnus` = array dari fetchAllOnus().
 * Dipanggil sebelum/sesudah saveOnuCache; tidak mengubah cache.
 * @returns {Promise<{transitions:number, wentOffline:number, recovered:number, ponIncidents:number}>}
 */
async function processPoll(olt, freshOnus, customerByIndex = {}) {
    await ensureTables();
    if (!Array.isArray(freshOnus) || freshOnus.length === 0) return { transitions: 0, wentOffline: 0, recovered: 0, ponIncidents: 0 };

    const now = nowIso();
    const stateRows = await dbService.dbAll('SELECT * FROM olt_onu_state WHERE olt_id = ?', [olt.id]);
    const state = new Map(stateRows.map(r => [r.onu_index, r]));

    // Hitung populasi & ONU yang baru offline per PON (dari poll ini)
    const ponTotals = {};
    const ponNewDown = {};
    const newlyDown = [];
    const recovered = [];
    const inserts = [];
    const updates = [];

    for (const onu of freshOnus) {
        const idx = String(onu.index);
        const pon = parsePon(idx);
        const up = isUp(onu.status);
        const prev = state.get(idx);
        const rx = parseRx(onu.rx_power);
        if (pon) ponTotals[pon] = (ponTotals[pon] || 0) + 1;

        if (!prev) {
            // ONU baru dipantau: tidak ada histori. Jangan mengarang waktu diskoneksi.
            const direct = !up ? evidenceFromVendor(onu) : null;
            inserts.push({
                olt_id: olt.id, onu_index: idx, sn: onu.sn || null, pon_port: pon,
                status: up ? 'Up' : 'Down', first_seen_at: now, status_since: now, last_seen_at: now,
                last_online_at: up ? now : null, last_disconnect_at: null, down_since_exact: up ? 1 : 0,
                down_reason: direct ? direct.reason : (!up ? 'unknown' : null),
                down_evidence: direct ? direct.evidence : null,
                last_valid_rx: up ? rx : null
            });
            continue;
        }

        const wasUp = isUp(prev.status);
        if (wasUp && !up) {
            newlyDown.push({ onu, idx, pon, prev, rx });
            if (pon) ponNewDown[pon] = (ponNewDown[pon] || 0) + 1;
        } else if (!wasUp && up) {
            recovered.push({ onu, idx, pon, prev, rx });
        } else {
            // Tidak ada transisi: segarkan last_seen / SN / RX valid, dan upgrade down_reason jika ada evidence baru dari OLT
            const direct = !up ? evidenceFromVendor(onu) : null;
            const shouldUpgradeReason = !up && direct && (
                !prev.down_reason ||
                prev.down_reason === 'unknown' ||
                prev.down_reason !== direct.reason
            );
            updates.push({
                olt_id: olt.id, onu_index: idx, sn: onu.sn || prev.sn, pon_port: pon, last_seen_at: now,
                last_valid_rx: (up && rx !== null) ? rx : prev.last_valid_rx,
                down_reason: shouldUpgradeReason ? direct.reason : undefined,
                down_evidence: shouldUpgradeReason ? direct.evidence : undefined
            });
        }
    }

    // Klasifikasi pola per PON (FO cut diindikasikan bila banyak ONU yang sebelumnya online jatuh bersamaan)
    const ponIncidents = [];
    for (const pon of Object.keys(ponNewDown)) {
        const affected = ponNewDown[pon];
        const total = ponTotals[pon] || affected;
        const prevOnline = freshOnus.filter(o => parsePon(String(o.index)) === pon && state.has(String(o.index)) && isUp(state.get(String(o.index)).status)).length;
        const ratio = prevOnline ? affected / prevOnline : 0;
        if (affected >= FO_CUT_MIN_ONUS && ratio >= FO_CUT_MIN_RATIO) {
            ponIncidents.push({ pon, affected, total, evidence: `${affected} dari ${prevOnline} ONU online pada PON ${pon} offline bersamaan (poll yang sama)` });
        }
    }
    const incidentPons = new Map(ponIncidents.map(i => [i.pon, i]));

    let transitions = 0;
    await dbService.dbTransaction(async (db) => {
        for (const r of inserts) {
            await db.run(`INSERT OR IGNORE INTO olt_onu_state
                (olt_id, onu_index, sn, pon_port, status, first_seen_at, status_since, last_seen_at, last_online_at, last_disconnect_at, down_since_exact, down_reason, down_evidence, last_valid_rx)
                VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
                [r.olt_id, r.onu_index, r.sn, r.pon_port, r.status, r.first_seen_at, r.status_since, r.last_seen_at, r.last_online_at, r.last_disconnect_at, r.down_since_exact, r.down_reason, r.down_evidence, r.last_valid_rx]);
        }
        for (const r of updates) {
            if (r.down_reason !== undefined) {
                await db.run('UPDATE olt_onu_state SET sn = ?, pon_port = ?, last_seen_at = ?, last_valid_rx = ?, down_reason = ?, down_evidence = ? WHERE olt_id = ? AND onu_index = ?',
                    [r.sn, r.pon_port, r.last_seen_at, r.last_valid_rx, r.down_reason, r.down_evidence, r.olt_id, r.onu_index]);
            } else {
                await db.run('UPDATE olt_onu_state SET sn = ?, pon_port = ?, last_seen_at = ?, last_valid_rx = ? WHERE olt_id = ? AND onu_index = ?',
                    [r.sn, r.pon_port, r.last_seen_at, r.last_valid_rx, r.olt_id, r.onu_index]);
            }
        }

        for (const d of newlyDown) {
            const direct = evidenceFromVendor(d.onu);
            const incident = d.pon ? incidentPons.get(d.pon) : null;
            let reason = 'unknown';
            let evidence = 'Tidak ada evidence penyebab dari telemetry OLT';
            if (direct) { reason = direct.reason; evidence = direct.evidence; }
            else if (incident) { reason = 'fo_cut_indicated'; evidence = incident.evidence; }
            const rxBefore = d.prev.last_valid_rx;
            await db.run(`UPDATE olt_onu_state SET status = 'Down', status_since = ?, last_seen_at = ?, last_disconnect_at = ?,
                          down_since_exact = 1, down_reason = ?, down_evidence = ?, rx_before_disconnect = ?, sn = ?, pon_port = ?
                          WHERE olt_id = ? AND onu_index = ?`,
                [now, now, now, reason, evidence, rxBefore, d.onu.sn || d.prev.sn, d.pon, olt.id, d.idx]);
            await db.run(`INSERT INTO olt_onu_events (olt_id, onu_index, sn, pon_port, customer_id, event_type, reason, evidence, occurred_at)
                          VALUES (?,?,?,?,?,?,?,?,?)`,
                [olt.id, d.idx, d.onu.sn || d.prev.sn, d.pon, customerByIndex[d.idx] || null, 'onu_offline', reason, evidence, now]);
            transitions++;
        }

        for (const r of recovered) {
            const downSince = r.prev.status_since ? Date.parse(r.prev.status_since) : NaN;
            // Durasi hanya dihitung bila waktu mulai offline eksak (hasil transisi teramati)
            const duration = (r.prev.down_since_exact && Number.isFinite(downSince)) ? Math.max(0, Math.round((Date.now() - downSince) / 1000)) : null;
            await db.run(`UPDATE olt_onu_state SET status = 'Up', status_since = ?, last_seen_at = ?, last_online_at = ?,
                          last_downtime_seconds = COALESCE(?, last_downtime_seconds), down_since_exact = 1,
                          last_valid_rx = COALESCE(?, last_valid_rx), sn = ?, pon_port = ?
                          WHERE olt_id = ? AND onu_index = ?`,
                [now, now, now, duration, r.rx, r.onu.sn || r.prev.sn, r.pon, olt.id, r.idx]);
            await db.run(`INSERT INTO olt_onu_events (olt_id, onu_index, sn, pon_port, customer_id, event_type, reason, evidence, duration_seconds, occurred_at)
                          VALUES (?,?,?,?,?,?,?,?,?,?)`,
                [olt.id, r.idx, r.onu.sn || r.prev.sn, r.pon, customerByIndex[r.idx] || null, 'onu_online', r.prev.down_reason || null, null, duration, now]);
            transitions++;
        }

        // Bersihkan state ONU yang sudah dihapus dari OLT (tidak ada di freshOnus hasil sync penuh)
        const activeIndices = freshOnus.map((o) => String(o.index)).filter(Boolean);
        if (activeIndices.length > 0) {
            const placeholders = activeIndices.map(() => '?').join(',');
            await db.run(
                `DELETE FROM olt_onu_state WHERE olt_id = ? AND onu_index NOT IN (${placeholders})`,
                [olt.id, ...activeIndices]
            );
        }

        // Insiden PON: buka insiden baru (dedup: tidak membuka ulang bila masih terbuka)
        for (const inc of ponIncidents) {
            const open = await db.get('SELECT id FROM olt_pon_events WHERE olt_id = ? AND pon_port = ? AND resolved_at IS NULL', [olt.id, inc.pon]);
            if (!open) {
                await db.run(`INSERT INTO olt_pon_events (olt_id, pon_port, event_type, onus_affected, onus_total, started_at, evidence)
                              VALUES (?,?,?,?,?,?,?)`, [olt.id, inc.pon, 'possible_fiber_cut', inc.affected, inc.total, now, inc.evidence]);
            }
        }
        // Tutup insiden terbuka bila PON sudah pulih (tidak ada lagi ONU offline karena pola tsb pada PON itu)
        const openRows = await db.all('SELECT id, pon_port FROM olt_pon_events WHERE olt_id = ? AND resolved_at IS NULL', [olt.id]);
        for (const row of openRows) {
            const still = await db.get(`SELECT COUNT(*) AS n FROM olt_onu_state WHERE olt_id = ? AND pon_port = ? AND status = 'Down' AND down_reason = 'fo_cut_indicated'`, [olt.id, row.pon_port]);
            if (!still || still.n === 0) await db.run('UPDATE olt_pon_events SET resolved_at = ? WHERE id = ?', [now, row.id]);
        }
    });

    return { transitions, wentOffline: newlyDown.length, recovered: recovered.length, ponIncidents: ponIncidents.length };
}

async function recordPollSuccess(oltId, onuCount) {
    await ensureTables();
    const now = nowIso();
    await dbService.dbRun(`INSERT INTO olt_poll_status (olt_id, last_poll_at, last_success_at, last_error, onu_count) VALUES (?,?,?,NULL,?)
        ON CONFLICT(olt_id) DO UPDATE SET last_poll_at = excluded.last_poll_at, last_success_at = excluded.last_success_at, last_error = NULL, onu_count = excluded.onu_count`,
        [oltId, now, now, onuCount]);
}

/** Polling gagal/kosong: catat saja. Status ONU TIDAK diubah (dianggap stale, bukan offline). */
async function recordPollFailure(oltId, message) {
    await ensureTables();
    const msg = String(message || 'gagal').slice(0, 200);
    await dbService.dbRun(`INSERT INTO olt_poll_status (olt_id, last_poll_at, last_error) VALUES (?,?,?)
        ON CONFLICT(olt_id) DO UPDATE SET last_poll_at = excluded.last_poll_at, last_error = excluded.last_error`,
        [oltId, nowIso(), msg]);
}

module.exports = {
    ensureTables, processPoll, recordPollSuccess, recordPollFailure,
    // untuk pengujian
    _internal: { parsePon, parseRx, isUp, evidenceFromVendor, FO_CUT_MIN_ONUS, FO_CUT_MIN_RATIO }
};
