/**
 * Memindahkan URL ACS di modem ke alamat lokal, bertahap. Salah alamat membuat modem lepas dari ACS,
 * jadi: satu modem uji dulu, lalu paling banyak 10 sekaligus, dan berhenti selama ada yang belum kembali.
 * Berhasil = modem melapor lagi SETELAH laporan yang menerima perintah.
 */
const dbService = require('../dbService');
const client = require('./client');
const { ensureSchema } = require('./schema');

const BATCH = 10;
const MAX_INTERVAL = 900; // dengan jeda lapor lebih panjang, hasilnya baru ketahuan berjam-jam
const fail = (message, status = 400) => Object.assign(new Error(message), { status });
const where = (url) => { try { return new URL(url).host; } catch (_) { return url; } };

/** Dipanggil setelah sinkron berhasil. */
async function track(now = new Date()) {
    await ensureSchema();
    const rows = await dbService.dbAll(`SELECT m.*, d.last_inform, u.url, i.seconds FROM acsl_move m
        JOIN acsl_device d ON d.sn = m.sn LEFT JOIN acsl_url u ON u.sn = m.sn LEFT JOIN acsl_interval i ON i.sn = m.sn WHERE m.state IN ('waiting', 'lost')`);
    for (const r of rows) {
        const reported = r.last_inform && new Date(r.last_inform) > new Date(r.sent_at) ? r.last_inform : null;
        let first = r.first_inform, state = r.state;
        if (reported && !first) first = reported;
        else if (reported && reported !== first) state = r.url && where(r.url) !== where(r.new_url) ? 'rejected' : 'ok';
        const limit = (2 * (r.seconds || MAX_INTERVAL) + 900) * 1000;
        if (state === 'waiting' && now - new Date(first || r.sent_at) > limit) state = 'lost';
        if (first !== r.first_inform || state !== r.state) await dbService.dbRun('UPDATE acsl_move SET first_inform = ?, state = ? WHERE sn = ?', [first, state, r.sn]);
    }
}

async function candidates(target) {
    const rows = await dbService.dbAll(`SELECT d.sn, d.pppoe, d.online, u.url, i.seconds, c.name FROM acsl_device d
        LEFT JOIN acsl_url u ON u.sn = d.sn LEFT JOIN acsl_interval i ON i.sn = d.sn
        LEFT JOIN acsl_link l ON l.sn = d.sn LEFT JOIN customers c ON c.id = l.customer_id
        WHERE d.missing = 0 AND NOT EXISTS (SELECT 1 FROM acsl_move m WHERE m.sn = d.sn) ORDER BY d.sn`);
    const known = rows.filter((r) => r.url);
    const other = known.filter((r) => where(r.url) !== where(target));
    return {
        total: rows.length, unknown: rows.length - known.length, local: known.length - other.length, other: other.length,
        // hanya yang online dan berjeda lapor pendek: hasilnya cepat ketahuan
        ready: other.filter((r) => r.online && r.seconds && r.seconds <= MAX_INTERVAL),
        slow: other.filter((r) => !r.seconds || r.seconds > MAX_INTERVAL).length
    };
}

async function overview() {
    await ensureSchema();
    const { url: target } = await client.acsTarget();
    const c = await candidates(target);
    const moves = await dbService.dbAll(`SELECT m.sn, m.old_url, m.state, m.sent_at, c.name FROM acsl_move m
        LEFT JOIN acsl_link l ON l.sn = m.sn LEFT JOIN customers c ON c.id = l.customer_id ORDER BY m.state = 'ok', m.sent_at DESC LIMIT 200`);
    const count = (state) => moves.filter((m) => m.state === state).length;
    const moved = (await dbService.dbGet("SELECT COUNT(*) n FROM acsl_move WHERE state = 'ok'")).n;
    const blocked = count('waiting') ? 'Menunggu modem yang sedang dipindahkan melapor kembali.'
        : count('lost') || count('rejected') ? 'Ada modem yang tidak kembali atau menolak. Periksa dulu, lalu tandai selesai.' : '';
    return {
        target, total: c.total, unknown: c.unknown, local: c.local, other: c.other, slow: c.slow, moved, blocked,
        batch: moved ? BATCH : 1,
        ready: c.ready.slice(0, 20).map((r) => ({ sn: r.sn, name: r.name || r.pppoe || '', url: r.url })),
        readyCount: c.ready.length,
        moves
    };
}

/** sn: satu modem pilihan admin; tanpa sn: kelompok berikutnya. */
async function move(actor, sn) {
    const o = await overview();
    if (o.blocked) throw fail(o.blocked, 409);
    const c = await candidates(o.target);
    const list = sn ? c.ready.filter((r) => r.sn === sn) : c.ready.slice(0, o.batch);
    if (!list.length) throw fail('Tidak ada modem yang siap dipindahkan.', 409);
    // dicatat sebelum dikirim, supaya perintah yang jawabannya hilang tetap dipantau
    const sent = new Date().toISOString();
    for (const r of list) await dbService.dbRun("INSERT INTO acsl_move (sn, old_url, new_url, sent_at, state, actor) VALUES (?,?,?,?,'waiting',?)", [r.sn, r.url, o.target, sent, actor]);
    const reply = await client.acsMove(list.map((r) => r.sn));
    const queued = new Set((reply.results || []).filter((x) => x.status === 'queued').map((x) => x.sn));
    for (const r of list) if (!queued.has(r.sn)) await dbService.dbRun('DELETE FROM acsl_move WHERE sn = ?', [r.sn]);
    return { queued: queued.size, skipped: list.length - queued.size };
}

/** Admin sudah menangani modem yang bermasalah. */
async function dismiss(sn) {
    await ensureSchema();
    const r = await dbService.dbRun("DELETE FROM acsl_move WHERE sn = ? AND state IN ('lost', 'rejected')", [String(sn || '')]);
    if (r && r.changes === 0) throw fail('Modem itu tidak sedang bermasalah.', 404);
}

module.exports = { track, overview, move, dismiss, read: () => client.acsRead() };
