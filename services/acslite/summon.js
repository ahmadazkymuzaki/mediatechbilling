/** Panggil satu modem sekarang untuk memastikan aktif atau tidak. Tidak mengubah konfigurasi. */
const crypto = require('crypto');
const dbService = require('../dbService');
const client = require('./client');
const { ensureSchema } = require('./schema');

const WAIT_MS = Number(process.env.ACSLITE_SUMMON_WAIT_MS ?? 4000);

/** true/false bila MikroTik menjawab, null bila tidak bisa dipastikan. */
async function pppoeActive(username) {
    if (!username) return null;
    try {
        const mikrotik = require('../../config/mikrotik');
        const r = await Promise.race([mikrotik.getActivePPPoEConnections(), new Promise((res) => setTimeout(() => res(null), 5000).unref())]);
        // daftar kosong juga muncul saat semua router gagal dihubungi
        if (!r || !r.success || !r.data.length) return null;
        const name = username.trim().toLowerCase();
        return r.data.some((c) => String(c.name || '').toLowerCase() === name);
    } catch (_) { return null; }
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
    // sesi PPPoE lebih bisa dipercaya daripada jawaban 401: IP lama bisa sudah dipakai perangkat lain
    const active = answered || session === true || (session === null && rejected) ? true : session === false ? false : null;
    return { active, answered, rejected, pppoe: session, lastInform };
}

module.exports = { summon };
