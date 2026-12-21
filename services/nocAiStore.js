/**
 * Penyimpanan NOC AI: pengawas gangguan (ai_outage_watchers, database utama, sebagai state operasional) dan
 * log keputusan (logs_db.ai_noc_decision_logs, bersama tabel log lain). Hanya CREATE TABLE IF NOT EXISTS.
 * Kolom teks bebas disimpan apa adanya tetapi tidak pernah memuat IP internal / nama tetangga (dijaga pemanggil
 * lewat nocAi scrub).
 */
const deps = { db: null };
const db = () => deps.db || require('./dbService');
const MAX_LOG_ROWS = 5000;
let ready = null;

function ensureTables() {
    if (!ready) {
        ready = (async () => {
            const d = db();
            await d.dbRun(`CREATE TABLE IF NOT EXISTS ai_outage_watchers (
                id INTEGER PRIMARY KEY AUTOINCREMENT, customer_id INTEGER NOT NULL, customer_name TEXT, phone TEXT,
                scope TEXT NOT NULL, verdict_code TEXT NOT NULL, scope_key TEXT, status TEXT NOT NULL DEFAULT 'watching',
                reported_at TEXT NOT NULL, stable_since TEXT, resolved_at TEXT, notified_at TEXT, note TEXT)`);
            await d.dbRun('CREATE INDEX IF NOT EXISTS idx_ai_watch_status ON ai_outage_watchers(status, customer_id)');
            await d.dbRun(`CREATE TABLE IF NOT EXISTS ai_noc_incidents (
                id INTEGER PRIMARY KEY AUTOINCREMENT, scope_key TEXT NOT NULL, verdict_code TEXT NOT NULL, scope TEXT, label TEXT,
                affected INTEGER NOT NULL DEFAULT 1, status TEXT NOT NULL DEFAULT 'open', asked_at TEXT NOT NULL, reminded_at TEXT,
                reason TEXT, answered_by TEXT, answered_at TEXT)`);
            await d.dbRun('CREATE INDEX IF NOT EXISTS idx_ai_incident_scope ON ai_noc_incidents(scope_key, id DESC)');
            await d.dbRun(`CREATE TABLE IF NOT EXISTS logs_db.ai_noc_decision_logs (
                id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, customer_id INTEGER, customer_name TEXT, complaint TEXT,
                verdict_code TEXT, layer INTEGER, scope TEXT, actions TEXT, simulated INTEGER NOT NULL DEFAULT 0)`);
            await d.dbRun('CREATE INDEX IF NOT EXISTS logs_db.idx_ai_noc_decision_at ON ai_noc_decision_logs(at DESC)');
        })().catch((e) => { ready = null; throw e; });
    }
    return ready;
}

const iso = (now) => new Date(now).toISOString();
const clip = (s, n) => String(s == null ? '' : s).replace(/\s+/g, ' ').slice(0, n);

async function logDecision({ customer, complaint, verdict, actions = [], simulated = false, now = Date.now() }) {
    await ensureTables();
    const d = db();
    await d.dbRun(`INSERT INTO logs_db.ai_noc_decision_logs (at, customer_id, customer_name, complaint, verdict_code, layer, scope, actions, simulated)
        VALUES (?,?,?,?,?,?,?,?,?)`, [iso(now), customer ? customer.id : null, customer ? clip(customer.name, 80) : null, clip(complaint, 300),
        verdict ? verdict.code : 'NORMAL', verdict ? verdict.layer : null, verdict ? verdict.scope : null, JSON.stringify(actions), simulated ? 1 : 0]);
    await d.dbRun(`DELETE FROM logs_db.ai_noc_decision_logs WHERE id <= (SELECT MAX(id) FROM logs_db.ai_noc_decision_logs) - ?`, [MAX_LOG_ROWS]);
}

async function listDecisions(limit = 100) {
    await ensureTables();
    const rows = await db().dbAll('SELECT * FROM logs_db.ai_noc_decision_logs ORDER BY id DESC LIMIT ?', [Math.max(1, Math.min(500, Number(limit) || 100))]);
    return rows.map((r) => ({ ...r, actions: (() => { try { return JSON.parse(r.actions || '[]'); } catch (_) { return []; } })() }));
}

/** Satu pengawas aktif per pelanggan dan cakupan; mendaftar ulang tidak menggandakan. */
async function addWatcher({ customer, scope, verdictCode, scopeKey = null, now = Date.now() }) {
    await ensureTables();
    const d = db();
    const dup = await d.dbGet(`SELECT id FROM ai_outage_watchers WHERE customer_id = ? AND status = 'watching' AND verdict_code = ?`, [customer.id, verdictCode]);
    if (dup) return { id: dup.id, created: false };
    const r = await d.dbRun(`INSERT INTO ai_outage_watchers (customer_id, customer_name, phone, scope, verdict_code, scope_key, reported_at) VALUES (?,?,?,?,?,?,?)`,
        [customer.id, clip(customer.name, 80), clip(customer.phone, 30), scope, verdictCode, scopeKey, iso(now)]);
    return { id: r.lastID, created: true };
}

async function listWatchers({ status = null, limit = 200 } = {}) {
    await ensureTables();
    const where = status ? 'WHERE status = ?' : '';
    return db().dbAll(`SELECT * FROM ai_outage_watchers ${where} ORDER BY id DESC LIMIT ?`, status ? [status, limit] : [limit]);
}

async function setWatcherStatus(id, status, now = Date.now()) {
    await ensureTables();
    if (!['watching', 'recovered', 'dismissed', 'expired'].includes(status)) throw new Error('status pengawas tidak valid');
    return db().dbRun(`UPDATE ai_outage_watchers SET status = ?, resolved_at = CASE WHEN ? = 'watching' THEN NULL ELSE ? END WHERE id = ?`, [status, status, iso(now), id]);
}

/** Ubah kolom pengawas yang aman (stable_since, note). Status diubah hanya lewat setWatcherStatus/claim. */
async function updateWatcher(id, { stableSince, note }) {
    await ensureTables();
    return db().dbRun('UPDATE ai_outage_watchers SET stable_since = ?, note = ? WHERE id = ? AND status = ?', [stableSince === undefined ? null : stableSince, note === undefined ? null : clip(note, 120), id, 'watching']);
}

/** Klaim atomik sebelum kirim WA: hanya satu pekerja yang menang, sehingga pelanggan tidak dikabari dua kali. */
async function claimRecovered(id, now = Date.now()) {
    await ensureTables();
    const r = await db().dbRun(`UPDATE ai_outage_watchers SET status = 'recovered', resolved_at = ?, notified_at = ? WHERE id = ? AND status = 'watching'`, [iso(now), iso(now), id]);
    return r.changes === 1;
}

async function releaseClaim(id, note) {
    await ensureTables();
    return db().dbRun(`UPDATE ai_outage_watchers SET status = 'watching', resolved_at = NULL, notified_at = NULL, note = ? WHERE id = ? AND status = 'recovered'`, [clip(note, 120), id]);
}

/** Kasus gangguan massal untuk bertanya ke admin: satu kasus per cakupan; alasan admin disimpan di sini. */
async function latestIncident(scopeKey) {
    await ensureTables();
    return db().dbGet('SELECT * FROM ai_noc_incidents WHERE scope_key = ? ORDER BY id DESC LIMIT 1', [scopeKey]);
}
async function getIncident(id) {
    await ensureTables();
    return db().dbGet('SELECT * FROM ai_noc_incidents WHERE id = ?', [id]);
}
async function createIncident({ scopeKey, verdictCode, scope, label, now = Date.now() }) {
    await ensureTables();
    const r = await db().dbRun('INSERT INTO ai_noc_incidents (scope_key, verdict_code, scope, label, asked_at) VALUES (?,?,?,?,?)', [scopeKey, verdictCode, scope, clip(label, 120), iso(now)]);
    return r.lastID;
}
async function bumpIncident(id) {
    await ensureTables();
    return db().dbRun('UPDATE ai_noc_incidents SET affected = affected + 1 WHERE id = ?', [id]);
}
async function markReminded(id, now = Date.now()) {
    await ensureTables();
    return db().dbRun('UPDATE ai_noc_incidents SET reminded_at = ? WHERE id = ?', [iso(now), id]);
}
async function answerIncident(id, reason, by, now = Date.now()) {
    await ensureTables();
    return db().dbRun(`UPDATE ai_noc_incidents SET status = 'answered', reason = ?, answered_by = ?, answered_at = ? WHERE id = ?`, [clip(reason, 200), clip(by, 20), iso(now), id]);
}
async function setIncidentStatus(id, status) {
    await ensureTables();
    return db().dbRun('UPDATE ai_noc_incidents SET status = ? WHERE id = ?', [status, id]);
}
async function listIncidents({ status = null, limit = 100 } = {}) {
    await ensureTables();
    return db().dbAll(`SELECT * FROM ai_noc_incidents ${status ? 'WHERE status = ?' : ''} ORDER BY id DESC LIMIT ?`, status ? [status, limit] : [limit]);
}

module.exports = { latestIncident, getIncident, createIncident, bumpIncident, markReminded, answerIncident, setIncidentStatus, listIncidents, deps, ensureTables, logDecision, listDecisions, addWatcher, listWatchers, setWatcherStatus, updateWatcher, claimRecovered, releaseClaim };
