// Catatan berapa kali pelanggan membuka halaman isolir.
const { dbRun, dbAll } = require('./dbService');

// HP memeriksa jaringan berulang kali; buka ulang dalam jeda ini dihitung sekali
const GAP_MS = 5 * 60 * 1000;

let ready = null;
function ensureSchema() {
    if (!ready) {
        ready = dbRun('CREATE TABLE IF NOT EXISTS isolir_page_views (customer_id INTEGER PRIMARY KEY, total INTEGER NOT NULL, first_at TEXT NOT NULL, last_at TEXT NOT NULL)')
            .catch((error) => { ready = null; throw error; });
    }
    return ready;
}

async function record(customerId, now = Date.now()) {
    if (!customerId) return;
    await ensureSchema();
    const at = new Date(now).toISOString();
    await dbRun(`INSERT INTO isolir_page_views (customer_id, total, first_at, last_at) VALUES (?, 1, ?, ?)
        ON CONFLICT(customer_id) DO UPDATE SET total = total + 1, last_at = excluded.last_at WHERE last_at <= ?`,
        [customerId, at, at, new Date(now - GAP_MS).toISOString()]);
}

async function list(limit = 200) {
    await ensureSchema();
    return dbAll(`SELECT v.total, v.first_at, v.last_at, c.name, c.pppoe_username, c.status
        FROM isolir_page_views v JOIN customers c ON c.id = v.customer_id ORDER BY v.last_at DESC LIMIT ?`, [limit]);
}

module.exports = { record, list };
