let sock = null;
const { getSetting } = require('./settingsManager');
const { normalizePhone, toWhatsAppJid, parsePhone } = require('../utils/phone');
const waQueue = require('../services/whatsappOutboundQueue');

// Fungsi untuk set instance sock
function setSock(sockInstance) {
    sock = sockInstance;
    waQueue.setSock(sockInstance);
}

// Helper function untuk format nomor telepon
function formatPhoneNumber(number) {
    return normalizePhone(number);
}

// Helper function untuk mendapatkan header dan footer dari settings
function getHeaderFooter() {
    try {
        const { getSettingsWithCache } = require('./settingsManager');
        const settings = getSettingsWithCache();
        
        return {
            header: settings.company_header || 'ALIJAYA BOT MANAGEMENT ISP',
            footer: settings.footer_info || 'Internet Tanpa Batas'
        };
    } catch (error) {
        return {
            header: 'ALIJAYA BOT MANAGEMENT ISP',
            footer: 'Internet Tanpa Batas'
        };
    }
}

// Helper function untuk memformat pesan dengan header dan footer
function formatMessageWithHeaderFooter(message, includeHeader = true, includeFooter = true) {
    const { header, footer } = getHeaderFooter();
    
    let formattedMessage = '';
    
    if (includeHeader) {
        formattedMessage += `🏢 *${header}*\n\n`;
    }
    
    formattedMessage += message;
    
    if (includeFooter) {
        formattedMessage += `\n\n${footer}`;
    }
    
    return formattedMessage;
}

// Fungsi untuk mengirim pesan.
// Semua pengiriman melewati antrean serial (1 pengirim aktif per sesi). `options.priority`:
// OTP(0) > TRANSACTIONAL(1, default) > NORMAL(3) > BROADCAST(5). Return true hanya jika socket menerima pesan.
async function sendMessage(number, message, options = {}) {
    if (!sock) {
        // Coba ambil dari global jika ada (fallback)
        if (global.getWhatsAppSocket) {
            sock = global.getWhatsAppSocket();
            if (sock) waQueue.setSock(sock);
        }
    }

    if (!sock) {
        console.error('WhatsApp belum terhubung');
        return false;
    }
    try {
        const jid = toWhatsAppJid(number);
        if (!jid) {
            console.warn(`Skipping invalid WhatsApp number before send: ${number}`);
            return false;
        }
        
        // Format pesan dengan header dan footer (bisa dinonaktifkan lewat options.includeHeader / options.includeFooter)
        const includeHeader = options.includeHeader !== undefined ? Boolean(options.includeHeader) : true;
        const includeFooter = options.includeFooter !== undefined ? Boolean(options.includeFooter) : true;
        let formattedMessage;
        if (typeof message === 'string') {
            formattedMessage = { text: formatMessageWithHeaderFooter(message, includeHeader, includeFooter) };
        } else if (message.text) {
            formattedMessage = { text: formatMessageWithHeaderFooter(message.text, includeHeader, includeFooter) };
        } else {
            formattedMessage = message;
        }
        
        const res = await waQueue.sendDirect({
            jid,
            content: formattedMessage,
            kind: options.kind || 'notification',
            priority: options.priority !== undefined ? options.priority : waQueue.PRIORITY.TRANSACTIONAL,
            meta: options.meta || null
        });
        if (!res.success) {
            console.error(`Gagal mengirim pesan WhatsApp (${res.errorClass || 'error'}): ${res.error}`);
        }
        return !!res.success;
    } catch (error) {
        console.error('Error sending message:', error);
        return false;
    }
}

// Fungsi untuk mengirim pesan ke grup nomor
async function sendGroupMessage(numbers, message) {
    try {
        if (!sock) {
            console.error('Sock instance not set');
            return { success: false, sent: 0, failed: 0, results: [] };
        }

        const results = [];
        let sent = 0;
        let failed = 0;

        // Parse numbers jika berupa string
        let numberArray = numbers;
        if (typeof numbers === 'string') {
            numberArray = numbers.split(',').map(n => n.trim());
        }

        for (const number of numberArray) {
            try {
                // Validasi dan format nomor internasional menggunakan libphonenumber
                const parsed = parsePhone(number);
                if (!parsed.valid || !parsed.digits) {
                    console.warn(`Skipping invalid WhatsApp number: ${number} (${parsed.error || 'invalid'})`);
                    failed++;
                    results.push({ number, success: false, error: parsed.error || 'Invalid number format' });
                    continue;
                }
                const cleanNumber = parsed.digits;

                // Cek apakah nomor terdaftar di WhatsApp
                const [result] = await sock.onWhatsApp(cleanNumber);
                if (!result || !result.exists) {
                    console.warn(`Skipping invalid WhatsApp number: ${cleanNumber} (not registered)`);
                    failed++;
                    results.push({ number: cleanNumber, success: false, error: 'Not registered on WhatsApp' });
                    continue;
                }

                // Kirim pesan (lewat antrean serial)
                const okSend = await sendMessage(cleanNumber, message, { priority: waQueue.PRIORITY.NORMAL });
                if (!okSend) throw new Error('Pengiriman ditolak/ gagal oleh antrean WhatsApp');
                console.log(`Message sent to: ${cleanNumber}`);
                sent++;
                results.push({ number: cleanNumber, success: true });

            } catch (error) {
                console.error(`Error sending message to ${number}:`, error.message);
                failed++;
                results.push({ number, success: false, error: error.message });
            }
        }

        return {
            success: sent > 0,
            sent,
            failed,
            results
        };
    } catch (error) {
        console.error('Error in sendGroupMessage:', error);
        return { success: false, sent: 0, failed: numberArray ? numberArray.length : 0, results: [] };
    }
}

// Fungsi untuk mengirim pesan ke grup teknisi
async function sendTechnicianMessage(message, priority = 'normal') {
    try {
        // Ambil daftar teknisi dari database dengan whatsapp_group_id
        const sqlite3 = require('sqlite3').verbose();
        const path = require('path');

        const dbPath = path.join(__dirname, '../data/billing.db');
        const db = new sqlite3.Database(dbPath);

        const technicians = await new Promise((resolve, reject) => {
            const query = `
                SELECT phone, name, role, whatsapp_group_id
                FROM technicians
                WHERE is_active = 1
                ORDER BY role, name
            `;

            db.all(query, [], (err, rows) => {
                db.close();
                if (err) reject(err);
                else resolve(rows || []);
            });
        });

        const technicianNumbers = technicians.map(tech => tech.phone);
        const technicianGroupId = getSetting('technician_group_id', '');
        let sentToGroup = false;
        let sentToNumbers = false;
        let sentToIndividualGroups = false;

        // Penambahan prioritas pesan
        let priorityIcon = '';
        if (priority === 'high') {
            priorityIcon = '🟠 *PENTING* ';
        } else if (priority === 'low') {
            priorityIcon = '🟢 *Info* ';
        }
        const priorityMessage = priorityIcon + message;

        // 1. Kirim ke grup utama (dari settings.json) jika ada
        if (technicianGroupId) {
            try {
                await sendMessage(technicianGroupId, priorityMessage);
                sentToGroup = true;
                console.log(`✅ Pesan dikirim ke grup teknisi utama: ${technicianGroupId}`);
            } catch (e) {
                console.error('❌ Gagal mengirim ke grup teknisi utama:', e);
            }
        }

        // 2. Kirim ke grup individual teknisi jika ada
        const techniciansWithGroups = technicians.filter(tech => tech.whatsapp_group_id && tech.whatsapp_group_id.trim() !== '');
        if (techniciansWithGroups.length > 0) {
            console.log(`📱 Mengirim ke ${techniciansWithGroups.length} grup teknisi individual...`);

            for (const tech of techniciansWithGroups) {
                try {
                    await sendMessage(tech.whatsapp_group_id, priorityMessage);
                    console.log(`✅ Pesan dikirim ke grup ${tech.name}: ${tech.whatsapp_group_id}`);
                    sentToIndividualGroups = true;
                } catch (e) {
                    console.error(`❌ Gagal mengirim ke grup ${tech.name} (${tech.whatsapp_group_id}):`, e);
                }
            }
        }

        // 3. Kirim ke nomor teknisi individual jika ada
        if (technicianNumbers && technicianNumbers.length > 0) {
            console.log(`📤 Mengirim ke ${technicianNumbers.length} nomor teknisi: ${technicianNumbers.join(', ')}`);
            const result = await sendGroupMessage(technicianNumbers, priorityMessage);
            sentToNumbers = result.success;
            console.log(`📊 Hasil pengiriman ke nomor teknisi: ${result.sent} berhasil, ${result.failed} gagal`);

            if (result.sent > 0) {
                sentToNumbers = true;
            }
        } else {
            console.log(`⚠️ Tidak ada nomor teknisi yang terdaftar, fallback ke admin`);
            // Jika tidak ada nomor teknisi, fallback ke admin
            const adminNumber = getSetting('admins.0', '');
            if (adminNumber) {
                console.log(`📤 Fallback: Mengirim ke admin ${adminNumber}`);
                const adminResult = await sendMessage(adminNumber, priorityMessage);
                sentToNumbers = adminResult;
                console.log(`📊 Hasil fallback admin: ${adminResult ? 'berhasil' : 'gagal'}`);
            } else {
                console.log(`❌ Tidak ada admin number yang tersedia untuk fallback`);
            }
        }

        const overallSuccess = sentToGroup || sentToIndividualGroups || sentToNumbers;

        console.log(`\n📊 RINGKASAN PENGIRIMAN TEKNISI:`);
        console.log(`   - Grup utama: ${sentToGroup ? '✅' : '❌'}`);
        console.log(`   - Grup individual: ${sentToIndividualGroups ? '✅' : '❌'} (${techniciansWithGroups.length} grup)`);
        console.log(`   - Nomor individual: ${sentToNumbers ? '✅' : '❌'} (${technicianNumbers.length} nomor)`);
        console.log(`   - Status keseluruhan: ${overallSuccess ? '✅ BERHASIL' : '❌ GAGAL'}`);

        return overallSuccess;
    } catch (error) {
        console.error('Error sending message to technician group:', error);
        return false;
    }
}

module.exports = {
    setSock,
    sendMessage,
    sendGroupMessage,
    sendTechnicianMessage,
    formatMessageWithHeaderFooter,
    getHeaderFooter
};
