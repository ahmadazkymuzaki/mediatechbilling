const { localDate } = require('../utils/billingPeriod');
const { getSetting, setSetting, getSettingsWithCache, parseStrictBoolean } = require('./settingsManager');
const billingManager = require('./billing');
const logger = require('./logger');
const fs = require('fs');
const path = require('path');
const { getCompanyHeader, getQuickPayDirectLink } = require('./message-templates');
const { normalizePhone, toWhatsAppJid, parsePhone } = require('../utils/phone');

class WhatsAppNotificationManager {
    constructor() {
        this.sock = null;
        this.templatesFile = path.join(__dirname, '../data/whatsapp-templates.json');
        
        // Initial defaults
        this.templates = {
            invoice_created: {
                title: 'Tagihan Baru',
                template: `📋 *TAGIHAN BARU*

Halo {customer_name},

Tagihan bulanan Anda telah dibuat:

📄 *No. Invoice:* {invoice_number}
💰 *Jumlah:* Rp {amount}
📅 *Jatuh Tempo:* {due_date}
📦 *Paket:* {package_name} ({package_speed})
📝 *Catatan:* {notes}

🚀 *Bayar Instan (QRIS/ShopeePay):*
{payment_link}

Silakan lakukan pembayaran sebelum tanggal jatuh tempo untuk menghindari denda keterlambatan.

Terima kasih atas kepercayaan Anda.`,
                enabled: true
            },
            due_date_reminder: {
                title: 'Peringatan Jatuh Tempo',
                template: `⚠️ *PERINGATAN JATUH TEMPO*

Halo {customer_name},

Tagihan Anda akan jatuh tempo dalam {days_remaining} hari:

📄 *No. Invoice:* {invoice_number}
💰 *Jumlah:* Rp {amount}
📅 *Jatuh Tempo:* {due_date}
📦 *Paket:* {package_name} ({package_speed})

🚀 *Bayar Instan (QRIS/ShopeePay):*
{payment_link}

Silakan lakukan pembayaran segera untuk menghindari denda keterlambatan.

Terima kasih.`,
                enabled: true
            },
            payment_received: {
                title: 'Pembayaran Diterima',
                template: `✅ *PEMBAYARAN DITERIMA*

Halo {customer_name},

Terima kasih! Pembayaran Anda telah kami terima:

📄 *No. Invoice:* {invoice_number}
💰 *Jumlah:* Rp {amount}
💳 *Metode Pembayaran:* {payment_method}
📅 *Tanggal Pembayaran:* {payment_date}
🔢 *No. Referensi:* {reference_number}

Layanan internet Anda akan tetap aktif. Terima kasih atas kepercayaan Anda.`,
                enabled: true
            },
            service_disruption: {
                title: 'Gangguan Layanan',
                template: `🚨 *GANGGUAN LAYANAN*

Halo Pelanggan Setia,

Kami informasikan bahwa sedang terjadi gangguan pada jaringan internet:

📡 *Jenis Gangguan:* {disruption_type}
📍 *Area Terdampak:* {affected_area}
⏰ *Perkiraan Selesai:* {estimated_resolution}
📞 *Hotline:* {support_phone}

Kami sedang bekerja untuk mengatasi masalah ini secepat mungkin. Mohon maaf atas ketidaknyamanannya.

Terima kasih atas pengertian Anda.`,
                enabled: true
            },
            service_announcement: {
                title: 'Pengumuman Layanan',
                template: `📢 *PENGUMUMAN LAYANAN*

Halo Pelanggan Setia,

{announcement_content}

Terima kasih atas perhatian Anda.`,
                enabled: true
            },

            service_suspension: {
                title: 'Service Suspension',
                template: `⚠️ *LAYANAN INTERNET DINONAKTIFKAN*

Halo {customer_name},

Layanan internet Anda telah dinonaktifkan karena:
📋 *Alasan:* {reason}

🚀 *Bayar Instan (Buka Blokir):*
{payment_link}

💡 *Cara Mengaktifkan Kembali:*
1. Lakukan pembayaran tagihan yang tertunggak
2. Layanan akan aktif otomatis setelah pembayaran dikonfirmasi

📞 *Butuh Bantuan?*
Hubungi kami di: {contact_whatsapp}

*${getCompanyHeader()}*
Terima kasih atas perhatian Anda.`,
                enabled: true
            },

            service_restoration: {
                title: 'Service Restoration',
                template: `✅ *LAYANAN INTERNET DIAKTIFKAN*

Halo {customer_name},

Selamat! Layanan internet Anda telah diaktifkan kembali.

📋 *Informasi:*
• Status: AKTIF ✅
• Paket: {package_name}
• Kecepatan: {package_speed}

Terima kasih telah melakukan pembayaran tepat waktu.

*${getCompanyHeader()}*
Info: {contact_whatsapp}`,
                enabled: true
            },
            welcome_message: {
                title: 'Welcome Message',
                template: `👋 *SELAMAT DATANG*

Halo {customer_name},

Selamat datang di layanan internet kami!

📦 *Paket:* {package_name} ({package_speed})
📞 *Support:* {support_phone}

📱 *Untuk menggunakan layanan WhatsApp:*
Ketik: REG {customer_name}

Terima kasih telah memilih layanan kami.`,
                enabled: true
            },
            installation_job_assigned: {
                title: 'Tugas Instalasi Baru',
                template: `🔧 *TUGAS INSTALASI BARU*

Halo {technician_name},

Anda telah ditugaskan untuk instalasi baru:

📋 *Detail Job:*
• No. Job: {job_number}
• Pelanggan: {customer_name}
• Telepon: {customer_phone}
• Alamat: {customer_address}

📦 *Paket Internet:*
• Nama: {package_name}
• Harga: Rp {package_price}

📅 *Jadwal Instalasi:*
• Tanggal: {installation_date}
• Waktu: {installation_time}

📝 *Catatan:* {notes}
🛠️ *Peralatan:* {equipment_needed}

📍 *Lokasi:* {customer_address}

*Status:* Ditugaskan
*Prioritas:* {priority}

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

📱 *MENU KONFIRMASI:*

1️⃣ *KONFIRMASI PENERIMAAN*
Balas dengan: *TERIMA* atau *OK*

2️⃣ *MULAI INSTALASI*
Balas dengan: *MULAI* atau *START*

3️⃣ *SELESAI INSTALASI*
Balas dengan: *SELESAI* atau *DONE*

4️⃣ *BUTUH BANTUAN*
Balas dengan: *BANTU* atau *HELP*

5️⃣ *LAPOR MASALAH*
Balas dengan: *MASALAH* atau *ISSUE*

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

💡 *HELPER RESPONS CEPAT:*
• *TERIMA* - Konfirmasi menerima tugas
• *MULAI* - Mulai proses instalasi
• *SELESAI* - Tandai instalasi selesai
• *BANTU* - Minta bantuan teknis
• *MASALAH* - Laporkan kendala

📞 *Support:* {contact_whatsapp}

Silakan konfirmasi penerimaan tugas ini dengan balasan *TERIMA*.

*${getCompanyHeader()}*`,
                enabled: true
            },
            installation_status_update: {
                title: 'Update Status Instalasi',
                template: `🔄 *UPDATE STATUS INSTALASI*

Halo {technician_name},

Status instalasi telah diperbarui:

📋 *Detail Job:*
• No. Job: {job_number}
• Pelanggan: {customer_name}
• Status Baru: {new_status}
• Waktu Update: {update_time}

📝 *Catatan:* {notes}

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

📱 *MENU KONFIRMASI:*

1️⃣ *KONFIRMASI UPDATE*`,
                enabled: true
            },
            collector_payment_received: {
                title: 'Setoran Kolektor (Admin)',
                template: `🔔 *SETORAN KOLEKTOR BARU*\n\nKolektor: *{collector_name}*\nPelanggan: *{customer_name}*\nJumlah: *Rp {amount}*\nMetode: *{payment_method}*\n\nSilakan cek dashboard admin untuk verifikasi.`,
                enabled: true
            },
            installation_completed: {
                title: 'Instalasi Selesai',
                template: `✅ *INSTALASI SELESAI*

Halo {technician_name},

Selamat! Instalasi telah berhasil diselesaikan:

📋 *Detail Job:*
• No. Job: {job_number}
• Pelanggan: {customer_name}
• Status: SELESAI ✅
• Waktu Selesai: {completion_time}

📝 *Catatan Penyelesaian:* {completion_notes}

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

📱 *MENU KONFIRMASI:*

1️⃣ *KONFIRMASI SELESAI*
Balas dengan: *KONFIRM* atau *OK*

2️⃣ *LAPOR TAMBAHAN*
Balas dengan: *LAPOR* atau *REPORT*

3️⃣ *BUTUH BANTUAN*
Balas dengan: *BANTU* atau *HELP*

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

💡💡 *HELPER RESPONS CEPAT:*
• *KONFIRM* - Konfirmasi penyelesaian
• *LAPOR* - Laporkan detail tambahan
• *BANTU* - Minta bantuan teknis

*${getCompanyHeader()}*`,
                enabled: true
            }, // <--- PASTIKAN ADA KOMA DI SINI

            // ==========================================
            // TARUH KODENYA DI SINI
            // ==========================================
            collector_payment_notification: {
                title: 'Notifikasi Setoran Kolektor',
                template: `🔔 *SETORAN KOLEKTOR BARU*

Halo Admin,

Telah diterima input pembayaran baru dari lapangan:

👷‍♂️ *Kolektor:* {collector_name}
👥 *Pelanggan:* {customer_name}
📄 *No. Invoice:* {invoice_number}
💰 *Nominal:* Rp {amount}
💳 *Metode:* {payment_method}
📅 *Waktu:* {payment_time}
📝 *Catatan:* {notes}

Silakan cek dashboard untuk detail lebih lanjut.`,
                enabled: true
            },

            admin_service_suspension: {
                title: 'Admin: Service Suspension',
                template: `🔔 *NOTIFIKASI ADMIN: ISOLIR*

Telah dilakukan isolir layanan:

👤 *Pelanggan:* {customer_name}
🆔 *Username:* {username}
📞 *Phone:* {customer_phone}
📋 *Alasan:* {reason}
⏰ *Waktu:* {time}

Sistem Billing MediaTech`,
                enabled: true
            },

            admin_service_restoration: {
                title: 'Admin: Service Restoration',
                template: `✅ *NOTIFIKASI ADMIN: RESTORE*

Layanan pelanggan telah diaktifkan kembali:

👤 *Pelanggan:* {customer_name}
🆔 *Username:* {username}
📋 *Alasan:* {reason}
⏰ *Waktu:* {time}

Sistem Billing MediaTech`,
                enabled: true
            },
            technician_customer_registration: {
                title: 'Registrasi Pelanggan Baru (Teknisi)',
                template: `🔔 *NOTIFIKASI REGISTRASI PSB* 🔔

Halo Admin, ada pendaftaran pelanggan baru dari teknisi di lapangan:

━━━━━━━━━━━━━━━━━━━━━
👷‍♂️ *TEKNISI:* {technician_name}
👤 *PELANGGAN:* {customer_name}
📞 *NO. WHATSAPP:* {customer_phone}
📍 *ALAMAT:* {customer_address}
📦 *PAKET:* {package_name}
🔌 *ODP:* {odp_name}
━━━━━━━━━━━━━━━━━━━━━

Silakan cek dashboard admin untuk melakukan verifikasi dan aktivasi layanan.

*MediaTech Digital*`,
                enabled: true
            },
            collector_payment_approved: {
                title: 'Setoran Kolektor Disetujui (Notif Pelanggan)',
                template: `*PEMBAYARAN DISETUJUI*

Halo {customer_name},

Tagihan #{invoice_number} senilai Rp {amount} telah diverifikasi dan disetujui.
{compensation_info}

Terima kasih atas pembayaran Anda.`,
                enabled: true
            }
        };

        // Try to load from DB first, then fallback to JSON
        this.init();
    }

    async init() {
        // Load from DB
        await this.loadTemplatesFromDb();
        
        // Merge with JSON (if exists) for any missing keys
        const jsonTemplates = this.loadTemplates();
        if (jsonTemplates) {
            Object.keys(jsonTemplates).forEach(key => {
                if (!this.templates[key]) {
                    this.templates[key] = jsonTemplates[key];
                    console.log(`🆕 [WHATSAPP] Found new template in JSON: ${key}`);
                }
            });
        }

        // Always ensure all defaults are in the DB
        await this.saveTemplatesToDb();
    }
    
    

    setSock(sockInstance) {
        this.sock = sockInstance;
        try {
            require('../services/whatsappOutboundQueue').setSock(sockInstance);
        } catch (_) {}
    }

    // Format phone number for WhatsApp
    formatPhoneNumber(number) {
        return normalizePhone(number);
    }

    // Helper method to get invoice image path with fallback handling
    getInvoiceImagePath(packageData = null) {
        // First check if package has custom image
        if (packageData && packageData.image_filename) {
            const packageImagePath = path.resolve(__dirname, `../public/img/packages/${packageData.image_filename}`);
            if (fs.existsSync(packageImagePath)) {
                logger.info(`📸 Using package image: ${packageImagePath}`);
                return packageImagePath;
            }
        }

        // Fallback to default invoice images
        const imagePaths = [
            path.resolve(__dirname, '../public/img/tagihan.jpg'),
            path.resolve(__dirname, '../public/img/tagihan.png'),
            path.resolve(__dirname, '../public/img/invoice.jpg'),
            path.resolve(__dirname, '../public/img/invoice.png'),
            path.resolve(__dirname, '../public/img/logo.png')
        ];

        // Check each path and return the first one that exists
        for (const imagePath of imagePaths) {
            if (fs.existsSync(imagePath)) {
                logger.info(`📸 Using invoice image: ${imagePath}`);
                return imagePath;
            }
        }

        // Log if no image found (will send text-only)
        logger.warn(`⚠️ No invoice image found, will send text-only notification`);
        return null;
    }

    // Replace template variables with actual data
    replaceTemplateVariables(template, data) {
        let message = template;
        for (const [key, value] of Object.entries(data)) {
            // Match both {key} and {{key}}
            const regex = new RegExp(`\\{{1,2}${key}\\}{1,2}`, 'g');
            message = message.replace(regex, value !== undefined && value !== null ? value : '');
        }
        return message;
    }

    // Format currency
    formatCurrency(amount) {
        return new Intl.NumberFormat('id-ID').format(amount);
    }

    // Format date
    formatDate(date) {
        return new Date(date).toLocaleDateString('id-ID', {
            year: 'numeric',
            month: 'long',
            day: 'numeric'
        });
    }

    // Get rate limit settings
    getRateLimitSettings() {
        return {
            maxMessagesPerBatch: getSetting('whatsapp_rate_limit.maxMessagesPerBatch', 10),
            delayBetweenBatches: getSetting('whatsapp_rate_limit.delayBetweenBatches', 30),
            delayBetweenMessages: getSetting('whatsapp_rate_limit.delayBetweenMessages', 2),
            maxRetries: getSetting('whatsapp_rate_limit.maxRetries', 2),
            dailyMessageLimit: getSetting('whatsapp_rate_limit.dailyMessageLimit', 0),
            enabled: getSetting('whatsapp_rate_limit.enabled', true)
        };
    }

    // Check daily message limit
    checkDailyMessageLimit() {
        const settings = this.getRateLimitSettings();
        if (settings.dailyMessageLimit <= 0) return true; // No limit
        
        const today = localDate(new Date());
        const dailyCount = getSetting(`whatsapp_daily_count.${today}`, 0);
        
        return dailyCount < settings.dailyMessageLimit;
    }

    // Increment daily message count
    incrementDailyMessageCount() {
        const today = localDate(new Date());
        const currentCount = getSetting(`whatsapp_daily_count.${today}`, 0);
        setSetting(`whatsapp_daily_count.${today}`, currentCount + 1);
    }

    // Send notification with header and footer
    async sendNotification(phoneNumber, message, options = {}) {
        try {
            if (!this.sock) {
                logger.error('WhatsApp sock not initialized');
                return { success: false, error: 'WhatsApp not connected' };
            }

            // Check rate limiting
            const settings = this.getRateLimitSettings();
            if (settings.enabled && !this.checkDailyMessageLimit()) {
                logger.warn(`Daily message limit reached (${settings.dailyMessageLimit}), skipping notification to ${phoneNumber}`);
                return { success: false, error: 'Daily message limit reached' };
            }

            const jid = toWhatsAppJid(phoneNumber);
            if (!jid) {
                logger.warn(`Skipping invalid WhatsApp recipient before queue/send: ${phoneNumber}`);
                return { success: false, error: 'Invalid phone number format' };
            }

            // Add header and footer
            const companyHeader = getSetting('company_header', '📱 SISTEM BILLING 📱\n\n');
            const footerSeparator = '\n\n━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n\n';
            const footerInfo = footerSeparator + getSetting('footer_info', 'Powered by Alijaya Digital Network');
            
            const fullMessage = `${require('../utils/waHeader').withHeader(companyHeader, message)}${footerInfo}`;
            
            // If imagePath provided and exists, try to send as image with caption (via serialized queue)
            const waQueue = require('../services/whatsappOutboundQueue');
            waQueue.setSock(this.sock);
            const msgPriority = options.priority !== undefined ? options.priority : waQueue.PRIORITY.TRANSACTIONAL;
            const msgKind = options.kind || 'notification';

            if (options.imagePath) {
                try {
                    const imagePath = options.imagePath;
                    logger.info(`📸 Mencoba mengirim dengan gambar: ${imagePath}`);
                    
                    if (fs.existsSync(imagePath)) {
                        const imgRes = await waQueue.sendDirect({
                            jid,
                            content: { image: { url: imagePath }, caption: fullMessage },
                            kind: msgKind,
                            priority: msgPriority
                        });
                        if (imgRes.success) {
                            logger.info(`✅ WhatsApp image notification sent to ${phoneNumber} with image`);
                            this.incrementDailyMessageCount();
                            return { success: true, withImage: true, waMessageId: imgRes.waMessageId };
                        }
                        throw new Error(imgRes.error || 'Image send failed');
                    } else {
                        logger.warn(`⚠️ Image not found at path: ${imagePath}, falling back to text message`);
                    }
                } catch (imgErr) {
                    logger.error(`❌ Failed sending image to ${phoneNumber}, falling back to text:`, imgErr);
                }
            }

            // Send as text message via serialized outbound queue
            const textRes = await waQueue.sendDirect({
                jid,
                content: { text: fullMessage },
                kind: msgKind,
                priority: msgPriority
            });
            if (!textRes.success) {
                return { success: false, error: textRes.error || 'Failed to send notification' };
            }
            
            logger.info(`✅ WhatsApp text notification sent to ${phoneNumber}`);
            
            // Increment daily count
            this.incrementDailyMessageCount();
            return { success: true, withImage: false, waMessageId: textRes.waMessageId };
        } catch (error) {
            logger.error(`Error sending WhatsApp notification to ${phoneNumber}:`, error);
            return { success: false, error: error.message };
        }
    }

    // Send simple text message (generic)
    async sendText(phoneNumber, message, options = {}) {
        return await this.sendNotification(phoneNumber, message, options);
    }

    // Send bulk notifications with rate limiting

    async sendBulkNotifications(notifications) {
        try {
            const settings = this.getRateLimitSettings();
            
            if (!settings.enabled) {
                logger.info('Rate limiting disabled, sending all notifications immediately');
                return await this.sendAllNotifications(notifications);
            }

            logger.info(`Sending ${notifications.length} notifications with rate limiting enabled`);
            logger.info(`Settings: ${settings.maxMessagesPerBatch} per batch, ${settings.delayBetweenBatches}s between batches, ${settings.delayBetweenMessages}s between messages`);

            const results = {
                success: 0,
                failed: 0,
                skipped: 0,
                errors: []
            };

            // Process notifications in batches
            for (let i = 0; i < notifications.length; i += settings.maxMessagesPerBatch) {
                const batch = notifications.slice(i, i + settings.maxMessagesPerBatch);
                logger.info(`Processing batch ${Math.floor(i / settings.maxMessagesPerBatch) + 1}/${Math.ceil(notifications.length / settings.maxMessagesPerBatch)} (${batch.length} messages)`);

                // Check daily limit before processing batch
                if (!this.checkDailyMessageLimit()) {
                    logger.warn(`Daily message limit reached, skipping remaining ${notifications.length - i} notifications`);
                    results.skipped += notifications.length - i;
                    break;
                }

                // Process each notification in the batch
                for (let j = 0; j < batch.length; j++) {
                    const notification = batch[j];
                    
                    // Check daily limit for each message
                    if (!this.checkDailyMessageLimit()) {
                        logger.warn(`Daily message limit reached, skipping remaining ${batch.length - j} messages in current batch`);
                        results.skipped += batch.length - j;
                        break;
                    }

                    try {
                        const result = await this.sendNotificationWithRetry(notification.phoneNumber, notification.message, notification.options);
                        
                        if (result.success) {
                            results.success++;
                        } else {
                            results.failed++;
                            results.errors.push(`${notification.phoneNumber}: ${result.error}`);
                        }
                    } catch (error) {
                        results.failed++;
                        results.errors.push(`${notification.phoneNumber}: ${error.message}`);
                        logger.error(`Error sending notification to ${notification.phoneNumber}:`, error);
                    }

                    // Add delay between messages within batch
                    if (j < batch.length - 1 && settings.delayBetweenMessages > 0) {
                        await this.delay(settings.delayBetweenMessages * 1000);
                    }
                }

                // Add delay between batches
                if (i + settings.maxMessagesPerBatch < notifications.length && settings.delayBetweenBatches > 0) {
                    logger.info(`Waiting ${settings.delayBetweenBatches} seconds before next batch...`);
                    await this.delay(settings.delayBetweenBatches * 1000);
                }
            }

            logger.info(`Bulk notification completed: ${results.success} success, ${results.failed} failed, ${results.skipped} skipped`);
            return results;

        } catch (error) {
            logger.error('Error in sendBulkNotifications:', error);
            return {
                success: 0,
                failed: notifications.length,
                skipped: 0,
                errors: [`Bulk send error: ${error.message}`]
            };
        }
    }

    // Send message to configured WhatsApp groups (no template replacements here)
    async sendToConfiguredGroups(message) {
        try {
            const enabled = getSetting('whatsapp_groups.enabled', true);
            if (!enabled) {
                return { success: true, sent: 0, failed: 0, skipped: 0 };
            }

            let ids = getSetting('whatsapp_groups.ids', []);
            if (!Array.isArray(ids)) {
                // collect numeric keys for compatibility
                const asObj = getSetting('whatsapp_groups', {});
                ids = [];
                Object.keys(asObj).forEach(k => {
                    if (k.match(/^ids\.\d+$/)) {
                        ids.push(asObj[k]);
                    }
                });
            }

            if (!this.sock) {
                logger.error('WhatsApp sock not initialized');
                return { success: false, sent: 0, failed: ids.length, skipped: 0, error: 'WhatsApp not connected' };
            }

            let sent = 0;
            let failed = 0;

            const companyHeader = getSetting('company_header', '📱 SISTEM BILLING 📱\n\n');
            const footerSeparator = '\n\n━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n\n';
            const footerInfo = footerSeparator + getSetting('footer_info', 'Powered by Alijaya Digital Network');
            const fullMessage = `${require('../utils/waHeader').withHeader(companyHeader, message)}${footerInfo}`;

            for (const gid of ids) {
                try {
                    await this.sock.sendMessage(gid, { text: fullMessage });
                    sent++;
                    // small delay between group messages to avoid rate limit
                    await this.delay(1000);
                } catch (e) {
                    failed++;
                    logger.error(`Failed sending to group ${gid}:`, e);
                }
            }

            return { success: true, sent, failed, skipped: 0 };
        } catch (error) {
            logger.error('Error sending to configured groups:', error);
            return { success: false, sent: 0, failed: 0, skipped: 0, error: error.message };
        }
    }

    // Send notification to all configured admins
    async notifyAdmins(message, options = {}) {
        console.log('[DEBUG] notifyAdmins called');
        try {
            const settings = getSettingsWithCache();
            let adminNumbers = [];
            
            // 1. Check for array in 'admins' key
            if (Array.isArray(settings.admins)) {
                adminNumbers = settings.admins;
            } 
            
            // 2. Check for flat numeric keys (e.g. admins.0, admins.1)
            const flatAdmins = Object.keys(settings)
                .filter(k => k.startsWith('admins.'))
                .sort()
                .map(k => settings[k]);
            
            if (flatAdmins.length > 0) {
                adminNumbers = [...adminNumbers, ...flatAdmins];
            }

            // 3. Fetch from Database
            try {
                const dbAdmins = await new Promise((resolve) => {
                    billingManager.db.all("SELECT phone_number FROM admins WHERE phone_number IS NOT NULL AND phone_number != ''", (err, rows) => {
                        if (err) {
                            logger.error('Error fetching admins from DB:', err);
                            resolve([]);
                        } else {
                            resolve(rows.map(r => r.phone_number));
                        }
                    });
                });
                if (dbAdmins.length > 0) {
                    adminNumbers = [...adminNumbers, ...dbAdmins];
                }
            } catch (dbErr) {
                logger.error('Error during database admin fetch:', dbErr);
            }

            // Deduplicate and clean numbers
            const clean = (num) => {
                if (!num) return null;
                const parsed = parsePhone(num);
                return parsed.valid && parsed.digits ? parsed.digits : null;
            };

            const uniqueAdminNumbers = [...new Set(adminNumbers.map(clean).filter(n => n !== null))];

            if (uniqueAdminNumbers.length === 0) {
                logger.warn('No admin phone numbers configured for notifications');
                return { success: false, error: 'No admin numbers' };
            }

            let successCount = 0;
            console.log(`[DEBUG] notifyAdmins iterating over ${uniqueAdminNumbers.length} unique numbers`);
            for (const number of uniqueAdminNumbers) {
                if (!number) continue;
                console.log(`[DEBUG] notifyAdmins calling sendNotification for ${number}`);
                const res = await this.sendNotification(number, message, options);
                console.log(`[DEBUG] notifyAdmins sendNotification result for ${number}:`, res);
                if (res && res.success) successCount++;
            }

            const finalResult = { success: successCount > 0, total: adminNumbers.length, successCount };
            console.log('[DEBUG] notifyAdmins returning:', finalResult);
            return finalResult;
        } catch (error) {
            console.log('[DEBUG] notifyAdmins ERROR:', error.message);
            logger.error('Error notifying admins via WhatsApp:', error);
            return { success: false, error: error.message };
        }
    }

    // Send admin notification for suspension 
    async sendAdminSuspensionNotification(customer, reason) {
        try {
            if (!this.isTemplateEnabled('admin_service_suspension')) return;

            const message = this.replaceTemplateVariables(
                this.templates.admin_service_suspension.template,
                {
                    customer_name: customer.name || customer.username,
                    username: customer.username,
                    customer_phone: customer.phone || '-',
                    reason: reason,
                    time: new Date().toLocaleString('id-ID')
                }
            );

            return await this.notifyAdmins(message);
        } catch (error) {
            logger.error('Error sending admin suspension notification:', error);
            return { success: false, error: error.message };
        }
    }

    // Send admin notification for restoration
    async sendAdminRestorationNotification(customer, reason) {
        try {
            if (!this.isTemplateEnabled('admin_service_restoration')) return;

            const message = this.replaceTemplateVariables(
                this.templates.admin_service_restoration.template,
                {
                    customer_name: customer.name || customer.username,
                    username: customer.username,
                    reason: reason,
                    time: new Date().toLocaleString('id-ID')
                }
            );

            return await this.notifyAdmins(message);
        } catch (error) {
            logger.error('Error sending admin restoration notification:', error);
            return { success: false, error: error.message };
        }
    }

    // Send admin notification for technician customer registration
    async sendTechnicianRegistrationNotification(technician, customer, package_name, odp_name) {
        logger.info('[DEBUG] sendTechnicianRegistrationNotification called');
        try {
            if (!this.isTemplateEnabled('technician_customer_registration')) {
                logger.info('[DEBUG] Template technician_customer_registration is disabled or missing');
                return { success: false, error: 'Template disabled' };
            }

            const message = this.replaceTemplateVariables(
                this.templates.technician_customer_registration.template,
                {
                    technician_name: technician.name || technician.username || 'Teknisi',
                    customer_name: customer.name,
                    customer_phone: customer.phone,
                    customer_address: customer.address || customer.alamat || '-',
                    package_name: package_name || '-',
                    odp_name: odp_name || '-'
                }
            );

            logger.info('[DEBUG] Sending technician registration message to admins');
            return await this.notifyAdmins(message);
        } catch (error) {
            logger.error('Error sending technician registration notification:', error);
            return { success: false, error: error.message };
        }
    }
    // Send notification to admins when a collector receives a payment
    async sendCollectorPaymentNotificationToAdmins(data) {
        try {
            if (!this.isTemplateEnabled('collector_payment_received')) {
                logger.info('Collector payment notification is disabled, skipping...');
                return { success: true, skipped: true, reason: 'Template disabled' };
            }

            const template = this.templates.collector_payment_received.template;
            const message = this.replaceTemplateVariables(template, data);

            // Get selected admins from settings
            const { getSettingsWithCache } = require('./settingsManager');
            const settings = getSettingsWithCache();
            let adminNumbers = [];
            
            if (settings.whatsapp_collector_notif_admins) {
                adminNumbers = settings.whatsapp_collector_notif_admins.split(',').map(n => n.trim()).filter(n => n);
            }

            if (adminNumbers.length === 0) {
                logger.warn('No admins selected for collector payment notification');
                return { success: false, error: 'No admins selected' };
            }

            const results = [];
            for (const number of adminNumbers) {
                const res = await this.sendNotification(number, message);
                results.push(res);
            }

            const success = results.some(r => r.success);
            return { success, details: results };
        } catch (error) {
            logger.error('Error sending collector payment notification to admins:', error);
            return { success: false, error: error.message };
        }
    }


    // Send notification with retry logic
    async sendNotificationWithRetry(phoneNumber, message, options = {}, retryCount = 0) {
        const settings = this.getRateLimitSettings();
        const maxRetries = settings.maxRetries;

        try {
            const result = await this.sendNotification(phoneNumber, message, options);
            
            if (result.success) {
                return result;
            }

            // Retry if failed and retry count not exceeded
            if (retryCount < maxRetries) {
                logger.warn(`Retry ${retryCount + 1}/${maxRetries} for ${phoneNumber}: ${result.error}`);
                await this.delay(2000 * (retryCount + 1)); // Exponential backoff
                return await this.sendNotificationWithRetry(phoneNumber, message, options, retryCount + 1);
            }

            return result;
        } catch (error) {
            if (retryCount < maxRetries) {
                logger.warn(`Retry ${retryCount + 1}/${maxRetries} for ${phoneNumber}: ${error.message}`);
                await this.delay(2000 * (retryCount + 1)); // Exponential backoff
                return await this.sendNotificationWithRetry(phoneNumber, message, options, retryCount + 1);
            }

            return { success: false, error: error.message };
        }
    }

    // Send all notifications without rate limiting
    async sendAllNotifications(notifications) {
        const results = {
            success: 0,
            failed: 0,
            skipped: 0,
            errors: []
        };

        for (const notification of notifications) {
            try {
                const result = await this.sendNotification(notification.phoneNumber, notification.message, notification.options);
                
                if (result.success) {
                    results.success++;
                } else {
                    results.failed++;
                    results.errors.push(`${notification.phoneNumber}: ${result.error}`);
                }
            } catch (error) {
                results.failed++;
                results.errors.push(`${notification.phoneNumber}: ${error.message}`);
                logger.error(`Error sending notification to ${notification.phoneNumber}:`, error);
            }
        }

        return results;
    }

    // Utility function for delays
    delay(ms) {
        return new Promise(resolve => setTimeout(resolve, ms));
    }

    // Send invoice created notification
    async sendInvoiceCreatedNotification(customerId, invoiceId) {
        try {
            // Check if template is enabled
            if (!this.isTemplateEnabled('invoice_created')) {
                logger.info('Invoice created notification is disabled, skipping...');
                return { success: true, skipped: true, reason: 'Template disabled' };
            }

            const customer = await billingManager.getCustomerById(customerId);
            const invoice = await billingManager.getInvoiceById(invoiceId);
            const packageData = await billingManager.getPackageById(invoice.package_id);

            if (!customer || !invoice || !packageData) {
                logger.error('Missing data for invoice notification');
                return { success: false, error: 'Missing data' };
            }

            const totalVal = Number(invoice.amount) + Number(invoice.arrears_amount || 0) - Number(invoice.discount || 0);

            const data = {
                customer_name: customer.name,
                invoice_number: invoice.invoice_number,
                billing_month: new Date(invoice.due_date).toLocaleDateString('id-ID', { month: 'long', year: 'numeric' }),
                amount: this.formatCurrency(invoice.amount),
                arrears_amount: this.formatCurrency(invoice.arrears_amount || 0),
                total_amount: this.formatCurrency(totalVal),
                due_date: this.formatDate(invoice.due_date),
                package_name: packageData.name,
                package_speed: packageData.speed,
                notes: invoice.notes || 'Tagihan bulanan',
                payment_link: getQuickPayDirectLink(invoice.invoice_number)
            };

            let message = this.replaceTemplateVariables(
                this.templates.invoice_created.template,
                data
            );

            if (invoice.arrears_amount && Number(invoice.arrears_amount) > 0) {
                const rawTemp = this.templates.invoice_created.template;
                if (!rawTemp.includes('arrears_amount') && !rawTemp.includes('total_amount')) {
                    const arrearsText = `*⚠️ PENTING: Anda memiliki tunggakan bulan lalu sebesar Rp ${this.formatCurrency(invoice.arrears_amount)}. Total yang harus dibayar: Rp ${this.formatCurrency(totalVal)}*`;
                    const amountStr = this.formatCurrency(invoice.amount);
                    if (message.includes(amountStr)) {
                        const lines = message.split('\n');
                        const amountLineIndex = lines.findIndex(line => line.includes(amountStr));
                        if (amountLineIndex !== -1) {
                            lines.splice(amountLineIndex + 1, 0, arrearsText);
                            message = lines.join('\n');
                        } else {
                            message += `\n\n${arrearsText}`;
                        }
                    } else {
                        message += `\n\n${arrearsText}`;
                    }
                }
            }

            // Attach invoice banner image if available
            const imagePath = this.getInvoiceImagePath(packageData);
            return await this.sendNotification(customer.phone, message, { imagePath });
        } catch (error) {
            logger.error('Error sending invoice created notification:', error);
            return { success: false, error: error.message };
        }
    }

    // Send due date reminder
    async sendDueDateReminder(invoiceId) {
        try {
            // Check if template is enabled
            if (!this.isTemplateEnabled('due_date_reminder')) {
                logger.info('Due date reminder notification is disabled, skipping...');
                return { success: true, skipped: true, reason: 'Template disabled' };
            }

            const invoice = await billingManager.getInvoiceById(invoiceId);
            const customer = await billingManager.getCustomerById(invoice.customer_id);
            const packageData = await billingManager.getPackageById(invoice.package_id);

            if (!customer || !invoice || !packageData) {
                logger.error('Missing data for due date reminder');
                return { success: false, error: 'Missing data' };
            }

            const dueDate = new Date(invoice.due_date);
            const today = new Date();
            const daysRemaining = Math.ceil((dueDate - today) / (1000 * 60 * 60 * 24));

            const totalVal = Number(invoice.amount) + Number(invoice.arrears_amount || 0) - Number(invoice.discount || 0);

            const data = {
                customer_name: customer.name,
                invoice_number: invoice.invoice_number,
                billing_month: new Date(invoice.due_date).toLocaleDateString('id-ID', { month: 'long', year: 'numeric' }),
                amount: this.formatCurrency(invoice.amount),
                arrears_amount: this.formatCurrency(invoice.arrears_amount || 0),
                total_amount: this.formatCurrency(totalVal),
                due_date: this.formatDate(invoice.due_date),
                days_remaining: daysRemaining,
                package_name: packageData.name,
                package_speed: packageData.speed,
                payment_link: getQuickPayDirectLink(invoice.invoice_number)
            };

            let message = this.replaceTemplateVariables(
                this.templates.due_date_reminder.template,
                data
            );

            if (invoice.arrears_amount && Number(invoice.arrears_amount) > 0) {
                const rawTemp = this.templates.due_date_reminder.template;
                if (!rawTemp.includes('arrears_amount') && !rawTemp.includes('total_amount')) {
                    const arrearsText = `*⚠️ PENTING: Anda memiliki tunggakan bulan lalu sebesar Rp ${this.formatCurrency(invoice.arrears_amount)}. Total yang harus dibayar: Rp ${this.formatCurrency(totalVal)}*`;
                    const amountStr = this.formatCurrency(invoice.amount);
                    if (message.includes(amountStr)) {
                        const lines = message.split('\n');
                        const amountLineIndex = lines.findIndex(line => line.includes(amountStr));
                        if (amountLineIndex !== -1) {
                            lines.splice(amountLineIndex + 1, 0, arrearsText);
                            message = lines.join('\n');
                        } else {
                            message += `\n\n${arrearsText}`;
                        }
                    } else {
                        message += `\n\n${arrearsText}`;
                    }
                }
            }

            // Attach same invoice banner image
            const imagePath = this.getInvoiceImagePath(packageData);
            return await this.sendNotification(customer.phone, message, { imagePath });
        } catch (error) {
            logger.error('Error sending due date reminder:', error);
            return { success: false, error: error.message };
        }
    }

    // Send payment received notification
    async sendPaymentReceivedNotification(paymentId) {
        try {
            // Check if template is enabled
            if (!this.isTemplateEnabled('payment_received')) {
                logger.info('Payment received notification is disabled, skipping...');
                return { success: true, skipped: true, reason: 'Template disabled' };
            }

            const payment = await billingManager.getPaymentById(paymentId);
            if (!payment) {
                logger.error(`Payment not found for ID: ${paymentId}`);
                return { success: false, error: 'Data pembayaran tidak ditemukan' };
            }
            const invoice = await billingManager.getInvoiceById(payment.invoice_id);
            const customer = await billingManager.getCustomerById(invoice.customer_id);
            const packageData = await billingManager.getPackageById(invoice.package_id);

            if (!payment || !invoice || !customer) {
                logger.error('Missing data for payment notification');
                return { success: false, error: 'Missing data' };
            }

            const data = {
                customer_name: customer.name,
                invoice_number: invoice.invoice_number,
                billing_month: new Date(invoice.due_date).toLocaleDateString('id-ID', { month: 'long', year: 'numeric' }),
                amount: this.formatCurrency(payment.amount),
                payment_method: payment.payment_method,
                payment_date: this.formatDate(payment.payment_date),
                reference_number: payment.reference_number || 'N/A'
            };

            const message = this.replaceTemplateVariables(
                this.templates.payment_received.template,
                data
            );

            // Attach same invoice banner image
            const imagePath = this.getInvoiceImagePath(packageData);
            return await this.sendNotification(customer.phone, message, { imagePath });
        } catch (error) {
            logger.error('Error sending payment received notification:', error);
            return { success: false, error: error.message };
        }
    }

    // Send service disruption notification
    async sendServiceDisruptionNotification(disruptionData) {
        try {
            // Check if template is enabled
            if (!this.isTemplateEnabled('service_disruption')) {
                logger.info('Service disruption notification is disabled, skipping...');
                return { success: true, skipped: true, reason: 'Template disabled' };
            }

            const customers = await billingManager.getCustomers();
            const activeCustomers = customers.filter(c => c.status === 'active' && c.phone);

            const data = {
                disruption_type: disruptionData.type || 'Gangguan Jaringan',
                affected_area: disruptionData.area || 'Seluruh Area',
                estimated_resolution: disruptionData.estimatedTime || 'Sedang dalam penanganan',
                support_phone: getSetting('contact_whatsapp', '081947215703')
            };

            const message = this.replaceTemplateVariables(
                this.templates.service_disruption.template,
                data
            );

            // Prepare notifications for bulk sending
            const notifications = activeCustomers.map(customer => ({
                phoneNumber: customer.phone,
                message: message,
                options: {}
            }));

            // Use bulk notifications with rate limiting
            const result = await this.sendBulkNotifications(notifications);

            // Also send to configured groups
            const groupMessage = message;
            const groupRes = await this.sendToConfiguredGroups(groupMessage);

            return {
                success: true,
                sent: result.success + (groupRes.sent || 0),
                failed: result.failed + (groupRes.failed || 0),
                skipped: result.skipped + (groupRes.skipped || 0),
                total: activeCustomers.length,
                errors: result.errors,
                customer_sent: result.success,
                customer_failed: result.failed,
                group_sent: groupRes.sent || 0,
                group_failed: groupRes.failed || 0
            };
        } catch (error) {
            logger.error('Error sending service disruption notification:', error);
            return { success: false, error: error.message };
        }
    }

    // Send service announcement
    async sendServiceAnnouncement(announcementData) {
        try {
            // Check if template is enabled
            if (!this.isTemplateEnabled('service_announcement')) {
                logger.info('Service announcement notification is disabled, skipping...');
                return { success: true, skipped: true, reason: 'Template disabled' };
            }

            const customers = await billingManager.getCustomers();
            const activeCustomers = customers.filter(c => c.status === 'active' && c.phone);

            const data = {
                announcement_content: announcementData.content || 'Tidak ada konten pengumuman'
            };

            const message = this.replaceTemplateVariables(
                this.templates.service_announcement.template,
                data
            );

            // Prepare notifications for bulk sending
            const notifications = activeCustomers.map(customer => ({
                phoneNumber: customer.phone,
                message: message,
                options: {}
            }));

            // Use bulk notifications with rate limiting
            const result = await this.sendBulkNotifications(notifications);

            // Also send to configured groups
            const groupMessage = message;
            const groupRes = await this.sendToConfiguredGroups(groupMessage);

            return {
                success: true,
                sent: result.success + (groupRes.sent || 0),
                failed: result.failed + (groupRes.failed || 0),
                skipped: result.skipped + (groupRes.skipped || 0),
                total: activeCustomers.length,
                errors: result.errors,
                customer_sent: result.success,
                customer_failed: result.failed,
                group_sent: groupRes.sent || 0,
                group_failed: groupRes.failed || 0
            };
        } catch (error) {
            logger.error('Error sending service announcement:', error);
            return { success: false, error: error.message };
        }
    }

    // Get all templates
    // Load templates from database
    async loadTemplatesFromDb() {
        try {
            const dbService = require('../services/dbService');
            const rows = await dbService.dbAll('SELECT * FROM whatsapp_templates');
            if (rows && rows.length > 0) {
                const templates = {};
                rows.forEach(row => {
                    templates[row.id] = {
                        title: row.title,
                        template: row.template,
                        enabled: row.enabled === 1
                    };
                });
                this.templates = { ...this.templates, ...templates };
                console.log(`✅ [WHATSAPP] Loaded ${rows.length} templates from database (merged)`);
                return true;
            }
        } catch (error) {
            // Silently fail if table doesn't exist yet (migration will handle it)
            if (!error.message.includes('no such table')) {
                console.error('❌ [WHATSAPP] Error loading templates from DB:', error);
            }
        }
        return false;
    }

    // Save templates to database
    async saveTemplatesToDb() {
        try {
            const dbService = require('../services/dbService');
            for (const [id, data] of Object.entries(this.templates)) {
                const isEnabled = parseStrictBoolean(data.enabled, true);
                data.enabled = isEnabled;
                await dbService.dbRun(
                    'INSERT OR REPLACE INTO whatsapp_templates (id, title, template, enabled) VALUES (?, ?, ?, ?)',
                    [id, data.title || id, data.template, isEnabled ? 1 : 0]
                );
            }
            console.log('✅ [WHATSAPP] Templates saved to database');
            return true;
        } catch (error) {
            console.error('❌ [WHATSAPP] Error saving templates to DB:', error);
            return false;
        }
    }

    // Load templates from file (Legacy/Fallback)
    loadTemplates() {
        try {
            if (fs.existsSync(this.templatesFile)) {
                const data = fs.readFileSync(this.templatesFile, 'utf8');
                console.log('✅ [WHATSAPP] Loaded templates from JSON file');
                return JSON.parse(data);
            }
        } catch (error) {
            console.error('❌ [WHATSAPP] Error loading templates from JSON:', error);
        }
        return null;
    }

    // Save templates to file (Legacy/Backup)
    saveTemplates() {
        try {
            const dataDir = path.dirname(this.templatesFile);
            if (!fs.existsSync(dataDir)) {
                fs.mkdirSync(dataDir, { recursive: true });
            }
            fs.writeFileSync(this.templatesFile, JSON.stringify(this.templates, null, 2));
            return true;
        } catch (error) {
            return false;
        }
    }

    getTemplates() {
        return this.templates;
    }

    // Update template
    async updateTemplate(templateKey, newTemplate) {
        if (this.templates[templateKey]) {
            this.templates[templateKey] = newTemplate;
            await this.saveTemplatesToDb();
            this.saveTemplates(); // Backup to JSON
            return true;
        }
        return false;
    }

    // Update multiple templates at once (preserves title & strictly parses boolean enabled)
    async updateTemplates(templatesData) {
        let updated = 0;
        Object.keys(templatesData || {}).forEach(key => {
            if (this.templates[key] && templatesData[key] && typeof templatesData[key] === 'object') {
                this.templates[key] = {
                    ...this.templates[key],
                    ...templatesData[key],
                    enabled: parseStrictBoolean(templatesData[key].enabled, true)
                };
                updated++;
            }
        });
        
        if (updated > 0) {
            await this.saveTemplatesToDb();
            this.saveTemplates(); // Backup to JSON
        }
        
        return updated;
    }

    // Check if template is enabled
    isTemplateEnabled(templateKey) {
        return Boolean(this.templates[templateKey] && parseStrictBoolean(this.templates[templateKey].enabled, true));
    }

    // Test notification to specific number
    async testNotification(phoneNumber, templateKey, testData = {}) {
        try {
            if (!this.templates[templateKey]) {
                return { success: false, error: 'Template not found' };
            }

            const message = this.replaceTemplateVariables(
                this.templates[templateKey].template,
                testData
            );

            return await this.sendNotification(phoneNumber, message);
        } catch (error) {
            logger.error('Error sending test notification:', error);
            return { success: false, error: error.message };
        }
    }

    // Send service suspension notification
    async sendServiceSuspensionNotification(customer, reason, invoice = null) {
        try {
            // Check if template is enabled
            if (!this.isTemplateEnabled('service_suspension')) {
                logger.info('Service suspension notification is disabled, skipping...');
                return { success: true, skipped: true, reason: 'Template disabled' };
            }

            if (!customer.phone) {
                logger.warn(`Customer ${customer.username} has no phone number for suspension notification`);
                return { success: false, error: 'No phone number' };
            }

            // Get latest unpaid invoice if not provided
            let paymentLink = '';
            try {
                const targetInvoice = invoice || (await billingManager.getLatestUnpaidInvoice(customer.id));
                if (targetInvoice) {
                    paymentLink = getQuickPayDirectLink(targetInvoice.invoice_number);
                }
            } catch (e) {
                logger.warn('Could not get invoice for suspension payment link:', e);
            }

            const message = this.replaceTemplateVariables(
                this.templates.service_suspension.template,
                {
                    customer_name: customer.name,
                    reason: reason,
                    contact_whatsapp: getSetting('contact_whatsapp', '081947215703'),
                    payment_link: paymentLink
                }
            );

            const result = await this.sendNotification(customer.phone, message);
            if (result.success) {
                logger.info(`Service suspension notification sent to ${customer.name} (${customer.phone})`);
            } else {
                logger.error(`Failed to send service suspension notification to ${customer.name}:`, result.error);
            }
            
            return result;
        } catch (error) {
            logger.error(`Error sending service suspension notification to ${customer.name}:`, error);
            return { success: false, error: error.message };
        }
    }

    // Send service restoration notification
    async sendServiceRestorationNotification(customer, reason) {
        try {
            // Check if template is enabled
            if (!this.isTemplateEnabled('service_restoration')) {
                logger.info('Service restoration notification is disabled, skipping...');
                return { success: true, skipped: true, reason: 'Template disabled' };
            }

            if (!customer.phone) {
                logger.warn(`Customer ${customer.username} has no phone number for restoration notification`);
                return { success: false, error: 'No phone number' };
            }

            const message = this.replaceTemplateVariables(
                this.templates.service_restoration.template,
                {
                    customer_name: customer.name,
                    package_name: customer.package_name || 'N/A',
                    package_speed: customer.package_speed || 'N/A',
                    reason: reason || '',
                    contact_whatsapp: getSetting('contact_whatsapp', '081947215703')
                }
            );

            const result = await this.sendNotification(customer.phone, message);
            if (result.success) {
                logger.info(`Service restoration notification sent to ${customer.name} (${customer.phone})`);
            } else {
                logger.error(`Failed to send service restoration notification to ${customer.name}:`, result.error);
            }
            
            return result;
        } catch (error) {
            logger.error(`Error sending service restoration notification to ${customer.name}:`, error);
            return { success: false, error: error.message };
        }
    }

    // Send welcome message notification
    async sendWelcomeMessage(customer, options = {}) {
        try {
            // Check if template is enabled (pengiriman manual oleh admin boleh mengabaikan status template)
            if (!options.force && !this.isTemplateEnabled('welcome_message')) {
                logger.info('Welcome message notification is disabled, skipping...');
                return { success: true, skipped: true, reason: 'Template disabled' };
            }

            if (!customer.phone) {
                logger.warn(`Customer ${customer.username} has no phone number for welcome message`);
                return { success: false, error: 'No phone number' };
            }

            const message = this.replaceTemplateVariables(
                this.templates.welcome_message.template,
                {
                    customer_name: customer.name,
                    package_name: customer.package_name || 'N/A',
                    package_speed: customer.package_speed || 'N/A',
                    wifi_password: customer.wifi_password || 'N/A',
                    support_phone: getSetting('contact_whatsapp', '081947215703')
                }
            );

            const result = await this.sendNotification(customer.phone, message);
            if (result.success) {
                logger.info(`Welcome message sent to ${customer.name} (${customer.phone})`);
            } else {
                logger.error(`Failed to send welcome message to ${customer.name}:`, result.error);
            }
            
            return result;
        } catch (error) {
            logger.error(`Error sending welcome message to ${customer.name}:`, error);
            return { success: false, error: error.message };
        }
    }

    // Send installation job assignment notification to technician
    async sendInstallationJobNotification(technician, installationJob, customer, packageData) {
        try {
            // Check if template is enabled
            if (!this.isTemplateEnabled('installation_job_assigned')) {
                logger.info('Installation job notification is disabled, skipping...');
                return { success: true, skipped: true, reason: 'Template disabled' };
            }

            if (!technician.phone) {
                logger.warn(`Technician ${technician.name} has no phone number for installation job notification`);
                return { success: false, error: 'No phone number' };
            }

            // Format installation date
            const installationDate = installationJob.installation_date ? 
                new Date(installationJob.installation_date).toLocaleDateString('id-ID') : 'TBD';

            const message = this.replaceTemplateVariables(
                this.templates.installation_job_assigned.template,
                {
                    technician_name: technician.name,
                    job_number: installationJob.job_number || 'N/A',
                    customer_name: customer.name || installationJob.customer_name || 'N/A',
                    customer_phone: customer.phone || installationJob.customer_phone || 'N/A',
                    customer_address: customer.address || installationJob.customer_address || 'N/A',
                    package_name: packageData.name || installationJob.package_name || 'N/A',
                    package_price: packageData.price ? new Intl.NumberFormat('id-ID').format(packageData.price) : 
                                  installationJob.package_price ? new Intl.NumberFormat('id-ID').format(installationJob.package_price) : 'N/A',
                    installation_date: installationDate,
                    installation_time: installationJob.installation_time || 'TBD',
                    notes: installationJob.notes || 'Tidak ada catatan',
                    equipment_needed: installationJob.equipment_needed || 'Standard equipment',
                    priority: installationJob.priority || 'Normal',
                    contact_whatsapp: getSetting('contact_whatsapp', '081947215703')
                }
            );

            const result = await this.sendNotification(technician.phone, message);
            if (result.success) {
                logger.info(`Installation job notification sent to technician ${technician.name} (${technician.phone}) for job ${installationJob.job_number}`);
            } else {
                logger.error(`Failed to send installation job notification to technician ${technician.name}:`, result.error);
            }
            
            return result;
        } catch (error) {
            logger.error(`Error sending installation job notification to technician ${technician.name}:`, error);
            return { success: false, error: error.message };
        }
    }

    // Send installation status update notification to technician
    async sendInstallationStatusUpdateNotification(technician, installationJob, customer, newStatus, notes) {
        try {
            // Check if template is enabled
            if (!this.isTemplateEnabled('installation_status_update')) {
                logger.info('Installation status update notification is disabled, skipping...');
                return { success: true, skipped: true, reason: 'Template disabled' };
            }

            if (!technician.phone) {
                logger.warn(`Technician ${technician.name} has no phone number for status update notification`);
                return { success: false, error: 'No phone number' };
            }

            // Format status text
            const statusText = {
                'scheduled': 'Terjadwal',
                'assigned': 'Ditugaskan',
                'in_progress': 'Sedang Berlangsung',
                'completed': 'Selesai',
                'cancelled': 'Dibatalkan'
            }[newStatus] || newStatus;

            const message = this.replaceTemplateVariables(
                this.templates.installation_status_update.template,
                {
                    technician_name: technician.name,
                    job_number: installationJob.job_number || 'N/A',
                    customer_name: customer.name || installationJob.customer_name || 'N/A',
                    new_status: statusText,
                    update_time: new Date().toLocaleString('id-ID'),
                    notes: notes || 'Tidak ada catatan'
                }
            );

            const result = await this.sendNotification(technician.phone, message);
            if (result.success) {
                logger.info(`Installation status update notification sent to technician ${technician.name} for job ${installationJob.job_number}`);
            } else {
                logger.error(`Failed to send status update notification to technician ${technician.name}:`, result.error);
            }
            
            return result;
        } catch (error) {
            logger.error(`Error sending installation status update notification to technician ${technician.name}:`, error);
            return { success: false, error: error.message };
        }
    }

    // Send installation completion notification to technician
    async sendInstallationCompletionNotification(technician, installationJob, customer, completionNotes) {
        try {
            // Check if template is enabled
            if (!this.isTemplateEnabled('installation_completed')) {
                logger.info('Installation completion notification is disabled, skipping...');
                return { success: true, skipped: true, reason: 'Template disabled' };
            }

            if (!technician.phone) {
                logger.warn(`Technician ${technician.name} has no phone number for completion notification`);
                return { success: false, error: 'No phone number' };
            }

            const message = this.replaceTemplateVariables(
                this.templates.installation_completed.template,
                {
                    technician_name: technician.name,
                    job_number: installationJob.job_number || 'N/A',
                    customer_name: customer.name || installationJob.customer_name || 'N/A',
                    completion_time: new Date().toLocaleString('id-ID'),
                    completion_notes: completionNotes || 'Tidak ada catatan tambahan'
                }
            );

            const result = await this.sendNotification(technician.phone, message);
            if (result.success) {
                logger.info(`Installation completion notification sent to technician ${technician.name} for job ${installationJob.job_number}`);
            } else {
                logger.error(`Failed to send completion notification to technician ${technician.name}:`, result.error);
            }
            
            return result;
        } catch (error) {
            logger.error(`Error sending installation completion notification to technician ${technician.name}:`, error);
            return { success: false, error: error.message };
        }
    }

    // Send collector payment approved notification to customer
    async sendCollectorPaymentApprovedNotification(customerId, invoiceId, amount, compensation, collectorName) {
        try {
            // Check if template is enabled
            if (!this.isTemplateEnabled('collector_payment_approved')) {
                logger.info('Collector payment approved notification is disabled, skipping...');
                return { success: true, skipped: true, reason: 'Template disabled' };
            }

            const customer = await billingManager.getCustomerById(customerId);
            const invoice = await billingManager.getInvoiceById(invoiceId);

            if (!customer || !invoice) {
                logger.error('Missing customer or invoice for collector payment approved notification');
                return { success: false, error: 'Missing data' };
            }

            const compValue = Number(compensation || 0);
            const compText = compValue > 0 ? `Rp ${this.formatCurrency(compValue)}` : '-';
            const compInfoText = compValue > 0 ? `\nKompensasi diterapkan: Rp ${this.formatCurrency(compValue)}` : '';

            const data = {
                customer_name: customer.name,
                invoice_number: invoice.invoice_number,
                amount: this.formatCurrency(amount),
                compensation: compText,
                compensation_info: compInfoText,
                collector_name: collectorName || 'Kolektor'
            };

            const message = this.replaceTemplateVariables(
                this.templates.collector_payment_approved.template,
                data
            );

            return await this.sendNotification(customer.phone || customer.contact_whatsapp, message);
        } catch (error) {
            logger.error('Error sending collector payment approved notification:', error);
            return { success: false, error: error.message };
        }
    }
}

module.exports = new WhatsAppNotificationManager(); 