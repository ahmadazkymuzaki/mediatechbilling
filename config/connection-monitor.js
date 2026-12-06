// Modul monitoring koneksi untuk WhatsApp dan Mikrotik
const logger = require('./logger');
const whatsapp = require('./whatsapp');
const mikrotik = require('./mikrotik');
const { dbAll } = require('../services/dbService');

let whatsappMonitorInterval = null;
let mikrotikMonitorInterval = null;
let isRestarting = false;
let isMikrotikChecking = false; // Guard agar health check tidak overlap

// Fungsi untuk monitoring koneksi WhatsApp
function startWhatsAppMonitoring() {
    if (whatsappMonitorInterval) {
        clearInterval(whatsappMonitorInterval);
    }

    whatsappMonitorInterval = setInterval(async () => {
        try {
            const status = whatsapp.getWhatsAppStatus();
            
            if (!status.connected && !isRestarting) {
                logger.warn('WhatsApp connection lost, attempting to reconnect...');
                isRestarting = true;
                
                // Coba reconnect WhatsApp
                await whatsapp.connectToWhatsApp();
                
                setTimeout(() => {
                    isRestarting = false;
                }, 10000);
            }
        } catch (error) {
            logger.error('Error in WhatsApp monitoring:', error);
        }
    }, 30000); // Check setiap 30 detik

    logger.info('WhatsApp connection monitoring started');
}

/**
 * Fungsi untuk active health check koneksi MikroTik ke semua router aktif.
 * Tidak hanya cek apakah objek null, tapi benar-benar probe dengan getMikrotikConnection()
 * yang sudah dilengkapi isConnectionAlive() di dalamnya.
 * Interval: 2 menit (lebih pendek dari typical MikroTik idle timeout ~5-15 menit).
 */
function startMikrotikMonitoring() {
    if (mikrotikMonitorInterval) {
        clearInterval(mikrotikMonitorInterval);
    }

    const HEALTH_CHECK_INTERVAL_MS = 2 * 60 * 1000; // 2 menit

    mikrotikMonitorInterval = setInterval(async () => {
        // Guard: jangan jalankan jika health check sebelumnya belum selesai
        if (isMikrotikChecking) {
            logger.debug('[MikroTik Monitor] Skipping health check: previous check still running');
            return;
        }
        isMikrotikChecking = true;

        try {
            // 1. Cek & reconnect semua router multi-router dari database
            let activeRouters = [];
            try {
                activeRouters = await dbAll('SELECT * FROM routers WHERE is_active = 1');
            } catch (dbErr) {
                logger.warn(`[MikroTik Monitor] Gagal query daftar router dari DB: ${dbErr.message}`);
            }

            for (const router of activeRouters) {
                try {
                    // getMikrotikConnection() sudah memanggil isConnectionAlive() di dalamnya.
                    // Jika koneksi zombie, ia akan auto-reconnect.
                    const conn = await mikrotik.getMikrotikConnection(router);
                    if (!conn) {
                        logger.warn(`[MikroTik Monitor] Router '${router.name}' tidak bisa terkoneksi, mencoba reconnect...`);
                        await mikrotik.connectToMikrotik(router);
                    } else {
                        logger.debug(`[MikroTik Monitor] ✅ Router '${router.name}' OK`);
                    }
                } catch (routerErr) {
                    logger.error(`[MikroTik Monitor] Error health check router '${router.name}': ${routerErr.message}`);
                }
            }

            // 2. Cek juga router default (legacy / single-router mode)
            try {
                const defaultConn = await mikrotik.getMikrotikConnection();
                if (!defaultConn) {
                    logger.warn('[MikroTik Monitor] Koneksi router default hilang, mencoba reconnect...');
                    await mikrotik.connectToMikrotik();
                } else {
                    logger.debug('[MikroTik Monitor] ✅ Router default OK');
                }
            } catch (defaultErr) {
                logger.error(`[MikroTik Monitor] Error health check router default: ${defaultErr.message}`);
            }

        } catch (error) {
            logger.error('[MikroTik Monitor] Error tidak terduga saat health check:', error.message);
        } finally {
            isMikrotikChecking = false;
        }
    }, HEALTH_CHECK_INTERVAL_MS);

    logger.info(`[MikroTik Monitor] Active health check dimulai (interval: ${HEALTH_CHECK_INTERVAL_MS / 1000}s)`);
}

// Fungsi untuk stop monitoring
function stopMonitoring() {
    if (whatsappMonitorInterval) {
        clearInterval(whatsappMonitorInterval);
        whatsappMonitorInterval = null;
    }
    
    if (mikrotikMonitorInterval) {
        clearInterval(mikrotikMonitorInterval);
        mikrotikMonitorInterval = null;
    }
    
    logger.info('Connection monitoring stopped');
}

// Fungsi untuk mendapatkan status monitoring
function getMonitoringStatus() {
    return {
        whatsappMonitoring: !!whatsappMonitorInterval,
        mikrotikMonitoring: !!mikrotikMonitorInterval,
        isMikrotikChecking,
        isRestarting
    };
}

// Fungsi untuk restart monitoring
function restartMonitoring() {
    stopMonitoring();
    startWhatsAppMonitoring();
    startMikrotikMonitoring();
}

module.exports = {
    startWhatsAppMonitoring,
    startMikrotikMonitoring,
    stopMonitoring,
    getMonitoringStatus,
    restartMonitoring
};