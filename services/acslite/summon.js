/** Panggil satu modem sekarang untuk memastikan aktif atau tidak. Tidak mengubah konfigurasi. */
const crypto = require('crypto');
const dbService = require('../dbService');
const client = require('./client');
const { ensureSchema } = require('./schema');

const WAIT_MS = Number(process.env.ACSLITE_SUMMON_WAIT_MS ?? 4000);
const norm = (s) => String(s || '').trim().toLowerCase();

/** Nama sesi PPPoE yang aktif di MikroTik (huruf kecil), atau null bila tidak bisa dipastikan. */
async function activeSessions(waitMs = 5000) {
    try {
        const mikrotik = require('../../config/mikrotik');
        const r = await Promise.race([mikrotik.getActivePPPoEConnections(), new Promise((res) => setTimeout(() => res(null), waitMs).unref())]);
        // daftar kosong juga muncul saat semua router gagal dihubungi
        if (!r || !r.success || !r.data.length) return null;
        return new Set(r.data.map((c) => norm(c.name)));
    } catch (_) { return null; }
}

/** true/false bila MikroTik menjawab, null bila tidak bisa dipastikan. */
async function pppoeActive(username) {
    if (!username) return null;
    const set = await activeSessions();
    return set ? set.has(norm(username)) : null;
}

/** Modem lain dengan PPPoE sama atau milik pelanggan yang sama, yang melapor lebih baru dari modem ini. */
async function newerDevice(sn, pppoe, lastInform) {
    const row = await dbService.dbGet(`SELECT s.sn FROM acsl_device s WHERE s.sn != ? AND s.missing = 0 AND s.last_inform > ?
        AND ((? != '' AND s.pppoe = ? COLLATE NOCASE) OR s.sn IN (SELECT l2.sn FROM acsl_link l2 WHERE l2.customer_id = (SELECT customer_id FROM acsl_link WHERE sn = ?)))
        ORDER BY s.last_inform DESC LIMIT 1`, [sn, lastInform || '', pppoe || '', pppoe || '', sn]);
    return row ? row.sn : null;
}

async function summon(sn, { pppoe = pppoeActive } = {}) {
    await ensureSchema();
    const d = await dbService.dbGet(`SELECT d.sn, d.pppoe, d.last_inform, c.pppoe_username FROM acsl_device d
        LEFT JOIN acsl_link l ON l.sn = d.sn LEFT JOIN customers c ON c.id = l.customer_id WHERE d.sn = ?`, [sn]);
    if (!d) throw Object.assign(new Error('Perangkat tidak dikenal.'), { status: 404 });
    const [call, session] = await Promise.all([client.action(sn, 'summon', {}, crypto.randomUUID()), pppoe(d.pppoe || d.pppoe_username)]);
    const answered = !!(call && call.answered), rejected = !!(call && call.rejected);

    let lastInform = d.last_inform;
    if (answered) {
        await new Promise((r) => setTimeout(r, WAIT_MS));
        const fresh = await client.device(sn).catch(() => null);
        if (fresh && fresh.lastInform) {
            lastInform = fresh.lastInform;
            await dbService.dbRun('UPDATE acsl_device SET online = ?, seen = 1, last_inform = ? WHERE sn = ?', [fresh.online ? 1 : 0, lastInform, sn]);
        }
    }
    // modem pengganti memakai PPPoE yang sama: sesi aktif itu milik modem yang lebih baru, bukan modem ini
    const newer = answered ? null : await newerDevice(d.sn, d.pppoe, lastInform);
    // sesi PPPoE lebih bisa dipercaya daripada jawaban 401: IP lama bisa sudah dipakai perangkat lain
    const active = answered ? true : newer ? false
        : session === true || (session === null && rejected) ? true : session === false ? false : null;
    return { active, answered, rejected, pppoe: session, lastInform, newerSn: newer };
}

/**
 * Untuk daftar perangkat: modem yang offline menurut ACS diberi tanda sesi PPPoE-nya (true/false/null).
 * Satu kali baca daftar sesi untuk satu halaman; MikroTik yang lambat tidak menahan halaman lebih dari 4 detik.
 */
async function annotate(items, { sessions = () => activeSessions(4000) } = {}) {
    const need = items.filter((i) => i.seen && !i.online && !i.missing && (i.pppoe || i.pppoe_username));
    if (!need.length) return items;
    const set = await sessions().catch(() => null);
    return items.map((i) => (need.includes(i) ? { ...i, session: set ? set.has(norm(i.pppoe || i.pppoe_username)) : null } : i));
}

module.exports = { summon, annotate, activeSessions };
