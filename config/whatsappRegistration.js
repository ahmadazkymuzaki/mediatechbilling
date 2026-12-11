/**
 * WhatsApp Customer Registration Wizard
 * Handles step-by-step customer registration flow via WhatsApp
 * with photo documentation (KTP, Rumah, Modem, Lokasi),
 * auto invoice (installation fee), and technician fee deduction
 */

const { localDate } = require('../utils/billingPeriod');
const path = require('path');
const fs = require('fs');
const billingManager = require('./billing');
const { getSetting } = require('./settingsManager');
const logger = require('./logger');
const adminNotificationService = require('../services/adminNotificationService');
const { downloadMediaMessage } = require('@whiskeysockets/baileys');

// In-memory state store: remoteJid -> registrationState
const registrationSessions = new Map();

// Upload folder for customer docs
const UPLOAD_DIR = path.join(__dirname, '../public/uploads/customer-docs');
if (!fs.existsSync(UPLOAD_DIR)) fs.mkdirSync(UPLOAD_DIR, { recursive: true });

const STEPS = [
    'nama',           // 1
    'phone',          // 2
    'alamat',         // 3
    'paket',          // 4
    'pppoe_user',     // 5
    'pppoe_pass',     // 6
    'biaya_pasang',   // 7
    'teknisi',        // 8
    'fee_teknisi',    // 9
    'foto_ktp',       // 10
    'foto_rumah',     // 11
    'foto_modem',     // 12
    'foto_lokasi',    // 13
    'konfirmasi'      // 14
];

const TOTAL_STEPS = STEPS.filter(s => s !== 'konfirmasi').length;

// ─── Helpers ───────────────────────────────────────────────────────────────

function startSession(jid) {
    const session = { step: 0, data: {} };
    registrationSessions.set(jid, session);
    return session;
}

function getSession(jid) {
    return registrationSessions.get(jid);
}

function cancelSession(jid) {
    return registrationSessions.delete(jid);
}

function isInWizard(jid) {
    return registrationSessions.has(jid);
}

function stepLabel(step) {
    const idx = STEPS.indexOf(step) + 1;
    return `Langkah ${idx}/${TOTAL_STEPS}`;
}

async function sendFormatted(sock, jid, text) {
    try {
        const { formatWithHeaderFooter } = require('./whatsapp');
        const formatted = formatWithHeaderFooter ? formatWithHeaderFooter(text) : text;
        await sock.sendMessage(jid, { text: formatted });
    } catch (err) {
        await sock.sendMessage(jid, { text });
    }
}

// ─── Step Prompts ───────────────────────────────────────────────────────────

async function promptNextStep(sock, jid, session) {
    const step = STEPS[session.step];

    switch (step) {
        case 'nama':
            await sendFormatted(sock, jid,
                `📝 *PENDAFTARAN PELANGGAN BARU*\n\n${stepLabel(step)} ─ *Nama Lengkap*\n\nMasukkan nama lengkap pelanggan:`
            );
            break;

        case 'phone':
            await sendFormatted(sock, jid,
                `${stepLabel(step)} ─ *Nomor HP/WA*\n\nMasukkan nomor HP/WhatsApp pelanggan:\n_Contoh: 08123456789_`
            );
            break;

        case 'alamat':
            await sendFormatted(sock, jid,
                `${stepLabel(step)} ─ *Alamat*\n\nMasukkan alamat lengkap pelanggan:`
            );
            break;

        case 'paket': {
            const packages = await billingManager.getAllPackages();
            const active = packages.filter(p => p.is_active);
            let pkgList = `${stepLabel(step)} ─ *Pilih Paket Internet*\n\nSilakan pilih paket (ketik nomornya):\n\n`;
            active.forEach((pkg, i) => {
                pkgList += `${i + 1}. *${pkg.name}* — ${pkg.speed} (Rp ${Number(pkg.price).toLocaleString('id-ID')}/bl)\n`;
            });
            pkgList += `\n❌ Ketik *batal* untuk membatalkan.`;
            session._tempPackages = active;
            await sendFormatted(sock, jid, pkgList);
            break;
        }

        case 'pppoe_user':
            await sendFormatted(sock, jid,
                `${stepLabel(step)} ─ *Username PPPoE*\n\nMasukkan username (huruf kecil, tanpa spasi):\n_Contoh: budi.santoso_`
            );
            break;

        case 'pppoe_pass':
            await sendFormatted(sock, jid,
                `${stepLabel(step)} ─ *Password PPPoE*\n\nMasukkan password (min. 6 karakter):`
            );
            break;

        case 'biaya_pasang':
            await sendFormatted(sock, jid,
                `${stepLabel(step)} ─ *Biaya Pemasangan*\n\nMasukkan biaya pemasangan (angka saja):\n_Contoh: 350000_\n\nKetik *0* jika tidak ada biaya, atau *skip* untuk melewati.`
            );
            break;

        case 'teknisi': {
            billingManager.db.all(`SELECT id, name, phone FROM technicians WHERE is_active = 1 ORDER BY name`, [], async (err, rows) => {
                const techs = rows || [];
                let techList = `${stepLabel(step)} ─ *Penugasan Teknisi*\n\nPilih teknisi (ketik nomornya):\n\n`;
                techs.forEach((t, i) => {
                    techList += `${i + 1}. *${t.name}* (${t.phone})\n`;
                });
                techList += `${techs.length + 1}. *Tanpa Teknisi* (Lewati)\n`;
                techList += `\n❌ Ketik *batal* untuk membatalkan.`;
                session._tempTechs = techs;
                await sendFormatted(sock, jid, techList);
            });
            break;
        }

        case 'fee_teknisi': {
            const biaya = session.data.biaya_pasang || 0;
            const suggestedFee = Math.round(biaya * 0.3);
            await sendFormatted(sock, jid,
                `${stepLabel(step)} ─ *Fee Teknisi*\n\nMasukkan besaran fee untuk teknisi *${session.data.teknisi_nama || '-'}*:\n\n` +
                `💡 Saran: Rp ${Number(suggestedFee).toLocaleString('id-ID')} (30% dari biaya pasang)\n\n` +
                `Ketik angka fee saja (contoh: \`100000\`), atau *0* jika tanpa fee:`
            );
            break;
        }

        case 'foto_ktp':
            await sendFormatted(sock, jid, `📷 ${stepLabel(step)} ─ *Foto KTP*\n\nKirimkan foto KTP pelanggan.\n\n_Ketik *skip* untuk lewati_`);
            break;

        case 'foto_rumah':
            await sendFormatted(sock, jid, `📷 ${stepLabel(step)} ─ *Foto Rumah*\n\nKirimkan foto tampak depan rumah.\n\n_Ketik *skip* untuk lewati_`);
            break;

        case 'foto_modem':
            await sendFormatted(sock, jid, `📷 ${stepLabel(step)} ─ *Foto Modem*\n\nKirimkan foto modem/ONU yang terpasang.\n\n_Ketik *skip* untuk lewati_`);
            break;

        case 'foto_lokasi':
            await sendFormatted(sock, jid, `📷 ${stepLabel(step)} ─ *Lokasi*\n\nKirimkan:\n• 📍 *Share Location* (attachment),\n• 📷 *Foto* lokasi pemasangan, atau\n• Ketik *skip* untuk lewati`);
            break;

        case 'konfirmasi':
            await showConfirmation(sock, jid, session);
            break;
    }
}

async function showConfirmation(sock, jid, session) {
    const d = session.data;
    const photos = [
        d.foto_ktp ? '✅ KTP' : '⏭️ KTP',
        d.foto_rumah ? '✅ Rumah' : '⏭️ Rumah',
        d.foto_modem ? '✅ Modem' : '⏭️ Modem',
        d.foto_lokasi ? '✅ Lokasi' : '⏭️ Lokasi',
    ].join(' │ ');

    const techLine = d.teknisi_nama
        ? `🔧 Teknisi: *${d.teknisi_nama}*\n💸 Fee Teknisi: *Rp ${Number(d.fee_teknisi || 0).toLocaleString('id-ID')}*`
        : '🔧 Teknisi: ─ (tidak dipilih)';

    const biayaLine = d.biaya_pasang > 0
        ? `💰 Biaya Pasang: *Rp ${Number(d.biaya_pasang).toLocaleString('id-ID')}*\n   └─ Invoice otomatis akan dibuat`
        : '💰 Biaya Pasang: *Gratis*';

    const msg =
        `✅ *KONFIRMASI PENDAFTARAN*\n\n` +
        `👤 Nama: *${d.nama}*\n` +
        `📞 HP/WA: *${d.phone}*\n` +
        `🏠 Alamat: *${d.alamat}*\n` +
        `📦 Paket: *${d.paket_nama}*\n` +
        `🌐 PPPoE: *${d.pppoe_user}* / *${d.pppoe_pass}*\n\n` +
        `${biayaLine}\n${techLine}\n\n` +
        `📷 Dokumentasi: ${photos}\n\n` +
        `Ketik *YA* untuk mendaftarkan, atau *BATAL* untuk membatalkan.`;

    await sendFormatted(sock, jid, msg);
}

// ─── Save Registration ───────────────────────────────────────────────────────

async function saveRegistration(sock, jid, session) {
    const d = session.data;

    try {
        await sock.sendMessage(jid, { text: '⏳ Menyimpan data pelanggan...' });

        // 1. Insert customer
        const username = `cust_${d.phone.slice(-4)}_${Date.now()}`;
        const joinDate = new Date().toISOString().replace('T', ' ').split('.')[0];
        
        const { isAdminNumber } = require('./whatsapp');
        const registrantIsAdmin = isAdminNumber(jid.split('@')[0]);
        const initialStatus = registrantIsAdmin ? 'active' : 'pending';

        const customerId = await new Promise((resolve, reject) => {
            billingManager.db.run(
                `INSERT INTO customers (
                    username, name, phone, pppoe_username, address,
                    package_id, pppoe_profile, router_id, status, join_date, ktp_filename, registration_source
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                [username, d.nama, d.phone, d.pppoe_user, d.alamat,
                 d.paket_id, d.paket_profile || 'default', d.router_id || null, initialStatus, joinDate, d.foto_ktp_filename || null, 'whatsapp'],
                function (err) {
                    if (err) reject(err);
                    else resolve(this.lastID);
                }
            );
        });

        // 1.5. Admin Notification
        await adminNotificationService.addNotification(
            'registration',
            `Registrasi WhatsApp: ${d.nama}`,
            `Pelanggan baru ${d.nama} (${d.phone}) telah mendaftar melalui WhatsApp Bot.`,
            null
        );

        // --- DOKUMENTASI & FOTO (Pindahkan ke sini agar tersimpan meski registrasi oleh Teknisi) ---
        const safeName = d.nama.toLowerCase().replace(/[^a-z0-9]/g, '_').substring(0, 30);
        const customerUploadDir = path.join(UPLOAD_DIR, `${customerId}_${safeName}`);
        if (!fs.existsSync(customerUploadDir)) fs.mkdirSync(customerUploadDir, { recursive: true });

        const docTypes = { foto_ktp: 'ktp', foto_rumah: 'rumah', foto_modem: 'modem', foto_lokasi: 'lokasi' };
        for (const [key, docType] of Object.entries(docTypes)) {
            if (d[key] && !d[key].startsWith('geo:')) {
                const tempPath = path.join(__dirname, '../public', d[key]);
                const ext = path.extname(tempPath) || '.jpg';
                const newFileName = `${docType}${ext}`;
                const newPath = path.join(customerUploadDir, newFileName);
                
                try {
                    if (fs.existsSync(tempPath)) {
                        // Jika ini adalah KTP, copy juga ke folder uploads/ktp untuk kompatibilitas panel
                        if (docType === 'ktp') {
                            const ktpGlobalDir = path.join(__dirname, '../public/uploads/ktp');
                            if (!fs.existsSync(ktpGlobalDir)) fs.mkdirSync(ktpGlobalDir, { recursive: true });
                            if (d.foto_ktp_filename) {
                                fs.copyFileSync(tempPath, path.join(ktpGlobalDir, d.foto_ktp_filename));
                            }
                        }

                        fs.renameSync(tempPath, newPath);
                        const dbPath = `uploads/customer-docs/${customerId}_${safeName}/${newFileName}`;
                        billingManager.db.run(
                            `INSERT INTO customer_docs (customer_id, doc_type, file_path) VALUES (?, ?, ?)`,
                            [customerId, docType, dbPath],
                            (err) => { if (err) logger.error('Error saving doc:', err); }
                        );
                    }
                } catch (e) {
                    logger.error(`Error moving photo ${docType}:`, e);
                }
            }
        }

        // Save location coordinates to customers table
        if (d.lokasi_lat && d.lokasi_lon) {
            billingManager.db.run(`UPDATE customers SET latitude = ?, longitude = ? WHERE id = ?`, [d.lokasi_lat, d.lokasi_lon, customerId]);
        }

        // Clean up temp dir if empty
        const sessId = jid.replace(/\D/g, '');
        const tempDir = path.join(UPLOAD_DIR, `temp_${sessId}`);
        try {
            if (fs.existsSync(tempDir) && fs.readdirSync(tempDir).length === 0) {
                fs.rmdirSync(tempDir);
            }
        } catch (e) {}
        // --- END DOKUMENTASI ---

        if (!registrantIsAdmin) {
            await sock.sendMessage(jid, { text: `✅ Data pelanggan berhasil diajukan (ID: ${customerId}).\n\nMenunggu persetujuan admin untuk aktivasi.` });
            
            // Notify Admins
            const { getSetting } = require('./settingsManager');
            const admins = getSetting('admins', []);
            const adminMsg = `🔔 *PERSETUJUAN PENDAFTARAN BARU*\n\n` +
                `Teknisi telah mendaftarkan pelanggan baru:\n` +
                `👤 Nama: *${d.nama}*\n` +
                `📱 HP: *${d.phone}*\n` +
                `📦 Paket: *${d.paket_nama}*\n` +
                `🌐 PPPoE: *${d.pppoe_user}*\n\n` +
                `Ketik *!approve ${customerId}* untuk menyetujui dan mengaktifkan user di MikroTik.`;
            
            for (const adminPhone of admins) {
                await sock.sendMessage(`${adminPhone}@s.whatsapp.net`, { text: adminMsg });
            }
            
            cancelSession(jid);
            return;
        }

        await sock.sendMessage(jid, { text: `✅ Data pelanggan tersimpan (ID: ${customerId})` });

        // 2. Create PPPoE user in MikroTik (Only for Admin registration)
        try {
            await sock.sendMessage(jid, { text: '⏳ Membuat user PPPoE di MikroTik...' });
            const { addPPPoEUser } = require('./mikrotik');
            await addPPPoEUser({
                username: d.pppoe_user,
                password: d.pppoe_pass,
                profile: d.paket_profile || 'default',
                comment: `${d.nama} | ${d.phone}`,
                router_id: d.router_id
            });
            await sock.sendMessage(jid, { text: '✅ User PPPoE berhasil dibuat' });
        } catch (mtErr) {
            logger.error('MikroTik PPPoE error:', mtErr);
            await sock.sendMessage(jid, { text: `⚠️ PPPoE gagal: ${mtErr.message}\nData pelanggan tetap tersimpan.` });
        }

        // 3. Auto-create installation invoice
        let invoiceCreated = null;
        if (d.biaya_pasang > 0) {
            try {
                const today = new Date();
                const dueDate = localDate(today);
                const invNumber = `INV-PASANG-${customerId}-${Date.now()}`;

                invoiceCreated = await billingManager.createInvoice({
                    customer_id: customerId,
                    package_id: d.paket_id,
                    invoice_number: invNumber,
                    amount: d.biaya_pasang,
                    due_date: dueDate,
                    notes: `Biaya pemasangan untuk ${d.nama} — teknisi: ${d.teknisi_nama || '-'}`,
                    invoice_type: 'installation'
                });

                await sock.sendMessage(jid, { 
                    text: `✅ Invoice biaya pemasangan dibuat: *${invNumber}* (Rp ${Number(d.biaya_pasang).toLocaleString('id-ID')})`
                });
            } catch (invErr) {
                logger.error('Invoice creation error:', invErr);
            }
        }

        // 4. Record technician fee
        if (d.teknisi_id && d.teknisi_id > 0 && d.biaya_pasang > 0) {
            const techFee = d.fee_teknisi || 0;
            const today = localDate(new Date());

            billingManager.db.run(
                `INSERT INTO technician_activities (technician_id, activity_type, description, metadata, created_at)
                 VALUES (?, 'installation', ?, ?, datetime('now'))`,
                [d.teknisi_id, `Pemasangan pelanggan baru: ${d.nama} (${d.phone})`, JSON.stringify({
                    customer_id: customerId,
                    invoice_number: invoiceCreated?.invoice_number,
                    biaya_pasang: d.biaya_pasang,
                    fee_teknisi: techFee
                })],
                (err) => { if (err) logger.error('Error logging tech activity:', err); }
            );

            if (techFee > 0) {
                billingManager.db.run(
                    `INSERT INTO expenses (description, amount, category, expense_date, notes, created_at, updated_at)
                     VALUES (?, ?, 'technician_fee', ?, ?, datetime('now'), datetime('now'))`,
                    [`Fee pemasangan teknisi ${d.teknisi_nama} — ${d.nama} (${d.phone})`, techFee, today, `Invoice: ${invoiceCreated?.invoice_number || '-'}`],
                    (err) => { if (err) logger.error('Error recording tech fee expense:', err); }
                );
                await sock.sendMessage(jid, { text: `✅ Fee teknisi *${d.teknisi_nama}* (Rp ${Number(techFee).toLocaleString('id-ID')}) dicatat.` });
            }
        }

        // 5. Create installation job
        billingManager.db.run(
            `INSERT INTO installation_jobs (job_number, customer_name, customer_phone, customer_address, package_id, installation_date, assigned_technician_id, status, notes, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, date('now', '+7 hours'), ?, 'completed', ?, datetime('now'), datetime('now'))`,
            [`JOB-${customerId}-${Date.now()}`, d.nama, d.phone, d.alamat, d.paket_id, d.teknisi_id || null, `Terdaftar via WA Bot | PPPoE: ${d.pppoe_user}`]
        );

        // (Langkah 6 & 7 sudah dipindahkan ke atas)

        await sendFormatted(sock, jid, 
            `🎉 *PENDAFTARAN BERHASIL!*\n\n` +
            `👤 *${d.nama}* sudah terdaftar\n` +
            `🆔 ID: \`${customerId}\`\n` +
            `🌐 PPPoE: \`${d.pppoe_user}\`\n` +
            `📦 Paket: ${d.paket_nama}\n` +
            `📁 Folder: \`${customerId}_${safeName}\`\n\n` +
            `Pelanggan sudah bisa menggunakan layanan.`
        );

        // Send WA Welcome to Customer
        try {
            const companyName = getSetting('company_name', 'MEDIATECH DIGITAL');
            const welcomeMsg =
                `Halo *${d.nama}*, selamat datang di ${companyName}! 🎉\n\n` +
                `✅ Akun internet Anda telah aktif\n` +
                `📦 Paket: *${d.paket_nama}*\n` +
                `🌐 Username PPPoE: *${d.pppoe_user}*\n` +
                `🔑 Password PPPoE: *${d.pppoe_pass}*\n\n` +
                (d.biaya_pasang > 0
                    ? `💰 Biaya pemasangan: Rp ${Number(d.biaya_pasang).toLocaleString('id-ID')}\n   Silakan lakukan pembayaran sesuai invoice yang dikirimkan.\n\n`
                    : '') +
                `Terima kasih telah mempercayakan layanan internet kepada kami.\n` +
                `Hubungi kami jika ada kendala. 🙏`;

            // Use formatted message if helper exists
            const { formatWithHeaderFooter } = require('./whatsapp');
            const finalMsg = formatWithHeaderFooter ? formatWithHeaderFooter(welcomeMsg) : welcomeMsg;

            // Ensure destination JID is correct
            let targetJid = d.phone;
            if (targetJid.startsWith('0')) targetJid = '62' + targetJid.slice(1);
            if (!targetJid.endsWith('@s.whatsapp.net')) targetJid += '@s.whatsapp.net';

            await sock.sendMessage(targetJid, { text: finalMsg });
            logger.info(`Welcome message sent to ${targetJid}`);
        } catch (waErr) {
            logger.error('Welcome WA error:', waErr);
        }

        cancelSession(jid);
    } catch (err) {
        logger.error('WA Registration save error:', err);
        await sock.sendMessage(jid, { text: `❌ Gagal menyimpan: ${err.message}` });
    }
}

// ─── Message Handler ─────────────────────────────────────────────────────────

async function handleMessage(sock, message) {
    const jid = message.key.remoteJid;
    const session = getSession(jid);
    if (!session) return false;

    // Detect cancel/batal
    let text = "";
    if (message.message?.conversation) text = message.message.conversation;
    else if (message.message?.extendedTextMessage) text = message.message.extendedTextMessage.text;

    if (text.toLowerCase() === 'batal') {
        cancelSession(jid);
        await sock.sendMessage(jid, { text: '❌ Pendaftaran dibatalkan.' });
        return true;
    }

    const step = STEPS[session.step];

    // Handle Image upload
    if (message.message?.imageMessage && step.startsWith('foto_')) {
        try {
            await sock.sendMessage(jid, { text: '⏳ Mendownload foto...' });
            const buffer = await downloadMediaMessage(message, 'buffer', {});
            const customerName = session.data.nama || 'unknown';
            const safeName = customerName.toLowerCase().replace(/[^a-z0-9]/g, '_').substring(0, 30);
            
            // Note: We don't have customerId yet, so we'll store in a temp subfolder and move it later?
            // Actually, let's just use the current timestamp or session ID for the folder name
            const sessId = jid.replace(/\D/g, '');
            const tempDir = path.join(UPLOAD_DIR, `temp_${sessId}`);
            if (!fs.existsSync(tempDir)) fs.mkdirSync(tempDir, { recursive: true });

            const ext = '.jpg'; // imageMessage is usually jpg/png
            const docType = step.split('_')[1];
            const fileName = `${docType}${ext}`;
            const localPath = path.join(tempDir, fileName);
            fs.writeFileSync(localPath, buffer);

            session.data[step] = `uploads/customer-docs/temp_${sessId}/${fileName}`;
            if (step === 'foto_ktp') {
                session.data.foto_ktp_filename = `ktp_${sessId}_${Date.now()}${ext}`;
            }
            session.step++;
            await sock.sendMessage(jid, { text: '✅ Foto diterima!' });
            await promptNextStep(sock, jid, session);
            return true;
        } catch (err) {
            logger.error('Error handling WA photo:', err);
            await sock.sendMessage(jid, { text: `❌ Gagal memproses foto: ${err.message}` });
            return true;
        }
    }

    // Handle Location upload
    if (message.message?.locationMessage && step === 'foto_lokasi') {
        const { degreesLatitude, degreesLongitude } = message.message.locationMessage;
        session.data.foto_lokasi = `geo:${degreesLatitude},${degreesLongitude}`;
        session.data.lokasi_lat = degreesLatitude;
        session.data.lokasi_lon = degreesLongitude;
        session.step++;
        await sock.sendMessage(jid, { text: `✅ Lokasi diterima!\n📍 ${degreesLatitude}, ${degreesLongitude}` });
        await promptNextStep(sock, jid, session);
        return true;
    }

    // Skip handling
    if (text.toLowerCase() === 'skip' && (step.startsWith('foto_') || step === 'biaya_pasang')) {
        if (step === 'biaya_pasang') session.data.biaya_pasang = 0;
        else session.data[step] = null;
        session.step++;
        await promptNextStep(sock, jid, session);
        return true;
    }

    // Step processing
    switch (step) {
        case 'nama':
            if (text.length < 3) return await sock.sendMessage(jid, { text: '❌ Nama terlalu pendek:' });
            session.data.nama = text;
            session.step++;
            break;

        case 'phone': {
            const clean = text.replace(/\D/g, '');
            if (clean.length < 10) return await sock.sendMessage(jid, { text: '❌ Nomor HP tidak valid:' });
            const existing = await billingManager.getCustomerByPhone(clean);
            if (existing) return await sock.sendMessage(jid, { text: `❌ Nomor *${clean}* sudah terdaftar. Gunakan nomor lain:` });
            session.data.phone = clean;
            session.step++;
            break;
        }

        case 'alamat':
            if (text.length < 5) return await sock.sendMessage(jid, { text: '❌ Alamat terlalu pendek:' });
            session.data.alamat = text;
            session.step++;
            break;

        case 'paket': {
            const choice = parseInt(text);
            const pkgs = session._tempPackages || [];
            if (isNaN(choice) || choice < 1 || choice > pkgs.length) {
                return await sock.sendMessage(jid, { text: `❌ Pilihan tidak valid (1-${pkgs.length}):` });
            }
            const pkg = pkgs[choice - 1];
            session.data.paket_id = pkg.id;
            session.data.paket_nama = pkg.name;
            session.data.paket_profile = pkg.pppoe_profile || 'default';
            session.data.router_id = pkg.router_id; // Capture router_id
            session.step++;
            break;
        }

        case 'pppoe_user':
            session.data.pppoe_user = text.toLowerCase().replace(/[^a-z0-9._-]/g, '');
            session.step++;
            break;

        case 'pppoe_pass':
            if (text.length < 6) return await sock.sendMessage(jid, { text: '❌ Password min. 6 karakter:' });
            session.data.pppoe_pass = text;
            session.step++;
            break;

        case 'biaya_pasang': {
            const amount = parseInt(text.replace(/\D/g, ''));
            if (isNaN(amount) || amount < 0) return await sock.sendMessage(jid, { text: '❌ Masukkan angka biaya pasang:' });
            session.data.biaya_pasang = amount;
            session.step++;
            break;
        }

        case 'teknisi': {
            const choice = parseInt(text);
            const techs = session._tempTechs || [];
            if (isNaN(choice) || choice < 1 || choice > techs.length + 1) {
                return await sock.sendMessage(jid, { text: `❌ Pilihan tidak valid (1-${techs.length + 1}):` });
            }
            if (choice === techs.length + 1) { // Tanpa Teknisi
                session.data.teknisi_id = null;
                session.data.teknisi_nama = null;
                session.data.fee_teknisi = 0;
                session.step += 2; // skip fee step
            } else {
                const t = techs[choice - 1];
                session.data.teknisi_id = t.id;
                session.data.teknisi_nama = t.name;
                session.step++;
            }
            break;
        }

        case 'fee_teknisi': {
            const fee = parseInt(text.replace(/\D/g, ''));
            if (isNaN(fee)) return await sock.sendMessage(jid, { text: '❌ Masukkan angka fee teknisi:' });
            session.data.fee_teknisi = fee;
            session.step++;
            break;
        }

        case 'konfirmasi':
            if (text.toUpperCase() === 'YA') {
                // Move pictures before saving?
                // Actually, let's just do it in saveRegistration logic by rewriting the paths
                // For simplicity, I'll let saveRegistration handle the move if needed
                await saveRegistration(sock, jid, session);
                return true;
            } else if (text.toUpperCase() === 'BATAL') {
                cancelSession(jid);
                await sock.sendMessage(jid, { text: '❌ Pendaftaran dibatalkan.' });
                return true;
            } else {
                return await sock.sendMessage(jid, { text: '⚠️ Jawab *YA* atau *BATAL*:' });
            }

        default:
            return false;
    }

    await promptNextStep(sock, jid, session);
    return true;
}

module.exports = {
    isInWizard,
    startSession,
    handleMessage,
    promptNextStep
};
