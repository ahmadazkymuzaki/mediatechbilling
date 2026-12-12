/**
 * Balasan otomatis bot berbasis kata kunci (tabel bot_auto_replies).
 * Dijalankan SEBELUM AI untuk pelanggan: gratis, pasti, dan konsisten.
 */
const TYPES = ['exact', 'starts_with', 'contains'];
const fail = (message) => Object.assign(new Error(message), { status: 400 });

const normalize = (value) => String(value ?? '').normalize('NFKC').toLowerCase().replace(/[\s\u00A0]+/g, ' ').trim();
// pesan "Halo!" atau "halo kak." tetap dikenali: tanda baca di ujung dibuang
const cleanText = (value) => normalize(value).replace(/[\s.!?,;:~]+$/u, '');
const escapeRegex = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const WORD = '[\\p{L}\\p{N}]';

/** Kata kunci cocok sebagai kata utuh: "halo" tidak cocok dengan "shalom". */
function hasKeyword(text, keyword) {
    const start = new RegExp(`${WORD}$`, 'u').test(keyword) ? `(?!${WORD})` : '';
    const before = new RegExp(`^${WORD}`, 'u').test(keyword) ? `(?<!${WORD})` : '';
    return new RegExp(`${before}${escapeRegex(keyword)}${start}`, 'u').test(text);
}

function validate(input = {}) {
    const keyword = normalize(input.keyword);
    const responseText = String(input.response_text ?? '').trim();
    const matchType = String(input.match_type || 'exact').trim();
    if (!keyword) throw fail('Keyword tidak boleh kosong.');
    if (!responseText) throw fail('Teks balasan tidak boleh kosong.');
    if (!TYPES.includes(matchType)) throw fail('Tipe pencocokan harus exact, starts_with, atau contains.');
    if (keyword.length > 100) throw fail('Keyword maksimal 100 karakter.');
    if (matchType !== 'exact' && keyword.length < 3) throw fail('Keyword untuk tipe "mengandung" atau "diawali" minimal 3 karakter, supaya tidak cocok dengan terlalu banyak pesan.');
    if (responseText.length > 2000) throw fail('Teks balasan maksimal 2000 karakter.');
    return { keyword, response_text: responseText, match_type: matchType };
}

const RANK = { exact: 0, starts_with: 1, contains: 2 };

/**
 * Pilih balasan yang paling spesifik: exact, lalu diawali, lalu mengandung; kata kunci lebih panjang dulu.
 * @param complaint true bila pesan berisi keluhan: tipe "mengandung" dilewati agar keluhan sampai ke AI.
 */
function findReply(replies, text, { complaint = false } = {}) {
    const message = cleanText(text);
    if (!message) return null;
    const candidates = (replies || []).filter((r) => r && Number(r.is_active) !== 0 && normalize(r.keyword));
    const ordered = [...candidates].sort((a, b) => (RANK[a.match_type] ?? 9) - (RANK[b.match_type] ?? 9)
        || normalize(b.keyword).length - normalize(a.keyword).length || a.id - b.id);
    for (const reply of ordered) {
        const keyword = cleanText(reply.keyword);
        if (reply.match_type === 'exact' && message === keyword) return reply;
        if (reply.match_type === 'starts_with' && message.startsWith(keyword) && hasKeyword(message.slice(0, keyword.length + 1), keyword)) return reply;
        if (reply.match_type === 'contains' && !complaint && hasKeyword(message, keyword)) return reply;
    }
    return null;
}

/** Cari balasan untuk satu pesan (memuat tabel; kecil, jadi aman per pesan). */
async function match(text) {
    const replies = await require('./dbService').dbAll('SELECT * FROM bot_auto_replies WHERE is_active = 1 ORDER BY id');
    return findReply(replies, text, { complaint: require('./aiDiagnosis').needsNetworkCheck(text) });
}

module.exports = { TYPES, normalize, cleanText, validate, findReply, match, hasKeyword };
