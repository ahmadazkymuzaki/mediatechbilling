/**
 * Pemantau jalur utama (Metro) vs jalur backup di MikroTik (read-only).
 * - Pengaturan disimpan di settings.json di bawah key `metro_monitor` (dapat diatur dari Admin Settings).
 * - Berjalan periodik setiap `poll_interval_sec` detik (default 15 detik) bila `enabled: true`.
 * - Menggunakan histeresis (`fail_threshold`, default 2 cek berturut-turut) agar tidak false-alarm saat ping sesaat.
 * - Mengirim notifikasi Push Firebase (FCM) & WhatsApp secara PARALEL saat transisi state,
 *   sekaligus memutus idle keep-alive socket lama & me-refresh WebSocket WA yang nyangkut di Conntrack WAN lama
 *   agar notifikasi langsung terkirim via link Backup tanpa menunggu Metro UP kembali.
 * - Menyediakan state realtime untuk AI CS (bila `notify_ai_cs: true`).
 */
const http = require('http');
const https = require('https');
const logger = require('../config/logger');
const settingsManager = require('../config/settingsManager');
const { analyzeMainDefaultRoutes } = require('./aiDiagnosis');

const SETTING_KEY = 'metro_monitor';
const POLL_INTERVAL_MS = 15 * 1000;
const FAIL_THRESHOLD = 2;
const RECOVER_THRESHOLD = 2;
const WA_FAILOVER_NUDGE_COOLDOWN_MS = 15 * 1000;

const DEFAULTS = {
    enabled: true,
    notify_admin_wa: true,
    notify_fcm_admin_tech: true,
    notify_ai_cs: true,
    router_id: '',
    metro_interface: '',
    backup_interfaces: [],
    poll_interval_sec: 15,
    fail_threshold: FAIL_THRESHOLD,
    recover_threshold: RECOVER_THRESHOLD
};

function clampInt(value, min, max, fallback) {
    const n = Number.parseInt(value, 10);
    if (!Number.isFinite(n)) return fallback;
    return Math.min(max, Math.max(min, n));
}

const withTimeout = (promise, ms) => Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), ms))
]);

function config() {
    const saved = settingsManager.getSetting(SETTING_KEY, null);
    const merged = { ...DEFAULTS, ...(saved && typeof saved === 'object' ? saved : {}) };
    merged.enabled = Boolean(merged.enabled);
    merged.notify_admin_wa = Boolean(merged.notify_admin_wa);
    merged.notify_fcm_admin_tech = Boolean(merged.notify_fcm_admin_tech);
    merged.notify_ai_cs = Boolean(merged.notify_ai_cs);
    merged.router_id = String(merged.router_id || '').trim();
    merged.metro_interface = String(merged.metro_interface || '').trim();
    merged.backup_interfaces = Array.isArray(merged.backup_interfaces)
        ? merged.backup_interfaces.map((s) => String(s || '').trim()).filter(Boolean)
        : [];
    merged.poll_interval_sec = clampInt(merged.poll_interval_sec, 10, 120, DEFAULTS.poll_interval_sec);
    merged.fail_threshold = clampInt(merged.fail_threshold, 1, 5, DEFAULTS.fail_threshold);
    merged.recover_threshold = clampInt(merged.recover_threshold, 1, 5, DEFAULTS.recover_threshold);
    return merged;
}

function saveConfig(input = {}) {
    const current = config();
    const backups = Array.isArray(input.backup_interfaces)
        ? input.backup_interfaces
        : (typeof input.backup_interfaces === 'string' && input.backup_interfaces.trim()
            ? input.backup_interfaces.split(',')
            : current.backup_interfaces);
    const next = {
        enabled: input.enabled !== undefined ? (input.enabled === true || input.enabled === 'true' || input.enabled === 1 || input.enabled === '1') : current.enabled,
        notify_admin_wa: input.notify_admin_wa !== undefined ? (input.notify_admin_wa === true || input.notify_admin_wa === 'true' || input.notify_admin_wa === 1 || input.notify_admin_wa === '1') : current.notify_admin_wa,
        notify_fcm_admin_tech: input.notify_fcm_admin_tech !== undefined ? (input.notify_fcm_admin_tech === true || input.notify_fcm_admin_tech === 'true' || input.notify_fcm_admin_tech === 1 || input.notify_fcm_admin_tech === '1') : current.notify_fcm_admin_tech,
        notify_ai_cs: input.notify_ai_cs !== undefined ? (input.notify_ai_cs === true || input.notify_ai_cs === 'true' || input.notify_ai_cs === 1 || input.notify_ai_cs === '1') : current.notify_ai_cs,
        router_id: input.router_id !== undefined ? String(input.router_id || '').trim().slice(0, 32) : current.router_id,
        metro_interface: input.metro_interface !== undefined ? String(input.metro_interface || '').trim().slice(0, 64) : current.metro_interface,
        backup_interfaces: Array.from(new Set(backups.map((s) => String(s || '').trim().slice(0, 64)).filter(Boolean))),
        poll_interval_sec: input.poll_interval_sec !== undefined
            ? clampInt(input.poll_interval_sec, 10, 120, current.poll_interval_sec)
            : current.poll_interval_sec,
        fail_threshold: input.fail_threshold !== undefined
            ? clampInt(input.fail_threshold, 1, 5, current.fail_threshold)
            : current.fail_threshold,
        recover_threshold: input.recover_threshold !== undefined
            ? clampInt(input.recover_threshold, 1, 5, current.recover_threshold)
            : current.recover_threshold
    };
    settingsManager.setSetting(SETTING_KEY, next);
    if (!next.enabled) {
        resetRuntime();
    } else {
        runtime.failStreak = 0;
        runtime.okStreak = 0;
    }
    if (timer) {
        scheduleIntervalTimer(next.poll_interval_sec * 1000);
    }
    return next;
}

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

async function defaultProbeRoutes(overrideCfg = null) {
    const { dbAll } = require('./dbService');
    const { getMikrotikConnection } = require('../config/mikrotik');
    const cfg = overrideCfg || config();
    let alertCfg = {};
    try {
        alertCfg = require('./upstreamAlert').config() || {};
    } catch (_) {}

    const targetRouterId = cfg.router_id || alertCfg.routerId || '';
    let routers = targetRouterId
        ? await dbAll('SELECT * FROM routers WHERE id = ? AND is_active = 1', [targetRouterId])
        : await dbAll('SELECT * FROM routers WHERE is_active = 1 ORDER BY id ASC');
    if (!routers.length && targetRouterId) {
        routers = await dbAll('SELECT * FROM routers WHERE is_active = 1 ORDER BY id ASC');
    }

    const wantedMetro = String(cfg.metro_interface || '').trim().toLowerCase();
    let reachable = false;
    let lastNormalRouter = '';
    for (const router of routers) {
        try {
            const conn = await getMikrotikConnection(router);
            if (!conn) continue;
            reachable = true;
            const routes = await withTimeout(conn.write('/ip/route/print'), 3000);

            // Jika router_id belum dikunci dan metro_interface diisi (mis. SFP3_INPUT METRO IFORTE),
            // lewati router cabang (mis. Mikrotik Maos) yang memang tidak punya interface tersebut di tabel route-nya!
            if (!targetRouterId && wantedMetro && Array.isArray(routes)) {
                const hasMetroIface = routes.some((r) => {
                    const gw = String(r.gateway || '').toLowerCase();
                    const imm = String(r['immediate-gw'] || '').toLowerCase();
                    return gw.includes(wantedMetro) || imm.includes(wantedMetro);
                });
                if (!hasMetroIface) continue;
            }

            const res = analyzeMainDefaultRoutes(routes, alertCfg.primaryGateway || '', {
                metroInterface: cfg.metro_interface,
                backupInterfaces: cfg.backup_interfaces
            });
            if (res.aktif) {
                const dedupGw = Array.from(new Set(
                    String(res.gateway_aktif || '').split(',').map((s) => s.trim()).filter(Boolean)
                )).join(', ');
                return {
                    reachable: true,
                    state: res.jenis,
                    router: router.name,
                    jalur_utama: res.jalur_utama || cfg.metro_interface || '',
                    gateway_aktif: dedupGw
                };
            }
            if (!lastNormalRouter) lastNormalRouter = router.name;
        } catch (error) {
            logger.warn(`[METRO-MONITOR] Gagal cek route router ${router.name}: ${error.message}`);
        }
    }
    return {
        reachable,
        state: 'normal',
        router: lastNormalRouter,
        jalur_utama: cfg.metro_interface || '',
        gateway_aktif: cfg.metro_interface || ''
    };
}

async function defaultSendFcmAlert({ title, body, data = {} }) {
    try {
        const fcmDeviceService = require('./fcmDeviceService');
        const results = await Promise.allSettled([
            fcmDeviceService.dispatchToRole('admin', {
                title,
                body,
                notificationType: 'metro_alert',
                data: { type: 'metro_alert', click_action: '/admin/settings?section=metro', ...data },
                triggeredBy: 'metro_monitor'
            }),
            fcmDeviceService.dispatchToRole('technician', {
                title,
                body,
                notificationType: 'metro_alert',
                data: { type: 'metro_alert', click_action: '/technician/monitoring', ...data },
                triggeredBy: 'metro_monitor'
            })
        ]);
        for (const r of results) {
            if (r.status === 'rejected') {
                logger.warn(`[METRO-MONITOR] FCM dispatch gagal: ${r.reason?.message || r.reason}`);
            }
        }
        return results.filter((r) => r.status === 'fulfilled').length;
    } catch (error) {
        logger.warn(`[METRO-MONITOR] FCM alert error: ${error.message}`);
        return 0;
    }
}

function isLocalAgentKey(key = '') {
    const host = String(key || '').split(':')[0].trim().toLowerCase();
    if (!host) return false;
    if (host === 'localhost' || host === '127.0.0.1' || host === '::1') return true;
    if (host.startsWith('10.') || host.startsWith('192.168.')) return true;
    if (/^172\.(1[6-9]|2\d|3[0-1])\./.test(host)) return true;
    return false;
}

/**
 * Memutus idle keep-alive socket HTTP/HTTPS eksternal (mis. fcm.googleapis.com / oauth2.googleapis.com)
 * saat terjadi perpindahan jalur WAN (Metro <-> Backup), supaya request berikutnya membuka koneksi TCP SYN baru
 * yang langsung di-NAT MikroTik lewat link Backup aktif (tidak nyangkut di Conntrack netmap Metro lama).
 */
function defaultFlushOutboundSockets() {
    let closed = 0;
    for (const agent of [http.globalAgent, https.globalAgent]) {
        const free = agent && agent.freeSockets;
        if (!free || typeof free !== 'object') continue;
        for (const [key, sockets] of Object.entries(free)) {
            if (isLocalAgentKey(key) || !Array.isArray(sockets)) continue;
            for (const sock of sockets.slice()) {
                try {
                    sock.destroy();
                    closed += 1;
                } catch (_) {}
            }
        }
    }
    if (closed > 0) {
        logger.info(`[METRO-MONITOR] Memutus ${closed} idle HTTP/HTTPS socket lama agar failover langsung memakai jalur WAN aktif.`);
    }
    return closed;
}

let lastWaNudgeAt = 0;

/**
 * Bila pengiriman WA menggantung >4.5 detik tepat saat jalur WAN baru saja berpindah,
 * besar kemungkinan WebSocket Baileys masih terikat di Conntrack jalur WAN lama yang mati.
 * Tutup socket WS tersebut agar Baileys langsung reconnect lewat jalur Backup aktif
 * dan whatsappOutboundQueue otomatis mengirim ulang baris pesan (tanpa duplikat, wa_message_id stabil).
 */
function defaultNudgeWhatsAppFailover() {
    const nowMs = Date.now();
    if (nowMs - lastWaNudgeAt < WA_FAILOVER_NUDGE_COOLDOWN_MS) return false;
    try {
        const sock = typeof global.getWhatsAppSocket === 'function' ? global.getWhatsAppSocket() : null;
        if (sock && sock.ws && typeof sock.ws.close === 'function') {
            lastWaNudgeAt = nowMs;
            logger.warn('[METRO-MONITOR] Pengiriman WA tertahan saat transisi WAN — menutup WebSocket WA lama agar reconnect via jalur aktif.');
            sock.ws.close();
            return true;
        }
    } catch (err) {
        logger.warn(`[METRO-MONITOR] Gagal me-refresh WebSocket WA saat failover: ${err.message}`);
    }
    return false;
}

const deps = {
    probeRoutes: defaultProbeRoutes,
    sendAdminMessage: defaultSendAdminMessage,
    sendFcmAlert: defaultSendFcmAlert,
    flushOutboundSockets: defaultFlushOutboundSockets,
    nudgeWhatsAppFailover: defaultNudgeWhatsAppFailover,
    waFailoverNudgeMs: 4500,
    waTickMaxWaitMs: 8000
};

async function dispatchTransitionAlerts({ cfg, waText, fcmPayload }) {
    try {
        deps.flushOutboundSockets();
    } catch (_) {}

    const tasks = [];

    if (cfg.notify_fcm_admin_tech && fcmPayload) {
        tasks.push(
            Promise.resolve()
                .then(() => deps.sendFcmAlert(fcmPayload))
                .catch((err) => {
                    logger.warn(`[METRO-MONITOR] Gagal dispatch FCM alert: ${err?.message || err}`);
                })
        );
    }

    if (cfg.notify_admin_wa && waText) {
        const nudgeMs = Math.max(50, Number(deps.waFailoverNudgeMs) || 4500);
        const maxWaitMs = Math.max(nudgeMs, Number(deps.waTickMaxWaitMs) || 8000);
        let nudgeTimer = null;
        let capTimer = null;

        const waPromise = Promise.resolve()
            .then(() => deps.sendAdminMessage(waText))
            .catch((err) => {
                logger.warn(`[METRO-MONITOR] Gagal dispatch WA admin: ${err?.message || err}`);
            })
            .finally(() => {
                if (nudgeTimer) clearTimeout(nudgeTimer);
                if (capTimer) clearTimeout(capTimer);
            });

        nudgeTimer = setTimeout(() => {
            try { deps.nudgeWhatsAppFailover(); } catch (_) {}
        }, nudgeMs);
        if (typeof nudgeTimer.unref === 'function') nudgeTimer.unref();

        const cappedWaWait = Promise.race([
            waPromise,
            new Promise((resolve) => {
                capTimer = setTimeout(resolve, maxWaitMs);
                if (typeof capTimer.unref === 'function') capTimer.unref();
            })
        ]);
        tasks.push(cappedWaWait);
    }

    if (tasks.length) {
        await Promise.allSettled(tasks);
    }
}

const runtime = {
    state: 'normal', // 'normal' | 'backup' | 'down'
    failStreak: 0,
    okStreak: 0,
    pendingType: null,
    downSince: null,
    checkedAt: 0,
    lastAnomalyAt: 0,
    lastAnomalyState: null,
    lastRecoveredAt: 0,
    lastGatewayAktif: '',
    router: '',
    jalur_utama: '',
    gateway_aktif: ''
};

let busy = false;
let timer = null;
let activeIntervalMs = 0;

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

function buildFcmDownPayload(info, now) {
    const isTotalDown = info.state === 'down';
    const title = isTotalDown
        ? '🚨 Semua Jalur Internet Down'
        : '⚠️ Metro Down (Mode Backup)';
    const body = isTotalDown
        ? `Jalur utama Metro & backup di ${info.router || 'MikroTik'} terdeteksi DOWN (${formatWib(now)}).`
        : `Jalur Metro${info.jalur_utama ? ` (${info.jalur_utama})` : ''} DOWN. Traffic dialihkan ke backup${info.gateway_aktif ? `: ${info.gateway_aktif}` : ''} (${formatWib(now)}).`;
    return {
        title,
        body,
        data: {
            event: isTotalDown ? 'metro_all_down' : 'metro_backup',
            router: String(info.router || ''),
            jalur_utama: String(info.jalur_utama || ''),
            gateway_aktif: String(info.gateway_aktif || '')
        }
    };
}

function buildFcmRecoverPayload(info, downSince, now) {
    const duration = downSince ? formatDuration(now.getTime() - downSince) : '-';
    return {
        title: '✅ Metro Pulih (Normal Kembali)',
        body: `Jalur utama Metro di ${info.router || 'MikroTik'} kembali normal. Durasi gangguan: ${duration} (${formatWib(now)}).`,
        data: {
            event: 'metro_recovered',
            router: String(info.router || ''),
            duration
        }
    };
}

async function tick(now = new Date()) {
    const cfg = config();
    if (!cfg.enabled) return runtime;
    if (busy) return runtime;
    busy = true;
    const failThreshold = cfg.fail_threshold || FAIL_THRESHOLD;
    const recoverThreshold = cfg.recover_threshold || RECOVER_THRESHOLD;
    try {
        const probe = await deps.probeRoutes(cfg);
        if (!probe || !probe.reachable) {
            return runtime;
        }
        runtime.checkedAt = now.getTime();
        if (probe.router) runtime.router = probe.router;

        if (probe.state === 'normal') {
            runtime.okStreak += 1;
            runtime.failStreak = 0;
            runtime.pendingType = null;

            if (runtime.state !== 'normal' && runtime.okStreak >= recoverThreshold) {
                const prevDownSince = runtime.downSince;
                runtime.state = 'normal';
                runtime.downSince = null;
                runtime.lastRecoveredAt = now.getTime();
                runtime.jalur_utama = cfg.metro_interface || '';
                runtime.gateway_aktif = '';
                logger.info(`[METRO-MONITOR] Jalur utama Metro PULIH (${runtime.router || 'router'})`);
                await dispatchTransitionAlerts({
                    cfg,
                    waText: buildRecoverMessage(runtime, prevDownSince, now),
                    fcmPayload: buildFcmRecoverPayload(runtime, prevDownSince, now)
                });
            }
        } else {
            runtime.failStreak += 1;
            runtime.okStreak = 0;
            runtime.pendingType = probe.state;
            runtime.lastAnomalyAt = now.getTime();
            runtime.lastAnomalyState = probe.state;
            if (probe.gateway_aktif) runtime.lastGatewayAktif = probe.gateway_aktif;

            if (runtime.state === 'normal' && runtime.failStreak >= failThreshold) {
                runtime.state = probe.state;
                runtime.downSince = now.getTime();
                runtime.jalur_utama = probe.jalur_utama || cfg.metro_interface || '';
                runtime.gateway_aktif = probe.gateway_aktif || '';
                logger.warn(`[METRO-MONITOR] Jalur utama Metro DOWN -> status ${probe.state} (${runtime.gateway_aktif || 'no gw'})`);
                await dispatchTransitionAlerts({
                    cfg,
                    waText: buildDownMessage(probe, now),
                    fcmPayload: buildFcmDownPayload(probe, now)
                });
            } else if (runtime.state === 'backup' && probe.state === 'down' && runtime.failStreak >= failThreshold) {
                runtime.state = 'down';
                runtime.gateway_aktif = '';
                logger.error('[METRO-MONITOR] Eskalasi: backup ikut DOWN (semua jalur mati)');
                await dispatchTransitionAlerts({
                    cfg,
                    waText: buildDownMessage(probe, now),
                    fcmPayload: buildFcmDownPayload(probe, now)
                });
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

async function probeOnce() {
    const cfg = config();
    const probe = await deps.probeRoutes(cfg);
    if (probe && probe.reachable) {
        runtime.checkedAt = Date.now();
        if (probe.router) runtime.router = probe.router;
    }
    return probe;
}

function getState() {
    return { ...runtime, enabled: config().enabled };
}

function resetRuntime() {
    runtime.state = 'normal';
    runtime.failStreak = 0;
    runtime.okStreak = 0;
    runtime.pendingType = null;
    runtime.downSince = null;
    runtime.checkedAt = 0;
    runtime.lastAnomalyAt = 0;
    runtime.lastAnomalyState = null;
    runtime.lastRecoveredAt = 0;
    runtime.lastGatewayAktif = '';
    runtime.router = '';
    runtime.jalur_utama = '';
    runtime.gateway_aktif = '';
}

function scheduleIntervalTimer(intervalMs) {
    const ms = Math.max(10 * 1000, Number(intervalMs) || POLL_INTERVAL_MS);
    if (timer && activeIntervalMs === ms) return;
    if (timer) {
        clearInterval(timer);
        timer = null;
    }
    activeIntervalMs = ms;
    timer = setInterval(() => { tick().catch(() => {}); }, ms);
    if (typeof timer.unref === 'function') timer.unref();
}

function start() {
    if (timer) return;
    const cfg = config();
    const intervalMs = (cfg.poll_interval_sec || 15) * 1000;
    // Tunggu 12 detik setelah startup agar koneksi MikroTik & WhatsApp siap
    setTimeout(() => { tick().catch(() => {}); }, 12 * 1000).unref();
    scheduleIntervalTimer(intervalMs);
    logger.info(`[METRO-MONITOR] Pemantau otomatis jalur Metro -> Admin WA & FCM siap (interval ${Math.round(intervalMs / 1000)} detik, ambang ${cfg.fail_threshold}x cek).`);
}

function stop() {
    if (timer) {
        clearInterval(timer);
        timer = null;
        activeIntervalMs = 0;
    }
}

module.exports = {
    SETTING_KEY,
    DEFAULTS,
    config,
    saveConfig,
    deps,
    runtime,
    tick,
    probeOnce,
    start,
    stop,
    getState,
    resetRuntime,
    buildDownMessage,
    buildRecoverMessage,
    FAIL_THRESHOLD,
    RECOVER_THRESHOLD
};
