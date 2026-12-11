/**
 * Telegram Customer Registration Wizard
 * Handles step-by-step customer registration flow via Telegram bot
 * with photo documentation (KTP, Rumah, Modem, Lokasi),
 * auto invoice (installation fee), and technician fee deduction
 */

const { localDate } = require('../utils/billingPeriod');
const path = require('path');
const fs = require('fs');
const { Markup } = require('telegraf');
const billingManager = require('./billing');
const { getSetting } = require('./settingsManager');
const logger = require('./logger');
const adminNotificationService = require('../services/adminNotificationService');

// In-memory state store: userId -> registrationState
const registrationSessions = new Map();

// Upload folder for customer docs
const UPLOAD_DIR = path.join(__dirname, '../public/uploads/customer-docs');
if (!fs.existsSync(UPLOAD_DIR)) fs.mkdirSync(UPLOAD_DIR, { recursive: true });

const STEPS = [
    'nama',           // 1
    'phone',          // 2
    'alamat',         // 3
    'paket',          // 4  (inline button)
    'pppoe_user',     // 5
    'pppoe_pass',     // 6
    'biaya_pasang',   // 7  biaya pemasangan (angka)
    'teknisi',        // 8  pilih teknisi (inline button)
    'fee_teknisi',    // 9  input fee manual (atau 0 jika tanpa teknisi)
    'foto_ktp',       // 10
    'foto_rumah',     // 11
    'foto_modem',     // 12
    'foto_lokasi',    // 13
    'konfirmasi'      // 14
];

const TOTAL_STEPS = STEPS.filter(s => s !== 'konfirmasi').length;

// ─── Helpers ───────────────────────────────────────────────────────────────

function startSession(userId) {
    registrationSessions.set(userId, { step: 0, data: {} });
}

function getSession(userId) {
    return registrationSessions.get(userId);
}

function cancelSession(userId) {
    return registrationSessions.delete(userId);
}

function isInWizard(userId) {
    return registrationSessions.has(userId);
}

/** Packages as inline keyboard */
async function getPackageKeyboard() {
    const packages = await billingManager.getAllPackages();
    const active = packages.filter(p => p.is_active);
    const buttons = active.map(pkg => [
        Markup.button.callback(
            `📦 ${pkg.name} — ${pkg.speed} (Rp ${Number(pkg.price).toLocaleString('id-ID')}/bl)`,
            `reg_paket_${pkg.id}`
        )
    ]);
    buttons.push([Markup.button.callback('❌ Batalkan', 'reg_batal')]);
    return Markup.inlineKeyboard(buttons);
}

/** Technicians as inline keyboard */
async function getTechnicianKeyboard() {
    return new Promise((resolve) => {
        billingManager.db.all(
            `SELECT id, name, phone FROM technicians WHERE is_active = 1 ORDER BY name`,
            [],
            (err, rows) => {
                const buttons = (rows || []).map(t => [
                    Markup.button.callback(`🔧 ${t.name} (${t.phone})`, `reg_teknisi_${t.id}`)
                ]);
                buttons.push([Markup.button.callback('⏭️ Tanpa Teknisi', 'reg_teknisi_0')]);
                buttons.push([Markup.button.callback('❌ Batalkan', 'reg_batal')]);
                resolve(Markup.inlineKeyboard(buttons));
            }
        );
    });
}

/** Step label */
function stepLabel(step) {
    const idx = STEPS.indexOf(step) + 1;
    return `Langkah ${idx}/${TOTAL_STEPS}`;
}

// ─── Step Prompts ───────────────────────────────────────────────────────────

async function promptNextStep(ctx, session) {
    const step = STEPS[session.step];

    switch (step) {
        case 'nama':
            await ctx.reply(
                `📝 *Pendaftaran Pelanggan Baru*\n\n${stepLabel(step)} ─ *Nama Lengkap*\n\nMasukkan nama lengkap pelanggan:`,
                { parse_mode: 'Markdown' }
            );
            break;

        case 'phone':
            await ctx.reply(
                `${stepLabel(step)} ─ *Nomor HP/WA*\n\nMasukkan nomor HP/WhatsApp pelanggan:\n_Contoh: 08123456789_`,
                { parse_mode: 'Markdown' }
            );
            break;

        case 'alamat':
            await ctx.reply(
                `${stepLabel(step)} ─ *Alamat*\n\nMasukkan alamat lengkap pelanggan:`,
                { parse_mode: 'Markdown' }
            );
            break;

        case 'paket': {
            const kb = await getPackageKeyboard();
            await ctx.reply(
                `${stepLabel(step)} ─ *Pilih Paket Internet*\n\nSilakan pilih paket:`,
                { parse_mode: 'Markdown', ...kb }
            );
            break;
        }

        case 'pppoe_user':
            await ctx.reply(
                `${stepLabel(step)} ─ *Username PPPoE*\n\nMasukkan username (huruf kecil, tanpa spasi):\n_Contoh: budi.santoso_`,
                { parse_mode: 'Markdown' }
            );
            break;

        case 'pppoe_pass':
            await ctx.reply(
                `${stepLabel(step)} ─ *Password PPPoE*\n\nMasukkan password (min. 6 karakter):`,
                { parse_mode: 'Markdown' }
            );
            break;

        case 'biaya_pasang':
            await ctx.reply(
                `${stepLabel(step)} ─ *Biaya Pemasangan*\n\nMasukkan biaya pemasangan (angka tanpa titik/koma):\n_Contoh: 350000_\n\nKetik *0* jika tidak ada biaya pemasangan.`,
                { parse_mode: 'Markdown' }
            );
            break;

        case 'teknisi': {
            const kb = await getTechnicianKeyboard();
            await ctx.reply(
                `${stepLabel(step)} ─ *Penugasan Teknisi*\n\nPilih teknisi yang memasang:`,
                { parse_mode: 'Markdown', ...kb }
            );
            break;
        }

        case 'fee_teknisi': {
            const biaya = session.data.biaya_pasang || 0;
            const suggestedFee = Math.round(biaya * 0.3);
            await ctx.reply(
                `${stepLabel(step)} ─ *Fee Teknisi*\n\nMasukkan besaran fee untuk teknisi *${session.data.teknisi_nama || '-'}*:\n\n` +
                `💡 Saran: Rp ${Number(suggestedFee).toLocaleString('id-ID')} (30% dari biaya pasang)\n\n` +
                `Ketik angka fee (contoh: \`100000\`), atau *0* jika tanpa fee:`,
                { parse_mode: 'Markdown' }
            );
            break;
        }

        case 'foto_ktp':
            await ctx.reply(
                `📷 ${stepLabel(step)} ─ *Foto KTP*\n\nKirimkan foto KTP pelanggan.\n\n_/skip untuk lewati_`,
                { parse_mode: 'Markdown' }
            );
            break;

        case 'foto_rumah':
            await ctx.reply(
                `📷 ${stepLabel(step)} ─ *Foto Rumah*\n\nKirimkan foto tampak depan rumah.\n\n_/skip untuk lewati_`,
                { parse_mode: 'Markdown' }
            );
            break;

        case 'foto_modem':
            await ctx.reply(
                `📷 ${stepLabel(step)} ─ *Foto Modem*\n\nKirimkan foto modem/ONU yang terpasang.\n\n_/skip untuk lewati_`,
                { parse_mode: 'Markdown' }
            );
            break;

        case 'foto_lokasi':
            await ctx.reply(
                `📷 ${stepLabel(step)} ─ *Lokasi*\n\nKirimkan:\n• 📍 *Share Location* (attachment → Location), atau\n• 📷 *Foto* lokasi pemasangan\n\n_/skip untuk lewati_`,
                { parse_mode: 'Markdown' }
            );
            break;

        case 'konfirmasi':
            await showConfirmation(ctx, session);
            break;
    }
}

// ─── Confirmation ───────────────────────────────────────────────────────────

async function showConfirmation(ctx, session) {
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
        `✅ *Konfirmasi Pendaftaran*\n\n` +
        `👤 Nama: *${d.nama}*\n` +
        `📞 HP/WA: *${d.phone}*\n` +
        `🏠 Alamat: *${d.alamat}*\n` +
        `📦 Paket: *${d.paket_nama}*\n` +
        `🌐 PPPoE: *${d.pppoe_user}* / *${d.pppoe_pass}*\n\n` +
        `${biayaLine}\n${techLine}\n\n` +
        `📷 Dokumentasi: ${photos}\n\n` +
        `Apakah data sudah benar?`;

    await ctx.reply(msg, {
        parse_mode: 'Markdown',
        ...Markup.inlineKeyboard([
            [
                Markup.button.callback('✅ Ya, Daftarkan!', 'reg_confirm'),
                Markup.button.callback('❌ Batal', 'reg_batal')
            ]
        ])
    });
}

// ─── Save Registration ───────────────────────────────────────────────────────

async function saveRegistration(ctx, session) {
    const d = session.data;

    try {
        await ctx.reply('⏳ Menyimpan data pelanggan...');

        // 1. Insert customer
        const username = `cust_${d.phone.slice(-4)}_${Date.now()}`;
        const joinDate = new Date().toISOString().replace('T', ' ').split('.')[0];

        const telegramAuth = require('./telegramAuth');
        const session = await telegramAuth.getSession(ctx.from.id);
        const registrantIsAdmin = telegramAuth.isAdmin(session);
        const initialStatus = registrantIsAdmin ? 'active' : 'pending';

        const customerId = await new Promise((resolve, reject) => {
            billingManager.db.run(
                `INSERT INTO customers (
                    username, name, phone, pppoe_username, address,
                    package_id, pppoe_profile, router_id, status, join_date, ktp_filename, registration_source
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                [username, d.nama, d.phone, d.pppoe_user, d.alamat,
                 d.paket_id, d.paket_profile || 'default', d.router_id || null, initialStatus, joinDate, d.foto_ktp_filename || null, 'telegram'],
                function (err) {
                    if (err) reject(err);
                    else resolve(this.lastID);
                }
            );
        });

        // 1.5. Admin Notification
        await adminNotificationService.addNotification(
            'registration',
            `Registrasi Telegram: ${d.nama}`,
            `Pelanggan baru ${d.nama} (${d.phone}) telah mendaftar melalui Telegram Bot.`,
            null
        );

        if (!registrantIsAdmin) {
            await ctx.reply(`✅ Data pelanggan berhasil diajukan (ID: ${customerId}).\n\nMenunggu persetujuan admin untuk aktivasi.`);
            
            // Notify Admins via Telegram
            const { getSetting } = require('./settingsManager');
            const adminChatId = getSetting('telegram_bot.backup_chat_id'); // Using backup_chat_id or we could iterate admins
            
            if (adminChatId) {
                const adminMsg = `🔔 *PERSETUJUAN PENDAFTARAN BARU*\n\n` +
                    `Teknisi telah mendaftarkan pelanggan baru:\n` +
                    `👤 Nama: *${d.nama}*\n` +
                    `📱 HP: *${d.phone}*\n` +
                    `📦 Paket: *${d.paket_nama}*\n` +
                    `🌐 PPPoE: *${d.pppoe_user}*`;
                
                await ctx.telegram.sendMessage(adminChatId, adminMsg, {
                    parse_mode: 'Markdown',
                    ...Markup.inlineKeyboard([
                        [
                            Markup.button.callback('✅ Setujui', `approve_cust_${customerId}`),
                            Markup.button.callback('❌ Tolak', `reject_cust_${customerId}`)
                        ]
                    ])
                });
            }
            
            return;
        }

        await ctx.reply(`✅ Data pelanggan tersimpan (ID: ${customerId})`);

        // 2. Create PPPoE user in MikroTik (Only for Admin registration)
        try {
            await ctx.reply('⏳ Membuat user PPPoE di MikroTik...');
            const { addPPPoEUser } = require('./mikrotik');
            await addPPPoEUser({
                username: d.pppoe_user,
                password: d.pppoe_pass,
                profile: d.paket_profile || 'default',
                comment: `${d.nama} | ${d.phone}`,
                router_id: d.router_id
            });
            await ctx.reply('✅ User PPPoE berhasil dibuat');
        } catch (mtErr) {
            logger.error('MikroTik PPPoE error:', mtErr);
            await ctx.reply(
                `⚠️ PPPoE gagal: ${mtErr.message}\nData pelanggan tetap tersimpan.\nBuat manual: /pppoe add ${d.pppoe_user} ${d.pppoe_pass} ${d.paket_profile || 'default'}`
            );
        }

        // 3. Auto-create installation invoice (if biaya_pasang > 0)
        let invoiceCreated = null;
        if (d.biaya_pasang > 0) {
            try {
                await ctx.reply('⏳ Membuat invoice biaya pemasangan...');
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

                await ctx.reply(
                    `✅ Invoice biaya pemasangan dibuat\n` +
                    `📋 No: \`${invNumber}\`\n` +
                    `💰 Rp ${Number(d.biaya_pasang).toLocaleString('id-ID')}`,
                    { parse_mode: 'Markdown' }
                );
            } catch (invErr) {
                logger.error('Invoice creation error:', invErr);
                await ctx.reply(`⚠️ Invoice gagal dibuat: ${invErr.message}`);
            }
        }

        // 4. Record technician fee & activity (if technician selected)
        if (d.teknisi_id && d.teknisi_id > 0 && d.biaya_pasang > 0) {
            const techFee = d.teknisi_fee || Math.round(d.biaya_pasang * 0.3); // default 30%
            const today = localDate(new Date());

            // Log technician activity
            billingManager.db.run(
                `INSERT INTO technician_activities (technician_id, activity_type, description, metadata, created_at)
                 VALUES (?, 'installation', ?, ?, datetime('now'))`,
                [
                    d.teknisi_id,
                    `Pemasangan pelanggan baru: ${d.nama} (${d.phone})`,
                    JSON.stringify({
                        customer_id: customerId,
                        invoice_number: invoiceCreated?.invoice_number,
                        biaya_pasang: d.biaya_pasang,
                        fee_teknisi: techFee,
                        paket: d.paket_nama
                    })
                ],
                (err) => { if (err) logger.error('Error logging tech activity:', err); }
            );

            if (techFee > 0) {
                // Record technician fee as expense
                billingManager.db.run(
                    `INSERT INTO expenses (description, amount, category, expense_date, notes, created_at, updated_at)
                     VALUES (?, ?, 'technician_fee', ?, ?, datetime('now'), datetime('now'))`,
                    [
                        `Fee pemasangan teknisi ${d.teknisi_nama} — ${d.nama} (${d.phone})`,
                        techFee,
                        today,
                        `Invoice: ${invoiceCreated?.invoice_number || '-'} | Biaya pasang: Rp ${Number(d.biaya_pasang).toLocaleString('id-ID')}`
                    ],
                    (err) => { if (err) logger.error('Error recording tech fee expense:', err); }
                );

                await ctx.reply(
                    `✅ Fee teknisi *${d.teknisi_nama}* dicatat\n💸 Rp ${Number(techFee).toLocaleString('id-ID')}`,
                    { parse_mode: 'Markdown' }
                );
            } else {
                await ctx.reply(`✅ Aktivitas teknisi *${d.teknisi_nama}* dicatat (tanpa fee)`, { parse_mode: 'Markdown' });
            }
        }

        // 5. Save photos to DB — per-customer named folder
        const safeName = d.nama.toLowerCase().replace(/[^a-z0-9]/g, '_').substring(0, 30);
        const customerUploadDir = path.join(UPLOAD_DIR, `${customerId}_${safeName}`);
        if (!fs.existsSync(customerUploadDir)) fs.mkdirSync(customerUploadDir, { recursive: true });

        const docTypes = { foto_ktp: 'ktp', foto_rumah: 'rumah', foto_modem: 'modem', foto_lokasi: 'lokasi' };
        for (const [key, docType] of Object.entries(docTypes)) {
            if (!d[key] || d[key].startsWith('geo:')) continue;
            let filePath = null;

            try {
                const fileInfo = await ctx.telegram.getFile(d[key]);
                const botToken = getSetting('telegram_bot.bot_token', '');
                const url = `https://api.telegram.org/file/bot${botToken}/${fileInfo.file_path}`;
                const ext = path.extname(fileInfo.file_path) || '.jpg';
                const fileName = `${docType}${ext}`;
                const localPath = path.join(customerUploadDir, fileName);

                const resp = await fetch(url);
                if (resp.ok) {
                    fs.writeFileSync(localPath, Buffer.from(await resp.arrayBuffer()));
                    filePath = `uploads/customer-docs/${customerId}_${safeName}/${fileName}`;

                    // Jika ini adalah KTP, copy juga ke folder uploads/ktp untuk kompatibilitas panel
                    if (docType === 'ktp') {
                        const ktpGlobalDir = path.join(__dirname, '../public/uploads/ktp');
                        if (!fs.existsSync(ktpGlobalDir)) fs.mkdirSync(ktpGlobalDir, { recursive: true });
                        if (d.foto_ktp_filename) {
                            fs.copyFileSync(localPath, path.join(ktpGlobalDir, d.foto_ktp_filename));
                        }
                    }
                }
            } catch (dlErr) {
                logger.warn(`Download failed (${docType}):`, dlErr.message);
            }

            billingManager.db.run(
                `INSERT INTO customer_docs (customer_id, doc_type, telegram_file_id, file_path) VALUES (?, ?, ?, ?)`,
                [customerId, docType, d[key], filePath],
                (err) => { if (err) logger.error('Error saving doc:', err); }
            );
        }

        // 6. Save location if shared
        if (d.lokasi_lat && d.lokasi_lon) {
            billingManager.db.run(
                `UPDATE customers SET latitude = ?, longitude = ? WHERE id = ?`,
                [d.lokasi_lat, d.lokasi_lon, customerId]
            );
        }

        // 7. Create installation job record
        billingManager.db.run(
            `INSERT INTO installation_jobs (
                job_number, customer_name, customer_phone, customer_address,
                package_id, installation_date, assigned_technician_id,
                status, notes, created_at, updated_at
             ) VALUES (?, ?, ?, ?, ?, date('now', '+7 hours'), ?, 'completed', ?, datetime('now'), datetime('now'))`,
            [
                `JOB-${customerId}-${Date.now()}`,
                d.nama, d.phone, d.alamat,
                d.paket_id,
                d.teknisi_id || null,
                `Terdaftar via Telegram Bot | PPPoE: ${d.pppoe_user}`
            ],
            (err) => { if (err) logger.error('Error creating install job:', err); }
        );

        // Done! — notify admin via Telegram
        await ctx.reply(
            `🎉 *Pendaftaran Berhasil!*\n\n` +
            `👤 *${d.nama}* sudah terdaftar\n` +
            `🆔 ID: \`${customerId}\`\n` +
            `🌐 PPPoE: \`${d.pppoe_user}\`\n` +
            `📦 Paket: ${d.paket_nama}\n` +
            (d.biaya_pasang > 0 ? `💰 Biaya Pasang: Rp ${Number(d.biaya_pasang).toLocaleString('id-ID')} (invoice dibuat)\n` : '') +
            (d.teknisi_nama ? `🔧 Teknisi: ${d.teknisi_nama}\n` : '') +
            `📁 Foto: folder \`${customerId}_${safeName}\`\n\n` +
            `Pelanggan sudah bisa menggunakan layanan.`,
            { parse_mode: 'Markdown' }
        );

        // Send WhatsApp welcome notification to customer
        try {
            const sendMessage = require('./sendMessage');
            const companyName = getSetting('company_name', 'MEDIATECH DIGITAL');
            const waMsg =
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

            const waSent = await sendMessage.sendMessage(d.phone, waMsg);
            if (waSent) {
                await ctx.reply(`📱 Notifikasi WhatsApp terkirim ke ${d.phone}`);
            } else {
                await ctx.reply(`⚠️ WhatsApp tidak terkirim (WA mungkin belum terhubung). Data pelanggan tetap tersimpan.`);
            }
        } catch (waErr) {
            logger.warn('WA notification failed:', waErr.message);
            await ctx.reply(`⚠️ WhatsApp tidak terkirim: ${waErr.message}`);
        }

        return customerId;
    } catch (err) {
        logger.error('Registration save error:', err);
        throw err;
    }
}

// ─── Text Input Handler ──────────────────────────────────────────────────────

async function handleTextInput(ctx) {
    const userId = ctx.from.id;
    const session = getSession(userId);
    if (!session) return false;

    const text = ctx.message.text;
    const step = STEPS[session.step];

    // Skip on photo steps
    if (text === '/skip' && (step.startsWith('foto_') || step === 'biaya_pasang')) {
        if (step === 'biaya_pasang') {
            session.data.biaya_pasang = 0;
        } else {
            session.data[step] = null;
        }
        session.step++;
        await promptNextStep(ctx, session);
        return true;
    }

    // Intercept commands inside wizard
    if (text.startsWith('/') && text !== '/skip') {
        await ctx.reply('⚠️ Anda sedang dalam proses pendaftaran.\n\nKetik /batalkan untuk membatalkan.');
        return true;
    }

    switch (step) {
        case 'nama':
            if (text.length < 3) { await ctx.reply('❌ Nama terlalu pendek:'); return true; }
            session.data.nama = text;
            session.step++;
            await promptNextStep(ctx, session);
            break;

        case 'phone': {
            const cleaned = text.replace(/\D/g, '');
            if (cleaned.length < 10 || cleaned.length > 15) {
                await ctx.reply('❌ Nomor HP tidak valid (10-15 digit):'); return true;
            }
            const existing = await billingManager.getCustomerByPhone(cleaned);
            if (existing) {
                await ctx.reply(`❌ Nomor *${cleaned}* sudah terdaftar. Gunakan nomor lain:`, { parse_mode: 'Markdown' });
                return true;
            }
            session.data.phone = cleaned;
            session.step++;
            await promptNextStep(ctx, session);
            break;
        }

        case 'alamat':
            if (text.length < 5) { await ctx.reply('❌ Alamat terlalu pendek:'); return true; }
            session.data.alamat = text;
            session.step++;
            await promptNextStep(ctx, session);
            break;

        case 'pppoe_user': {
            const clean = text.toLowerCase().replace(/[^a-z0-9._-]/g, '');
            if (clean.length < 3) {
                await ctx.reply('❌ Username PPPoE tidak valid (min. 3 karakter):'); return true;
            }
            session.data.pppoe_user = clean;
            session.step++;
            await promptNextStep(ctx, session);
            break;
        }

        case 'pppoe_pass':
            if (text.length < 6) { await ctx.reply('❌ Password min. 6 karakter:'); return true; }
            session.data.pppoe_pass = text;
            session.step++;
            await promptNextStep(ctx, session);
            break;

        case 'biaya_pasang': {
            const amount = parseInt(text.replace(/\D/g, ''));
            if (isNaN(amount) || amount < 0) {
                await ctx.reply('❌ Masukkan angka biaya pemasangan (0 jika gratis):'); return true;
            }
            session.data.biaya_pasang = amount;
            session.step++;
            await promptNextStep(ctx, session);
            break;
        }

        case 'fee_teknisi': {
            const fee = parseInt(text.replace(/\D/g, ''));
            if (isNaN(fee) || fee < 0) {
                await ctx.reply('❌ Masukkan angka fee teknisi (0 jika tanpa fee):'); return true;
            }
            session.data.fee_teknisi = fee;
            session.step++;
            await promptNextStep(ctx, session);
            break;
        }

        default:
            if (step.startsWith('foto_')) {
                await ctx.reply('📷 Silakan kirim foto, atau /skip untuk lewati:');
            }
    }
    return true;
}

// ─── Photo Handler ───────────────────────────────────────────────────────────

async function handlePhotoInput(ctx) {
    const userId = ctx.from.id;
    const session = getSession(userId);
    if (!session) return false;

    const step = STEPS[session.step];
    if (!step.startsWith('foto_')) return false;

    const photos = ctx.message.photo;
    session.data[step] = photos[photos.length - 1].file_id;

    if (step === 'foto_ktp') {
        const sessId = userId;
        session.data.foto_ktp_filename = `ktp_tg_${sessId}_${Date.now()}.jpg`;
    }

    session.step++;
    await ctx.reply('✅ Foto diterima!');
    await promptNextStep(ctx, session);
    return true;
}

// ─── Location Handler ─────────────────────────────────────────────────────────

async function handleLocationInput(ctx) {
    const userId = ctx.from.id;
    const session = getSession(userId);
    if (!session) return false;

    const step = STEPS[session.step];
    if (step !== 'foto_lokasi') return false;

    const { latitude, longitude } = ctx.message.location;
    session.data.foto_lokasi = `geo:${latitude},${longitude}`;
    session.data.lokasi_lat = latitude;
    session.data.lokasi_lon = longitude;
    session.step++;

    await ctx.reply(`✅ Lokasi diterima!\n📍 ${latitude}, ${longitude}`);
    await promptNextStep(ctx, session);
    return true;
}

// ─── Callback Handler ─────────────────────────────────────────────────────────

async function handleCallback(ctx, data) {
    const userId = ctx.from.id;
    const session = getSession(userId);

    if (data === 'reg_batal') {
        cancelSession(userId);
        await ctx.editMessageText('❌ Pendaftaran dibatalkan.');
        return true;
    }

    if (data === 'reg_confirm') {
        if (!session) return true;
        await ctx.editMessageText('⏳ Memproses pendaftaran...');
        try {
            await saveRegistration(ctx, session);
        } catch (err) {
            await ctx.reply('❌ Gagal menyimpan: ' + err.message);
        } finally {
            cancelSession(userId);
        }
        return true;
    }

    if (data.startsWith('reg_paket_')) {
        if (!session) return true;
        const paketId = parseInt(data.replace('reg_paket_', ''));
        const packages = await billingManager.getAllPackages();
        const pkg = packages.find(p => p.id === paketId);
        if (!pkg) { await ctx.answerCbQuery('❌ Paket tidak ditemukan'); return true; }

        session.data.paket_id = pkg.id;
        session.data.paket_nama = pkg.name;
        session.data.paket_profile = pkg.pppoe_profile || 'default';
        session.data.router_id = pkg.router_id; // Capture router_id
        session.step++;

        await ctx.editMessageText(`✅ Paket dipilih: *${pkg.name}*`, { parse_mode: 'Markdown' });
        await promptNextStep(ctx, session);
        return true;
    }

    if (data.startsWith('reg_teknisi_')) {
        if (!session) return true;
        const techId = parseInt(data.replace('reg_teknisi_', ''));

        if (techId === 0) {
            // No technician — skip fee step too
            session.data.teknisi_id = null;
            session.data.teknisi_nama = null;
            session.data.fee_teknisi = 0;
            // advance past teknisi AND fee_teknisi
            session.step += 2;
            await ctx.editMessageText('⏭️ Tidak ada teknisi yang dipilih.');
            await promptNextStep(ctx, session);
            return true;
        }

        // Get technician info
        const tech = await new Promise((resolve) => {
            billingManager.db.get(
                `SELECT id, name, phone FROM technicians WHERE id = ?`,
                [techId],
                (_, row) => resolve(row)
            );
        });

        if (!tech) { await ctx.answerCbQuery('❌ Teknisi tidak ditemukan'); return true; }

        session.data.teknisi_id = tech.id;
        session.data.teknisi_nama = tech.name;
        session.data.fee_teknisi = 0; // will be filled in next step
        session.step++;

        await ctx.editMessageText(
            `✅ Teknisi dipilih: *${tech.name}*\nBerikutnya masukkan besaran fee teknisi.`,
            { parse_mode: 'Markdown' }
        );
        await promptNextStep(ctx, session);
        return true;
    }

    return false;
}

module.exports = {
    isInWizard,
    startSession,
    cancelSession,
    promptNextStep,
    handleTextInput,
    handlePhotoInput,
    handleLocationInput,
    handleCallback,
    getSession
};
