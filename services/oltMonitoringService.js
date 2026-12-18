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

        // 3. Save Cache & run state tracker (oltOnuStateService classifies power_down / los / fo_cut_indicated)
        await oltService.saveOnuCache(olt.id, freshOnus);
        try { await oltService.autoMapCustomers(olt.id); } catch (_) {}

        // 4. Detect Up -> Down transitions (case-insensitive) and read classified reason from olt_onu_state
        const downEvents = [];
        const dbService = require('./dbService');
        let stateMap = new Map();
        try {
            const stateRows = await dbService.dbAll(
                'SELECT onu_index, down_reason, down_evidence, pon_port FROM olt_onu_state WHERE olt_id = ?',
                [olt.id]
            );
            stateMap = new Map(stateRows.map(r => [String(r.onu_index), r]));
        } catch (_) {}

        for (const fresh of freshOnus) {
            const old = prevMap[fresh.index];
            const oldStatus = old ? String(old.status || '').toLowerCase() : '';
            const freshStatus = String(fresh.status || '').toLowerCase();

            // Logika: Berubah dari UP/online menjadi DOWN/offline
            const isOldUp = oldStatus === 'up' || oldStatus === 'online';
            const isFreshDown = freshStatus === 'down' || freshStatus === 'offline';

            if (isOldUp && isFreshDown) {
                const st = stateMap.get(String(fresh.index)) || {};
                const reason = this.classifyAlertReason(fresh, st);
                downEvents.push({
                    olt_id: olt.id,
                    olt_name: olt.name,
                    index: fresh.index,
                    pon_port: st.pon_port || String(fresh.index || '').split(':')[0] || '-',
                    sn: fresh.sn,
                    name: (fresh.name && fresh.name !== 'Unknown') ? fresh.name : (old.custom_name || old.name || fresh.sn),
                    customer_name: old.customer_name || 'Tidak Terhubung',
                    customer_username: old.customer_username || '-',
                    reason,
                    evidence: st.down_evidence || fresh.down_evidence || fresh.offline_reason || ''
                });
            }
        }

        // 5. Filter & Send Alerts (HANYA LOS & Indikasi FO Cut — Power Down / Dying Gasp dilewati!)
        if (downEvents.length > 0) {
            const isNotificationsEnabled = getSetting('olt_notifications_enabled', true);

            if (isNotificationsEnabled) {
                const { foCutByPon, losEvents, skippedPowerDown } = this.partitionAlerts(downEvents);
                if (skippedPowerDown > 0) {
                    logger.info(`[OLT-MONITOR] ${skippedPowerDown} ONU Power Down (Dying Gasp) di ${olt.name} dilewati (tidak kirim notifikasi).`);
                }

                // 5a. Kirim 1 notifikasi terkelompok per PON untuk Indikasi FO Cut
                for (const [ponPort, list] of foCutByPon.entries()) {
                    await this.sendFoCutNotification(olt, ponPort, list);
                }

                // 5b. Kirim notifikasi per ONU untuk LOS (maks 5 sekaligus agar tidak spam)
                for (const event of losEvents.slice(0, 5)) {
                    await this.sendDownNotification(event);
                }
            } else {
                logger.info(`[OLT-MONITOR] Detected ${downEvents.length} ONUs went offline on ${olt.name}, but notifications are DISABLED.`);
            }
        }
    }

    /**
     * Tentukan kategori alert dari data ONU + olt_onu_state:
     * - 'power_down'       : Dying_gasp / power_down -> TIDAK kirim notifikasi
     * - 'fo_cut_indicated' : >=3 ONU di 1 PON offline bersamaan -> kirim 1 alert FO Cut per PON
     * - 'los'              : LOS / TIMEOUT (tanpa Dying_gasp) -> kirim alert LOS
     * - 'unknown'          : tidak dapat dipastikan (1 ONU tanpa bukti LOS) -> tidak spam
     */
    classifyAlertReason(fresh, stateRow = {}) {
        const rawReason = String(fresh.offline_reason || '').toLowerCase();
        const stReason = String(stateRow.down_reason || fresh.down_reason || '').toLowerCase();
        if (stReason === 'power_down' || rawReason.includes('dying') || rawReason.includes('power')) {
            return 'power_down';
        }
        if (stReason === 'fo_cut_indicated') {
            return 'fo_cut_indicated';
        }
        if (stReason === 'los' || rawReason === 'timeout' || rawReason.includes('los')) {
            return 'los';
        }
        return 'unknown';
    }

    partitionAlerts(downEvents) {
        const foCutByPon = new Map();
        const losEvents = [];
        let skippedPowerDown = 0;

        for (const ev of downEvents) {
            if (ev.reason === 'power_down') {
                skippedPowerDown++;
                continue;
            }
            if (ev.reason === 'fo_cut_indicated') {
                const key = ev.pon_port || '-';
                if (!foCutByPon.has(key)) foCutByPon.set(key, []);
                foCutByPon.get(key).push(ev);
            } else if (ev.reason === 'los') {
                losEvents.push(ev);
            }
        }
        return { foCutByPon, losEvents, skippedPowerDown };
    }

    /**
     * Dispatch Firebase FCM ke Admin & Teknisi (pola sama dengan metroMonitor.js).
     */
    async sendFcmAdminAndTechnician({ title, body, data = {} }) {
        try {
            const fcmDeviceService = require('./fcmDeviceService');
            const results = await Promise.allSettled([
                fcmDeviceService.dispatchToRole('admin', {
                    title,
                    body,
                    notificationType: 'olt_outage',
                    data: { type: 'olt_outage', click_action: data.olt_id ? `/admin/network/olt/view/${data.olt_id}` : '/admin/network/olt/all-onus', ...data },
                    triggeredBy: 'olt_monitor'
                }),
                fcmDeviceService.dispatchToRole('technician', {
                    title,
                    body,
                    notificationType: 'olt_outage',
                    data: { type: 'olt_outage', click_action: '/technician/monitoring', ...data },
                    triggeredBy: 'olt_monitor'
                })
            ]);
            for (const r of results) {
                if (r.status === 'rejected') {
                    logger.warn(`[OLT-MONITOR] FCM dispatch gagal: ${r.reason?.message || r.reason}`);
                }
            }
            return results.filter(r => r.status === 'fulfilled').length;
        } catch (err) {
            logger.warn(`[OLT-MONITOR] FCM alert error: ${err.message}`);
            return 0;
        }
    }

    /**
     * Kirim 1 notifikasi terkelompok saat Indikasi FO Cut di 1 port PON.
     */
    async sendFoCutNotification(olt, ponPort, events) {
        const count = events.length;
        const sampleNames = events.slice(0, 3).map(e => e.customer_name !== 'Tidak Terhubung' ? e.customer_name : e.name).join(', ');
        const title = `🚨 Indikasi FO Cut — ${olt.name} (PON ${ponPort})`;
        const body = `${count} ONU offline bersamaan di PON ${ponPort} (${sampleNames}${count > 3 ? `, +${count - 3} lainnya` : ''}). Mohon cek jalur kabel FO.`;

        // 1. Firebase FCM ke Admin & Teknisi
        await this.sendFcmAdminAndTechnician({
            title,
            body,
            data: { olt_id: String(olt.id || ''), pon_port: String(ponPort), reason: 'fo_cut_indicated', affected: String(count) }
        });

        // 2. Admin in-app notification
        try {
            const adminNotificationService = require('./adminNotificationService');
            adminNotificationService.addNotification('network_outage', title, body).catch(() => {});
        } catch (_) {}

        // 3. WhatsApp Admin
        const message = `🚨 *[INDIKASI FO CUT]*\n\n*OLT:* ${olt.name}\n*PON:* ${ponPort}\n*Terdampak:* ${count} ONU offline bersamaan\n*Contoh:* ${sampleNames}${count > 3 ? `, +${count - 3} lainnya` : ''}\n*Waktu:* ${new Date().toLocaleString('id-ID', { timeZone: 'Asia/Jakarta' })} WIB\n\n⚠️ Mohon segera cek jalur FO lapangan.`;
        try {
            await whatsappNotifications.notifyAdmins(message);
        } catch (err) {
            logger.error(`[OLT-MONITOR] WhatsApp FO Cut Alert Error: ${err.message}`);
        }
    }

    /**
     * Send notification for LOS ONU Down (Firebase Admin + Teknisi, WhatsApp, Telegram)
     * @param {Object} event 
     */
    async sendDownNotification(event) {
        const title = `🔴 ONU LOS — ${event.olt_name} (${event.index})`;
        const body = `${event.customer_name !== 'Tidak Terhubung' ? event.customer_name : event.name} (${event.sn}) terdeteksi LOS/Putus Sinyal di PON ${event.index}.`;

        const message = `🔴 *[ONU LOS / SINYAL PUTUS]*
        
*OLT:* ${event.olt_name}
*PON:* ${event.index}
*SN/MAC:* ${event.sn}
*Nama:* ${event.name}
*Pelanggan:* ${event.customer_name} (${event.customer_username})
*Waktu:* ${new Date().toLocaleString('id-ID', { timeZone: 'Asia/Jakarta' })} WIB

⚠️ Terindikasi LOS / kabel drop putus. Mohon cek kondisi lapangan.`;

        // 1. Firebase FCM ke Admin & Teknisi
        await this.sendFcmAdminAndTechnician({
            title,
            body,
            data: { olt_id: String(event.olt_id || ''), onu_index: String(event.index || ''), reason: event.reason || 'los' }
        });

        // 1b. Admin In-App Notification
        try {
            const adminNotificationService = require('./adminNotificationService');
            adminNotificationService.addNotification('network_outage', title, body).catch(() => {});
        } catch (_) {}

        // 2. WhatsApp Alert (To Admins)
        try {
            await whatsappNotifications.notifyAdmins(message);
        } catch (err) {
            logger.error(`[OLT-MONITOR] WhatsApp Alert Error: ${err.message}`);
        }

        // 3. Telegram Alert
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
            }
        } catch (err) {
            logger.error(`[OLT-MONITOR] Telegram Alert Error: ${err.message}`);
        }
    }
}

module.exports = new OltMonitoringService();
