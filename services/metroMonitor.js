/**
 * Pemantau jalur utama (Metro) vs jalur backup di MikroTik (read-only).
 * - Berjalan periodik setiap 30 detik.
 * - Menggunakan histeresis (2 cek berturut-turut) agar tidak false-alarm saat ping sesaat.
 * - Mengirim notifikasi WhatsApp ke nomor admin saat Metro DOWN (pindah backup / down total)
 *   dan saat Metro PULIH kembali normal.
 * - Menyediakan state realtime untuk AI CS agar langsung tahu tanpa query ulang ke MikroTik.
 */
const logger = require('../config/logger');
const { analyzeMainDefaultRoutes } = require('./aiDiagnosis');

const POLL_INTERVAL_MS = 30 * 1000;
const FAIL_THRESHOLD = 2;
const RECOVER_THRESHOLD = 2;

const withTimeout = (promise, ms) => Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), ms))
]);

function formatWib(date = new Date()) {
    return new Intl.DateTimeFormat('id-ID', {
        timeZone: 'Asia/Jakarta',
        day: '2-digit',
        month: 'short',
        year: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        hour12: false
    }).format(date).replace(/\./g, ':') + ' WIB';
}

function formatDuration(ms) {
    const totalSec = Math.max(0, Math.round((Number(ms) || 0) / 1000));
    const h = Math.floor(totalSec / 3600);
    const m = Math.floor((totalSec % 3600) / 60);
    const s = totalSec % 60;
    const parts = [];
    if (h) parts.push(`${h} jam`);
    if (m) parts.push(`${m} menit`);
    if (!h && (s || !parts.length)) parts.push(`${s} detik`);
    return parts.join(' ');
}

function getAdminNumbers() {
    try {
        const adminControl = require('../config/adminControl');
        const list = adminControl.getAdmins ? adminControl.getAdmins() : [];
        const unique = new Set();
        for (const raw of list) {
            const cleaned = String(raw || '').replace(/\D/g, '');
            if (cleaned.length >= 8) unique.add(cleaned);
        }
        return Array.from(unique);
    } catch (_) {
        return [];
    }
}

async function defaultSendAdminMessage(text) {
    const admins = getAdminNumbers();
    if (!admins.length) {
        logger.warn('[METRO-MONITOR] Tidak ada nomor admin di settings.json, notifikasi dilewati.');
        return 0;
    }
    const { sendMessage } = require('../config/sendMessage');
    let sent = 0;
    for (const num of admins) {
        try {
            const ok = await sendMessage(num, text, { priority: 1 });
            if (ok) sent += 1;
        } catch (err) {
            logger.warn(`[METRO-MONITOR] Gagal kirim WA ke admin ${num}: ${err.message}`);
        }
    }
    return sent;
}

async function defaultProbeRoutes() {
    const { dbAll } = require('./dbService');
    const { getMikrotikConnection } = require('../config/mikrotik');
    let alertCfg = {};
    try {
        alertCfg = require('./upstreamAlert').config() || {};
    } catch (_) {}

    let routers = alertCfg.routerId
        ? await dbAll('SELECT * FROM routers WHERE id = ? AND is_active = 1', [alertCfg.routerId])
        : await dbAll('SELECT * FROM routers WHERE is_active = 1');
    if (!routers.length && alertCfg.routerId) {
        routers = await dbAll('SELECT * FROM routers WHERE is_active = 1');
    }

    let reachable = false;
    let lastNormalRouter = '';
    for (const router of routers) {
        try {
            const conn = await getMikrotikConnection(router);
            if (!conn) continue;
            reachable = true;
            const routes = await withTimeout(conn.write('/ip/route/print'), 3000);
            const res = analyzeMainDefaultRoutes(routes, alertCfg.primaryGateway || '');
            if (res.aktif) {
                return { reachable: true, state: res.jenis, router: router.name, jalur_utama: res.jalur_utama || '', gateway_aktif: res.gateway_aktif || '' };
            }
            if (!lastNormalRouter) lastNormalRouter = router.name;
        } catch (error) {
            logger.warn(`[METRO-MONITOR] Gagal cek route router ${router.name}: ${error.message}`);
        }
    }
    return { reachable, state: 'normal', router: lastNormalRouter, jalur_utama: '', gateway_aktif: '' };
}

const deps = {
    probeRoutes: defaultProbeRoutes,
    sendAdminMessage: defaultSendAdminMessage
};

const runtime = {
    state: 'normal', // 'normal' | 'backup' | 'down'
    failStreak: 0,
    okStreak: 0,
    pendingType: null,
    downSince: null,
    checkedAt: 0,
    router: '',
    jalur_utama: '',
    gateway_aktif: ''
};

let busy = false;
let timer = null;

function buildDownMessage(info, now) {
    const isTotalDown = info.state === 'down';
    const header = isTotalDown
        ? '🚨 *ALERT KRITIS: SEMUA JALUR INTERNET DOWN*'
        : '⚠️ *ALERT JARINGAN: METRO DOWN (MODE BACKUP)*';
    const desc = isTotalDown
        ? 'Jalur utama Metro dan seluruh jalur backup terdeteksi *DOWN*.'
        : 'Jalur utama Metro terdeteksi *DOWN*. Traffic otomatis dialihkan ke jalur backup.';
    const lines = [
        header,
        '',
        desc,
        '',
        info.router ? `• *Router:* ${info.router}` : null,
        info.jalur_utama ? `• *Jalur Utama:* ${info.jalur_utama}` : null,
        !isTotalDown && info.gateway_aktif ? `• *Jalur Backup Aktif:* ${info.gateway_aktif}` : null,
        `• *Waktu:* ${formatWib(now)}`,
        '',
        'ℹ️ AI CS otomatis menginformasikan gangguan dari pusat (mode backup) ke pelanggan yang melapor.'
    ].filter((l) => l !== null);
    return lines.join('\n');
}

function buildRecoverMessage(info, downSince, now) {
    const duration = downSince ? formatDuration(now.getTime() - downSince) : '-';
    const lines = [
        '✅ *JARINGAN PULIH: METRO NORMAL KEMBALI*',
        '',
        'Jalur utama Metro sudah kembali aktif dan normal.',
        '',
        info.router ? `• *Router:* ${info.router}` : null,
        `• *Durasi Gangguan:* ${duration}`,
        `• *Waktu Pulih:* ${formatWib(now)}`
    ].filter((l) => l !== null);
    return lines.join('\n');
}

async function tick(now = new Date()) {
    if (busy) return runtime;
    busy = true;
    try {
        const probe = await deps.probeRoutes();
        if (!probe || !probe.reachable) {
            return runtime;
        }
        runtime.checkedAt = now.getTime();
        if (probe.router) runtime.router = probe.router;

        if (probe.state === 'normal') {
            runtime.okStreak += 1;
            runtime.failStreak = 0;
            runtime.pendingType = null;

            if (runtime.state !== 'normal' && runtime.okStreak >= RECOVER_THRESHOLD) {
                const prevDownSince = runtime.downSince;
                runtime.state = 'normal';
                runtime.downSince = null;
                runtime.jalur_utama = '';
                runtime.gateway_aktif = '';
                logger.info(`[METRO-MONITOR] Jalur utama Metro PULIH (${runtime.router || 'router'})`);
                await deps.sendAdminMessage(buildRecoverMessage(runtime, prevDownSince, now));
            }
        } else {
            runtime.failStreak += 1;
            runtime.okStreak = 0;
            runtime.pendingType = probe.state;

            if (runtime.state === 'normal' && runtime.failStreak >= FAIL_THRESHOLD) {
                runtime.state = probe.state;
                runtime.downSince = now.getTime();
                runtime.jalur_utama = probe.jalur_utama || '';
                runtime.gateway_aktif = probe.gateway_aktif || '';
                logger.warn(`[METRO-MONITOR] Jalur utama Metro DOWN -> status ${probe.state} (${runtime.gateway_aktif || 'no gw'})`);
                await deps.sendAdminMessage(buildDownMessage(probe, now));
            } else if (runtime.state === 'backup' && probe.state === 'down' && runtime.failStreak >= FAIL_THRESHOLD) {
                runtime.state = 'down';
                runtime.gateway_aktif = '';
                logger.error('[METRO-MONITOR] Eskalasi: backup ikut DOWN (semua jalur mati)');
                await deps.sendAdminMessage(buildDownMessage(probe, now));
            } else if (runtime.state !== 'normal') {
                runtime.jalur_utama = probe.jalur_utama || runtime.jalur_utama;
                runtime.gateway_aktif = probe.gateway_aktif || runtime.gateway_aktif;
            }
        }
    } catch (error) {
        logger.warn(`[METRO-MONITOR] Tick error: ${error.message}`);
    } finally {
        busy = false;
    }
    return runtime;
}

function getState() {
    return { ...runtime };
}

function resetRuntime() {
    runtime.state = 'normal';
    runtime.failStreak = 0;
    runtime.okStreak = 0;
    runtime.pendingType = null;
    runtime.downSince = null;
    runtime.checkedAt = 0;
    runtime.router = '';
    runtime.jalur_utama = '';
    runtime.gateway_aktif = '';
}

function start() {
    if (timer) return;
    // Tunggu 15 detik setelah startup agar koneksi MikroTik & WhatsApp siap
    setTimeout(() => { tick().catch(() => {}); }, 15 * 1000).unref();
    timer = setInterval(() => { tick().catch(() => {}); }, POLL_INTERVAL_MS);
    timer.unref();
    logger.info('[METRO-MONITOR] Pemantau otomatis jalur Metro -> Admin WA diaktifkan (interval 30 detik).');
}

function stop() {
    if (timer) {
        clearInterval(timer);
        timer = null;
    }
}

module.exports = {
    deps,
    runtime,
    tick,
    start,
    stop,
    getState,
    resetRuntime,
    buildDownMessage,
    buildRecoverMessage,
    FAIL_THRESHOLD,
    RECOVER_THRESHOLD
};
