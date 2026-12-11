// Voucher hotspot gratis untuk pelanggan bulanan: satu akun tetap per pelanggan.
// Akun aktif selama status pelanggan 'active', dinonaktifkan saat diisolir/berhenti,
// dan dihapus bila pelanggan dihapus. Kode isolir PPPoE tidak disentuh: status
// dibaca berkala dari tabel customers lalu disamakan ke MikroTik.
const crypto = require('crypto');
const { dbGet, dbAll, dbRun } = require('./dbService');
const mikrotik = require('../config/mikrotik');
const { getSetting } = require('../config/settingsManager');
const logger = require('../config/logger');

const PROFILE_KEY = 'voucher_gratis_profile';
const MARK = 'gratis-pelanggan';
const SYNC_MS = 5 * 60 * 1000;
const ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789'; // tanpa 0/o, 1/l/i

class VoucherError extends Error {
    constructor(status, message) { super(message); this.status = status; }
}

let ready = null;
function ensureSchema() {
    if (!ready) {
        ready = dbRun(`CREATE TABLE IF NOT EXISTS subscriber_vouchers (
            customer_id INTEGER PRIMARY KEY,
            router_id INTEGER,
            username TEXT NOT NULL UNIQUE,
            password TEXT NOT NULL,
            created_at DATETIME NOT NULL DEFAULT (datetime('now'))
        )`).catch((e) => { ready = null; throw e; });
    }
    return ready;
}

// Semua perubahan ke router berurutan, supaya tombol dan sinkronisasi tidak bertabrakan.
let queue = Promise.resolve();
function serial(task) {
    const next = queue.then(task, task);
    queue = next.catch(() => {});
    return next;
}

const profileName = () => String(getSetting(PROFILE_KEY, '') || '').trim();
const random = (n) => Array.from({ length: n }, () => ALPHABET[crypto.randomInt(ALPHABET.length)]).join('');
const comment = (customerId) => `${MARK} id:${customerId}`;

async function connect(routerId) {
    const router = (routerId && await dbGet('SELECT * FROM routers WHERE id = ?', [routerId]))
        || await dbGet('SELECT * FROM routers WHERE is_active = 1 ORDER BY id LIMIT 1');
    const mode = router?.auth_mode || getSetting('user_auth_mode', 'mikrotik');
    if (mode === 'radius') throw new VoucherError(409, 'Voucher gratis belum mendukung mode RADIUS.');
    const conn = await mikrotik.getMikrotikConnection(router || null);
    if (!conn) throw new VoucherError(503, 'Router hotspot sedang tidak bisa dihubungi. Coba lagi nanti.');
    return conn;
}

async function kick(conn, username) {
    const sessions = await conn.write('/ip/hotspot/active/print', [`?user=${username}`]);
    for (const s of sessions || []) await conn.write('/ip/hotspot/active/remove', [`=.id=${s['.id']}`]);
}

/** Samakan satu akun di router dengan keadaan pelanggan. `user` = baris dari router atau undefined. */
async function apply(conn, row, active, user) {
    const profile = profileName();
    // Akun bernama sama yang bukan buatan fitur ini tidak pernah diubah.
    if (user && user.comment !== comment(row.customer_id)) {
        throw new VoucherError(409, 'Nama voucher bentrok dengan akun lain. Hubungi admin.');
    }
    if (!user) {
        if (!active || !profile) return;
        await conn.write('/ip/hotspot/user/add', [
            `=name=${row.username}`, `=password=${row.password}`,
            `=profile=${profile}`, `=comment=${comment(row.customer_id)}`,
        ]);
        return;
    }
    const disabled = String(user.disabled) === 'true';
    const changes = [];
    if (disabled === active) changes.push(`=disabled=${active ? 'no' : 'yes'}`);
    if (profile && user.profile !== profile) changes.push(`=profile=${profile}`);
    if (changes.length) await conn.write('/ip/hotspot/user/set', [`=.id=${user['.id']}`, ...changes]);
    if (!active) await kick(conn, row.username);
}

async function findUser(conn, username) {
    const users = await conn.write('/ip/hotspot/user/print', [`?name=${username}`]);
    return users?.[0];
}

/** Username dari nama pelanggan, mis. "Budi Santoso" -> budisantoso; kembar diberi angka. */
async function freeUsername(conn, customer) {
    const base = String(customer.name || '').normalize('NFKD').toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 16)
        || `pelanggan${customer.id}`;
    for (let n = 1; n <= 50; n++) {
        const name = n === 1 ? base : `${base}${n}`;
        const taken = await dbGet('SELECT 1 FROM subscriber_vouchers WHERE username = ?', [name]);
        if (!taken && !(await findUser(conn, name))) return name;
    }
    return `${base}${customer.id}${random(2)}`;
}

/** Ganti username acak versi awal (p<id>xxx) menjadi nama pelanggan; password tetap. */
async function renameOld(conn, row, customer) {
    if (!new RegExp(`^p${customer.id}[a-z2-9]{3}$`).test(row.username)) return;
    const username = await freeUsername(conn, customer);
    const user = await findUser(conn, row.username);
    if (user && user.comment === comment(customer.id)) {
        await kick(conn, row.username);
        await conn.write('/ip/hotspot/user/set', [`=.id=${user['.id']}`, `=name=${username}`]);
    }
    await dbRun('UPDATE subscriber_vouchers SET username = ? WHERE customer_id = ?', [username, customer.id]);
    row.username = username;
}

const view = (row, active) => ({ username: row.username, password: row.password, active });

/** Untuk dasbor pelanggan. Tidak menghubungi router. */
async function status(customer) {
    await ensureSchema();
    const row = await dbGet('SELECT * FROM subscriber_vouchers WHERE customer_id = ?', [customer.id]);
    const active = customer.status === 'active';
    return {
        available: Boolean(row || profileName()),
        eligible: active,
        voucher: row ? view(row, active) : null,
    };
}

/** Buat voucher pelanggan, atau pasang ulang yang sudah ada bila hilang dari router. */
function generate(customer) {
    return serial(async () => {
        await ensureSchema();
        if (customer.status !== 'active') {
            throw new VoucherError(403, 'Voucher gratis hanya untuk pelanggan aktif. Selesaikan tagihan Anda terlebih dahulu.');
        }
        if (!profileName()) throw new VoucherError(409, 'Voucher gratis belum diaktifkan oleh admin.');
        const conn = await connect(customer.router_id);

        let row = await dbGet('SELECT * FROM subscriber_vouchers WHERE customer_id = ?', [customer.id]);
        let created = false;
        if (!row) {
            row = {
                customer_id: customer.id,
                router_id: customer.router_id || null,
                username: await freeUsername(conn, customer),
                password: random(6),
            };
            await dbRun('INSERT INTO subscriber_vouchers (customer_id, router_id, username, password) VALUES (?, ?, ?, ?)',
                [row.customer_id, row.router_id, row.username, row.password]);
            created = true;
        }
        try {
            if (!created) await renameOld(conn, row, customer);
            await apply(conn, row, true, await findUser(conn, row.username));
        } catch (e) {
            if (created) await dbRun('DELETE FROM subscriber_vouchers WHERE customer_id = ?', [customer.id]);
            if (e.status) throw e;
            logger.error(`[VOUCHER-GRATIS] gagal memasang voucher pelanggan ${customer.id}: ${e.message}`);
            throw new VoucherError(502, 'Voucher gagal dipasang di router. Coba lagi nanti.');
        }
        return view(row, true);
    });
}

/** Samakan semua akun dengan status pelanggan terkini. */
function sync() {
    return serial(async () => {
        await ensureSchema();
        const rows = await dbAll(`SELECT v.*, c.id AS cid, c.status AS customer_status
            FROM subscriber_vouchers v LEFT JOIN customers c ON c.id = v.customer_id`);
        const result = { checked: 0, removed: 0, failed: 0 };
        const byRouter = new Map();
        for (const row of rows) byRouter.set(row.router_id, [...(byRouter.get(row.router_id) || []), row]);

        for (const [routerId, group] of byRouter) {
            let conn, users;
            try {
                conn = await connect(routerId);
                users = new Map((await conn.write('/ip/hotspot/user/print')).map((u) => [u.name, u]));
            } catch (e) {
                result.failed += group.length;
                logger.warn(`[VOUCHER-GRATIS] router tidak terjangkau, dicoba lagi nanti: ${e.message}`);
                continue;
            }
            for (const row of group) {
                try {
                    const user = users.get(row.username);
                    if (row.cid === null) { // pelanggan sudah dihapus
                        if (user && user.comment === comment(row.customer_id)) {
                            await kick(conn, row.username);
                            await conn.write('/ip/hotspot/user/remove', [`=.id=${user['.id']}`]);
                        }
                        await dbRun('DELETE FROM subscriber_vouchers WHERE customer_id = ?', [row.customer_id]);
                        result.removed++;
                    } else {
                        await apply(conn, row, row.customer_status === 'active', user);
                        result.checked++;
                    }
                } catch (e) {
                    result.failed++;
                    logger.warn(`[VOUCHER-GRATIS] pelanggan ${row.customer_id}: ${e.message}`);
                }
            }
        }
        return result;
    });
}

let timer = null;
function start() {
    if (timer) return;
    const tick = () => sync().catch((e) => logger.error(`[VOUCHER-GRATIS] sinkronisasi gagal: ${e.message}`));
    timer = setInterval(tick, SYNC_MS);
    timer.unref();
}

module.exports = { PROFILE_KEY, profileName, status, generate, sync, start, VoucherError };
