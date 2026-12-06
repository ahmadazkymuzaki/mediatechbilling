const logger = require('./logger');
const sqlite3 = require('sqlite3').verbose();
const path = require('path');
const fs = require('fs');
const { downloadMediaMessage } = require('@whiskeysockets/baileys');
const { getCompanyHeader, getFooterInfo } = require('./message-templates');

class WhatsAppCollectorCommands {
    constructor(whatsappCore) {
        this.core = whatsappCore;
        this.dbPath = path.join(__dirname, '../data/billing.db');
        
        // Pastikan folder uploads/payments ada
        this.uploadDir = path.join(__dirname, '../public/uploads/payments');
        if (!fs.existsSync(this.uploadDir)) {
            fs.mkdirSync(this.uploadDir, { recursive: true });
        }
    }

    async getSock() {
        return this.core.getSock();
    }

    async sendMessage(remoteJid, text) {
        const sock = await this.getSock();
        if (!sock) return false;
        try {
            await sock.sendMessage(remoteJid, { text });
            return true;
        } catch (error) {
            logger.error('Error sending message:', error);
            return false;
        }
    }

    formatMessage(content) {
        const header = getCompanyHeader();
        const footer = getFooterInfo();
        return `📱 *${header}*\n\n${content}\n\n_${footer}_`;
    }

    // Cek apakah nomor WA cocok dengan kolektor manapun
    async isCollectorNumber(phoneNumber) {
        return new Promise((resolve) => {
            const db = new sqlite3.Database(this.dbPath);
            // Toleransi pencarian nomor dengan atau tanpa awalan 62 atau 08
            let searchPhone = phoneNumber.startsWith('62') ? '0' + phoneNumber.slice(2) : phoneNumber;
            
            db.get(`SELECT id, name FROM collectors WHERE phone = ? OR phone = ? OR phone = ?`, 
                [phoneNumber, searchPhone, '62' + searchPhone.slice(1)], 
            (err, row) => {
                db.close();
                if (err) {
                    logger.error('Error checking collector number:', err);
                    resolve(false);
                } else {
                    resolve(row || false);
                }
            });
        });
    }

    // Main Router
    async handleCommands(remoteJid, senderNumber, command, messageText, fullMessage, collectorData) {
        try {
            const lowText = messageText.trim().toLowerCase();
            
            // 1. Perintah CARI
            if (lowText.startsWith('cari ') || lowText.startsWith('#cari ')) {
                const searchTerm = messageText.split(' ').slice(1).join(' ').trim();
                await this.handleCariPelanggan(remoteJid, collectorData.id, searchTerm);
            } 
            // 2. Perintah SETOR / KONFIRMASI
            else if (lowText.startsWith('setor ') || lowText.startsWith('#setor ') || 
                     lowText.startsWith('konfirmasi ') || lowText.startsWith('#konfirmasi ')) {
                const invoiceNumber = messageText.split(' ')[1].trim();
                await this.handleSetorTagihan(remoteJid, collectorData.id, invoiceNumber, fullMessage);
            }
        } catch (error) {
            logger.error('Error in WhatsAppCollectorCommands:', error);
            await this.sendMessage(remoteJid, this.formatMessage(`❌ *ERROR*\n\nTerjadi kesalahan internal: ${error.message}`));
        }
    }

    // 1. Fitur Cari Tagihan
    async handleCariPelanggan(remoteJid, collectorId, searchTerm) {
        if (!searchTerm) {
            await this.sendMessage(remoteJid, this.formatMessage(`❌ *FORMAT SALAH*\n\nKetik: *#cari [nama/nomor]*\n\nContoh:\n#cari Budi`));
            return;
        }

        const isPhoneNumber = /^[\d\+\-]+$/.test(searchTerm);
        
        const db = new sqlite3.Database(this.dbPath);
        
        let query = `
            SELECT i.invoice_number, i.amount, 
                   CAST(strftime('%m', i.due_date) AS INTEGER) as month, 
                   CAST(strftime('%Y', i.due_date) AS INTEGER) as year, 
                   c.name, c.address 
            FROM invoices i
            JOIN customers c ON i.customer_id = c.id
            JOIN collector_coverage_areas cca ON c.coverage_area_id = cca.coverage_area_id
            WHERE i.status = 'unpaid' 
            AND cca.collector_id = ?
        `;
        let params = [collectorId];

        if (isPhoneNumber) {
            query += ` AND c.phone LIKE ?`;
            params.push('%' + searchTerm + '%');
        } else {
            query += ` AND c.name LIKE ?`;
            params.push('%' + searchTerm + '%');
        }

        query += ` ORDER BY c.name ASC LIMIT 10`;

        db.all(query, params, async (err, rows) => {
            db.close();
            if (err) {
                logger.error('Error searching customer for collector:', err);
                await this.sendMessage(remoteJid, this.formatMessage(`❌ *GAGAL*\n\nGagal mencari pelanggan.`));
                return;
            }

            if (!rows || rows.length === 0) {
                await this.sendMessage(remoteJid, this.formatMessage(`❌ *TIDAK DITEMUKAN*\n\nTidak ada tagihan yang belum lunas (Milik Area Anda) untuk nama/nomor yang mirip dengan "${searchTerm}".`));
                return;
            }

            let msg = `🔍 *HASIL PENCARIAN*\n\nDitemukan ${rows.length} tagihan belum dibayar:\n\n`;
            
            rows.forEach((row, i) => {
                const monthNames = ["Jan", "Feb", "Mar", "Apr", "Mei", "Jun", "Jul", "Ags", "Sep", "Okt", "Nov", "Des"];
                msg += `${i+1}. *${row.name}*\n`;
                msg += `   🏠 ${row.address || '-'}\n`;
                msg += `   📄 Tagihan: ${monthNames[row.month-1]} ${row.year}\n`;
                msg += `   💰 Rp ${parseFloat(row.amount).toLocaleString('id-ID')}\n`;
                msg += `   📌 Kode: *${row.invoice_number}*\n\n`;
            });

            msg += `──────────────\n`;
            msg += `💡 *CARA KONFIRMASI (Setor)*:\n`;
            msg += `Silakan balas/kirim pesan *Foto Bukti Uang* dengan menyertakan keterangan teks/caption:\n`;
            msg += `*#setor [Kode_Tagihan]*\n\n`;
            msg += `Contoh caption foto:\n`;
            msg += `#setor ${rows[0].invoice_number}`;

            await this.sendMessage(remoteJid, this.formatMessage(msg));
        });
    }

    // 2. Fitur Setor Tagihan (+ Foto)
    async handleSetorTagihan(remoteJid, collectorId, invoiceNumber, fullMessage) {
        if (!invoiceNumber) {
            await this.sendMessage(remoteJid, this.formatMessage(`❌ *FORMAT SALAH*\n\nKetik/Caption foto: *#setor [KODE_TAGIHAN]*`));
            return;
        }

        // Cek apakah pesan membawa lampiran gambar
        const isImage = fullMessage?.message?.imageMessage;
        if (!isImage) {
            await this.sendMessage(remoteJid, this.formatMessage(`❌ *FOTO BUKTI WAJIB DILAMPIRKAN*\n\nAnda hanya mengirim teks. Mohon lampirkan foto fisik uang/bukti bayar saat mengetik hashtag #setor.`));
            return;
        }

        const db = new sqlite3.Database(this.dbPath);

        // Validasi Tagihan
        db.get(`
            SELECT i.id as invoice_id, i.customer_id, i.amount
            FROM invoices i
            JOIN customers c ON i.customer_id = c.id
            JOIN collector_coverage_areas cca ON c.coverage_area_id = cca.coverage_area_id
            WHERE i.invoice_number = ? AND i.status = 'unpaid' AND cca.collector_id = ?
        `, [invoiceNumber, collectorId], async (err, invoice) => {
            if (err) {
                db.close();
                await this.sendMessage(remoteJid, this.formatMessage(`❌ *GAGAL SISTEM*\n\nTerjadi kesalahan database.`));
                return;
            }

            if (!invoice) {
                db.close();
                await this.sendMessage(remoteJid, this.formatMessage(`❌ *TAGIHAN TIDAK VALID*\n\nTagihan ${invoiceNumber} tidak ditemukan, sudah ditarik, atau bukan wilayah Anda.`));
                return;
            }

            // Unduh foto melalui Baileys
            try {
                const buffer = await downloadMediaMessage(
                    fullMessage,
                    'buffer',
                    {},
                    { 
                        logger,
                        reuploadRequest: this.core.getSock().updateMediaMessage
                    }
                );

                const fileName = `setoran_${invoiceNumber}_${Date.now()}.jpg`;
                const filePath = path.join(this.uploadDir, fileName);
                
                fs.writeFileSync(filePath, buffer);

                // Hitung Komisi (Contoh default 5 atau ngambil dr tabel)
                db.get(`SELECT commission_rate FROM collectors WHERE id = ?`, [collectorId], (errCol, colInfo) => {
                    let commissionRate = colInfo ? colInfo.commission_rate : 5;
                    let commissionAmount = (invoice.amount * commissionRate) / 100;

                    // Insert ke collector_payments sebagai pending
                    const insertQuery = `
                        INSERT INTO collector_payments 
                        (collector_id, customer_id, invoice_id, payment_amount, commission_amount, status, payment_method, notes, collected_at, created_at)
                        VALUES (?, ?, ?, ?, ?, 'pending', 'cash', ?, datetime('now', '+7 hours'), datetime('now', '+7 hours'))
                    `;
                    
                    const notes = `Foto: ${fileName}`;

                    db.run(insertQuery, [collectorId, invoice.customer_id, invoice.invoice_id, invoice.amount, commissionAmount, notes], (errInsert) => {
                        if (errInsert) {
                            db.close();
                            logger.error('Error insert setoran pending', errInsert);
                            return;
                        }

                        // Update invoice bukti dan status biarkan unpaid (atau dipisah? biarkan unpaid agar diverifikasi admin)
                        db.run(`UPDATE invoices SET proof_of_payment = ? WHERE id = ?`, [`/public/uploads/payments/${fileName}`, invoice.invoice_id], async (errUpdate) => {
                            db.close();

                            await this.sendMessage(remoteJid, this.formatMessage(
                                `✅ *SETORAN DITERIMA & MENUNGGU VERIFIKASI*\n\n` +
                                `Foto bukti pembayaran untuk Tagihan *${invoiceNumber}* telah kami terima.\n\n` +
                                `Admin akan segera mengecek dan memberikan klik *Setuju* di Dashboard Anda.\n\n` +
                                `_Internet pelanggan akan otomatis diaktifkan setelah direstui Admin._`
                            ));
                        });
                    });
                });

            } catch (downloadError) {
                db.close();
                logger.error('Error downloading image for setor:', downloadError);
                await this.sendMessage(remoteJid, this.formatMessage(`❌ *GAGAL MENGUNDUH FOTO*\n\nSistem gagal menarik gambar dari pesan Anda. Pastikan itu adalah format Foto (bukan dokumen file).`));
            }
        });
    }
}

module.exports = WhatsAppCollectorCommands;
