const hiosoSnmpService = require('./hiosoSnmpService');
const zteService = require('./zteService');
const oltService = require('./oltService');
const whatsappNotifications = require('../config/whatsapp-notifications');
const { getSetting } = require('../config/settingsManager');
const logger = require('../config/logger');
const axios = require('axios');

class OltMonitoringService {
    constructor() {
        this.isRunning = false;
    }

    /**
     * Main background task to monitor all OLTs
     */
    async runOltMonitoring() {
        if (this.isRunning) return;
        this.isRunning = true;

        logger.info('[OLT-MONITOR] Starting background synchronization...');
        
        try {
            const olts = await oltService.getAllOlts();
            
            for (const olt of olts) {
                if (olt.brand && ['hioso', 'hsgq', 'zte', 'huawei'].includes(olt.brand.toLowerCase())) {
                    try {
                        await this.monitorSingleOlt(olt);
                    } catch (err) {
                        logger.error(`[OLT-MONITOR] Error monitoring OLT ${olt.name}: ${err.message}`);
                        try { await require('./oltOnuStateService').recordPollFailure(olt.id, err.message); } catch (_) {}
                    }
                }
            }
        } catch (error) {
            logger.error(`[OLT-MONITOR] Global monitoring error: ${error.message}`);
        } finally {
            this.isRunning = false;
            logger.info('[OLT-MONITOR] Background synchronization completed.');
        }
    }

    /**
     * Monitor a single OLT: Sync, compare state, and notify
     * @param {Object} olt 
     */
    async monitorSingleOlt(olt) {
        logger.info(`[OLT-MONITOR] Syncing OLT: ${olt.name} (${olt.ip_address})`);
        
        // 1. Fetch fresh data from OLT
        let freshOnus = [];
        const brand = olt.brand ? olt.brand.toLowerCase() : '';

        if (brand === 'hioso' || brand === 'hsgq' || brand === 'huawei' || brand === 'zte') {
            freshOnus = await hiosoSnmpService.fetchAllOnus(olt);
        }

        if (!freshOnus || freshOnus.length === 0) {
            logger.warn(`[OLT-MONITOR] No ONUs found for OLT ${olt.name}, skipping reachability alert logic.`);
            // Polling kosong/gagal: catat sebagai stale, JANGAN mengubah status ONU
            try { await require('./oltOnuStateService').recordPollFailure(olt.id, 'Polling tidak mengembalikan data ONU'); } catch (_) {}
            return;
        }

        // 2. Get current cache from database for comparison
        const previousOnus = await oltService.getOnuCache(olt.id);
        const prevMap = {};
        previousOnus.forEach(p => { prevMap[p.onu_index] = p; });

        // 3. Detect changes and notify
        const downEvents = [];
        
        for (const fresh of freshOnus) {
            const old = prevMap[fresh.index];
            
            // Logika: Berubah dari UP (atau online) menjadi DOWN (atau offline)
            const isOldUp = old && (old.status === 'UP' || old.status === 'online');
            const isFreshDown = fresh.status === 'DOWN' || fresh.status === 'offline';

            if (isOldUp && isFreshDown) {
                downEvents.push({
                    olt_name: olt.name,
                    index: fresh.index,
                    sn: fresh.sn,
                    name: fresh.name,
                    customer_name: old.customer_name || 'Tidak Terhubung',
                    customer_username: old.customer_username || '-'
                });
            }
        }

        // 4. Send Alerts if any
        if (downEvents.length > 0) {
            const isNotificationsEnabled = getSetting('olt_notifications_enabled', true);
            
            if (isNotificationsEnabled) {
                logger.info(`[OLT-MONITOR] Detected ${downEvents.length} ONUs went offline on ${olt.name}. Sending alerts...`);
                for (const event of downEvents) {
                    await this.sendDownNotification(event);
                }
            } else {
                logger.info(`[OLT-MONITOR] Detected ${downEvents.length} ONUs went offline on ${olt.name}, but notifications are DISABLED.`);
            }
        }

        // 5. Update Cache
        await oltService.saveOnuCache(olt.id, freshOnus);
    }

    /**
     * Send notification to WhatsApp and Telegram
     * @param {Object} event 
     */
    async sendDownNotification(event) {
        const message = `🔴 *[ONU DOWN]*
        
*OLT:* ${event.olt_name}
*PON:* ${event.index}
*SN:* ${event.sn}
*Nama:* ${event.name}
*Pelanggan:* ${event.customer_name} (${event.customer_username})
*Waktu:* ${new Date().toLocaleString('id-ID')}

⚠️ Mohon segera cek kondisi lapangan.`;

        // 1. WhatsApp Alert (To Admins)
        try {
            await whatsappNotifications.notifyAdmins(message);
        } catch (err) {
            logger.error(`[OLT-MONITOR] WhatsApp Alert Error: ${err.message}`);
        }

        // 1b. Multi-Device Admin FCM Network Outage Alert
        try {
            const adminNotificationService = require('./adminNotificationService');
            adminNotificationService.addNotification(
                'network_outage',
                `Gangguan OLT ${event.olt_name || ''}`.trim(),
                `ONU ${event.name || event.sn || '-'} (${event.customer_name || '-'}) terdeteksi ${event.status || 'LOS/Offline'} pada PON ${event.index || '-'}.`
            ).catch(() => {});
        } catch (_) {}

        // 2. Telegram Alert
        try {
            const token = getSetting('telegram_bot.bot_token') || getSetting('telegram_bot_token');
            const chatId = getSetting('telegram_bot.backup_chat_id') || getSetting('telegram_admin_chat_id');

            if (token && chatId) {
                const url = `https://api.telegram.org/bot${token}/sendMessage`;
                await axios.post(url, {
                    chat_id: chatId,
                    text: message,
                    parse_mode: 'Markdown'
                });
            } else {
                logger.warn('[OLT-MONITOR] Telegram credentials not found, skipping Telegram alert.');
            }
        } catch (err) {
            logger.error(`[OLT-MONITOR] Telegram Alert Error: ${err.message}`);
        }
    }
}

module.exports = new OltMonitoringService();
