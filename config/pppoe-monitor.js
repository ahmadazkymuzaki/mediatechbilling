// pppoe-monitor.js - Enhanced PPPoE monitoring with notification control
const logger = require('./logger');
const pppoeNotifications = require('./pppoe-notifications');
const { getActivePPPoEConnections, getMikrotikConnection } = require('./mikrotik');
const troubleReport = require('./troubleReport');
const { getSetting, getBooleanSetting, parseStrictBoolean } = require('./settingsManager');
const dbService = require('../services/database');

let monitorInterval = null;
let lastActivePPPoE = [];
let isMonitoring = false;
let previousPPPoEData = [];
let isChecking = false; // Mencegah pengecekan bersamaan

// Toggle untuk auto-schedule. Dibaca dari settings agar persist saat server restart.
// Default: false (Manual Only) — admin harus aktifkan secara eksplisit.
let autoScheduleEnabled = getBooleanSetting('pppoe_monitor.auto_schedule_enabled', false);

// Tambahkan konfigurasi untuk pemeriksaan PPPoE
const PPPoE_CONFIG = {
    checkInterval: 30000, // 30 detik
    maxRetries: 3,
    retryDelay: 5000 // 5 detik
};

// Tambahkan fungsi utilitas untuk menangani timeout
function withTimeout(promise, timeoutMs, timeoutMessage = 'Operation timed out') {
    return Promise.race([
        promise,
        new Promise((_, reject) => 
            setTimeout(() => reject(new Error(`${timeoutMessage} after ${timeoutMs}ms`)), timeoutMs)
        )
    ]);
}

// Fungsi untuk mendapatkan data PPPoE saat ini dari Mikrotik
async function getCurrentPPPoEData() {
    try {
        console.log('[PPPoE-MONITOR] Mengambil data PPPoE aktif dari Mikrotik...');
        
        // Gunakan fungsi yang sudah ada untuk mendapatkan koneksi PPPoE aktif
        const result = await withTimeout(getActivePPPoEConnections(), 10000, 'Timeout saat mengambil data PPPoE dari Mikrotik');
        
        if (result && result.success && Array.isArray(result.data)) {
            console.log(`[PPPoE-MONITOR] Ditemukan ${result.data.length} koneksi PPPoE aktif`);
            return result.data;
        } else {
            console.warn('[PPPoE-MONITOR] Gagal mendapatkan data PPPoE aktif dari Mikrotik');
            return [];
        }
    } catch (error) {
        console.error('[PPPoE-MONITOR] Error saat mengambil data PPPoE dari Mikrotik:', error.message);
        return [];
    }
}

// Fungsi untuk membandingkan data PPPoE
async function comparePPPoEData(previousData, currentData) {
    try {
        console.log('[PPPoE-MONITOR] Membandingkan data PPPoE...');
        
        // Jika tidak ada data sebelumnya, semua data saat ini adalah "baru"
        if (!previousData || previousData.length === 0) {
            console.log('[PPPoE-MONITOR] Tidak ada data sebelumnya, semua koneksi dianggap baru');
            return currentData.map(conn => ({
                type: 'new',
                connection: conn
            }));
        }
        
        // Buat map dari data sebelumnya untuk pencarian cepat
        const previousMap = new Map();
        previousData.forEach(conn => {
            if (conn.name) {
                previousMap.set(conn.name, conn);
            }
        });
        
        // Buat map dari data saat ini
        const currentMap = new Map();
        currentData.forEach(conn => {
            if (conn.name) {
                currentMap.set(conn.name, conn);
            }
        });
        
        const changes = [];
        
        // Cari koneksi baru (ada di current tapi tidak di previous)
        currentData.forEach(conn => {
            if (conn.name && !previousMap.has(conn.name)) {
                changes.push({
                    type: 'login',
                    connection: conn
                });
            }
        });
        
        // Cari koneksi yang logout (ada di previous tapi tidak di current)
        previousData.forEach(conn => {
            if (conn.name && !currentMap.has(conn.name)) {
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

// Fungsi untuk memproses perubahan PPPoE
async function processPPPoEChange(change) {
    try {
        console.log('[PPPoE-MONITOR] Memproses perubahan PPPoE:', JSON.stringify(change, null, 2));
        
        // Dapatkan pengaturan notifikasi
        const settings = pppoeNotifications.getSettings();
        
        // Proses berdasarkan tipe perubahan
        switch (change.type) {
            case 'login':
                if (settings.loginNotifications) {
                    console.log('[PPPoE-MONITOR] Mengirim notifikasi login untuk:', change.connection.name);
                    await pppoeNotifications.sendLoginNotification(change.connection);
                } else {
                    console.log('[PPPoE-MONITOR] Notifikasi login dinonaktifkan untuk:', change.connection.name);
                }

                // Auto-Resolve Logic
                if (getSetting('trouble_report.auto_resolve_pppoe', 'false') === 'true') {
                    console.log(`[PPPoE-MONITOR] Auto-resolve aktif. Mengecek tiket untuk ${change.connection.name}...`);
                    try {
                        const reports = troubleReport.getAllTroubleReports();
                        // Cari tiket open milik user ini
                        const userTicket = reports.find(r => 
                            (r.status === 'open' || r.status === 'in_progress') && 
                            r.description.includes(change.connection.name)
                        );
                        
                        if (userTicket) {
                            console.log(`[PPPoE-MONITOR] Ditemukan tiket aktif #${userTicket.id} untuk ${change.connection.name}. Auto-resolving...`);
                            
                            const notifyCustomer = getSetting('trouble_report.auto_resolve_notify_customer', 'true') === 'true';
                            
                            troubleReport.updateTroubleReportStatus(
                                userTicket.id, 
                                'resolved', 
                                'Sistem mendeteksi PPPoE sudah online kembali. Tiket diselesaikan secara otomatis oleh sistem.',
                                notifyCustomer
                            );

                            // Notifikasi ke grup teknisi
                            const technicianGroupId = getSetting('technician_group_id', '');
                            if (technicianGroupId && waNotifications.sock) {
                                const companyHeader = getSetting('company_header', 'ALIJAYA DIGITAL NETWORK');
                                const resolveMsg = `✅ *AUTO-RESOLVE TICKET*\n\n*${companyHeader}*\nTiket #${userTicket.id} milik *${userTicket.name}* (${change.connection.name}) telah diselesaikan secara otomatis oleh sistem karena PPPoE terdeteksi online kembali.`;
                                waNotifications.sock.sendMessage(technicianGroupId, { text: resolveMsg }).catch(e => {
                                    console.error('[PPPoE-MONITOR] Gagal kirim notifikasi auto-resolve ke grup:', e.message);
                                });
                            }
                        }
                    } catch (resolveErr) {
                        console.error('[PPPoE-MONITOR] Error auto-resolving ticket:', resolveErr.message);
                    }
                }
                break;
                
            case 'logout':
                if (settings.logoutNotifications) {
                    console.log('[PPPoE-MONITOR] Mengirim notifikasi logout untuk:', change.connection.name);
                    await pppoeNotifications.sendLogoutNotification(change.connection);
                } else {
                    console.log('[PPPoE-MONITOR] Notifikasi logout dinonaktifkan untuk:', change.connection.name);
                }

                // Auto Ticketing Logic
                const isAutoTicketEnabled = getSetting('trouble_report.auto_ticket_pppoe', 'false');
                console.log(`[PPPoE-MONITOR] Status Auto-Ticket: ${isAutoTicketEnabled} (Type: ${typeof isAutoTicketEnabled})`);
                
                if (isAutoTicketEnabled === 'true' || isAutoTicketEnabled === true) {
                    const thresholdStr = getSetting('trouble_report.auto_ticket_threshold', '5');
                    const threshold = parseInt(thresholdStr) || 5;
                    console.log(`[PPPoE-MONITOR] Auto-ticketing aktif. Menunggu ${threshold} menit untuk ${change.connection.name}...`);
                    
                    setTimeout(async () => {
                        try {
                            // Cek apakah user masih offline
                            const activeRes = await getActivePPPoEConnections();
                            const stillOffline = activeRes.success && !activeRes.data.some(c => c.name === change.connection.name);
                            
                            if (stillOffline) {
                                console.log(`[PPPoE-MONITOR] User ${change.connection.name} masih offline setelah ${threshold} menit. Membuat tiket otomatis...`);
                                
                                // Cari info pelanggan di database
                                const customer = await new Promise((resolve) => {
                                    dbService.get('SELECT * FROM customers WHERE pppoe_username = ?', [change.connection.name], (err, row) => {
                                        resolve(row);
                                    });
                                });

                                if (customer) {
                                    console.log(`[PPPoE-MONITOR] Pelanggan ditemukan: ${customer.name}. Membuat tiket...`);
                                    const newTicket = troubleReport.createTroubleReport({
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
                                } else {
                                    console.warn(`[PPPoE-MONITOR] ❌ Pelanggan dengan PPPoE ${change.connection.name} tidak ditemukan di database (Tabel customers, kolom pppoe_username). Pastikan username PPPoE di Mikrotik sama dengan yang diinput di data pelanggan.`);
                                }
                            } else {
                                console.log(`[PPPoE-MONITOR] User ${change.connection.name} sudah kembali online. Batal membuat tiket otomatis.`);
                            }
                        } catch (err) {
                            console.error('[PPPoE-MONITOR] Error pada auto-ticketing timeout:', err.message);
                        }
                    }, threshold * 60 * 1000);
                }
                break;
                
            case 'new':
                if (settings.loginNotifications) {
                    console.log('[PPPoE-MONITOR] Mengirim notifikasi koneksi baru untuk:', change.connection.name);
                    await pppoeNotifications.sendLoginNotification(change.connection);
                } else {
                    console.log('[PPPoE-MONITOR] Notifikasi koneksi baru dinonaktifkan untuk:', change.connection.name);
                }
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

// Perbaiki fungsi checkPPPoEChanges dengan penanganan error yang lebih baik
async function checkPPPoEChanges() {
    try {
        console.log('[PPPoE-MONITOR] Memeriksa perubahan PPPoE...');
        
        // Cek koneksi WhatsApp dengan penanganan error yang lebih baik
        const waNotifications = require('./whatsapp-notifications');
        const isWaConnected = (global.whatsappStatus && global.whatsappStatus.connected) || waNotifications.sock;
        
        if (!isWaConnected) {
            console.warn('[PPPoE-MONITOR] WhatsApp tidak terhubung, melewatkan notifikasi (Status:', global.whatsappStatus ? global.whatsappStatus.connected : 'null', ')');
            // Tetap lanjutkan monitoring data (tanpa notifikasi) agar status internal tetap up-to-date
        }

        // Dapatkan data pelanggan PPPoE terbaru dari Mikrotik
        let currentPPPoEData;
        try {
            console.log('[PPPoE-MONITOR] Mengambil data PPPoE terbaru dari Mikrotik...');
            currentPPPoEData = await withTimeout(getCurrentPPPoEData(), 10000, 'Timeout saat mengambil data PPPoE');
        } catch (getDataError) {
            console.error('[PPPoE-MONITOR] Error saat mendapatkan data PPPoE:', getDataError.message);
            return;
        }
        
        if (!currentPPPoEData) {
            console.warn('[PPPoE-MONITOR] Gagal mendapatkan data PPPoE');
            return;
        }

        // Bandingkan dengan data sebelumnya
        let changes;
        try {
            console.log('[PPPoE-MONITOR] Membandingkan data PPPoE...');
            changes = await withTimeout(comparePPPoEData(previousPPPoEData, currentPPPoEData), 5000, 'Timeout saat membandingkan data PPPoE');
        } catch (compareError) {
            console.error('[PPPoE-MONITOR] Error saat membandingkan data PPPoE:', compareError.message);
            return;
        }
        
        // Proses perubahan dengan penanganan error per item
        if (changes && changes.length > 0) {
            console.log(`[PPPoE-MONITOR] Ditemukan ${changes.length} perubahan PPPoE`);
            
            // Kirim notifikasi untuk setiap perubahan dengan penanganan error individual
            for (const change of changes) {
                try {
                    console.log('[PPPoE-MONITOR] Memproses perubahan:', JSON.stringify(change, null, 2));
                    await withTimeout(processPPPoEChange(change), 15000, 'Timeout saat memproses perubahan PPPoE');
                } catch (processError) {
                    console.error('[PPPoE-MONITOR] Error saat memproses perubahan:', processError.message);
                    // Lanjutkan ke perubahan berikutnya meskipun ada error
                    continue;
                }
            }
        } else {
            console.log('[PPPoE-MONITOR] Tidak ada perubahan PPPoE');
        }

        // --- Massive Outage Detection Logic ---
        if (changes && changes.length > 0) {
            const logouts = changes.filter(c => c.type === 'logout' || c.type === 'logout_ongoing');
            if (logouts.length >= 2) { // Minimal 2 untuk mulai analisa klaster
                console.log(`[PPPoE-MONITOR] Menganalisa potensi gangguan masal dari ${logouts.length} logout...`);
                await detectMassiveOutage(logouts);
            }
        }

        // Update data sebelumnya
        previousPPPoEData = currentPPPoEData;
        console.log('[PPPoE-MONITOR] Pemeriksaan selesai');
        
    } catch (error) {
        console.error('[PPPoE-MONITOR] Error tidak terduga saat memeriksa perubahan PPPoE:', error.message);
        // Jangan biarkan error menghentikan monitor
        // Proses akan dilanjutkan pada interval berikutnya
    }
}

// Fungsi untuk mengaktifkan/menonaktifkan auto-schedule PPPoE monitor
function toggleAutoSchedule(enable) {
    const prev = isAutoScheduleEnabled();
    autoScheduleEnabled = parseStrictBoolean(enable, false);
    // Simpan ke settingsManager sebagai boolean eksplisit agar persist saat server restart
    try {
        const { setSetting, clearSettingsCache } = require('./settingsManager');
        setSetting('pppoe_monitor.auto_schedule_enabled', autoScheduleEnabled);
        clearSettingsCache();
    } catch (saveErr) {
        logger.warn(`[PPPoE-MONITOR] Gagal menyimpan status auto-schedule ke settings: ${saveErr.message}`);
    }
    logger.info(`[PPPoE-MONITOR] Auto-schedule ${autoScheduleEnabled ? 'DIAKTIFKAN' : 'DINONAKTIFKAN'} (sebelumnya: ${prev ? 'aktif' : 'nonaktif'})`);
    
    // Jika baru diaktifkan dan sebelumnya nonaktif, langsung mulai scheduling
    if (autoScheduleEnabled && !prev) {
        logger.info('[PPPoE-MONITOR] Memulai scheduleNextCheck() karena baru diaktifkan...');
        scheduleNextCheck();
    }
    
    return { success: true, enabled: autoScheduleEnabled };
}


// Fungsi untuk mendapatkan status auto-schedule dari source of truth terbaru
function isAutoScheduleEnabled() {
    autoScheduleEnabled = getBooleanSetting('pppoe_monitor.auto_schedule_enabled', autoScheduleEnabled);
    return autoScheduleEnabled;
}

// Fungsi on-demand: jalankan pengecekan sekali tanpa menunggu interval
async function runOnDemandCheck(requesterId) {
    if (isChecking) {
        logger.warn(`[PPPoE-MONITOR] Pengecekan sedang berjalan, abaikan permintaan dari ${requesterId || 'unknown'}`);
        return { success: false, message: 'Pengecekan sedang berjalan, harap tunggu...' };
    }
    isChecking = true;
    logger.info(`[PPPoE-MONITOR] On-demand check diminta oleh: ${requesterId || 'system'}`);
    try {
        await checkPPPoEChanges();
        return { success: true, message: 'Pengecekan selesai.' };
    } catch (error) {
        logger.error(`[PPPoE-MONITOR] Error saat on-demand check: ${error.message}`);
        return { success: false, message: error.message };
    } finally {
        isChecking = false;
    }
}

// Perbaiki timeout function dengan penanganan error yang lebih baik
function scheduleNextCheck() {
    if (!autoScheduleEnabled) {
        // Jangan jadwalkan berikutnya jika auto-schedule dinonaktifkan
        logger.info('[PPPoE-MONITOR] Auto-schedule dinonaktifkan, tidak menjadwalkan pemeriksaan berikutnya.');
        return;
    }

    console.log(`[PPPoE-MONITOR] Menjadwalkan pemeriksaan berikutnya dalam ${PPPoE_CONFIG.checkInterval/1000} detik`);
    
    setTimeout(async function _onTimeout() {
        if (!autoScheduleEnabled) {
            logger.info('[PPPoE-MONITOR] Auto-schedule dinonaktifkan, melewatkan pemeriksaan.');
            return;
        }
        if (isChecking) {
            // Jadwalkan ulang jika sedang dalam pengecekan
            scheduleNextCheck();
            return;
        }
        isChecking = true;
        try {
            await checkPPPoEChanges();
        } catch (error) {
            console.error('[PPPoE-MONITOR] Error pada timeout function:', error.message);
        } finally {
            isChecking = false;
            // Jadwalkan berikutnya hanya jika masih aktif
            scheduleNextCheck();
        }
    }, PPPoE_CONFIG.checkInterval);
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

        const settings = pppoeNotifications.getSettings();
        const interval = settings.monitorInterval || 60000; // Default 1 minute

        // Clear any existing interval
        if (monitorInterval) {
            clearInterval(monitorInterval);
        }

        // Start monitoring
        monitorInterval = setInterval(async () => {
            await checkPPPoEChanges();
        }, interval);

        isMonitoring = true;
        logger.info(`PPPoE monitoring started with interval ${interval}ms`);
        
        return { 
            success: true, 
            message: `PPPoE monitoring dimulai dengan interval ${interval/1000} detik` 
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
        await new Promise(resolve => setTimeout(resolve, 1000)); // Wait 1 second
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
    const settings = pppoeNotifications.getSettings();
    const adminNumbers = pppoeNotifications.getAdminNumbers();
    const technicianNumbers = pppoeNotifications.getTechnicianNumbers();
    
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
        const settings = pppoeNotifications.getSettings();
        settings.monitorInterval = intervalMs;
        
        if (pppoeNotifications.saveSettings(settings)) {
            // Restart monitoring with new interval if it's running
            if (isMonitoring) {
                await restartPPPoEMonitoring();
            }
            
            logger.info(`PPPoE monitoring interval updated to ${intervalMs}ms`);
            return { 
                success: true, 
                message: `Interval monitoring diubah menjadi ${intervalMs/1000} detik` 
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
        const settings = pppoeNotifications.getSettings();
        
        // Auto-start monitoring if enabled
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
    pppoeNotifications.setSock(sockInstance);
}

// Fungsi untuk mem-parse format tanggal MikroTik (mmm/dd/yyyy hh:mm:ss)
function parseMikrotikDate(dateStr) {
    if (!dateStr || dateStr === 'never' || dateStr === 'N/A') return null;
    
    const months = {
        'jan': 0, 'feb': 1, 'mar': 2, 'apr': 3, 'may': 4, 'jun': 5,
        'jul': 6, 'aug': 7, 'sep': 8, 'oct': 9, 'nov': 10, 'dec': 11
    };
    
    try {
        // Format: may/03/2026 01:23:45
        const parts = dateStr.split(' ');
        const dateParts = parts[0].split('/');
        const timeParts = parts[1].split(':');
        
        const month = months[dateParts[0].toLowerCase()];
        const day = parseInt(dateParts[1]);
        const year = parseInt(dateParts[2]);
        
        const hour = parseInt(timeParts[0]);
        const minute = parseInt(timeParts[1]);
        const second = parseInt(timeParts[2]);
        
        return new Date(year, month, day, hour, minute, second);
    } catch (e) {
        return null;
    }
}

// Fungsi untuk membuat laporan user disconnect per jam dengan pengelompokan area
async function generateHourlyDisconnectReport() {
    try {
        console.log('[PPPoE-MONITOR] Memulai pembuatan laporan disconnect per jam (v2)...');
        
        // 1. Dapatkan koneksi Mikrotik
        const conn = await getMikrotikConnection();
        if (!conn) {
            console.error('[PPPoE-MONITOR] Gagal koneksi ke Mikrotik untuk laporan');
            return;
        }
        
        // 2. Ambil data dari database untuk pemetaan area
        const dbService = require('../services/database');
        
        // Ambil info router (untuk Site Terdampak)
        const routerInfo = await new Promise((resolve) => {
            dbService.get('SELECT name FROM routers LIMIT 1', [], (err, row) => {
                resolve(row || { name: 'Utama' });
            });
        });

        // Ambil semua area coverage
        const areas = await new Promise((resolve) => {
            dbService.all('SELECT id, name FROM coverage_areas', [], (err, rows) => {
                resolve(rows || []);
            });
        });
        const areaMap = new Map(areas.map(a => [a.id, a.name]));

        // Ambil pemetaan pppoe_username -> coverage_area_id
        const customers = await new Promise((resolve) => {
            dbService.all('SELECT pppoe_username, coverage_area_id FROM customers WHERE pppoe_username IS NOT NULL', [], (err, rows) => {
                resolve(rows || []);
            });
        });
        
        const customerAreaMap = new Map();
        const areaTotalSubscribers = new Map(); // Menghitung total subscriber per area
        
        customers.forEach(c => {
            customerAreaMap.set(c.pppoe_username, c.coverage_area_id);
            const areaId = c.coverage_area_id || 0;
            areaTotalSubscribers.set(areaId, (areaTotalSubscribers.get(areaId) || 0) + 1);
        });

        // 3. Ambil data dari Mikrotik
        const secrets = await conn.write('/ppp/secret/print', ['=.proplist=name,comment,last-logged-out,disabled']);
        const activeRes = await getActivePPPoEConnections();
        const activeNames = new Set(activeRes.success ? activeRes.data.map(c => c.name) : []);
        
        const now = new Date();
        const oneHourAgo = new Date(now.getTime() - (60 * 60 * 1000));
        
        // Objek untuk mengelompokkan data per area
        // format: { areaId: { name, offlineCount, totalCount, maxDurationHours } }
        const groupedReports = {};

        // Inisialisasi grup untuk semua area yang punya subscriber
        areaTotalSubscribers.forEach((total, areaId) => {
            groupedReports[areaId] = {
                name: areaMap.get(areaId) || (areaId === 0 ? 'Tanpa Area' : `Area ID: ${areaId}`),
                offlineCount: 0,
                totalCount: total,
                maxDurationHours: 0
            };
        });
        
        for (const secret of secrets) {
            // Lewati jika user aktif atau didisable
            if (activeNames.has(secret.name) || secret.disabled === 'yes') continue;
            
            const areaId = customerAreaMap.get(secret.name) || 0;
            
            // Jika area ini tidak ada di subscriber (aneh, tapi handle aja)
            if (!groupedReports[areaId]) {
                groupedReports[areaId] = {
                    name: areaMap.get(areaId) || (areaId === 0 ? 'Tanpa Area' : `Area ID: ${areaId}`),
                    offlineCount: 0,
                    totalCount: 1,
                    maxDurationHours: 0
                };
            }

            const lastLogout = parseMikrotikDate(secret['last-logged-out']);
            
            // Hitung durasi disconnect
            if (lastLogout) {
                const durationMs = now - lastLogout;
                const hours = Math.floor(durationMs / (1000 * 60 * 60));
                
                // Jika offline >= 1 jam, tambahkan ke hitungan offline area
                if (lastLogout <= oneHourAgo) {
                    groupedReports[areaId].offlineCount++;
                    if (hours > groupedReports[areaId].maxDurationHours) {
                        groupedReports[areaId].maxDurationHours = hours;
                    }
                }
            } else {
                // Jika belum pernah login/logout tercatat (never)
                // Anggap offline tapi durasi 0 jam
                groupedReports[areaId].offlineCount++;
            }
        }
        
        // Filter area yang punya user offline
        const reportsWithOffline = Object.values(groupedReports).filter(r => r.offlineCount > 0);
        
        console.log(`[PPPoE-MONITOR] Ditemukan ${reportsWithOffline.length} area dengan gangguan`);
        
        // 4. Kirim laporan jika ada gangguan
        if (reportsWithOffline.length > 0) {
            await pppoeNotifications.sendHourlyDisconnectReport({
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

// Fungsi untuk mendeteksi gangguan masal berdasarkan ODP dan Area
async function detectMassiveOutage(logouts) {
    try {
        const threshold = parseInt(getSetting('trouble_report.massive_outage_threshold', '3'));
        const logoutUsernames = logouts.map(l => l.connection.name);
        
        // Ambil info ODP dan Area untuk user-user yang logout
        const customers = await new Promise((resolve) => {
            const placeholders = logoutUsernames.map(() => '?').join(',');
            dbService.all(`
                SELECT c.pppoe_username, c.odp_id, c.coverage_area_id, o.name as odp_name, a.name as area_name
                FROM customers c
                LEFT JOIN odps o ON c.odp_id = o.id
                LEFT JOIN coverage_areas a ON c.coverage_area_id = a.id
                WHERE c.pppoe_username IN (${placeholders})
            `, logoutUsernames, (err, rows) => {
                resolve(rows || []);
            });
        });

        if (customers.length === 0) return;

        // Klastering berdasarkan ODP
        const odpClusters = {};
        customers.forEach(c => {
            if (c.odp_id) {
                if (!odpClusters[c.odp_id]) odpClusters[c.odp_id] = { name: c.odp_name, users: [] };
                odpClusters[c.odp_id].users.push(c.pppoe_username);
            }
        });

        // Klastering berdasarkan Area
        const areaClusters = {};
        customers.forEach(c => {
            if (c.coverage_area_id) {
                if (!areaClusters[c.coverage_area_id]) areaClusters[c.coverage_area_id] = { name: c.area_name, users: [] };
                areaClusters[c.coverage_area_id].users.push(c.pppoe_username);
            }
        });

        const waNotifications = require('./whatsapp-notifications');
        const technicianGroupId = getSetting('technician_group_id', '');
        
        if (!technicianGroupId) return;

        // Cek ODP Outage
        for (const odpId in odpClusters) {
            if (odpClusters[odpId].users.length >= threshold) {
                const appBaseUrl = getSetting('app_base_url', 'https://mediatechdigital.net');
                const msg = `🚨 *GANGGUAN MASAL TERDETEKSI (ODP)*\n\n📍 *ODP*: ${odpClusters[odpId].name}\n👥 *Total Offline*: ${odpClusters[odpId].users.length} pelanggan secara bersamaan.\n\n📋 *User Terdampak*:\n${odpClusters[odpId].users.join(', ')}\n\n⚠️ Mohon teknisi segera cek kabel distribusi atau ODP tersebut!\n\n🔗 *Kelola Tiket*: ${appBaseUrl}/technician/troubletickets`;
                await waNotifications.sock.sendMessage(technicianGroupId, { text: msg });
            }
        }

        // Cek Area Outage (Threshold bisa lebih tinggi jika mau, tapi kita pakai threshold yang sama dulu)
        for (const areaId in areaClusters) {
            if (areaClusters[areaId].users.length >= threshold + 2) { // Area lebih luas, threshold + 2
                const appBaseUrl = getSetting('app_base_url', 'https://mediatechdigital.net');
                const msg = `🆘 *GANGGUAN MASAL TERDETEKSI (WILAYAH)*\n\n🏘️ *Area*: ${areaClusters[areaId].name}\n👥 *Total Offline*: ${areaClusters[areaId].users.length} pelanggan secara bersamaan.\n\n⚠️ Terdeteksi indikasi gangguan pada jalur backbone atau distribusi area tersebut. Segera investigasi!\n\n🔗 *Kelola Tiket*: ${appBaseUrl}/technician/troubletickets`;
                await waNotifications.sock.sendMessage(technicianGroupId, { text: msg });
            }
        }

    } catch (error) {
        console.error('[PPPoE-MONITOR] Error in massive outage detection:', error.message);
    }
}

module.exports = {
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