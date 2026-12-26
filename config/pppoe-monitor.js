// pppoe-monitor.js - Enhanced PPPoE monitoring with notification control & false-positive mass-outage guards
const logger = require('./logger');
const pppoeNotifications = require('./pppoe-notifications');
const { getActivePPPoEConnections, getMikrotikConnection } = require('./mikrotik');
const troubleReport = require('./troubleReport');
const { getSetting, getBooleanSetting, parseStrictBoolean } = require('./settingsManager');
const dbService = require('../services/database');

// Dependency container (memudahkan pengujian unit tanpa koneksi live)
const deps = {
    getActivePPPoEConnections,
    getMikrotikConnection,
    dbService,
    getSetting,
    getBooleanSetting,
    pppoeNotifications,
    troubleReport,
    getWaNotifications: () => require('./whatsapp-notifications'),
    now: () => Date.now(),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    pollTimeoutMs: 20000,
    confirmDropDelayMs: 4000,
    outageVerifyDelayMs: 5000
};

let monitorInterval = null;
let scheduleTimer = null;
let lastActivePPPoE = [];
let isMonitoring = false;
let previousPPPoEData = [];
let isChecking = false; // Mutex bersama untuk mencegah dua pengecekan berjalan bersamaan

// Memori deduplikasi & cooldown alert gangguan masal agar tidak spam berulang:
// key ("odp:<id>" | "area:<id>") -> { type, id, name, alertedAt, lastCount, users: string[] }
const activeOutageAlerts = new Map();

const NON_ACTIVE_CUSTOMER_STATUSES = new Set([
    'suspended',
    'isolated',
    'isolir',
    'inactive',
    'nonaktif',
    'disabled',
    'terminated'
]);

// Toggle untuk auto-schedule. Dibaca dari settings agar persist saat server restart.
// Default: false (Manual Only) — admin harus aktifkan secara eksplisit.
let autoScheduleEnabled = getBooleanSetting('pppoe_monitor.auto_schedule_enabled', false);

// Tambahkan konfigurasi untuk pemeriksaan PPPoE
const PPPoE_CONFIG = {
    checkInterval: 30000, // 30 detik
    maxRetries: 3,
    retryDelay: 5000 // 5 detik
};

// Tambahkan fungsi utilitas untuk menangani timeout (tanpa meninggalkan timer menggantung)
function withTimeout(promise, timeoutMs, timeoutMessage = 'Operation timed out') {
    let timer = null;
    return Promise.race([
        Promise.resolve(promise).finally(() => {
            if (timer) clearTimeout(timer);
        }),
        new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error(`${timeoutMessage} after ${timeoutMs}ms`)), timeoutMs);
            if (timer && typeof timer.unref === 'function') timer.unref();
        })
    ]);
}

function normalizeUsername(name) {
    return typeof name === 'string' ? name.trim().toLowerCase() : '';
}

function belongsToUnreachableRouter(conn, unreachableNames = [], unreachableIds = []) {
    if (!conn) return false;
    if (Array.isArray(unreachableIds) && unreachableIds.length > 0 && conn.router_id !== undefined && conn.router_id !== null) {
        if (unreachableIds.includes(conn.router_id)) return true;
    }
    if (Array.isArray(unreachableNames) && unreachableNames.length > 0 && conn.router_name) {
        if (unreachableNames.includes(conn.router_name)) return true;
    }
    return false;
}

/**
 * Ambil snapshot mentah PPPoE aktif langsung dari MikroTik (bypass cache 30 detik).
 * PENTING: Jangan pernah mengembalikan array kosong [] saat MikroTik error/timeout,
 * karena [] akan dianggap seluruh pelanggan logout bersamaan!
 */
async function fetchRawPPPoESnapshot() {
    try {
        const result = await withTimeout(
            deps.getActivePPPoEConnections(null, { bypassCache: true }),
            deps.pollTimeoutMs,
            'Timeout saat mengambil data PPPoE dari Mikrotik'
        );

        if (!result || !result.success || !Array.isArray(result.data)) {
            console.warn('[PPPoE-MONITOR] Gagal mendapatkan data PPPoE aktif dari Mikrotik (skip siklus agar tidak false-logout)');
            return {
                ok: false,
                data: null,
                unreachable: (result && result.unreachable) || [],
                unreachableRouterIds: (result && result.unreachableRouterIds) || [],
                partial: false
            };
        }

        return {
            ok: true,
            data: result.data,
            unreachable: Array.isArray(result.unreachable) ? result.unreachable : [],
            unreachableRouterIds: Array.isArray(result.unreachableRouterIds) ? result.unreachableRouterIds : [],
            partial: Boolean(result.partial || (Array.isArray(result.unreachable) && result.unreachable.length > 0))
        };
    } catch (error) {
        console.error('[PPPoE-MONITOR] Error saat mengambil data PPPoE dari Mikrotik:', error.message);
        return {
            ok: false,
            data: null,
            unreachable: [],
            unreachableRouterIds: [],
            partial: false,
            error: error.message
        };
    }
}

/**
 * Gabungkan snapshot saat ini dengan carry-forward untuk router yang sedang unreachable
 * (multi-router safety), serta lakukan double-check jika terjadi penurunan drastis mendadak.
 */
async function getCurrentPPPoEData() {
    console.log('[PPPoE-MONITOR] Mengambil data PPPoE aktif dari Mikrotik...');
    const snap = await fetchRawPPPoESnapshot();
    if (!snap.ok || !Array.isArray(snap.data)) {
        return null;
    }

    const mergeCarryForward = (rawList, unreachableNames, unreachableIds) => {
        if ((!unreachableNames || unreachableNames.length === 0) && (!unreachableIds || unreachableIds.length === 0)) {
            return rawList;
        }
        const merged = [...rawList];
        const seen = new Set(rawList.map((c) => normalizeUsername(c && c.name)).filter(Boolean));
        let carried = 0;

        for (const prevConn of previousPPPoEData) {
            const key = normalizeUsername(prevConn && prevConn.name);
            if (!key || seen.has(key)) continue;

            // Pertahankan sesi dari router yang sedang timeout/unreachable (atau data legacy tanpa label router)
            const noRouterTag = (prevConn.router_id === undefined || prevConn.router_id === null) && !prevConn.router_name;
            if (belongsToUnreachableRouter(prevConn, unreachableNames, unreachableIds) || noRouterTag) {
                merged.push(prevConn);
                seen.add(key);
                carried++;
            }
        }

        if (carried > 0) {
            logger.warn(`[PPPoE-MONITOR] Router tidak terjangkau (${unreachableNames.join(', ')}): mempertahankan ${carried} sesi PPPoE sebelumnya agar tidak dianggap logout palsu.`);
        }
        return merged;
    };

    let effectiveData = mergeCarryForward(snap.data, snap.unreachable, snap.unreachableRouterIds);

    // Guard anti-glitch: jika sebelumnya ada >= 5 koneksi aktif lalu tiba-tiba anjlok >= 50% (atau jadi 0) dalam 1 siklus,
    // lakukan konfirmasi ulang ke MikroTik sebelum mempercayai drop masif tersebut.
    const prevCount = previousPPPoEData.length;
    const currCount = effectiveData.length;
    const suddenMassiveDrop = prevCount >= 5 && (currCount === 0 || (prevCount - currCount) / prevCount >= 0.5);

    if (suddenMassiveDrop) {
        logger.warn(`[PPPoE-MONITOR] Terdeteksi penurunan mendadak sesi PPPoE (${prevCount} -> ${currCount}). Melakukan verifikasi ulang dalam ${deps.confirmDropDelayMs}ms...`);
        if (deps.confirmDropDelayMs > 0) {
            await deps.sleep(deps.confirmDropDelayMs);
        }
        const confirmSnap = await fetchRawPPPoESnapshot();
        if (!confirmSnap.ok || !Array.isArray(confirmSnap.data)) {
            logger.warn('[PPPoE-MONITOR] Verifikasi ulang gagal/timeout. Membatalkan evaluasi siklus ini untuk mencegah false alarm gangguan masal.');
            return null;
        }

        const confirmedMerged = mergeCarryForward(confirmSnap.data, confirmSnap.unreachable, confirmSnap.unreachableRouterIds);
        // Gabungkan union sesi yang aktif pada poll pertama maupun konfirmasi kedua agar koneksi yang sudah UP tidak dianggap putus
        const unionMap = new Map();
        for (const c of effectiveData) {
            const k = normalizeUsername(c && c.name);
            if (k) unionMap.set(k, c);
        }
        for (const c of confirmedMerged) {
            const k = normalizeUsername(c && c.name);
            if (k) unionMap.set(k, c);
        }
        effectiveData = Array.from(unionMap.values());
        logger.info(`[PPPoE-MONITOR] Hasil setelah verifikasi ulang: ${effectiveData.length} koneksi PPPoE aktif.`);
    }

    console.log(`[PPPoE-MONITOR] Ditemukan ${effectiveData.length} koneksi PPPoE aktif`);
    return effectiveData;
}

// Fungsi untuk membandingkan data PPPoE (case-insensitive username)
async function comparePPPoEData(previousData, currentData) {
    try {
        console.log('[PPPoE-MONITOR] Membandingkan data PPPoE...');

        // Jika tidak ada data sebelumnya, semua data saat ini adalah "baru"
        if (!previousData || previousData.length === 0) {
            console.log('[PPPoE-MONITOR] Tidak ada data sebelumnya, semua koneksi dianggap baru');
            return currentData.map((conn) => ({
                type: 'new',
                connection: conn
            }));
        }

        // Buat map dari data sebelumnya untuk pencarian cepat
        const previousMap = new Map();
        previousData.forEach((conn) => {
            const key = normalizeUsername(conn && conn.name);
            if (key) {
                previousMap.set(key, conn);
            }
        });

        // Buat map dari data saat ini
        const currentMap = new Map();
        currentData.forEach((conn) => {
            const key = normalizeUsername(conn && conn.name);
            if (key) {
                currentMap.set(key, conn);
            }
        });

        const changes = [];

        // Cari koneksi baru (ada di current tapi tidak di previous)
        currentMap.forEach((conn, key) => {
            if (!previousMap.has(key)) {
                changes.push({
                    type: 'login',
                    connection: conn
                });
            }
        });

        // Cari koneksi yang logout (ada di previous tapi tidak di current)
        previousMap.forEach((conn, key) => {
            if (!currentMap.has(key)) {
                changes.push({
                    type: 'logout',
                    connection: conn
                });
            }
        });

        console.log(`[PPPoE-MONITOR] Ditemukan ${changes.length} perubahan PPPoE`);
        return changes;
    } catch (error) {
        console.error('[PPPoE-MONITOR] Error saat membandingkan data PPPoE:', error.message);
        return [];
    }
}

// Bersihkan state cooldown alert ODP/Wilayah ketika pelanggan di ODP/Wilayah tersebut sudah kembali UP
function reconcileRecoveredOutageAlerts(currentConnections) {
    if (activeOutageAlerts.size === 0 || !Array.isArray(currentConnections)) return;
    const threshold = Math.max(2, parseInt(deps.getSetting('trouble_report.massive_outage_threshold', '3'), 10) || 3);
    const activeSet = new Set(currentConnections.map((c) => normalizeUsername(c && c.name)).filter(Boolean));

    for (const [key, incident] of activeOutageAlerts.entries()) {
        const minRequired = incident.type === 'area' ? threshold + 2 : threshold;
        const stillOffline = (incident.users || []).filter((u) => !activeSet.has(normalizeUsername(u)));
        if (stillOffline.length < minRequired) {
            logger.info(`[PPPoE-MONITOR] Insiden ${key} (${incident.name}) telah pulih (sisa offline: ${stillOffline.length}). Reset status alert.`);
            activeOutageAlerts.delete(key);
        }
    }
}

// Fungsi untuk memproses perubahan PPPoE
async function processPPPoEChange(change) {
    try {
        console.log('[PPPoE-MONITOR] Memproses perubahan PPPoE:', JSON.stringify(change, null, 2));

        // Dapatkan pengaturan notifikasi
        const settings = deps.pppoeNotifications.getSettings();
        const waNotifications = deps.getWaNotifications();

        // Proses berdasarkan tipe perubahan
        switch (change.type) {
            case 'login':
                if (settings.loginNotifications) {
                    console.log('[PPPoE-MONITOR] Mengirim notifikasi login untuk:', change.connection.name);
                    await deps.pppoeNotifications.sendLoginNotification(change.connection);
                } else {
                    console.log('[PPPoE-MONITOR] Notifikasi login dinonaktifkan untuk:', change.connection.name);
                }

                // Auto-Resolve Logic
                if (deps.getSetting('trouble_report.auto_resolve_pppoe', 'false') === 'true') {
                    console.log(`[PPPoE-MONITOR] Auto-resolve aktif. Mengecek tiket untuk ${change.connection.name}...`);
                    try {
                        const reports = deps.troubleReport.getAllTroubleReports();
                        const userTicket = reports.find((r) =>
                            (r.status === 'open' || r.status === 'in_progress') &&
                            r.description && r.description.includes(change.connection.name)
                        );

                        if (userTicket) {
                            console.log(`[PPPoE-MONITOR] Ditemukan tiket aktif #${userTicket.id} untuk ${change.connection.name}. Auto-resolving...`);

                            const notifyCustomer = deps.getSetting('trouble_report.auto_resolve_notify_customer', 'true') === 'true';

                            deps.troubleReport.updateTroubleReportStatus(
                                userTicket.id,
                                'resolved',
                                'Sistem mendeteksi PPPoE sudah online kembali. Tiket diselesaikan secara otomatis oleh sistem.',
                                notifyCustomer
                            );

                            const technicianGroupId = deps.getSetting('technician_group_id', '');
                            if (technicianGroupId && waNotifications && waNotifications.sock) {
                                const companyHeader = deps.getSetting('company_header', 'ALIJAYA DIGITAL NETWORK');
                                const resolveMsg = `✅ *AUTO-RESOLVE TICKET*\n\n*${companyHeader}*\nTiket #${userTicket.id} milik *${userTicket.name}* (${change.connection.name}) telah diselesaikan secara otomatis oleh sistem karena PPPoE terdeteksi online kembali.`;
                                waNotifications.sock.sendMessage(technicianGroupId, { text: resolveMsg }).catch((e) => {
                                    console.error('[PPPoE-MONITOR] Gagal kirim notifikasi auto-resolve ke grup:', e.message);
                                });
                            }
                        }
                    } catch (resolveErr) {
                        console.error('[PPPoE-MONITOR] Error auto-resolving ticket:', resolveErr.message);
                    }
                }
                break;

            case 'logout': {
                if (settings.logoutNotifications) {
                    console.log('[PPPoE-MONITOR] Mengirim notifikasi logout untuk:', change.connection.name);
                    await deps.pppoeNotifications.sendLogoutNotification(change.connection);
                } else {
                    console.log('[PPPoE-MONITOR] Notifikasi logout dinonaktifkan untuk:', change.connection.name);
                }

                // Auto Ticketing Logic
                const isAutoTicketEnabled = deps.getSetting('trouble_report.auto_ticket_pppoe', 'false');
                console.log(`[PPPoE-MONITOR] Status Auto-Ticket: ${isAutoTicketEnabled} (Type: ${typeof isAutoTicketEnabled})`);

                if (isAutoTicketEnabled === 'true' || isAutoTicketEnabled === true) {
                    const thresholdStr = deps.getSetting('trouble_report.auto_ticket_threshold', '5');
                    const threshold = parseInt(thresholdStr, 10) || 5;
                    console.log(`[PPPoE-MONITOR] Auto-ticketing aktif. Menunggu ${threshold} menit untuk ${change.connection.name}...`);

                    const timer = setTimeout(async () => {
                        try {
                            const activeRes = await deps.getActivePPPoEConnections(null, { bypassCache: true });
                            if (!activeRes || !activeRes.success || !Array.isArray(activeRes.data)) {
                                console.warn(`[PPPoE-MONITOR] Batal auto-ticket ${change.connection.name}: status MikroTik tidak dapat diverifikasi.`);
                                return;
                            }
                            if (belongsToUnreachableRouter(change.connection, activeRes.unreachable, activeRes.unreachableRouterIds)) {
                                console.warn(`[PPPoE-MONITOR] Batal auto-ticket ${change.connection.name}: router ${change.connection.router_name || ''} sedang tidak terjangkau.`);
                                return;
                            }

                            const targetKey = normalizeUsername(change.connection.name);
                            const stillOffline = !activeRes.data.some((c) => normalizeUsername(c && c.name) === targetKey);

                            if (stillOffline) {
                                console.log(`[PPPoE-MONITOR] User ${change.connection.name} masih offline setelah ${threshold} menit. Membuat tiket otomatis...`);

                                const customer = await new Promise((resolve) => {
                                    deps.dbService.get('SELECT * FROM customers WHERE pppoe_username = ?', [change.connection.name], (err, row) => {
                                        resolve(row);
                                    });
                                });

                                if (customer && !NON_ACTIVE_CUSTOMER_STATUSES.has(String(customer.status || '').toLowerCase())) {
                                    console.log(`[PPPoE-MONITOR] Pelanggan ditemukan: ${customer.name}. Membuat tiket...`);
                                    const newTicket = deps.troubleReport.createTroubleReport({
                                        name: customer.name,
                                        phone: customer.phone,
                                        location: customer.address || customer.location || 'N/A',
                                        category: 'Internet Mati (Auto)',
                                        description: `🚨 SISTEM DETEKSI OFFLINE\nPelanggan dengan PPPoE User: ${change.connection.name} terdeteksi offline selama ${threshold} menit.\n\nSistem membuat tiket ini secara otomatis untuk segera ditindaklanjuti.`,
                                        priority: 'high'
                                    });

                                    if (newTicket) {
                                        console.log(`[PPPoE-MONITOR] Tiket otomatis #${newTicket.id} berhasil dibuat.`);
                                    }
                                } else if (!customer) {
                                    console.warn(`[PPPoE-MONITOR] ❌ Pelanggan dengan PPPoE ${change.connection.name} tidak ditemukan di database (Tabel customers, kolom pppoe_username).`);
                                }
                            } else {
                                console.log(`[PPPoE-MONITOR] User ${change.connection.name} sudah kembali online. Batal membuat tiket otomatis.`);
                            }
                        } catch (err) {
                            console.error('[PPPoE-MONITOR] Error pada auto-ticketing timeout:', err.message);
                        }
                    }, threshold * 60 * 1000);
                    if (timer && typeof timer.unref === 'function') timer.unref();
                }
                break;
            }

            case 'new':
                // Saat inisialisasi awal (baseline pertama setelah boot), jangan kirim ratusan notifikasi login
                console.log(`[PPPoE-MONITOR] Baseline awal tercatat untuk koneksi aktif: ${change.connection.name}`);
                break;

            default:
                console.warn('[PPPoE-MONITOR] Tipe perubahan tidak dikenali:', change.type);
        }

        return true;
    } catch (error) {
        console.error('[PPPoE-MONITOR] Error saat memproses perubahan PPPoE:', error.message);
        return false;
    }
}

// Perbaiki fungsi checkPPPoEChanges dengan shared mutex & penanganan error anti-false-positive
async function checkPPPoEChanges() {
    if (isChecking) {
        logger.warn('[PPPoE-MONITOR] Pemeriksaan PPPoE masih berjalan, melewatkan pemanggilan tumpang-tindih.');
        return { skipped: true, reason: 'already_checking' };
    }

    isChecking = true;
    try {
        console.log('[PPPoE-MONITOR] Memeriksa perubahan PPPoE...');

        const waNotifications = deps.getWaNotifications();
        const isWaConnected = (global.whatsappStatus && global.whatsappStatus.connected) || (waNotifications && waNotifications.sock);

        if (!isWaConnected) {
            console.warn('[PPPoE-MONITOR] WhatsApp tidak terhubung, melewatkan notifikasi (Status:', global.whatsappStatus ? global.whatsappStatus.connected : 'null', ')');
        }

        // Dapatkan data pelanggan PPPoE terbaru dari Mikrotik
        const currentPPPoEData = await getCurrentPPPoEData();

        // KRUSIAL: Jika null (MikroTik timeout / koneksi API gagal), JANGAN timpa previousPPPoEData!
        if (!Array.isArray(currentPPPoEData)) {
            console.warn('[PPPoE-MONITOR] Snapshot PPPoE tidak valid/timeout — mempertahankan state sebelumnya tanpa memicu logout palsu.');
            return { skipped: true, reason: 'snapshot_unavailable' };
        }

        // Pulihkan status cooldown alert jika ODP/Wilayah yang sebelumnya gangguan sudah kembali online
        reconcileRecoveredOutageAlerts(currentPPPoEData);

        // Bandingkan dengan data sebelumnya
        let changes;
        try {
            changes = await withTimeout(comparePPPoEData(previousPPPoEData, currentPPPoEData), 5000, 'Timeout saat membandingkan data PPPoE');
        } catch (compareError) {
            console.error('[PPPoE-MONITOR] Error saat membandingkan data PPPoE:', compareError.message);
            return { skipped: true, reason: 'compare_error' };
        }

        // Proses perubahan individual (kecuali baseline 'new' yang hanya dicatat sekaligus)
        if (changes && changes.length > 0) {
            const actionableChanges = changes.filter((c) => c.type !== 'new');
            const newCount = changes.length - actionableChanges.length;
            if (newCount > 0) {
                console.log(`[PPPoE-MONITOR] Baseline awal dimuat: ${newCount} koneksi PPPoE aktif.`);
            }

            if (actionableChanges.length > 0) {
                console.log(`[PPPoE-MONITOR] Ditemukan ${actionableChanges.length} perubahan PPPoE`);
                for (const change of actionableChanges) {
                    try {
                        await withTimeout(processPPPoEChange(change), 15000, 'Timeout saat memproses perubahan PPPoE');
                    } catch (processError) {
                        console.error('[PPPoE-MONITOR] Error saat memproses perubahan:', processError.message);
                    }
                }
            }
        } else {
            console.log('[PPPoE-MONITOR] Tidak ada perubahan PPPoE');
        }

        // --- Massive Outage Detection Logic ---
        if (changes && changes.length > 0) {
            const logouts = changes.filter((c) => c.type === 'logout' || c.type === 'logout_ongoing');
            if (logouts.length >= 2) {
                console.log(`[PPPoE-MONITOR] Menganalisa potensi gangguan masal dari ${logouts.length} logout...`);
                await detectMassiveOutage(logouts);
            }
        }

        // Update data sebelumnya HANYA setelah pembacaan valid selesai
        previousPPPoEData = currentPPPoEData;
        lastActivePPPoE = currentPPPoEData;
        console.log('[PPPoE-MONITOR] Pemeriksaan selesai');
        return { skipped: false, activeCount: currentPPPoEData.length, changesCount: changes ? changes.length : 0 };
    } catch (error) {
        console.error('[PPPoE-MONITOR] Error tidak terduga saat memeriksa perubahan PPPoE:', error.message);
        return { skipped: true, reason: error.message };
    } finally {
        isChecking = false;
    }
}

// Fungsi untuk mengaktifkan/menonaktifkan auto-schedule PPPoE monitor
function toggleAutoSchedule(enable) {
    const prev = isAutoScheduleEnabled();
    autoScheduleEnabled = parseStrictBoolean(enable, false);
    try {
        const { setSetting, clearSettingsCache } = require('./settingsManager');
        setSetting('pppoe_monitor.auto_schedule_enabled', autoScheduleEnabled);
        clearSettingsCache();
    } catch (saveErr) {
        logger.warn(`[PPPoE-MONITOR] Gagal menyimpan status auto-schedule ke settings: ${saveErr.message}`);
    }
    logger.info(`[PPPoE-MONITOR] Auto-schedule ${autoScheduleEnabled ? 'DIAKTIFKAN' : 'DINONAKTIFKAN'} (sebelumnya: ${prev ? 'aktif' : 'nonaktif'})`);

    if (!autoScheduleEnabled && scheduleTimer) {
        clearTimeout(scheduleTimer);
        scheduleTimer = null;
    }

    // Jika baru diaktifkan dan belum ada monitorInterval utama yang berjalan, jalankan scheduleNextCheck
    if (autoScheduleEnabled && !prev && !isMonitoring) {
        logger.info('[PPPoE-MONITOR] Memulai scheduleNextCheck() karena baru diaktifkan...');
        scheduleNextCheck();
    }

    return { success: true, enabled: autoScheduleEnabled };
}

// Fungsi untuk mendapatkan status auto-schedule dari source of truth terbaru
function isAutoScheduleEnabled() {
    autoScheduleEnabled = deps.getBooleanSetting('pppoe_monitor.auto_schedule_enabled', autoScheduleEnabled);
    return autoScheduleEnabled;
}

// Fungsi on-demand: jalankan pengecekan sekali tanpa menunggu interval
async function runOnDemandCheck(requesterId) {
    if (isChecking) {
        logger.warn(`[PPPoE-MONITOR] Pengecekan sedang berjalan, abaikan permintaan dari ${requesterId || 'unknown'}`);
        return { success: false, message: 'Pengecekan sedang berjalan, harap tunggu...' };
    }
    logger.info(`[PPPoE-MONITOR] On-demand check diminta oleh: ${requesterId || 'system'}`);
    try {
        await checkPPPoEChanges();
        return { success: true, message: 'Pengecekan selesai.' };
    } catch (error) {
        logger.error(`[PPPoE-MONITOR] Error saat on-demand check: ${error.message}`);
        return { success: false, message: error.message };
    }
}

// Penjadwalan fallback (hanya berjalan bila startPPPoEMonitoring tidak aktif, agar tidak terjadi dual-timer)
function scheduleNextCheck() {
    if (!autoScheduleEnabled) {
        logger.info('[PPPoE-MONITOR] Auto-schedule dinonaktifkan, tidak menjadwalkan pemeriksaan berikutnya.');
        return;
    }
    if (isMonitoring) {
        logger.info('[PPPoE-MONITOR] monitorInterval utama sudah aktif, melewati timer ganda scheduleNextCheck.');
        return;
    }
    if (scheduleTimer) {
        clearTimeout(scheduleTimer);
        scheduleTimer = null;
    }

    console.log(`[PPPoE-MONITOR] Menjadwalkan pemeriksaan berikutnya dalam ${PPPoE_CONFIG.checkInterval / 1000} detik`);

    scheduleTimer = setTimeout(async function _onTimeout() {
        scheduleTimer = null;
        if (!autoScheduleEnabled || isMonitoring) {
            return;
        }
        try {
            await checkPPPoEChanges();
        } catch (error) {
            console.error('[PPPoE-MONITOR] Error pada timeout function:', error.message);
        } finally {
            if (autoScheduleEnabled && !isMonitoring) {
                scheduleNextCheck();
            }
        }
    }, PPPoE_CONFIG.checkInterval);
    if (scheduleTimer && typeof scheduleTimer.unref === 'function') scheduleTimer.unref();
}

// Mulai penjadwalan pemeriksaan (hanya jika auto-schedule aktif dari settings yang disimpan)
console.log(`[PPPoE-MONITOR] Status auto-schedule dari settings: ${autoScheduleEnabled ? 'AKTIF' : 'NONAKTIF (Manual Only)'}`);
if (autoScheduleEnabled) {
    scheduleNextCheck();
}

// Start PPPoE monitoring
async function startPPPoEMonitoring() {
    try {
        if (isMonitoring) {
            logger.info('PPPoE monitoring is already running');
            return { success: true, message: 'Monitoring sudah berjalan' };
        }

        const settings = deps.pppoeNotifications.getSettings();
        const interval = settings.monitorInterval || 60000; // Default 1 minute

        // Hentikan fallback scheduleTimer agar tidak terjadi 2 loop paralel yang menabrak API MikroTik
        if (scheduleTimer) {
            clearTimeout(scheduleTimer);
            scheduleTimer = null;
        }

        if (monitorInterval) {
            clearInterval(monitorInterval);
        }

        monitorInterval = setInterval(async () => {
            await checkPPPoEChanges();
        }, interval);
        if (monitorInterval && typeof monitorInterval.unref === 'function') monitorInterval.unref();

        isMonitoring = true;
        logger.info(`PPPoE monitoring started with interval ${interval}ms`);

        return {
            success: true,
            message: `PPPoE monitoring dimulai dengan interval ${interval / 1000} detik`
        };
    } catch (error) {
        logger.error(`Error starting PPPoE monitoring: ${error.message}`);
        return {
            success: false,
            message: `Gagal memulai monitoring: ${error.message}`
        };
    }
}

// Stop PPPoE monitoring
function stopPPPoEMonitoring() {
    try {
        if (monitorInterval) {
            clearInterval(monitorInterval);
            monitorInterval = null;
        }
        if (scheduleTimer) {
            clearTimeout(scheduleTimer);
            scheduleTimer = null;
        }

        isMonitoring = false;
        logger.info('PPPoE monitoring stopped');

        return {
            success: true,
            message: 'PPPoE monitoring dihentikan'
        };
    } catch (error) {
        logger.error(`Error stopping PPPoE monitoring: ${error.message}`);
        return {
            success: false,
            message: `Gagal menghentikan monitoring: ${error.message}`
        };
    }
}

// Restart PPPoE monitoring
async function restartPPPoEMonitoring() {
    try {
        stopPPPoEMonitoring();
        await deps.sleep(1000);
        return await startPPPoEMonitoring();
    } catch (error) {
        logger.error(`Error restarting PPPoE monitoring: ${error.message}`);
        return {
            success: false,
            message: `Gagal restart monitoring: ${error.message}`
        };
    }
}

// Get monitoring status
function getMonitoringStatus() {
    const settings = deps.pppoeNotifications.getSettings();
    const adminNumbers = deps.pppoeNotifications.getAdminNumbers();
    const technicianNumbers = deps.pppoeNotifications.getTechnicianNumbers();

    return {
        isRunning: isMonitoring,
        notificationsEnabled: settings.enabled,
        loginNotifications: settings.loginNotifications,
        logoutNotifications: settings.logoutNotifications,
        interval: settings.monitorInterval,
        adminNumbers: adminNumbers,
        technicianNumbers: technicianNumbers,
        activeConnections: lastActivePPPoE.length
    };
}

// Set monitoring interval
async function setMonitoringInterval(intervalMs) {
    try {
        const settings = deps.pppoeNotifications.getSettings();
        settings.monitorInterval = intervalMs;

        if (deps.pppoeNotifications.saveSettings(settings)) {
            if (isMonitoring) {
                await restartPPPoEMonitoring();
            }

            logger.info(`PPPoE monitoring interval updated to ${intervalMs}ms`);
            return {
                success: true,
                message: `Interval monitoring diubah menjadi ${intervalMs / 1000} detik`
            };
        } else {
            return {
                success: false,
                message: 'Gagal menyimpan pengaturan interval'
            };
        }
    } catch (error) {
        logger.error(`Error setting monitoring interval: ${error.message}`);
        return {
            success: false,
            message: `Gagal mengubah interval: ${error.message}`
        };
    }
}

// Initialize monitoring on startup
async function initializePPPoEMonitoring() {
    try {
        const settings = deps.pppoeNotifications.getSettings();

        if (settings.enabled) {
            await startPPPoEMonitoring();
            logger.info('PPPoE monitoring auto-started on initialization');
        } else {
            logger.info('PPPoE monitoring disabled in settings');
        }
    } catch (error) {
        logger.error(`Error initializing PPPoE monitoring: ${error.message}`);
    }
}

// Set WhatsApp socket
function setSock(sockInstance) {
    deps.pppoeNotifications.setSock(sockInstance);
}

// Fungsi untuk mem-parse format tanggal MikroTik (mmm/dd/yyyy hh:mm:ss)
function parseMikrotikDate(dateStr) {
    if (!dateStr || dateStr === 'never' || dateStr === 'N/A') return null;

    const months = {
        'jan': 0, 'feb': 1, 'mar': 2, 'apr': 3, 'may': 4, 'jun': 5,
        'jul': 6, 'aug': 7, 'sep': 8, 'oct': 9, 'nov': 10, 'dec': 11
    };

    try {
        const parts = dateStr.split(' ');
        const dateParts = parts[0].split('/');
        const timeParts = parts[1].split(':');

        const month = months[dateParts[0].toLowerCase()];
        const day = parseInt(dateParts[1], 10);
        const year = parseInt(dateParts[2], 10);

        const hour = parseInt(timeParts[0], 10);
        const minute = parseInt(timeParts[1], 10);
        const second = parseInt(timeParts[2], 10);

        return new Date(year, month, day, hour, minute, second);
    } catch (e) {
        return null;
    }
}

// Fungsi untuk membuat laporan user disconnect per jam dengan pengelompokan area
async function generateHourlyDisconnectReport() {
    try {
        console.log('[PPPoE-MONITOR] Memulai pembuatan laporan disconnect per jam (v2)...');

        const conn = await deps.getMikrotikConnection();
        if (!conn) {
            console.error('[PPPoE-MONITOR] Gagal koneksi ke Mikrotik untuk laporan');
            return;
        }

        const routerInfo = await new Promise((resolve) => {
            deps.dbService.get('SELECT name FROM routers LIMIT 1', [], (err, row) => {
                resolve(row || { name: 'Utama' });
            });
        });

        const areas = await new Promise((resolve) => {
            deps.dbService.all('SELECT id, name FROM coverage_areas', [], (err, rows) => {
                resolve(rows || []);
            });
        });
        const areaMap = new Map(areas.map((a) => [a.id, a.name]));

        const customers = await new Promise((resolve) => {
            deps.dbService.all('SELECT pppoe_username, coverage_area_id FROM customers WHERE pppoe_username IS NOT NULL', [], (err, rows) => {
                resolve(rows || []);
            });
        });

        const customerAreaMap = new Map();
        const areaTotalSubscribers = new Map();

        customers.forEach((c) => {
            customerAreaMap.set(c.pppoe_username, c.coverage_area_id);
            const areaId = c.coverage_area_id || 0;
            areaTotalSubscribers.set(areaId, (areaTotalSubscribers.get(areaId) || 0) + 1);
        });

        const secrets = await conn.write('/ppp/secret/print', ['=.proplist=name,comment,last-logged-out,disabled']);
        const activeRes = await deps.getActivePPPoEConnections(null, { bypassCache: true });
        if (!activeRes || !activeRes.success) {
            console.warn('[PPPoE-MONITOR] Gagal verifikasi koneksi aktif untuk laporan per jam, dibatalkan.');
            return { success: false, message: 'Gagal ambil sesi aktif MikroTik' };
        }
        const activeNames = new Set(activeRes.data.map((c) => normalizeUsername(c && c.name)));

        const now = new Date();
        const oneHourAgo = new Date(now.getTime() - (60 * 60 * 1000));

        const groupedReports = {};

        areaTotalSubscribers.forEach((total, areaId) => {
            groupedReports[areaId] = {
                name: areaMap.get(areaId) || (areaId === 0 ? 'Tanpa Area' : `Area ID: ${areaId}`),
                offlineCount: 0,
                totalCount: total,
                maxDurationHours: 0
            };
        });

        for (const secret of secrets) {
            if (activeNames.has(normalizeUsername(secret.name)) || secret.disabled === 'yes' || secret.disabled === 'true') continue;

            const areaId = customerAreaMap.get(secret.name) || 0;

            if (!groupedReports[areaId]) {
                groupedReports[areaId] = {
                    name: areaMap.get(areaId) || (areaId === 0 ? 'Tanpa Area' : `Area ID: ${areaId}`),
                    offlineCount: 0,
                    totalCount: 1,
                    maxDurationHours: 0
                };
            }

            const lastLogout = parseMikrotikDate(secret['last-logged-out']);

            if (lastLogout) {
                const durationMs = now - lastLogout;
                const hours = Math.floor(durationMs / (1000 * 60 * 60));

                if (lastLogout <= oneHourAgo) {
                    groupedReports[areaId].offlineCount++;
                    if (hours > groupedReports[areaId].maxDurationHours) {
                        groupedReports[areaId].maxDurationHours = hours;
                    }
                }
            } else {
                groupedReports[areaId].offlineCount++;
            }
        }

        const reportsWithOffline = Object.values(groupedReports).filter((r) => r.offlineCount > 0);

        console.log(`[PPPoE-MONITOR] Ditemukan ${reportsWithOffline.length} area dengan gangguan`);

        if (reportsWithOffline.length > 0) {
            await deps.pppoeNotifications.sendHourlyDisconnectReport({
                siteName: routerInfo.name,
                areas: reportsWithOffline
            });
        }

        return { success: true, areaCount: reportsWithOffline.length };
    } catch (error) {
        console.error('[PPPoE-MONITOR] Error saat generate laporan disconnect v2:', error.message);
        return { success: false, message: error.message };
    }
}

/**
 * Evaluasi apakah alert gangguan masal ODP/Wilayah boleh dikirim (anti-spam deduplication & cooldown).
 */
function canTriggerOutageAlert(key, users, nowMs, cooldownMs) {
    const existing = activeOutageAlerts.get(key);
    if (!existing) return true;

    const elapsed = nowMs - existing.alertedAt;
    if (elapsed >= cooldownMs) return true;

    // Izinkan eskalasi hanya jika lonjakan signifikan (>= 5 user tambahan) setelah minimal 15 menit
    if (users.length >= (existing.lastCount || 0) + 5 && elapsed >= 15 * 60 * 1000) {
        return true;
    }

    return false;
}

function recordOutageAlert(key, meta, nowMs) {
    activeOutageAlerts.set(key, {
        ...meta,
        alertedAt: nowMs,
        lastCount: meta.users.length
    });
}

// Fungsi untuk mendeteksi gangguan masal berdasarkan ODP dan Area (dengan verifikasi live + anti-spam cooldown)
async function detectMassiveOutage(logouts) {
    try {
        if (!Array.isArray(logouts) || logouts.length < 2) return { sentOdp: 0, sentArea: 0 };

        const technicianGroupId = deps.getSetting('technician_group_id', '');
        if (!technicianGroupId) return { sentOdp: 0, sentArea: 0 };

        const waNotifications = deps.getWaNotifications();
        if (!waNotifications || !waNotifications.sock || typeof waNotifications.sock.sendMessage !== 'function') {
            logger.warn('[PPPoE-MONITOR] Socket WhatsApp belum siap, menunda evaluasi kirim alert gangguan masal.');
            return { sentOdp: 0, sentArea: 0, skipped: 'wa_not_ready' };
        }

        // 1. Tunggu jeda singkat lalu VERIFIKASI LIVE ke MikroTik (bypass cache) sebelum kirim WA!
        //    Ini memastikan pelanggan yang hanya reconnect 1-2 detik atau hasil glitch API yang sudah UP
        //    TIDAK PERNAH memicu pesan "GANGGUAN MASAL TERDETEKSI (ODP)".
        if (deps.outageVerifyDelayMs > 0) {
            await deps.sleep(deps.outageVerifyDelayMs);
        }

        const liveSnap = await fetchRawPPPoESnapshot();
        if (!liveSnap.ok || !Array.isArray(liveSnap.data)) {
            logger.warn('[PPPoE-MONITOR] Verifikasi live MikroTik gagal sebelum kirim alert ODP — dibatalkan agar tidak spam false-positive.');
            return { sentOdp: 0, sentArea: 0, skipped: 'verify_failed' };
        }

        const liveOnlineSet = new Set(liveSnap.data.map((c) => normalizeUsername(c && c.name)).filter(Boolean));

        // Hanya proses user yang BENAR-BENAR masih offline saat ini DAN bukan dari router yang sedang unreachable
        const verifiedLogoutNames = [];
        const seenLogoutKeys = new Set();
        for (const item of logouts) {
            const conn = item && item.connection;
            const rawName = conn && conn.name;
            const key = normalizeUsername(rawName);
            if (!key || seenLogoutKeys.has(key)) continue;

            if (belongsToUnreachableRouter(conn, liveSnap.unreachable, liveSnap.unreachableRouterIds)) {
                continue;
            }
            if (liveOnlineSet.has(key)) {
                // User SUDAH UP! Jangan masukkan ke daftar gangguan!
                continue;
            }

            seenLogoutKeys.add(key);
            verifiedLogoutNames.push(rawName.trim());
        }

        const threshold = Math.max(2, parseInt(deps.getSetting('trouble_report.massive_outage_threshold', '3'), 10) || 3);
        if (verifiedLogoutNames.length < threshold) {
            logger.info(`[PPPoE-MONITOR] Setelah verifikasi live, hanya ${verifiedLogoutNames.length} user yang masih offline (< threshold ${threshold}). Alert dibatalkan.`);
            return { sentOdp: 0, sentArea: 0, skipped: 'below_threshold_after_verify' };
        }

        // 2. Ambil info ODP, Area, dan status pelanggan dari database
        const customers = await new Promise((resolve) => {
            const placeholders = verifiedLogoutNames.map(() => '?').join(',');
            deps.dbService.all(`
                SELECT c.pppoe_username, c.status, c.odp_id, c.coverage_area_id, o.name as odp_name, a.name as area_name
                FROM customers c
                LEFT JOIN odps o ON c.odp_id = o.id
                LEFT JOIN coverage_areas a ON c.coverage_area_id = a.id
                WHERE c.pppoe_username IN (${placeholders})
            `, verifiedLogoutNames, (err, rows) => {
                resolve(rows || []);
            });
        });

        // Abaikan pelanggan yang memang berstatus isolir / nonaktif agar jadwal auto-isolir tidak memicu alert FO cut ODP
        const activeCustomers = customers.filter((c) => {
            const st = String(c.status || 'active').trim().toLowerCase();
            return !NON_ACTIVE_CUSTOMER_STATUSES.has(st) && !liveOnlineSet.has(normalizeUsername(c.pppoe_username));
        });

        if (activeCustomers.length === 0) return { sentOdp: 0, sentArea: 0 };

        // Klastering berdasarkan ODP (deduplikasi username per ODP)
        const odpClusters = {};
        activeCustomers.forEach((c) => {
            if (c.odp_id) {
                if (!odpClusters[c.odp_id]) {
                    odpClusters[c.odp_id] = { id: c.odp_id, name: c.odp_name || `ODP-${c.odp_id}`, users: [] };
                }
                if (!odpClusters[c.odp_id].users.includes(c.pppoe_username)) {
                    odpClusters[c.odp_id].users.push(c.pppoe_username);
                }
            }
        });

        // Klastering berdasarkan Area (deduplikasi username per Area)
        const areaClusters = {};
        activeCustomers.forEach((c) => {
            if (c.coverage_area_id) {
                if (!areaClusters[c.coverage_area_id]) {
                    areaClusters[c.coverage_area_id] = { id: c.coverage_area_id, name: c.area_name || `Area-${c.coverage_area_id}`, users: [] };
                }
                if (!areaClusters[c.coverage_area_id].users.includes(c.pppoe_username)) {
                    areaClusters[c.coverage_area_id].users.push(c.pppoe_username);
                }
            }
        });

        const nowMs = deps.now();
        const cooldownMinutes = Math.max(5, parseInt(deps.getSetting('trouble_report.massive_outage_cooldown_minutes', '60'), 10) || 60);
        const cooldownMs = cooldownMinutes * 60 * 1000;
        const appBaseUrl = deps.getSetting('app_base_url', 'https://mediatechdigital.net');

        const pendingOdps = [];
        for (const odpId in odpClusters) {
            const cluster = odpClusters[odpId];
            if (cluster.users.length >= threshold) {
                const key = `odp:${odpId}`;
                if (canTriggerOutageAlert(key, cluster.users, nowMs, cooldownMs)) {
                    pendingOdps.push({ key, ...cluster });
                } else {
                    logger.info(`[PPPoE-MONITOR] Suppress duplikat alert ODP ${cluster.name} (masih dalam masa cooldown ${cooldownMinutes} menit).`);
                }
            }
        }

        let sentOdp = 0;
        // Jika >= 4 ODP mati bersamaan dalam 1 detik, gabungkan jadi 1 pesan ringkas (indikasi PON/OLT/Backbone) agar grup teknisi tidak kebanjiran puluhan chat
        if (pendingOdps.length >= 4) {
            const totalAffected = pendingOdps.reduce((acc, o) => acc + o.users.length, 0);
            const odpLines = pendingOdps
                .slice(0, 15)
                .map((o) => `• *${o.name}* (${o.users.length} user)`)
                .join('\n');
            const moreLine = pendingOdps.length > 15 ? `\n...dan ${pendingOdps.length - 15} ODP lainnya.` : '';
            const msg = `🚨 *GANGGUAN MASAL MULTI-ODP (${pendingOdps.length} ODP)*\n\n👥 *Total Terkonfirmasi Offline*: ${totalAffected} pelanggan secara bersamaan.\n\n📍 *Daftar ODP Terdampak*:\n${odpLines}${moreLine}\n\n⚠️ Terindikasi gangguan hulu (Port PON / OLT / Backbone Distribusi). Mohon teknisi cek jalur utama!\n\n🔗 *Kelola Tiket*: ${appBaseUrl}/technician/troubletickets`;
            await waNotifications.sock.sendMessage(technicianGroupId, { text: msg });
            for (const o of pendingOdps) {
                recordOutageAlert(o.key, { type: 'odp', id: o.id, name: o.name, users: o.users }, nowMs);
            }
            sentOdp = 1;
        } else {
            for (const o of pendingOdps) {
                const msg = `🚨 *GANGGUAN MASAL TERDETEKSI (ODP)*\n\n📍 *ODP*: ${o.name}\n👥 *Total Offline*: ${o.users.length} pelanggan secara bersamaan.\n\n📋 *User Terdampak*:\n${o.users.join(', ')}\n\n⚠️ Mohon teknisi segera cek kabel distribusi atau ODP tersebut!\n\n🔗 *Kelola Tiket*: ${appBaseUrl}/technician/troubletickets`;
                await waNotifications.sock.sendMessage(technicianGroupId, { text: msg });
                recordOutageAlert(o.key, { type: 'odp', id: o.id, name: o.name, users: o.users }, nowMs);
                sentOdp++;
            }
        }

        // Cek Area Outage
        let sentArea = 0;
        for (const areaId in areaClusters) {
            const cluster = areaClusters[areaId];
            if (cluster.users.length >= threshold + 2) {
                const key = `area:${areaId}`;
                if (!canTriggerOutageAlert(key, cluster.users, nowMs, cooldownMs)) {
                    logger.info(`[PPPoE-MONITOR] Suppress duplikat alert Wilayah ${cluster.name} (masih dalam masa cooldown ${cooldownMinutes} menit).`);
                    continue;
                }
                const msg = `🆘 *GANGGUAN MASAL TERDETEKSI (WILAYAH)*\n\n🏘️ *Area*: ${cluster.name}\n👥 *Total Offline*: ${cluster.users.length} pelanggan secara bersamaan.\n\n⚠️ Terdeteksi indikasi gangguan pada jalur backbone atau distribusi area tersebut. Segera investigasi!\n\n🔗 *Kelola Tiket*: ${appBaseUrl}/technician/troubletickets`;
                await waNotifications.sock.sendMessage(technicianGroupId, { text: msg });
                recordOutageAlert(key, { type: 'area', id: cluster.id, name: cluster.name, users: cluster.users }, nowMs);
                sentArea++;
            }
        }

        return { sentOdp, sentArea };
    } catch (error) {
        console.error('[PPPoE-MONITOR] Error in massive outage detection:', error.message);
        return { sentOdp: 0, sentArea: 0, error: error.message };
    }
}

// Helper reset state internal (digunakan oleh unit test)
function resetState() {
    stopPPPoEMonitoring();
    previousPPPoEData = [];
    lastActivePPPoE = [];
    isChecking = false;
    activeOutageAlerts.clear();
}

function getOutageAlertState() {
    return Array.from(activeOutageAlerts.entries()).map(([key, val]) => ({ key, ...val }));
}

module.exports = {
    deps,
    resetState,
    getOutageAlertState,
    detectMassiveOutage,
    setSock,
    startPPPoEMonitoring,
    stopPPPoEMonitoring,
    restartPPPoEMonitoring,
    getMonitoringStatus,
    setMonitoringInterval,
    initializePPPoEMonitoring,
    checkPPPoEChanges,
    generateHourlyDisconnectReport,
    // Toggle & on-demand API
    toggleAutoSchedule,
    isAutoScheduleEnabled,
    runOnDemandCheck
};