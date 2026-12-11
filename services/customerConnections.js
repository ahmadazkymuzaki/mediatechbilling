// Akun PPPoE tambahan (modem kedua dan seterusnya) milik satu pelanggan. Tagihan tetap satu;
// isolir, buka isolir, dan nonaktif mengikuti status pelanggan.
const logger = require('../config/logger');
const { dbGet, dbRun, dbAll } = require('./dbService');
const { getSetting } = require('../config/settingsManager');

let connect = (routerConfig) => require('../config/mikrotik').getMikrotikConnection(routerConfig);
const setConnector = (fn) => { connect = fn; }; // untuk pengujian

let ready = null;
function ensureSchema() {
    if (!ready) {
        ready = dbRun(`CREATE TABLE IF NOT EXISTS customer_connections (
            id INTEGER PRIMARY KEY AUTOINCREMENT, customer_id INTEGER NOT NULL, label TEXT,
            pppoe_username TEXT NOT NULL COLLATE NOCASE UNIQUE, pppoe_profile TEXT NOT NULL, router_id INTEGER,
            last_action TEXT, last_ok INTEGER, last_error TEXT, last_at TEXT, created_at TEXT NOT NULL)`)
            .catch((e) => { ready = null; throw e; });
    }
    return ready;
}

const fail = (status, message) => Object.assign(new Error(message), { status });
const isolirProfile = () => getSetting('isolir_profile', 'isolir');
const routerOf = async (routerId) => (routerId ? dbGet('SELECT * FROM routers WHERE id = ?', [routerId]) : null);
const ACTION_BY_STATUS = { suspended: 'suspend', inactive: 'deactivate', active: 'restore' };

async function list(customerId) {
    await ensureSchema();
    return dbAll('SELECT * FROM customer_connections WHERE customer_id = ? ORDER BY id', [customerId]);
}

/** Semua username tambahan milik pelanggan yang masih ada (dipakai Sync MikroTik). */
async function usernames() {
    await ensureSchema();
    const rows = await dbAll('SELECT x.pppoe_username u FROM customer_connections x JOIN customers c ON c.id = x.customer_id');
    return rows.map((r) => r.u);
}

async function applyOne(row, action, reason, ensureProfile) {
    const router = await routerOf(row.router_id);
    const conn = await connect(router);
    const secrets = await conn.write('/ppp/secret/print', [`?name=${row.pppoe_username}`]);
    const id = secrets?.[0]?.['.id'];
    // Tidak membuat akun baru: password aslinya tidak diketahui.
    if (!id) throw new Error('Akun tidak ditemukan di router');

    if (action === 'suspend') {
        if (ensureProfile) await ensureProfile(router);
        await conn.write('/ppp/secret/set', [`=.id=${id}`, `=profile=${isolirProfile()}`, `=comment=SUSPENDED - ${reason}`]);
    } else if (action === 'restore') {
        await conn.write('/ppp/secret/set', [`=.id=${id}`, `=profile=${row.pppoe_profile}`, `=comment=ACTIVE - ${reason}`, '=disabled=no']);
    } else {
        await conn.write('/ppp/secret/set', [`=.id=${id}`, '=disabled=yes']);
    }
    const sessions = await conn.write('/ppp/active/print', [`?name=${row.pppoe_username}`]);
    for (const session of sessions || []) await conn.write('/ppp/active/remove', [`=.id=${session['.id']}`]);
}

async function run(rows, action, reason, ensureProfile) {
    const results = [];
    for (const row of rows) {
        let error = null;
        try { await applyOne(row, action, reason, ensureProfile); } catch (e) { error = String(e.message || e).slice(0, 200); }
        await dbRun('UPDATE customer_connections SET last_action = ?, last_ok = ?, last_error = ?, last_at = ? WHERE id = ?',
            [action, error ? 0 : 1, error, new Date().toISOString(), row.id]);
        if (error) logger.warn(`[MODEM TAMBAHAN] ${action} gagal untuk ${row.pppoe_username}: ${error}`);
        results.push({ username: row.pppoe_username, ok: !error, error });
    }
    return results;
}

/**
 * Terapkan isolir/restore/deactivate ke semua akun tambahan pelanggan. Tidak pernah melempar,
 * supaya kegagalan di sini tidak mengganggu proses akun utama dan billing.
 */
async function apply(customer, action, reason, { ensureProfile } = {}) {
    try {
        await ensureSchema();
        let id = customer?.id;
        if (!id && customer?.pppoe_username) {
            id = (await dbGet('SELECT id FROM customers WHERE pppoe_username = ?', [customer.pppoe_username]))?.id;
        }
        if (!id) return [];
        const results = await run(await list(id), action, reason, ensureProfile);
        const failed = results.filter((r) => !r.ok);
        if (failed.length) {
            require('./adminNotificationService').addNotification('service_suspended', 'Modem tambahan belum berubah',
                `${customer.name || customer.username}: ${failed.map((r) => r.username).join(', ')}. Buka detail pelanggan lalu klik "Samakan status".`)
                .catch(() => {});
        }
        return results;
    } catch (e) {
        logger.error(`[MODEM TAMBAHAN] gagal memproses pelanggan ${customer?.id}: ${e.message}`);
        return [];
    }
}

async function add({ customer, username, label, routerId, ensureProfile }) {
    await ensureSchema();
    const name = String(username || '').trim();
    if (!name || name.length > 64 || /[\x00-\x1f]/.test(name)) throw fail(400, 'Username PPPoE tidak valid.');
    await dbRun('DELETE FROM customer_connections WHERE customer_id NOT IN (SELECT id FROM customers)');

    const main = await dbGet('SELECT name FROM customers WHERE lower(trim(pppoe_username)) = lower(?)', [name]);
    if (main) throw fail(409, `Akun ini sudah menjadi akun utama pelanggan ${main.name}.`);
    const taken = await dbGet('SELECT c.name FROM customer_connections x JOIN customers c ON c.id = x.customer_id WHERE x.pppoe_username = ?', [name]);
    if (taken) throw fail(409, `Akun ini sudah tercatat sebagai modem tambahan pelanggan ${taken.name}.`);

    const targetRouter = Number(routerId) || customer.router_id || null;
    let secret;
    try {
        const conn = await connect(await routerOf(targetRouter));
        secret = (await conn.write('/ppp/secret/print', [`?name=${name}`]))?.[0];
    } catch (e) {
        throw fail(503, 'Router tidak bisa dihubungi, akun belum ditambahkan.');
    }
    if (!secret) throw fail(404, 'Akun PPPoE tidak ditemukan di router itu.');

    // Profil normal untuk dipulihkan nanti; jangan menyimpan profil isolir.
    let profile = secret.profile;
    if (!profile || profile.toLowerCase() === String(isolirProfile()).toLowerCase()) profile = customer.pppoe_profile || 'default';

    const res = await dbRun(`INSERT INTO customer_connections (customer_id, label, pppoe_username, pppoe_profile, router_id, created_at)
        VALUES (?, ?, ?, ?, ?, ?)`, [customer.id, String(label || '').trim().slice(0, 60), secret.name || name, profile, targetRouter, new Date().toISOString()]);

    // Pelanggan yang sedang diisolir atau nonaktif: akun baru langsung disamakan.
    const action = customer.status === 'active' ? null : ACTION_BY_STATUS[customer.status];
    if (!action) return { id: res.lastID };
    const row = await dbGet('SELECT * FROM customer_connections WHERE id = ?', [res.lastID]);
    return { id: res.lastID, applied: (await run([row], action, 'Mengikuti status pelanggan', ensureProfile))[0] };
}

/** Hanya melepas catatan; akun di MikroTik tidak disentuh. */
async function remove(customerId, id) {
    await ensureSchema();
    const res = await dbRun('DELETE FROM customer_connections WHERE id = ? AND customer_id = ?', [id, customerId]);
    if (!res.changes) throw fail(404, 'Data tidak ditemukan.');
}

/** Samakan semua akun tambahan dengan status pelanggan saat ini (untuk mengulang yang gagal). */
async function syncStatus(customer, { ensureProfile } = {}) {
    const action = ACTION_BY_STATUS[customer.status];
    if (!action) throw fail(409, 'Status pelanggan ini tidak bisa diterapkan ke modem.');
    return apply(customer, action, 'Samakan status', { ensureProfile });
}

module.exports = { list, usernames, add, remove, apply, syncStatus, setConnector };
