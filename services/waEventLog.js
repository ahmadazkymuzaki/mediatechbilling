/**
 * Log WhatsApp permanen (tabel wa_event_log di SQLite) untuk analisis masalah: pesan masuk, pesan keluar,
 * keputusan bot (dilewati/dibalas), koneksi, peringatan dan error. Bertahan saat aplikasi direstart.
 * Tabel dibuat dengan CREATE TABLE IF NOT EXISTS (tidak menyentuh tabel lain). Retensi 14 hari dan maksimal 50.000 baris.
 * Penulisan tidak pernah memblokir atau menggagalkan alur pesan: antrean serial, kegagalan ditelan.
 */
const RETENTION_DAYS = 14;
const MAX_ROWS = 50000;
const MAX_PENDING = 2000;
const TEXT_LIMIT = 1000;

const deps = { db: null, now: () => Date.now() };
function db() { return deps.db || require('./dbService'); }

let ready = null;
let chain = Promise.resolve();
let pending = 0;

function init() {
    if (!ready) {
        ready = (async () => {
            await db().dbRun(`CREATE TABLE IF NOT EXISTS wa_event_log (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                at INTEGER NOT NULL,
                level TEXT NOT NULL DEFAULT 'info',
                kind TEXT NOT NULL,
                peer TEXT,
                text TEXT
            )`);
            await db().dbRun('CREATE INDEX IF NOT EXISTS idx_wa_event_log_at ON wa_event_log(at)');
            await db().dbRun('CREATE INDEX IF NOT EXISTS idx_wa_event_log_kind ON wa_event_log(kind, id)');
            await prune();
        })().catch((e) => { ready = null; throw e; });
    }
    return ready;
}

async function prune() {
    const cutoff = deps.now() - RETENTION_DAYS * 86400000;
    await db().dbRun('DELETE FROM wa_event_log WHERE at < ?', [cutoff]);
    await db().dbRun('DELETE FROM wa_event_log WHERE id <= (SELECT MAX(id) FROM wa_event_log) - ?', [MAX_ROWS]);
}

/** Sandi yang diketik pelanggan tidak boleh tersimpan di log. */
function redact(text) {
    return String(text == null ? '' : text)
        .replace(/((?:kata\s*sandi|password|passwd|sandi|pass|pw)(?:\s+(?:wifi|wi-fi|baru|nya|jadi|menjadi|ke|adalah|saya|aku|ganti|diganti))*\s*[:=]?\s*)(?!\[disembunyikan\])\S+/gi, '$1[disembunyikan]')
        .slice(0, TEXT_LIMIT);
}

function peerOf(jid) {
    const s = String(jid || '');
    return s.includes('@') ? s.split('@')[0] + (s.endsWith('@g.us') ? ' (grup)' : '') : s;
}

/** Ringkas isi pesan WhatsApp menjadi teks log: teks asli, atau penanda jenis media + keterangan. */
function describeContent(message) {
    let m = message && message.message;
    while (m && (m.ephemeralMessage || m.viewOnceMessage || m.viewOnceMessageV2 || m.documentWithCaptionMessage)) {
        m = (m.ephemeralMessage || m.viewOnceMessage || m.viewOnceMessageV2 || m.documentWithCaptionMessage).message;
    }
    if (!m) return '';
    if (m.conversation) return m.conversation;
    if (m.extendedTextMessage) return m.extendedTextMessage.text || '';
    if (m.imageMessage) return `[gambar] ${m.imageMessage.caption || ''}`.trim();
    if (m.videoMessage) return `[video] ${m.videoMessage.caption || ''}`.trim();
    if (m.documentMessage) return `[dokumen] ${m.documentMessage.caption || m.documentMessage.fileName || ''}`.trim();
    if (m.audioMessage) return '[pesan suara]';
    if (m.stickerMessage) return '[stiker]';
    if (m.locationMessage) return '[lokasi]';
    if (m.contactMessage) return '[kontak]';
    if (m.buttonsResponseMessage || m.listResponseMessage || m.templateButtonReplyMessage) return '[balasan tombol]';
    return `[${Object.keys(m)[0] || 'pesan'}]`;
}

/** Isi pesan keluar dari argumen sock.sendMessage(jid, content). */
function describeOutgoing(content) {
    if (!content) return '';
    if (typeof content.text === 'string') return content.text;
    if (content.image) return `[gambar] ${content.caption || ''}`.trim();
    if (content.document) return `[dokumen] ${content.fileName || content.caption || ''}`.trim();
    if (content.video) return `[video] ${content.caption || ''}`.trim();
    if (content.audio) return '[pesan suara]';
    return `[${Object.keys(content)[0] || 'pesan'}]`;
}

/**
 * kind: in | out | skip | conn | baileys | sys ; level: info | warn | error.
 * Mengembalikan promise yang selalu resolve (aman di-await atau diabaikan).
 */
function log(kind, level, text, peer) {
    if (pending >= MAX_PENDING) return Promise.resolve();
    pending += 1;
    const row = [deps.now(), String(level || 'info'), String(kind), peer ? peerOf(peer) : null, redact(text)];
    chain = chain.then(async () => {
        await init();
        await db().dbRun('INSERT INTO wa_event_log (at, level, kind, peer, text) VALUES (?,?,?,?,?)', row);
    }).catch(() => {}).then(() => { pending -= 1; });
    return chain;
}

const KIND_FILTERS = { in: ['in'], out: ['out'], conn: ['conn'], skip: ['skip'], baileys: ['baileys'] };

/** Baca log. Filter: kind (in/out/conn/skip/baileys/problem), q (cari di nomor/isi), beforeId untuk halaman berikutnya. */
async function query({ kind = '', q = '', limit = 100, beforeId = 0 } = {}) {
    await init();
    const where = []; const params = [];
    if (kind === 'problem') where.push("level IN ('warn','error')");
    else if (KIND_FILTERS[kind]) { where.push('kind = ?'); params.push(kind); }
    const term = String(q || '').trim().slice(0, 80);
    if (term) {
        const like = `%${term.replace(/[\\%_]/g, (c) => '\\' + c)}%`;
        where.push("(text LIKE ? ESCAPE '\\' OR peer LIKE ? ESCAPE '\\')");
        params.push(like, like);
    }
    if (Number(beforeId) > 0) { where.push('id < ?'); params.push(Number(beforeId)); }
    const lim = Math.max(1, Math.min(Number(limit) || 100, 300));
    return db().dbAll(`SELECT id, at, level, kind, peer, text FROM wa_event_log ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY id DESC LIMIT ?`, [...params, lim]);
}

async function stats() {
    await init();
    const row = await db().dbGet('SELECT COUNT(*) AS total, MIN(at) AS oldest FROM wa_event_log');
    return { total: row ? row.total : 0, oldestAt: row && row.oldest ? new Date(row.oldest).toISOString() : null, retentionDays: RETENTION_DAYS };
}

function startPruneTimer() {
    const t = setInterval(() => { init().then(prune).catch(() => {}); }, 6 * 3600 * 1000);
    if (t.unref) t.unref();
    return t;
}

function reset() { ready = null; chain = Promise.resolve(); pending = 0; }

module.exports = { log, query, stats, init, prune, redact, describeContent, describeOutgoing, peerOf, startPruneTimer, deps, reset, RETENTION_DAYS, MAX_ROWS };
