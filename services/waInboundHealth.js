/**
 * Kesehatan pesan masuk WhatsApp.
 * Gejala yang dideteksi: soket tetap "connected" dan pesan keluar terkirim, tetapi pesan masuk tidak bisa didekripsi
 * (kunci sesi tidak sinkron) sehingga datang tanpa isi dan tidak pernah sampai ke bot.
 * Layanan ini hanya menghitung; tindakan (sambung ulang, peringatan) dilakukan pemanggil.
 */
const CIPHERTEXT_STUB = 2; // proto WebMessageInfo.StubType.CIPHERTEXT: "menunggu pesan ini"

const cfg = { windowMs: 10 * 60 * 1000, threshold: 3, healCooldownMs: 15 * 60 * 1000, alertAfterHeals: 2, alertWindowMs: 60 * 60 * 1000 };
const state = { lastOkAt: null, lastBadAt: null, bad: [], totalBad: 0, healAt: [], lastHealAt: 0 };

function reset() {
    Object.assign(state, { lastOkAt: null, lastBadAt: null, bad: [], totalBad: 0, healAt: [], lastHealAt: 0 });
}

/** 'ok' bila ada isi, 'undecryptable' bila gagal dibuka, null untuk selainnya (status sistem, pesan sendiri). */
function classify(message) {
    if (!message || !message.key || message.key.fromMe) return null;
    if (message.message) return 'ok';
    const jid = String(message.key.remoteJid || '');
    if (jid === 'status@broadcast' || jid.endsWith('@broadcast') || jid.endsWith('@newsletter')) return null;
    if (message.messageStubType === CIPHERTEXT_STUB) return 'undecryptable';
    return null;
}

function record(message, now = Date.now()) {
    const kind = classify(message);
    if (kind === 'ok') {
        state.lastOkAt = now;
        state.bad = []; // satu pesan terbaca = kunci masih berfungsi
    } else if (kind === 'undecryptable') {
        state.lastBadAt = now;
        state.totalBad += 1;
        state.bad = state.bad.filter((t) => now - t <= cfg.windowMs);
        state.bad.push(now);
    }
    return kind;
}

/** Perlu sambung ulang? Tiga kegagalan beruntun dalam 10 menit, dan tidak lebih sering dari satu kali per 15 menit. */
function shouldHeal(now = Date.now()) {
    const recent = state.bad.filter((t) => now - t <= cfg.windowMs);
    return recent.length >= cfg.threshold && now - state.lastHealAt >= cfg.healCooldownMs;
}

/** Catat bahwa pemulihan dijalankan; true bila sudah berulang sehingga admin perlu diberi tahu. */
function markHeal(now = Date.now()) {
    state.lastHealAt = now;
    state.bad = [];
    state.healAt = state.healAt.filter((t) => now - t <= cfg.alertWindowMs);
    state.healAt.push(now);
    return state.healAt.length >= cfg.alertAfterHeals;
}

function snapshot() {
    const iso = (t) => (t ? new Date(t).toISOString() : null);
    return { lastIncomingOkAt: iso(state.lastOkAt), lastUndecryptableAt: iso(state.lastBadAt), undecryptableTotal: state.totalBad, healCount: state.healAt.length };
}

module.exports = { CIPHERTEXT_STUB, cfg, classify, record, shouldHeal, markHeal, snapshot, reset };
