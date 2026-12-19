/**
 * Pemantau jalur utama (Metro) vs jalur backup di MikroTik (read-only).
 * - Pengaturan disimpan di settings.json di bawah key `metro_monitor` (dapat diatur dari Admin Settings).
 * - Berjalan periodik setiap 30 detik bila `enabled: true`.
 * - Menggunakan histeresis (2 cek berturut-turut) agar tidak false-alarm saat ping sesaat.
 * - Mengirim notifikasi WhatsApp ke nomor admin saat Metro DOWN (pindah backup / down total)
 *   dan saat Metro PULIH kembali normal (bila `notify_admin_wa: true`).
 * - Menyediakan state realtime untuk AI CS (bila `notify_ai_cs: true`).
 */
const logger = require('../config/logger');
const settingsManager = require('../config/settingsManager');
const { analyzeMainDefaultRoutes } = require('./aiDiagnosis');

const SETTING_KEY = 'metro_monitor';
const POLL_INTERVAL_MS = 30 * 1000;
const FAIL_THRESHOLD = 2;
const RECOVER_THRESHOLD = 2;

const DEFAULTS = {
    enabled: true,
    notify_admin_wa: true,
    notify_fcm_admin_tech: true,
    notify_ai_cs: true,
    router_id: '',
    metro_interface: '',
    backup_interfaces: []
};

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
        backup_interfaces: Array.from(new Set(backups.map((s) => String(s || '').trim().slice(0, 64)).filter(Boolean)))
    };
    settingsManager.setSetting(SETTING_KEY, next);
    if (!next.enabled) {
        resetRuntime();
    } else {
        runtime.failStreak = 0;
        runtime.okStreak = 0;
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

const deps = {
    probeRoutes: defaultProbeRoutes,
    sendAdminMessage: defaultSendAdminMessage,
    sendFcmAlert: defaultSendFcmAlert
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

            if (runtime.state !== 'normal' && runtime.okStreak >= RECOVER_THRESHOLD) {
                const prevDownSince = runtime.downSince;
                runtime.state = 'normal';
                runtime.downSince = null;
                runtime.jalur_utama = cfg.metro_interface || '';
                runtime.gateway_aktif = '';
                logger.info(`[METRO-MONITOR] Jalur utama Metro PULIH (${runtime.router || 'router'})`);
                if (cfg.notify_admin_wa) {
                    await deps.sendAdminMessage(buildRecoverMessage(runtime, prevDownSince, now));
                }
                if (cfg.notify_fcm_admin_tech) {
                    await deps.sendFcmAlert(buildFcmRecoverPayload(runtime, prevDownSince, now));
                }
            }
        } else {
            runtime.failStreak += 1;
            runtime.okStreak = 0;
            runtime.pendingType = probe.state;

            if (runtime.state === 'normal' && runtime.failStreak >= FAIL_THRESHOLD) {
                runtime.state = probe.state;
                runtime.downSince = now.getTime();
                runtime.jalur_utama = probe.jalur_utama || cfg.metro_interface || '';
                runtime.gateway_aktif = probe.gateway_aktif || '';
                logger.warn(`[METRO-MONITOR] Jalur utama Metro DOWN -> status ${probe.state} (${runtime.gateway_aktif || 'no gw'})`);
                if (cfg.notify_admin_wa) {
                    await deps.sendAdminMessage(buildDownMessage(probe, now));
                }
                if (cfg.notify_fcm_admin_tech) {
                    await deps.sendFcmAlert(buildFcmDownPayload(probe, now));
                }
            } else if (runtime.state === 'backup' && probe.state === 'down' && runtime.failStreak >= FAIL_THRESHOLD) {
                runtime.state = 'down';
                runtime.gateway_aktif = '';
                logger.error('[METRO-MONITOR] Eskalasi: backup ikut DOWN (semua jalur mati)');
                if (cfg.notify_admin_wa) {
                    await deps.sendAdminMessage(buildDownMessage(probe, now));
                }
                if (cfg.notify_fcm_admin_tech) {
                    await deps.sendFcmAlert(buildFcmDownPayload(probe, now));
                }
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
    logger.info('[METRO-MONITOR] Pemantau otomatis jalur Metro -> Admin WA siap (interval 30 detik).');
}

function stop() {
    if (timer) {
        clearInterval(timer);
        timer = null;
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
