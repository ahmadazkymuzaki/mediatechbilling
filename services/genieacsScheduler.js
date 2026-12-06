const cron = require('node-cron');
const genieacs = require('../config/genieacs');
const logger = require('../config/logger');

class GenieACSScheduler {
    constructor() {
        this.isProcessing = false;
    }

    /**
     * Inisialisasi scheduler untuk auto-summon perangkat GenieACS
     * @param {string} schedule - Ekspresi cron (default: setiap 6 jam)
     */
    init(schedule = '0 */6 * * *') {
        cron.schedule(schedule, () => {
            console.log(`[${new Date().toISOString()}] 🕒 Running scheduled GenieACS auto-summon...`);
            this.summonAllOnlineDevices();
        });
        
        console.log(`✅ GenieACS Auto-Summon Scheduler initialized (Runs every ${schedule === '0 */6 * * *' ? '6 hours' : schedule})`);
    }

    /**
     * Melakukan summon (refresh object) ke semua perangkat yang terdeteksi online
     */
    async summonAllOnlineDevices() {
        if (this.isProcessing) {
            console.warn('[GenieACS-Scheduler] Previous summon task still running, skipping...');
            return;
        }

        this.isProcessing = true;
        logger.info('[GenieACS-Scheduler] Starting auto-summon for all online devices...');
        
        try {
            // Ambil semua devices dari API GenieACS (via cache jika tersedia)
            const devices = await genieacs.getDevices();
            if (!devices || !Array.isArray(devices)) {
                throw new Error('Gagal mengambil daftar perangkat dari GenieACS');
            }

            const now = Date.now();
            const oneHourMs = 60 * 60 * 1000;
            
            // Filter hanya perangkat yang online (last inform < 1 jam)
            const onlineDevices = devices.filter(d => {
                const lastInformStr = d._lastInform || (d.DeviceID && d.DeviceID._lastInform);
                if (!lastInformStr) return false;
                
                const lastInform = new Date(lastInformStr).getTime();
                return (now - lastInform) < oneHourMs;
            });
            
            logger.info(`[GenieACS-Scheduler] Found ${onlineDevices.length} online devices to summon.`);
            
            let successCount = 0;
            let failCount = 0;

            for (let i = 0; i < onlineDevices.length; i++) {
                const device = onlineDevices[i];
                const deviceId = device._id;
                
                try {
                    // Trigger refreshObject root ("") untuk mengupdate semua parameter
                    await genieacs.refreshObject(deviceId, "");
                    successCount++;
                } catch (err) {
                    failCount++;
                    // Tidak perlu log error setiap device agar file log tidak bengkak
                }

                // Berikan jeda 500ms antar device agar tidak membebani network/ACS server
                if (i < onlineDevices.length - 1) {
                    await new Promise(resolve => setTimeout(resolve, 500));
                }
            }
            
            logger.info(`[GenieACS-Scheduler] Auto-summon completed. Success: ${successCount}, Failed: ${failCount}`);
        } catch (error) {
            logger.error('[GenieACS-Scheduler] Critical error during auto-summon:', error.message);
        } finally {
            this.isProcessing = false;
        }
    }
}

module.exports = new GenieACSScheduler();
