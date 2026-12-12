/**
 * Penampung log WhatsApp di memori (200 baris terakhir) agar bisa dibaca dari halaman admin tanpa membuka server.
 * Menerima keluaran pino milik Baileys (JSON per baris) dan catatan pemantau pesan masuk.
 * Nomor telepon disamarkan; tidak ada kredensial yang dicatat Baileys pada level warn ke atas.
 */
const MAX = 200;
const LEVELS = { 10: 'trace', 20: 'debug', 30: 'info', 40: 'warn', 50: 'error', 60: 'fatal' };
const lines = [];
let sink = null; // (kind, level, text) -> disimpan permanen oleh waEventLog
function setSink(fn) { sink = typeof fn === 'function' ? fn : null; }

function mask(text) {
    return String(text).replace(/\b(\d{4})\d{4,}(@[a-z.]+)?/g, (_m, head, dom) => `${head}***${dom || ''}`);
}

function push(level, message, at = Date.now(), kind = 'baileys') {
    if (sink) { try { sink(kind, String(level), String(message)); } catch (_) {} }
    lines.push({ at: new Date(at).toISOString(), level: String(level), text: mask(message).slice(0, 400) });
    if (lines.length > MAX) lines.splice(0, lines.length - MAX);
}

function fromPino(chunk) {
    for (const raw of String(chunk).split('\n')) {
        if (!raw.trim()) continue;
        try {
            const o = JSON.parse(raw);
            const err = o.err && (o.err.message || o.err.type) ? ` | ${o.err.message || o.err.type}` : '';
            push(LEVELS[o.level] || 'info', `${o.msg || ''}${err}`, o.time);
        } catch (_) {
            push('info', raw);
        }
    }
}

/** Aliran untuk pino: disalin ke buffer, lalu diteruskan ke stdout (PM2) seperti biasa. */
const stream = { write(chunk) { try { fromPino(chunk); } catch (_) {} try { process.stdout.write(chunk); } catch (_) {} } };

function recent(n = 100) { return lines.slice(-Math.max(1, Math.min(n, MAX))).reverse(); }
function clear() { lines.length = 0; }

module.exports = { push, recent, clear, stream, mask, setSink };
