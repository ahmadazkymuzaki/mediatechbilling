/**
 * Pekerja pemulihan NOC AI. Pelanggan yang mengeluh saat gangguan massal didaftarkan sebagai "pengawas"
 * (aiNocActions). Tiap 2 menit pekerja ini memeriksa apakah sesi PPPoE mereka sudah online. Setelah online
 * stabil selama N menit, pelanggan dikabari SATU kali lewat WhatsApp. Batas pengawasan 24 jam.
 *
 * Aman: hanya membaca MikroTik (lewat aiDiagnosis.pppoeStatus), tidak mengubah perangkat. Bila MikroTik tak
 * terjangkau, pengawas dibiarkan (tidak dianggap pulih). Klaim atomik di database mencegah kabar ganda.
 */
const logger = require('../config/logger');

const INTERVAL_MS = 2 * 60 * 1000;
const WATCH_MAX_MS = 24 * 3600 * 1000;
const MAX_CHECKS_PER_TICK = 40;
const MAX_SEND_FAILURES = 3;

const deps = { store: null, config: null, now: () => Date.now(), pppoeStatus: null, checkUpstreamStatus: null, send: null, loadCustomer: null, sleep: (ms) => new Promise((r) => setTimeout(r, ms)) };
const store = () => deps.store || require('./nocAiStore');
const config = () => (deps.config ? deps.config() : require('./nocAiConfig').get());

let timer = null, startTimer = null, running = false;

async function loadCustomer(id) {
    if (deps.loadCustomer) return deps.loadCustomer(id);
    return require('./dbService').dbGet('SELECT id, name, phone, status, pppoe_username, static_ip, router_id FROM customers WHERE id = ?', [id]);
}
const checkPppoe = (c) => (deps.pppoeStatus || require('./aiDiagnosis').pppoeStatus)(c);
const checkUpstream = (c) => (deps.checkUpstreamStatus || require('./aiDiagnosis').checkUpstreamStatus)(c);
const sendWa = (phone, text) => {
    if (deps.send) return deps.send(phone, text);
    const { appendAiChatSignature } = require('../utils/aiChatSignature');
    return require('../config/sendMessage').sendMessage(phone, appendAiChatSignature(text), {
        kind: 'noc_recovery',
        includeHeader: false,
        includeFooter: false
    });
};

function recoveryText(name, reason) {
    const nama = String(name || '').trim().split(/\s+/)[0] || 'Kak';
    return `Halo Kak ${nama}, kabar baik: koneksi internet Kakak sudah kembali normal.\n\nJika masih ada kendala, silakan balas pesan ini ya. Mohon maaf atas ketidaknyamanannya dan terima kasih atas kesabarannya.${reason ? `\n\nInformasi dari tim kami: ${reason}.` : ''}`;
}

function failureCount(note) { const m = /^gagal_kirim:(\d+)/.exec(note || ''); return m ? Number(m[1]) : 0; }

/** Satu putaran. Mengembalikan ringkasan agar mudah diuji. */
async function tick() {
    const out = { dicek: 0, dikabari: 0, kedaluwarsa: 0, ditunda: 0, dilewati: null };
    const cfg = config();
    try { await require('./aiNocAdminAsk').remind(deps.now()); } catch (e) { logger.warn(`[NOC-AI] pengingat admin: ${e.message}`); }
    if (!cfg.enabled || !cfg.actions.auto_recovery_notify) { out.dilewati = 'fitur dimatikan'; return out; }
    const now = deps.now();
    const st = store();
    const stableMs = cfg.actions.recovery_stable_minutes * 60000;
    const watchers = await st.listWatchers({ status: 'watching', limit: 500 });

    for (const w of watchers.slice().reverse()) {
        if (now - Date.parse(w.reported_at) > WATCH_MAX_MS) { await st.setWatcherStatus(w.id, 'expired', now); out.kedaluwarsa++; continue; }
        if (out.dicek >= MAX_CHECKS_PER_TICK) { out.ditunda++; continue; }
        out.dicek++;
        try {
            const customer = await loadCustomer(w.customer_id);
            if (!customer || String(customer.status).toLowerCase() !== 'active') { await st.setWatcherStatus(w.id, 'dismissed', now); continue; }
            const isMetroScope = w.scope === 'metro' || /^METRO_/.test(String(w.verdict_code || ''));
            if (isMetroScope) {
                const up = await checkUpstream(customer).catch(() => ({ aktif: true }));
                if (!up || up.aktif) {
                    if (w.stable_since) await st.updateWatcher(w.id, { stableSince: null, note: w.note });
                    continue;
                }
            }
            const mk = await checkPppoe(customer);
            const noRouterAccount = isMetroScope && mk && mk.catatan === 'akun tidak ditemukan di router';
            if (!noRouterAccount) {
                if (!mk || !mk.tersedia) continue; // tidak terbaca: jangan simpulkan pulih
                if (!mk.online) { if (w.stable_since) await st.updateWatcher(w.id, { stableSince: null, note: w.note }); continue; }
            }
            if (!w.stable_since) { await st.updateWatcher(w.id, { stableSince: new Date(now).toISOString(), note: w.note }); if (stableMs > 0) continue; }
            else if (now - Date.parse(w.stable_since) < stableMs) continue;

            if (!(await st.claimRecovered(w.id, now))) continue; // pekerja lain sudah mengklaim
            const ok = customer.phone ? await sendWa(customer.phone, recoveryText(customer.name, await require('./aiNocAdminAsk').reasonFor(w.scope_key, now).catch(() => null))) : false;
            if (ok) { out.dikabari++; continue; }
            const fails = failureCount(w.note) + 1;
            if (fails < MAX_SEND_FAILURES) await st.releaseClaim(w.id, `gagal_kirim:${fails}`); // coba lagi putaran berikutnya
            else logger.warn(`[NOC-AI] kabar pulih untuk pelanggan #${w.customer_id} gagal ${fails}x, dihentikan`);
        } catch (e) {
            logger.warn(`[NOC-AI] pengawas #${w.id}: ${e.message}`);
        }
    }
    return out;
}

async function safeTick() {
    if (running) return null;
    running = true;
    try { return await tick(); } catch (e) { logger.warn(`[NOC-AI] pekerja pemulihan: ${e.message}`); return null; } finally { running = false; }
}

function start() {
    if (timer || startTimer) return;
    startTimer = setTimeout(() => { startTimer = null; safeTick(); timer = setInterval(safeTick, INTERVAL_MS); if (timer.unref) timer.unref(); }, 60 * 1000);
    if (startTimer.unref) startTimer.unref();
    logger.info('[NOC-AI] pekerja pemulihan aktif (tiap 2 menit)');
}

function stop() { clearTimeout(startTimer); clearInterval(timer); timer = startTimer = null; }

module.exports = { deps, start, stop, tick, recoveryText, INTERVAL_MS };
