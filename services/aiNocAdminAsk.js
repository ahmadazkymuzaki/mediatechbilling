/**
 * Bot bertanya ke admin saat gangguan massal terdeteksi, menangkap balasan "#<kasus> <penyebab>", lalu
 * menyediakan penyebab itu untuk balasan ke pelanggan dan pesan pulih.
 *
 * Aman: satu kasus per cakupan (bukan per pelanggan) dengan jeda ulang; bot tidak menunggu admin (tanpa balasan,
 * pelanggan dilayani dengan teks netral); teks admin dibersihkan (tanpa IP/MAC/kredensial/nomor telepon) dan
 * dipotong sebelum masuk ke prompt LLM. Hanya balasan dari nomor admin yang diterima.
 */
const logger = require('../config/logger');

const deps = { store: null, config: null, now: () => Date.now(), send: null, adminNumbers: null, isAdmin: null };
const store = () => deps.store || require('./nocAiStore');
const config = () => (deps.config ? deps.config() : require('./nocAiConfig').get());

const REASON_MAX = 160;
const ANSWER_VALID_MS = 24 * 3600 * 1000;
const REMIND_WINDOW_MS = 6 * 3600 * 1000;
const locks = new Map();

const KIND = {
    PON_AREA_POWER_OUTAGE: 'indikasi pemadaman listrik massal',
    PON_MASS_FIBER_DISRUPTION: 'indikasi gangguan jalur fiber',
    ODP_CLUSTER_DISRUPTION: 'indikasi gangguan titik distribusi (ODP)',
    CONFIRMED_FNMS_OUTAGE: 'outage terkonfirmasi di FNMS',
    SINGLE_OLT_OUTAGE: 'satu OLT tidak terbaca',
    MULTI_OLT_BACKBONE_OUTAGE: 'beberapa OLT putus bersamaan (indikasi backbone)',
    BRANCH_ROUTER_DOWN: 'router cabang offline',
    METRO_DOWN: 'jaringan pusat bermasalah',
    METRO_BACKUP_MODE: 'jaringan pusat memakai jalur cadangan'
};

/** Kunci cakupan yang sama untuk pengawas dan kasus: pelanggan satu PON/ODP/OLT berbagi satu kasus. */
function scopeKeyOf(v, t = {}) {
    if (!v) return null;
    if (v.scope === 'pon') return `pon:${t.olt || ''}|${t.pon || ''}`;
    if (v.scope === 'odp') return `odp:${t.odp || ''}`;
    if (/olt/i.test(v.scope || '') || /OLT/.test(v.code || '')) return `olt:${t.olt || ''}`;
    return String(v.scope || v.code);
}

function labelOf(v, t = {}) {
    const parts = [];
    if (t.olt) parts.push(`OLT ${t.olt}`);
    if (v.scope === 'pon' && t.pon) parts.push(`PON ${t.pon}`);
    if (v.scope === 'odp' && t.odp) parts.push(`ODP ${t.odp}`);
    return parts.join(' · ') || String(v.scope || '');
}

function sanitize(text) {
    let s = String(text == null ? '' : text);
    try { s = require('./aiNocCorrelationService').scrub(s); } catch (_) { /* tetap lanjut dengan pembersihan dasar */ }
    return s
        .replace(/[\u0000-\u001f\u007f`{}<>\[\]]/g, ' ')
        .replace(/\b\d{1,3}(?:\.\d{1,3}){3}\b/g, '')
        .replace(/\+?\d[\d\s-]{7,}\d/g, '')
        .replace(/\s+/g, ' ').trim().slice(0, REASON_MAX);
}

function admins() {
    const list = deps.adminNumbers ? deps.adminNumbers() : require('../config/pppoe-notifications').getAdminNumbers();
    return [...new Set((Array.isArray(list) ? list : []).map((n) => String(n || '').trim()).filter(Boolean))];
}
const sendWa = (to, text) => (deps.send ? deps.send(to, text) : require('../config/sendMessage').sendMessage(to, text, { kind: 'noc_admin_ask' }));
const isAdminNumber = (n) => (deps.isAdmin ? deps.isAdmin(n) : require('../config/whatsapp').isAdminNumber(n));

function askText(inc, v, label) {
    return `🔔 *Deteksi Gangguan Massal* (#${inc.id})\n\nIndikasi: ${KIND[v.code] || v.code}\nCakupan: ${label}\nPelanggan yang sudah mengeluh: ${inc.affected}\n\nApa penyebabnya? Balas dengan format:\n#${inc.id} <penyebab>\n\nContoh: #${inc.id} listrik PLN padam di area ini\n\nBalas "#${inc.id} abaikan" bila ini bukan gangguan. Bila belum dibalas, bot melayani pelanggan dengan jawaban umum tanpa menyebut penyebab.`;
}

/** Dipanggil saat pelanggan mengeluh dan vonis massal terdeteksi. Aman dipanggil berulang. */
async function onMassVerdict({ noc, now = deps.now() }) {
    const cfg = config();
    if (!cfg.enabled || !cfg.admin_ask.enabled || !noc || !noc.verdict || !noc.verdict.mass) return { asked: false };
    const v = noc.verdict, t = noc.topologi || {};
    const key = scopeKeyOf(v, t);
    if (!key) return { asked: false };
    while (locks.has(key)) await locks.get(key).catch(() => {});
    const job = (async () => {
        const st = store();
        const last = await st.latestIncident(key);
        if (last && last.status !== 'closed' && now - Date.parse(last.asked_at) < cfg.admin_ask.cooldown_minutes * 60000) {
            await st.bumpIncident(last.id);
            return { asked: false, incidentId: last.id };
        }
        const label = labelOf(v, t);
        const id = await st.createIncident({ scopeKey: key, verdictCode: v.code, scope: v.scope, label, now });
        const inc = { id, affected: 1 };
        const to = admins();
        let sent = 0;
        for (const n of to) { try { if (await sendWa(n, askText(inc, v, label))) sent++; } catch (e) { logger.warn(`[NOC-AI] gagal tanya admin: ${e.message}`); } }
        if (!sent) logger.warn(`[NOC-AI] kasus #${id} dibuat tetapi tidak ada admin yang terjangkau`);
        return { asked: sent > 0, incidentId: id, sent };
    })();
    locks.set(key, job);
    try { return await job; } finally { locks.delete(key); }
}

/** Balasan admin "#<kasus> <penyebab>". Mengembalikan true bila pesan ini milik fitur ini (sudah ditangani). */
async function handleAdminReply({ senderNumber, text }) {
    const m = /^\s*#(\d{1,9})\s+([\s\S]{2,500})$/.exec(String(text || ''));
    if (!m) return false;
    if (!isAdminNumber(senderNumber)) return false;
    const st = store();
    const inc = await st.getIncident(Number(m[1]));
    if (!inc) return false; // bukan nomor kasus kami: biarkan perintah admin lain memprosesnya
    const body = m[2].trim();
    if (/^(abaikan|bukan gangguan|salah deteksi)$/i.test(body)) {
        await st.setIncidentStatus(inc.id, 'closed');
        await sendWa(senderNumber, `✅ Kasus #${inc.id} ditutup. Bot tidak akan menyebut penyebab ke pelanggan.`).catch(() => {});
        return true;
    }
    const reason = sanitize(body);
    if (!reason) { await sendWa(senderNumber, `Penyebab kasus #${inc.id} kosong setelah dibersihkan. Tulis ulang tanpa IP/nomor telepon.`).catch(() => {}); return true; }
    await st.answerIncident(inc.id, reason, String(senderNumber).replace(/\D/g, '').slice(-4), deps.now());
    await sendWa(senderNumber, `✅ Dicatat untuk kasus #${inc.id}: "${reason}".\nBot akan menyampaikannya ke ${inc.affected} pelanggan yang mengeluh dan ke pelanggan berikutnya di area ini.`).catch(() => {});
    return true;
}

/** Penyebab dari admin untuk cakupan ini (hanya bila sudah dijawab dan masih segar). */
async function reasonFor(scopeKey, now = deps.now()) {
    if (!scopeKey) return null;
    const cfg = config();
    if (!cfg.enabled || !cfg.admin_ask.enabled) return null;
    const inc = await store().latestIncident(scopeKey);
    if (!inc || inc.status !== 'answered' || !inc.reason) return null;
    if (now - Date.parse(inc.answered_at) > ANSWER_VALID_MS) return null;
    return inc.reason;
}

/** Pengingat satu kali untuk kasus yang belum dijawab, dan penutupan kasus kedaluwarsa. Dipanggil pekerja pemulihan. */
async function remind(now = deps.now()) {
    const cfg = config();
    const out = { diingatkan: 0, ditutup: 0 };
    if (!cfg.enabled || !cfg.admin_ask.enabled) return out;
    const st = store();
    for (const inc of await st.listIncidents({ status: 'open', limit: 50 })) {
        const age = now - Date.parse(inc.asked_at);
        if (age > ANSWER_VALID_MS) { await st.setIncidentStatus(inc.id, 'closed'); out.ditutup++; continue; }
        if (inc.reminded_at || age < cfg.admin_ask.reminder_minutes * 60000 || age > REMIND_WINDOW_MS) continue;
        await st.markReminded(inc.id, now); // tandai dulu agar tidak terkirim ganda
        const text = `⏰ Pengingat kasus #${inc.id} (${inc.label}): belum ada penyebab. ${inc.affected} pelanggan sudah mengeluh.\nBalas: #${inc.id} <penyebab>`;
        for (const n of admins()) { try { await sendWa(n, text); } catch (e) { logger.warn(`[NOC-AI] gagal mengingatkan admin: ${e.message}`); } }
        out.diingatkan++;
    }
    return out;
}

module.exports = { deps, scopeKeyOf, labelOf, sanitize, onMassVerdict, handleAdminReply, reasonFor, remind };
