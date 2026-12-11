/**
 * Telegram Bot Command Handlers
 * Handles all bot commands and user interactions
 */

const { localDate } = require('../utils/billingPeriod');
const { Markup } = require('telegraf');
const modem = require('../services/modem');
const telegramAuth = require('./telegramAuth');
const mikrotikManager = require('./mikrotik');
const billingManager = require('./billing');
const { getSetting } = require('./settingsManager');
const telegramRegistration = require('./telegramRegistration');
const telegramManualInvoice = require('./telegramManualInvoice');
const financeService = require('../services/financeService');
const pdfReportService = require('../services/pdfReportService');
const auditService = require('../services/auditService');
const path = require('path');
const fs = require('fs');

// Customer OTP cache (in production, use Redis or database with expiry)
const customerOtpCache = {};

class TelegramCommands {
    constructor(bot) {
        this.bot = bot;
        this.setupCommands();
    }

    /**
     * Setup all command handlers
     */
    setupCommands() {
        // Authentication commands
        this.bot.command('start', this.handleHelp.bind(this));
        this.bot.command('help', this.handleHelp.bind(this));
        this.bot.command('login', this.handleLogin.bind(this));
        this.bot.command('logout', this.handleLogout.bind(this));
        this.bot.command('whoami', this.handleWhoami.bind(this));

        // Dashboard commands
        this.bot.command('dashboard', this.handleDashboard.bind(this));
        this.bot.command('stats', this.handleStats.bind(this));

        // Customer commands
        this.bot.command('pelanggan', this.handlePelanggan.bind(this));

        // Invoice commands
        this.bot.command('invoice', this.handleInvoice.bind(this));
        this.bot.command('bayar', this.handleBayar.bind(this));
        this.bot.command('billing', this.handleBilling.bind(this));

        // MikroTik PPPoE commands
        this.bot.command('pppoe', this.handlePPPoE.bind(this));

        // MikroTik Hotspot commands
        this.bot.command('hotspot', this.handleHotspot.bind(this));
        this.bot.command('voucher', this.handleVoucher.bind(this));

        // MikroTik system commands
        this.bot.command('mikrotik', this.handleMikrotik.bind(this));

        this.bot.command('wifi', this.handleWifi.bind(this));
        // this.bot.command('rebootONU', this.handleOnuRestart.bind(this));

        // MikroTik management commands
        // this.bot.command('firewall', this.handleFirewall.bind(this));
        // this.bot.command('queue', this.handleQueue.bind(this));
        // this.bot.command('ip', this.handleIP.bind(this));

        // ACS ONU commands
        // this.bot.command('onu', this.handleONU.bind(this));

        // Customer commands
        // this.bot.command('loginpelanggan', this.handleCustomerLogin.bind(this));
        // this.bot.command('verifyotp', this.handleCustomerVerifyOTP.bind(this));

        // Admin Customer Registration Wizard
        this.bot.command('daftar', this.handleDaftar.bind(this));
        this.bot.command('batalkan', this.handleBatalkan.bind(this));
        this.bot.command('skip', this.handleSkipPhoto.bind(this));

        // Finance & Invoice commands
        // this.bot.command('kredit', this.handleKredit.bind(this));
        // this.bot.command('laporanhariini', this.handleLaporanHariIni.bind(this));
        // this.bot.command('cetaklaporan', this.handleCetakLaporan.bind(this));
        this.bot.command('buat_invoice', this.handleBuatInvoice.bind(this));

        // Handle Callback Queries (Buttons)
        this.bot.on('callback_query', this.handleCallbackQuery.bind(this));

        // Handle text messages — delegate to registration wizard if active
        this.bot.on('text', async (ctx, next) => {
            // Check manual invoice wizard first
            const invoiceHandled = await telegramManualInvoice.handleTextInput(ctx);
            if (invoiceHandled) return;

            const handled = await telegramRegistration.handleTextInput(ctx);
            
            if (!handled && ctx.message && ctx.message.text) {
                const session = await telegramAuth.getSession(ctx.from.id);
                if (!session) {
                    await ctx.reply('❌ Anda belum login. Silakan gunakan perintah:\n`/login <username> <password>`\natau ketik /help untuk memunculkan daftar perintah.', { parse_mode: 'Markdown' });
                } else if (ctx.message.text.startsWith('/')) {
                    await ctx.reply('❌ Perintah tidak dikenal. Ketik /help untuk melihat daftar perintah.');
                }
            }
        });

        // Handle photo messages — for registration wizard doc upload
        this.bot.on('photo', async (ctx) => {
            await telegramRegistration.handlePhotoInput(ctx);
        });

        // Handle location messages — for registration wizard
        this.bot.on('location', async (ctx) => {
            await telegramRegistration.handleLocationInput(ctx);
        });
    }

    /**
     * Check authentication middleware
     */
    async checkAuth(ctx) {
        const session = await telegramAuth.getSession(ctx.from.id);
        if (!session) {
            await ctx.reply('❌ Anda belum login. Gunakan /login <username> <password>');
            return null;
        }
        return session;
    }

    /**
     * Handle /login command
     */
    async handleLogin(ctx) {
        const args = ctx.message.text.split(' ').slice(1);

        if (args.length < 2) {
            await ctx.reply('❌ Format: /login <username> <password>\n\nContoh:\n/login admin admin\n/login 081234567890 081234567890');
            return;
        }

        const [username, password] = args;

        try {
            // Authenticate user
            const user = await telegramAuth.authenticate(username, password);

            // Create session
            await telegramAuth.createSession(ctx.from.id, user);

            auditService.logActivity({
                actorType: 'human',
                actorRole: 'Telegram',
                actorId: String(ctx.from.id),
                actorName: `${user.username} (${user.role})`,
                action: 'LOGIN_SUCCESS',
                module: 'AUTH',
                resourceType: 'TELEGRAM_SESSION',
                resourceId: String(ctx.from.id),
                description: `Telegram Bot login berhasil untuk user ${user.username} (role: ${user.role})`,
                metadata: { telegramUsername: ctx.from.username || null, underlyingRole: user.role }
            }).catch(() => {});

            const roleEmoji = user.role === 'admin' ? '👑' : user.role === 'technician' ? '🔧' : '👤';

            await ctx.reply(
                `✅ Login berhasil!\n\n` +
                `${roleEmoji} Nama: ${user.name}\n` +
                `📋 Role: ${user.role}\n` +
                `⏰ Session: 24 jam\n\n` +
                `Ketik /help untuk melihat perintah yang tersedia.`
            );
        } catch (error) {
            console.error('Login error:', error);
            auditService.logSecurityIncident({
                eventType: 'LOGIN_FAILED',
                severity: 'WARNING',
                riskScore: 45,
                actorType: 'human',
                actorRole: 'Telegram',
                actorId: String(ctx.from.id),
                actorName: username || String(ctx.from.id),
                module: 'AUTH',
                targetResource: `telegram:${username}`,
                description: `Telegram Bot login gagal untuk username ${username}`,
                status: 'FAILED'
            }).catch(() => {});
            await ctx.reply('❌ Login gagal! Username atau password salah.');
        }
    }

    /**
     * Handle /logout command
     */
    async handleLogout(ctx) {
        try {
            const existingSession = await telegramAuth.getSession(ctx.from.id).catch(() => null);
            const deleted = await telegramAuth.deleteSession(ctx.from.id);
            if (deleted) {
                auditService.logActivity({
                    actorType: 'human',
                    actorRole: 'Telegram',
                    actorId: String(ctx.from.id),
                    actorName: existingSession?.username || ctx.from?.username || String(ctx.from.id),
                    action: 'LOGOUT',
                    module: 'AUTH',
                    resourceType: 'TELEGRAM_SESSION',
                    resourceId: String(ctx.from.id),
                    description: `Telegram Bot logout berhasil`
                }).catch(() => {});
                await ctx.reply('✅ Logout berhasil! Session telah dihapus.');
            } else {
                await ctx.reply('ℹ️ Anda belum login.');
            }
        } catch (error) {
            console.error('Logout error:', error);
            await ctx.reply('❌ Terjadi kesalahan saat logout.');
        }
    }

    /**
     * Handle /whoami command
     */
    async handleWhoami(ctx) {
        const session = await telegramAuth.getSession(ctx.from.id);

        if (!session) {
            await ctx.reply('❌ Anda belum login. Gunakan /login <username> <password>');
            return;
        }

        const expiresAt = new Date(session.expires_at);
        const now = new Date();
        const hoursLeft = Math.round((expiresAt - now) / (1000 * 60 * 60));

        const roleEmoji = session.role === 'admin' ? '👑' : session.role === 'technician' ? '🔧' : '👤';

        await ctx.reply(
            `${roleEmoji} *Session Info*\n\n` +
            `👤 Username: ${session.username}\n` +
            `📋 Role: ${session.role}\n` +
            `🕐 Login: ${new Date(session.login_time).toLocaleString('id-ID')}\n` +
            `⏰ Expires: ${hoursLeft} jam lagi\n` +
            `📱 Telegram ID: ${session.telegram_user_id}`,
            { parse_mode: 'Markdown' }
        );
    }

    /**
     * Handle /help and /start commands
     */
    async handleHelp(ctx) {
        const session = await telegramAuth.getSession(ctx.from.id);
        
        let message = `🤖 *Bot MEDIATECH DIGITAL*\n\n`;
        
        if (!session) {
            message += `Anda saat ini *BELUM LOGIN*.\n\n`;
            message += `Gunakan perintah ini untuk masuk:\n`;
            message += `\`/login <username> <password>\`\n\n`;
            message += `Contoh:\n\`/login admin rahasia\``;
            return await ctx.reply(message, { parse_mode: 'Markdown' });
        }

        const roleEmoji = session.role === 'admin' ? '👑' : session.role === 'technician' ? '🔧' : '👤';
        
        message += `${roleEmoji} Login sebagai: *${session.name}* (${session.role})\n\n`;
        message += `Daftar perintah:\n\n`;
        message += `👤 *Customer & Registrasi*\n`;
        message += `• /pelanggan - Data Pelanggan\n`;
        message += `• /daftar - Input Registrasi Baru\n`;
        message += `• /batalkan - Batalkan Input Data\n\n`;
        
        message += `🧾 *Data Billing*\n`;
        message += `• /dashboard - Ringkasan Dashboard\n`;
        message += `• /stats - Statistik Billing\n`;
        message += `• /buat\\_invoice - Buat Invoice Manual\n`;
        message += `• /invoice - Lihat & Bayar Tagihan\n`;
        message += `• /bayar - Konfirmasi Pembayaran\n`;
        message += `• /billing - Laporan Bulanan\n\n`;

        message += `🌐 *Router & Layanan*\n`;
        message += `• /mikrotik - Status Router MikroTik\n`;
        message += `• /hotspot - Manajemen Hotspot\n`;
        message += `• /voucher - Generator Voucher\n`;
        message += `• /pppoe - Daftar User PPPoE\n\n`;

        message += `🔒 *Sesi*\n`;
        message += `• /whoami - Status Login Anda\n`;
        message += `• /logout - Keluar\n`;

        await ctx.reply(message, { parse_mode: 'Markdown' });
    }

    /**
     * Handle /dashboard command
     */
    async handleDashboard(ctx) {
        const session = await this.checkAuth(ctx);
        if (!session) return;

        try {
            await ctx.reply('⏳ Memuat dashboard...');

            // Get statistics
            const customers = await billingManager.getAllCustomers();
            const activeCustomers = customers.filter(c => c.status === 'active');
            const suspendedCustomers = customers.filter(c => c.status === 'suspended');

            const allInvoices = await billingManager.getAllInvoices();
            const unpaidInvoices = allInvoices.filter(i => i.status === 'unpaid');
            const totalUnpaid = unpaidInvoices.reduce((sum, inv) => sum + (inv.amount || 0), 0);

            const message = `
📊 *Dashboard MEDIATECH DIGITAL*

👥 *Pelanggan:*
• Total: ${customers.length}
• Aktif: ${activeCustomers.length}
• Suspend: ${suspendedCustomers.length}

🧾 *Invoice:*
• Belum Bayar: ${unpaidInvoices.length}
• Total Tagihan: Rp ${totalUnpaid.toLocaleString('id-ID')}

⏰ Update: ${new Date().toLocaleString('id-ID')}
            `;

            await ctx.replyWithMarkdown(message);
        } catch (error) {
            console.error('Dashboard error:', error);
            await ctx.reply('❌ Gagal memuat dashboard: ' + error.message);
        }
    }

    /**
     * Handle /stats command
     */
    async handleStats(ctx) {
        const session = await this.checkAuth(ctx);
        if (!session) return;

        try {
            await ctx.reply('⏳ Memuat statistik...');

            const customers = await billingManager.getAllCustomers();
            const packages = await billingManager.getAllPackages();
            const invoices = await billingManager.getAllInvoices();
            const payments = await billingManager.getAllPayments();

            const paidInvoices = invoices.filter(i => i.status === 'paid');
            const totalRevenue = paidInvoices.reduce((sum, inv) => sum + (inv.amount || 0), 0);
            const totalPayments = payments.reduce((sum, p) => sum + (p.amount || 0), 0);

            const message = `
📈 *Statistik Sistem*

📦 *Paket:* ${packages.length}
👥 *Pelanggan:* ${customers.length}
🧾 *Invoice:* ${invoices.length}
💰 *Pembayaran:* ${payments.length}

💵 *Revenue:*
• Total: Rp ${totalRevenue.toLocaleString('id-ID')}
• Dari Payments: Rp ${totalPayments.toLocaleString('id-ID')}

⏰ Update: ${new Date().toLocaleString('id-ID')}
            `;

            await ctx.replyWithMarkdown(message);
        } catch (error) {
            console.error('Stats error:', error);
            await ctx.reply('❌ Gagal memuat statistik: ' + error.message);
        }
    }

    /**
     * Handle /pelanggan command
     */
    async handlePelanggan(ctx) {
        const session = await this.checkAuth(ctx);
        if (!session) return;

        const args = ctx.message.text.split(' ').slice(1);

        if (args.length === 0) {
            await ctx.reply(
                '📋 *Perintah Pelanggan:*\n\n' +
                '• `/pelanggan list` - List semua pelanggan\n' +
                '• `/pelanggan cek <phone>` - Cek status\n' +
                '• `/pelanggan suspend <phone>` - Suspend\n' +
                '• `/pelanggan restore <phone>` - Restore',
                { parse_mode: 'Markdown' }
            );
            return;
        }

        const subCommand = args[0];

        try {
            switch (subCommand) {
                case 'list':
                    await this.handlePelangganList(ctx);
                    break;
                case 'cek':
                    if (args.length < 2) {
                        await ctx.reply('❌ Format: /pelanggan cek <phone>');
                        return;
                    }
                    await this.handlePelangganCek(ctx, args[1]);
                    break;
                case 'suspend':
                    if (args.length < 2) {
                        await ctx.reply('❌ Format: /pelanggan suspend <phone>');
                        return;
                    }
                    await this.handlePelangganSuspend(ctx, args[1], session);
                    break;
                case 'restore':
                    if (args.length < 2) {
                        await ctx.reply('❌ Format: /pelanggan restore <phone>');
                        return;
                    }
                    await this.handlePelangganRestore(ctx, args[1], session);
                    break;
                default:
                    await ctx.reply('❌ Sub-command tidak dikenal. Gunakan: list, cek, suspend, restore');
            }
        } catch (error) {
            console.error('Pelanggan command error:', error);
            await ctx.reply('❌ Terjadi kesalahan: ' + error.message);
        }
    }

    /**
     * Handle pelanggan list
     */
    async handlePelangganList(ctx) {
        await ctx.reply('⏳ Memuat daftar pelanggan...');

        const customers = await billingManager.getAllCustomers();

        if (customers.length === 0) {
            await ctx.reply('ℹ️ Belum ada pelanggan.');
            return;
        }

        // Limit to first 20 customers
        const displayCustomers = customers.slice(0, 20);

        let message = `👥 *Daftar Pelanggan* (${customers.length} total)\n\n`;

        displayCustomers.forEach((customer, index) => {
            const statusEmoji = customer.status === 'active' ? '✅' : '⏸️';
            message += `${index + 1}. ${statusEmoji} ${customer.name}\n`;
            message += `   📞 ${customer.phone || 'N/A'}\n`;
            message += `   👤 ${customer.username || 'N/A'}\n\n`;
        });

        if (customers.length > 20) {
            message += `\n_Menampilkan 20 dari ${customers.length} pelanggan_`;
        }

        await ctx.replyWithMarkdown(message);
    }

    /**
     * Handle pelanggan cek
     */
    async handlePelangganCek(ctx, phone) {
        await ctx.reply('⏳ Mencari pelanggan...');

        const customer = await billingManager.getCustomerByPhone(phone);

        if (!customer) {
            await ctx.reply(`❌ Pelanggan dengan nomor ${phone} tidak ditemukan.`);
            return;
        }

        await this.handleShowDetailedCustomerInfo(ctx, customer);
    }

    /**
     * Handle pelanggan suspend
     */
    async handlePelangganSuspend(ctx, phone, session) {
        if (!telegramAuth.hasPermission(session, ['admin', 'technician'])) {
            await ctx.reply('❌ Anda tidak memiliki akses untuk suspend pelanggan.');
            return;
        }

        await ctx.reply('⏳ Melakukan suspend...');

        const customer = await billingManager.getCustomerByPhone(phone);

        if (!customer) {
            await ctx.reply(`❌ Pelanggan dengan nomor ${phone} tidak ditemukan.`);
            return;
        }

        // Suspend customer
        const serviceSuspension = require('./serviceSuspension');
        await serviceSuspension.suspendCustomer(customer.id, 'Suspended via Telegram Bot');

        await ctx.reply(`✅ Pelanggan ${customer.name} berhasil di-suspend.`);
    }

    /**
     * Handle pelanggan restore
     */
    async handlePelangganRestore(ctx, phone, session) {
        if (!telegramAuth.hasPermission(session, ['admin', 'technician'])) {
            await ctx.reply('❌ Anda tidak memiliki akses untuk restore pelanggan.');
            return;
        }

        await ctx.reply('⏳ Melakukan restore...');

        const customer = await billingManager.getCustomerByPhone(phone);

        if (!customer) {
            await ctx.reply(`❌ Pelanggan dengan nomor ${phone} tidak ditemukan.`);
            return;
        }

        // Restore customer
        const serviceSuspension = require('./serviceSuspension');
        await serviceSuspension.restoreCustomer(customer.id);

        await ctx.reply(`✅ Pelanggan ${customer.name} berhasil di-restore.`);
    }

    /**
     * Handle /invoice command
     */
    async handleInvoice(ctx) {
        const session = await this.checkAuth(ctx);
        if (!session) return;

        const args = ctx.message.text.split(' ').slice(1);

        if (args.length === 0) {
            await ctx.reply(
                '🧾 *Perintah Invoice:*\n\n' +
                '• `/invoice unpaid` - List invoice belum bayar\n' +
                '• `/invoice paid <phone>` - List invoice sudah bayar\n' +
                '• `/invoice overdue` - List invoice overdue\n' +
                '• `/invoice cek <phone>` - Cek invoice pelanggan\n' +
                '• `/invoice detail <invoice_id>` - Detail invoice\n' +
                '• `/invoice create <phone> <amount> <notes>` - Buat invoice manual',
                { parse_mode: 'Markdown' }
            );
            return;
        }

        const subCommand = args[0];

        try {
            switch (subCommand) {
                case 'unpaid':
                    await this.handleInvoiceUnpaid(ctx);
                    break;
                case 'paid':
                    if (args.length < 2) {
                        await ctx.reply('❌ Format: /invoice paid <phone>');
                        return;
                    }
                    await this.handleInvoicePaid(ctx, args[1]);
                    break;
                case 'overdue':
                    await this.handleInvoiceOverdue(ctx);
                    break;
                case 'cek':
                    if (args.length < 2) {
                        await ctx.reply('❌ Format: /invoice cek <phone>');
                        return;
                    }
                    await this.handleInvoiceCek(ctx, args[1]);
                    break;
                case 'detail':
                    if (args.length < 2) {
                        await ctx.reply('❌ Format: /invoice detail <invoice_id>');
                        return;
                    }
                    await this.handleInvoiceDetail(ctx, args[1]);
                    break;
                case 'create':
                    if (args.length < 3) {
                        await ctx.reply('❌ Format: /invoice create <phone> <amount> <notes>');
                        return;
                    }
                    const notes = args.slice(3).join(' ') || 'Manual invoice';
                    await this.handleInvoiceCreate(ctx, args[1], args[2], notes);
                    break;
                default:
                    await ctx.reply('❌ Sub-command tidak dikenal. Gunakan: unpaid, paid, overdue, cek, detail, create');
            }
        } catch (error) {
            console.error('Invoice command error:', error);
            await ctx.reply('❌ Terjadi kesalahan: ' + error.message);
        }
    }

    /**
     * Handle /bayar command
     */
    async handleBayar(ctx) {
        const session = await this.checkAuth(ctx);
        if (!session) return;

        const args = ctx.message.text.split(' ').slice(1);
        if (args.length === 0) {
            return await ctx.reply('❌ Format: `/bayar <ID_INVOICE>`\n\nContoh: `/bayar 123`\n\nAnda dapat menemukan ID invoice di daftar `/invoice unpaid`', { parse_mode: 'Markdown' });
        }

        const invoiceId = args[0];
        await this.handleProcessPayment(ctx, invoiceId);
    }

    /**
     * Internal helper to process a payment and notify
     */
    async handleProcessPayment(ctx, invoiceId) {
        try {
            await ctx.reply(`⏳ Memproses pembayaran tunai untuk Invoice #${invoiceId}...`);

            // Get invoice details first
            const invoice = await billingManager.getInvoiceById(invoiceId);
            if (!invoice) {
                return await ctx.reply(`❌ Invoice #${invoiceId} tidak ditemukan.`);
            }

            if (invoice.status === 'paid') {
                return await ctx.reply(`✅ Invoice #${invoiceId} sudah dalam status LUNAS.`);
            }

            // Process payment
            const result = await billingManager.processManualPayment(
                invoiceId,
                invoice.amount,
                'cash',
                `TELE-${Date.now()}`,
                `Dibayar tunai via Telegram oleh ${ctx.from.username || ctx.from.id}`
            );

            let successMsg = `✅ *Pembayaran Berhasil Dicatat!*\n\n`;
            successMsg += `📄 Invoice: #${invoiceId}\n`;
            successMsg += `💰 Jumlah: Rp ${parseFloat(invoice.amount).toLocaleString('id-ID')}\n`;
            successMsg += `👤 Pelanggan: ${invoice.customer_name || 'N/A'}\n`;

            if (result.restored) {
                successMsg += `\n🚀 *Layanan internet pelanggan telah otomatis diaktifkan kembali!*`;
            }

            await ctx.reply(successMsg, { parse_mode: 'Markdown' });

        } catch (error) {
            console.error('Payment processing error:', error);
            await ctx.reply(`❌ Gagal memproses pembayaran: ${error.message}`);
        }
    }

    /**
     * Handle Invoice Menu
     */
    async handleInvoiceMenu(ctx) {
        const keyboard = Markup.inlineKeyboard([
            [
                Markup.button.callback('🧾 List Belum Bayar', 'invoice_unpaid')
            ],
            [
                Markup.button.callback('🔍 Cari Tagihan/Pelanggan', 'invoice_search_info')
            ],
            [
                Markup.button.callback('🔙 Kembali ke Menu Utama', 'main_menu')
            ]
        ]);

        const text = '🧾 *Manajemen Tagihan & Pembayaran*\n\nSilakan pilih tindakan:';

        if (ctx.callbackQuery) {
            await ctx.editMessageText(text, { parse_mode: 'Markdown', ...keyboard });
        } else {
            await ctx.reply(text, { parse_mode: 'Markdown', ...keyboard });
        }
    }

    /**
     * Handle /cari command
     */
    async handleCari(ctx) {
        const session = await this.checkAuth(ctx);
        if (!session) return;

        const args = ctx.message.text.split(' ').slice(1);
        if (args.length === 0) {
            return await ctx.reply('❌ Format: `/cari <nama atau no hp>`\n\nContoh: `/cari budi`', { parse_mode: 'Markdown' });
        }

        const searchTerm = args.join(' ');
        await ctx.reply(`🔍 Mencari pelanggan: *${searchTerm}*...`, { parse_mode: 'Markdown' });

        try {
            const customers = await billingManager.searchCustomers(searchTerm);

            if (!customers || customers.length === 0) {
                return await ctx.reply(`❌ Tidak ditemukan pelanggan dengan nama/HP: *${searchTerm}*`, { parse_mode: 'Markdown' });
            }

            // Show found customers
            for (const customer of customers) {
                await this.handleShowDetailedCustomerInfo(ctx, customer);
            }

        } catch (error) {
            console.error('Search error:', error);
            await ctx.reply(`❌ Terjadi kesalahan saat mencari: ${error.message}`);
        }
    }

    /**
     * Helper to show combined technical + billing info for a customer
     */
    async handleShowDetailedCustomerInfo(ctx, customer) {
        const statusEmoji = customer.status === 'active' ? '✅' : '⏸️';

        let message = `${statusEmoji} *PROFIL PELANGGAN*\n`;
        message += `━━━━━━━━━━━━━━━━━━━━\n`;
        message += `👤 *Nama:* ${customer.name}\n`;
        message += `📞 *HP:* ${customer.phone}\n`;
        message += `🆔 *User:* ${customer.username || '-'}\n`;
        message += `📍 *Alamat:* ${customer.address || '-'}\n`;
        message += `📊 *Status:* ${customer.status.toUpperCase()}\n`;

        // Try to fetch technical info from ACS
        let techMsg = `\n⚙️ *DATA TEKNIS (ONU)*\n`;
        try {
            let acsDevice = null;

            // Try searching by PPPoE or Phone
            if (customer.username) {
                acsDevice = await modem.findDeviceByPPPoE(customer.username).catch(() => null);
            }
            if (!acsDevice && customer.phone) {
                acsDevice = await modem.findDeviceByPhoneNumber(customer.phone).catch(() => null);
            }

            if (acsDevice) {
                const techSummary = await modem.getTechnicalSummary(acsDevice._id);
                if (techSummary) {
                    techMsg += `📟 *S/N:* \`${techSummary.serialNumber}\`\n`;
                    techMsg += `📉 *RX Power:* \`${techSummary.rxPower}\`\n`;
                    techMsg += `📶 *SSID:* ${techSummary.ssid}\n`;
                    techMsg += `⏰ *Uptime:* ${techSummary.uptime}\n`;
                    techMsg += `📦 *Model:* ${techSummary.model}\n`;
                    techMsg += `🔄 *Last Inform:* ${techSummary.lastInform}\n`;
                } else {
                    techMsg += `⚠️ Gagal mengambil detail summary.\n`;
                }
            } else {
                techMsg += `⚠️ Perangkat tidak terhubung/mapping ACS tidak ditemukan.\n`;
            }
        } catch (acsErr) {
            techMsg += `⚠️ Error ACS: ${acsErr.message}\n`;
        }

        message += techMsg;

        // Action Buttons for Technical
        const techKeyboard = Markup.inlineKeyboard([
            [
                Markup.button.callback('🔧 Pengaturan WiFi', `wifi_info_${customer.phone}`),
                Markup.button.callback('📡 Restart ONU', `reboot_onu_${customer.phone}`)
            ]
        ]);

        // Show Unpaid Invoices
        try {
            const invoices = await billingManager.getInvoicesByCustomerId(customer.id);
            const unpaid = invoices.filter(i => i.status === 'unpaid');

            if (unpaid.length > 0) {
                message += `\n⚠️ *TAGIHAN BELUM BAYAR:*`;
                await ctx.replyWithMarkdown(message, techKeyboard);

                for (const inv of unpaid) {
                    const amount = parseFloat(inv.amount || 0).toLocaleString('id-ID');
                    const invMsg = `📄 *Invoice #${inv.id}*\n💰 Tagihan: Rp ${amount}\n📅 Jatuh Tempo: ${inv.due_date ? new Date(inv.due_date).toLocaleDateString('id-ID') : '-'}`;

                    const keyboard = Markup.inlineKeyboard([
                        [Markup.button.callback('💵 Bayar Tunai', `pay_inv_${inv.id}`)]
                    ]);

                    await ctx.reply(invMsg, { parse_mode: 'Markdown', ...keyboard });
                }
            } else {
                message += `\n✅ *Semua tagihan sudah lunas.*`;
                await ctx.replyWithMarkdown(message, techKeyboard);
            }
        } catch (billErr) {
            message += `\n❌ Gagal memuat data tagihan.\n`;
            await ctx.replyWithMarkdown(message, techKeyboard);
        }
    }

    /**
     * Handle WiFi change command
     * /wifi <phone> <ssid> <password>
     */
    async handleWifi(ctx) {
        const session = await this.checkAuth(ctx);
        if (!session) return;

        if (!telegramAuth.hasPermission(session, ['admin', 'technician'])) {
            return await ctx.reply('❌ Anda tidak memiliki izin untuk mengubah pengaturan WiFi.');
        }

        const text = ctx.message.text;
        // Regex to match parts, handling quotes for SSID/Pass
        const regex = /^\/wifi\s+(\S+)\s+(?:"([^"]+)"|(\S+))\s+(?:"([^"]+)"|(\S+))/;
        const matches = text.match(regex);

        if (!matches) {
            return await ctx.reply('❌ Format salah.\nContoh: \`/wifi 0812xxx "My WiFi" "password123"\`', { parse_mode: 'Markdown' });
        }

        const phone = matches[1];
        const ssid = matches[2] || matches[3];
        const password = matches[4] || matches[5];

        await ctx.reply(`⏳ Menyiapkan pembaruan WiFi untuk pelanggan *${phone}*...\nSSID: \`${ssid}\`\nPass: \`${password}\``, { parse_mode: 'Markdown' });

        try {
            const device = await modem.findDeviceByPhoneNumber(phone);
            if (!device) {
                return await ctx.reply('❌ Fitur kendali modem sedang tidak tersedia.');
            }

            await modem.setParameterValues(device._id, {
                'SSID': ssid,
                'Password': password
            });

            await ctx.reply(`✅ *Sukses!* Tugas pembaruan WiFi telah dikirim ke perangkat.\n\n_Perubahan akan diterapkan saat perangkat sinkron (biasanya beberapa detik)._`, { parse_mode: 'Markdown' });
        } catch (error) {
            console.error('WiFi update error:', error);
            await ctx.reply(`❌ Gagal mengubah WiFi: ${error.message}`);
        }
    }

    /**
     * Handle ONU Reboot
     */
    async handleOnuRestart(ctx, phoneInput) {
        const session = await this.checkAuth(ctx);
        if (!session) return;

        if (!telegramAuth.hasPermission(session, ['admin', 'technician'])) {
            return await ctx.reply('❌ Anda tidak memiliki izin untuk restart ONU.');
        }

        // phoneInput can be from callback or message args
        let phone = phoneInput;
        if (!phone && ctx.message) {
            const args = ctx.message.text.split(' ').slice(1);
            if (args.length > 0) phone = args[0];
        }

        if (!phone) {
            return await ctx.reply('❌ Format: `/rebootONU <phone>`');
        }

        await ctx.reply(`⏳ Mencoba merestart ONU pelanggan: *${phone}*...`, { parse_mode: 'Markdown' });

        try {
            const device = await modem.findDeviceByPhoneNumber(phone);
            if (!device) {
                return await ctx.reply('❌ Perangkat tidak ditemukan.');
            }

            await modem.reboot(device._id);

            await ctx.reply(`✅ *Perintah Restart Terkirim!* ONU akan mati dan menyala kembali dalam beberapa saat.`, { parse_mode: 'Markdown' });
        } catch (error) {
            console.error('ONU reboot error:', error);
            await ctx.reply(`❌ Gagal merestart ONU: ${error.message}`);
        }
    }

    /**
     * Handle invoice unpaid
     */
    async handleInvoiceUnpaid(ctx) {
        await ctx.reply('⏳ Memuat invoice belum bayar...');

        const invoices = await billingManager.getAllInvoices();
        const unpaidInvoices = invoices.filter(i => i.status === 'unpaid');

        if (unpaidInvoices.length === 0) {
            await ctx.reply('✅ Tidak ada invoice yang belum dibayar.');
            return;
        }

        // Limit to first 10 for better UX with buttons
        const displayInvoices = unpaidInvoices.slice(0, 10);

        await ctx.reply(`🧾 *Invoice Belum Bayar* (${unpaidInvoices.length} total):`, { parse_mode: 'Markdown' });

        for (const invoice of displayInvoices) {
            const customer = await billingManager.getCustomerById(invoice.customer_id);
            const amount = parseFloat(invoice.amount || 0).toLocaleString('id-ID');
            const dueDate = invoice.due_date ? new Date(invoice.due_date).toLocaleDateString('id-ID') : 'N/A';

            let message = `📄 *Invoice #${invoice.id}*\n`;
            message += `👤 Pelanggan: ${customer ? customer.name : 'Unknown'}\n`;
            message += `💰 Tagihan: Rp ${amount}\n`;
            message += `📅 Jatuh Tempo: ${dueDate}`;

            const keyboard = Markup.inlineKeyboard([
                [Markup.button.callback('💵 Bayar Tunai', `pay_inv_${invoice.id}`)]
            ]);

            await ctx.reply(message, { parse_mode: 'Markdown', ...keyboard });
        }

        if (unpaidInvoices.length > 10) {
            await ctx.reply(`_Menampilkan 10 dari ${unpaidInvoices.length} invoice unpaid. Gunakan dashboard web untuk melihat selengkapnya._`, { parse_mode: 'Markdown' });
        }
    }

    /**
     * Handle invoice cek
     */
    async handleInvoiceCek(ctx, phone) {
        await ctx.reply('⏳ Mencari invoice...');

        const customer = await billingManager.getCustomerByPhone(phone);

        if (!customer) {
            await ctx.reply(`❌ Pelanggan dengan nomor ${phone} tidak ditemukan.`);
            return;
        }

        const invoices = await billingManager.getInvoicesByCustomerId(customer.id);

        if (invoices.length === 0) {
            await ctx.reply(`ℹ️ Tidak ada invoice untuk ${customer.name}.`);
            return;
        }

        let message = `🧾 *Invoice ${customer.name}*\n\n`;

        invoices.forEach(invoice => {
            const statusEmoji = invoice.status === 'paid' ? '✅' : '⏳';
            message += `${statusEmoji} ${invoice.invoice_number || `INV-${invoice.id}`}\n`;
            message += `   💰 Rp ${(invoice.amount || 0).toLocaleString('id-ID')}\n`;
            message += `   📊 ${invoice.status}\n`;
            message += `   📅 ${invoice.due_date ? new Date(invoice.due_date).toLocaleDateString('id-ID') : 'N/A'}\n\n`;
        });

        await ctx.replyWithMarkdown(message);
    }

    /**
     * Handle invoice paid
     */
    async handleInvoicePaid(ctx, phone) {
        await ctx.reply('⏳ Mencari invoice yang sudah dibayar...');

        const customer = await billingManager.getCustomerByPhone(phone);

        if (!customer) {
            await ctx.reply(`❌ Pelanggan dengan nomor ${phone} tidak ditemukan.`);
            return;
        }

        const invoices = await billingManager.getInvoicesByCustomerId(customer.id);
        const paidInvoices = invoices.filter(i => i.status === 'paid');

        if (paidInvoices.length === 0) {
            await ctx.reply(`ℹ️ Tidak ada invoice yang sudah dibayar untuk ${customer.name}.`);
            return;
        }

        let message = `✅ *Invoice Sudah Dibayar (${paidInvoices.length})*\n\n`;

        paidInvoices.forEach(invoice => {
            message += `📄 ${invoice.invoice_number || `INV-${invoice.id}`}\n`;
            message += `   💰 Rp ${(invoice.amount || 0).toLocaleString('id-ID')}\n`;
            message += `   📅 ${invoice.due_date ? new Date(invoice.due_date).toLocaleDateString('id-ID') : 'N/A'}\n\n`;
        });

        await ctx.replyWithMarkdown(message);
    }

    /**
     * Handle invoice overdue
     */
    async handleInvoiceOverdue(ctx) {
        await ctx.reply('⏳ Mencari invoice overdue...');

        const invoices = await billingManager.getAllInvoices();
        const today = new Date();
        const overdueInvoices = invoices.filter(i => {
            if (i.status !== 'unpaid') return false;
            if (!i.due_date) return false;
            const dueDate = new Date(i.due_date);
            return dueDate < today;
        });

        if (overdueInvoices.length === 0) {
            await ctx.reply('✅ Tidak ada invoice overdue.');
            return;
        }

        const displayInvoices = overdueInvoices.slice(0, 15);

        let message = `⚠️ *Invoice Overdue* (${overdueInvoices.length} total)\n\n`;

        for (const invoice of displayInvoices) {
            const customer = await billingManager.getCustomerById(invoice.customer_id);
            const amount = parseFloat(invoice.amount || 0).toLocaleString('id-ID');
            const dueDate = invoice.due_date ? new Date(invoice.due_date).toLocaleDateString('id-ID') : 'N/A';
            const daysOverdue = invoice.due_date ? Math.floor((today - new Date(invoice.due_date)) / (1000 * 60 * 60 * 24)) : 0;

            message += `📄 *Invoice #${invoice.id}*\n`;
            message += `👤 Pelanggan: ${customer ? customer.name : 'Unknown'}\n`;
            message += `💰 Tagihan: Rp ${amount}\n`;
            message += `📅 Jatuh Tempo: ${dueDate}\n`;
            message += `⏰ Overdue: ${daysOverdue} hari\n\n`;
        }

        if (overdueInvoices.length > 15) {
            message += `_Menampilkan 15 dari ${overdueInvoices.length} invoice overdue._`;
        }

        await ctx.replyWithMarkdown(message);
    }

    /**
     * Handle invoice detail
     */
    async handleInvoiceDetail(ctx, invoiceId) {
        await ctx.reply('⏳ Mengambil detail invoice...');

        const invoice = await billingManager.getInvoiceById(invoiceId);

        if (!invoice) {
            await ctx.reply(`❌ Invoice #${invoiceId} tidak ditemukan.`);
            return;
        }

        const customer = await billingManager.getCustomerById(invoice.customer_id);
        const statusEmoji = invoice.status === 'paid' ? '✅' : '⏳';
        const amount = parseFloat(invoice.amount || 0).toLocaleString('id-ID');
        const createdDate = invoice.created_at ? new Date(invoice.created_at).toLocaleString('id-ID') : 'N/A';
        const dueDate = invoice.due_date ? new Date(invoice.due_date).toLocaleDateString('id-ID') : 'N/A';

        let message = `📋 *Detail Invoice #${invoiceId}*\n\n`;
        message += `${statusEmoji} Status: ${invoice.status}\n\n`;
        message += `👤 Pelanggan: ${customer ? customer.name : 'Unknown'}\n`;
        message += `📱 Telepon: ${customer ? customer.phone : 'N/A'}\n`;
        message += `📄 Invoice: ${invoice.invoice_number || `INV-${invoiceId}`}\n`;
        message += `💰 Tagihan: Rp ${amount}\n`;
        message += `📦 Paket: ${invoice.package_name || 'N/A'}\n`;
        message += `📅 Dibuat: ${createdDate}\n`;
        message += `📆 Jatuh Tempo: ${dueDate}\n`;
        message += `📝 Catatan: ${invoice.notes || 'N/A'}`;

        await ctx.replyWithMarkdown(message);
    }

    /**
     * Handle invoice create
     */
    async handleInvoiceCreate(ctx, phone, amount, notes) {
        await ctx.reply('⏳ Membuat invoice manual...');

        try {
            const customer = await billingManager.getCustomerByPhone(phone);

            if (!customer) {
                await ctx.reply(`❌ Pelanggan dengan nomor ${phone} tidak ditemukan.`);
                return;
            }

            const invoiceAmount = parseFloat(amount);
            if (isNaN(invoiceAmount) || invoiceAmount <= 0) {
                await ctx.reply('❌ Jumlah tidak valid.');
                return;
            }

            const result = await billingManager.createManualInvoice(
                customer.id,
                invoiceAmount,
                notes
            );

            if (result && result.success) {
                await ctx.reply(`✅ Invoice #${result.invoice.id} berhasil dibuat untuk ${customer.name} sebesar Rp ${invoiceAmount.toLocaleString('id-ID')}.`);
            } else {
                await ctx.reply('❌ Gagal membuat invoice: ' + (result.message || 'Terjadi kesalahan tidak diketahui.'));
            }
        } catch (error) {
            console.error('Error creating manual invoice:', error);
            await ctx.reply('❌ Gagal membuat invoice: ' + error.message);
        }
    }

    /**
     * Handle /billing command
     */
    async handleBilling(ctx) {
        const session = await this.checkAuth(ctx);
        if (!session) return;

        const args = ctx.message.text.split(' ').slice(1);

        if (args.length === 0) {
            await ctx.reply(
                '📊 *Perintah Billing:*\n\n' +
                '• `/billing stats` - Statistik billing\n' +
                '• `/billing report <bulan>` - Laporan bulanan\n\n' +
                'Contoh:\n' +
                '• `/billing report 2025-01` - Laporan Januari 2025',
                { parse_mode: 'Markdown' }
            );
            return;
        }

        const subCommand = args[0];

        try {
            switch (subCommand) {
                case 'stats':
                    await this.handleBillingStats(ctx);
                    break;
                case 'report':
                    if (args.length < 2) {
                        await ctx.reply('❌ Format: /billing report <bulan>\nContoh: /billing report 2025-01');
                        return;
                    }
                    await this.handleBillingReport(ctx, args[1]);
                    break;
                default:
                    await ctx.reply('❌ Sub-command tidak dikenal. Gunakan: stats, report');
            }
        } catch (error) {
            console.error('Billing command error:', error);
            await ctx.reply('❌ Terjadi kesalahan: ' + error.message);
        }
    }

    /**
     * Handle billing stats
     */
    async handleBillingStats(ctx) {
        await ctx.reply('⏳ Mengambil statistik billing...');

        try {
            const invoices = await billingManager.getAllInvoices();
            const customers = await billingManager.getAllCustomers();

            const totalInvoices = invoices.length;
            const paidInvoices = invoices.filter(i => i.status === 'paid');
            const unpaidInvoices = invoices.filter(i => i.status === 'unpaid');
            const totalRevenue = paidInvoices.reduce((sum, i) => sum + parseFloat(i.amount || 0), 0);
            const unpaidAmount = unpaidInvoices.reduce((sum, i) => sum + parseFloat(i.amount || 0), 0);

            const now = new Date();
            const currentMonth = now.getMonth();
            const currentYear = now.getFullYear();

            const thisMonthPaid = paidInvoices.filter(i => {
                const paidDate = new Date(i.paid_at || i.created_at); // Assuming paid_at or created_at for monthly revenue
                return paidDate.getMonth() === currentMonth && paidDate.getFullYear() === currentYear;
            });
            const thisMonthRevenue = thisMonthPaid.reduce((sum, i) => sum + parseFloat(i.amount || 0), 0);

            let message = `📊 *Statistik Billing*\n\n`;
            message += `👥 Total Pelanggan: ${customers.length}\n\n`;
            message += `📄 Total Invoice: ${totalInvoices}\n`;
            message += `✅ Sudah Dibayar: ${paidInvoices.length}\n`;
            message += `⏳ Belum Dibayar: ${unpaidInvoices.length}\n\n`;
            message += `💰 Total Pendapatan: Rp ${totalRevenue.toLocaleString('id-ID')}\n`;
            message += `⏳ Tertunggak: Rp ${unpaidAmount.toLocaleString('id-ID')}\n\n`;
            message += `📅 Pendapatan Bulan Ini: Rp ${thisMonthRevenue.toLocaleString('id-ID')}\n`;
            message += `📊 Invoice Bulan Ini: ${thisMonthPaid.length}`;

            await ctx.replyWithMarkdown(message);
        } catch (error) {
            await ctx.reply('❌ Gagal mengambil statistik: ' + error.message);
        }
    }

    /**
     * Handle /pppoe command
     */
    async handlePPPoE(ctx) {
        const session = await this.checkAuth(ctx);
        if (!session) return;

        const args = ctx.message.text.split(' ').slice(1);

        if (args.length === 0) {
            await ctx.reply(
                '🌐 *Perintah PPPoE:*\n\n' +
                '• `/pppoe list` - List pppoe users\n' +
                '• `/pppoe offline` - List users offline\n' +
                '• `/pppoe status <username>` - Cek status\n' +
                '• `/pppoe add <user> <pass> <profile>` - Tambah user\n' +
                '• `/pppoe edit <user> <field> <value>` - Edit user\n' +
                '• `/pppoe delete <username>` - Hapus user\n' +
                '• `/pppoe enable <username>` - Enable user\n' +
                '• `/pppoe disable <username>` - Disable user\n' +
                '• `/pppoe restore <username>` - Restore user',
                { parse_mode: 'Markdown' }
            );
            return;
        }

        const subCommand = args[0];

        try {
            switch (subCommand) {
                case 'list':
                    await this.handlePPPoEList(ctx, args.slice(1));
                    break;
                case 'offline':
                    await this.handlePPPoEOffline(ctx, args.slice(1));
                    break;
                case 'status':
                    if (args.length < 2) {
                        await ctx.reply('❌ Format: /pppoe status <username>');
                        return;
                    }
                    await this.handlePPPoEStatus(ctx, args[1], args.slice(2));
                    break;
                case 'add':
                    if (args.length < 3) {
                        await ctx.reply('❌ Format: /pppoe add <username> <password> <profile>');
                        return;
                    }
                    await this.handlePPPoEAdd(ctx, args[1], args[2], args[3], args.slice(4));
                    break;
                case 'edit':
                    if (args.length < 3) {
                        await ctx.reply('❌ Format: /pppoe edit <username> <field> <value>');
                        return;
                    }
                    await this.handlePPPoEEdit(ctx, args[1], args[2], args[3], args.slice(4));
                    break;
                case 'delete':
                    if (args.length < 2) {
                        await ctx.reply('❌ Format: /pppoe delete <username>');
                        return;
                    }
                    await this.handlePPPoEDelete(ctx, args[1], args.slice(2));
                    break;
                case 'enable':
                    if (args.length < 2) {
                        await ctx.reply('❌ Format: /pppoe enable <username>');
                        return;
                    }
                    await this.handlePPPoEEnable(ctx, args[1], args.slice(2));
                    break;
                case 'disable':
                    if (args.length < 2) {
                        await ctx.reply('❌ Format: /pppoe disable <username>');
                        return;
                    }
                    await this.handlePPPoEDisable(ctx, args[1], args.slice(2));
                    break;
                case 'restore':
                    if (args.length < 2) {
                        await ctx.reply('❌ Format: /pppoe restore <username>');
                        return;
                    }
                    await this.handlePPPoERestore(ctx, args[1], args.slice(2));
                    break;
                default:
                    await ctx.reply('❌ Sub-command tidak dikenal. Gunakan: list, offline, status, add, edit, delete, enable, disable, restore');
            }
        } catch (error) {
            console.error('PPPoE command error:', error);
            await ctx.reply('❌ Terjadi kesalahan: ' + error.message);
        }
    }

    /**
     * Handle pppoe list
     */
    async handlePPPoEList(ctx, params = []) {
        try {
            const { params: _, routerConfig } = await mikrotikManager.extractRouterFromParams([...params]);
            await ctx.reply('⏳ Memuat PPPoE users...' + (routerConfig ? ` dari router ${routerConfig.name}` : ''));
            const users = await mikrotikManager.getPPPoEUsers(routerConfig);

            if (!users || users.length === 0) {
                await ctx.reply('ℹ️ Tidak ada PPPoE user.');
                return;
            }

            // Limit to first 15 users
            const displayUsers = users.slice(0, 15);

            let message = `🌐 *PPPoE Users* (${users.length} total)\n\n`;

            displayUsers.forEach((user, index) => {
                const statusEmoji = user.disabled === 'false' ? '✅' : '⏸️';
                message += `${index + 1}. ${statusEmoji} ${user.name}\n`;
                message += `   📊 Profile: ${user.profile || 'default'}\n`;
                if (user.service) {
                    message += `   🔗 Service: ${user.service}\n`;
                }
                message += '\n';
            });

            if (users.length > 15) {
                message += `\n_Menampilkan 15 dari ${users.length} users_`;
            }

            await ctx.replyWithMarkdown(message);
        } catch (error) {
            await ctx.reply('❌ Gagal mengambil data PPPoE: ' + error.message);
        }
    }

    /**
     * Handle pppoe offline
     */
    async handlePPPoEOffline(ctx, params = []) {
        try {
            const { params: _, routerConfig } = await mikrotikManager.extractRouterFromParams([...params]);
            await ctx.reply('⏳ Memuat PPPoE users offline...' + (routerConfig ? ` dari router ${routerConfig.name}` : ''));
            const users = await mikrotikManager.getOfflinePPPoEUsers(routerConfig);

            if (!users || users.length === 0) {
                await ctx.reply('ℹ️ Tidak ada PPPoE user yang offline.');
                return;
            }

            let message = `🚫 *PPPoE Users Offline* (${users.length} total)\n\n`;
            let messages = [];

            users.forEach((user, index) => {
                let line = `${index + 1}. ❌ ${user.name}\n`;
                line += `   📊 Profile: ${user.profile || 'default'}\n`;
                if (user.comment) {
                    line += `   📝 Ket: ${user.comment}\n`;
                }
                line += '\n';

                // Check if adding this line would exceed Telegram's limit (4096 chars)
                if ((message.length + line.length) > 4000) {
                    messages.push(message);
                    message = `🚫 *PPPoE Users Offline (Lanjutan)*\n\n` + line;
                } else {
                    message += line;
                }
            });
            messages.push(message);

            // Send all messages
            for (const msg of messages) {
                await ctx.replyWithMarkdown(msg);
            }


        } catch (error) {
            await ctx.reply('❌ Gagal mengambil data PPPoE offline: ' + error.message);
        }
    }

    /**
     * Handle pppoe status
     */
    async handlePPPoEStatus(ctx, username, params = []) {
        try {
            const { params: _, routerConfig } = await mikrotikManager.extractRouterFromParams([...params]);
            await ctx.reply('⏳ Mengecek status...' + (routerConfig ? ` dari router ${routerConfig.name}` : ''));
            const user = await mikrotikManager.getPPPoEUserByUsername(username, routerConfig);

            if (!user) {
                await ctx.reply(`❌ PPPoE user ${username} tidak ditemukan.`);
                return;
            }

            const statusEmoji = user.disabled === 'false' ? '✅' : '⏸️';

            let message = `${statusEmoji} *PPPoE Status*\n\n`;
            message += `👤 Username: ${user.name}\n`;
            message += `📊 Profile: ${user.profile || 'default'}\n`;
            message += `📡 Service: ${user.service || 'N/A'}\n`;
            message += `🔒 Status: ${user.disabled === 'false' ? 'Enabled' : 'Disabled'}`;

            await ctx.replyWithMarkdown(message);
        } catch (error) {
            await ctx.reply('❌ Gagal mengecek status: ' + error.message);
        }
    }

    /**
     * Handle pppoe add
     */
    async handlePPPoEAdd(ctx, username, password, profile, params = []) {
        try {
            const { params: _, routerConfig } = await mikrotikManager.extractRouterFromParams([...params]);
            await ctx.reply('⏳ Menambahkan PPPoE user...' + (routerConfig ? ` dari router ${routerConfig.name}` : ''));
            const result = await mikrotikManager.addPPPoESecret(username, password, profile);

            if (result && result.success) {
                await ctx.reply(
                    `✅ *PPPoE User Berhasil Ditambahkan!*\n\n` +
                    `👤 Username: ${username}\n` +
                    `📊 Profile: ${profile}\n` +
                    `🔒 Password: ${'•'.repeat(password.length)}`,
                    { parse_mode: 'Markdown' }
                );
            } else {
                await ctx.reply(`❌ Gagal menambahkan PPPoE user: ${result ? result.message : 'Terjadi kesalahan'}`);
            }
        } catch (error) {
            console.error('PPPoE add error:', error);
            await ctx.reply('❌ Gagal menambahkan PPPoE user: ' + error.message);
        }
    }

    /**
     * Handle pppoe edit
     */
    async handlePPPoEEdit(ctx, username, field, value, params = []) {
        try {
            const { params: _, routerConfig } = await mikrotikManager.extractRouterFromParams([...params]);
            await ctx.reply('⏳ Mengedit PPPoE user...' + (routerConfig ? ` dari router ${routerConfig.name}` : ''));
            let result;

            switch (field) {
                case 'password':
                    result = await mikrotikManager.editPPPoEUser({ username, password: value });
                    break;
                case 'profile':
                    result = await mikrotikManager.setPPPoEProfile(username, value);
                    break;
                default:
                    await ctx.reply('❌ Field tidak dikenal. Gunakan: password, profile');
                    return;
            }

            if (result && result.success) {
                await ctx.reply(
                    `✅ *PPPoE User Berhasil Diupdate!*\n\n` +
                    `👤 Username: ${username}\n` +
                    `📝 Field: ${field}\n` +
                    `✅ Status: Berhasil diubah`,
                    { parse_mode: 'Markdown' }
                );
            } else {
                await ctx.reply(`❌ Gagal mengedit PPPoE user: ${result ? result.message : 'Terjadi kesalahan'}`);
            }
        } catch (error) {
            console.error('PPPoE edit error:', error);
            await ctx.reply('❌ Gagal mengedit PPPoE user: ' + error.message);
        }
    }

    /**
     * Handle pppoe delete
     */
    async handlePPPoEDelete(ctx, username, params = []) {
        try {
            const { params: _, routerConfig } = await mikrotikManager.extractRouterFromParams([...params]);
            await ctx.reply('⏳ Menghapus PPPoE user...' + (routerConfig ? ` dari router ${routerConfig.name}` : ''));
            const result = await mikrotikManager.deletePPPoESecret(username);

            if (result && result.success) {
                await ctx.reply(
                    `✅ *PPPoE User Berhasil Dihapus!*\n\n` +
                    `👤 Username: ${username}\n` +
                    `🗑️ Status: Dihapus dari MikroTik`,
                    { parse_mode: 'Markdown' }
                );
            } else {
                await ctx.reply(`❌ Gagal menghapus PPPoE user: ${result ? result.message : 'Terjadi kesalahan'}`);
            }
        } catch (error) {
            console.error('PPPoE delete error:', error);
            await ctx.reply('❌ Gagal menghapus PPPoE user: ' + error.message);
        }
    }

    /**
     * Handle pppoe enable
     */
    async handlePPPoEEnable(ctx, username, params = []) {
        try {
            const { params: _, routerConfig } = await mikrotikManager.extractRouterFromParams([...params]);
            await ctx.reply('⏳ Mengaktifkan PPPoE user...' + (routerConfig ? ` dari router ${routerConfig.name}` : ''));
            const result = await mikrotikManager.setPPPoEProfile(username, null, false);

            if (result && result.success) {
                await ctx.reply(
                    `✅ *PPPoE User Berhasil Diaktifkan!*\n\n` +
                    `👤 Username: ${username}\n` +
                    `🔒 Status: Enabled`,
                    { parse_mode: 'Markdown' }
                );
            } else {
                await ctx.reply(`❌ Gagal mengaktifkan PPPoE user: ${result ? result.message : 'Terjadi kesalahan'}`);
            }
        } catch (error) {
            console.error('PPPoE enable error:', error);
            await ctx.reply('❌ Gagal mengaktifkan PPPoE user: ' + error.message);
        }
    }

    /**
     * Handle pppoe disable
     */
    async handlePPPoEDisable(ctx, username, params = []) {
        try {
            const { params: _, routerConfig } = await mikrotikManager.extractRouterFromParams([...params]);
            await ctx.reply('⏳ Menonaktifkan PPPoE user...' + (routerConfig ? ` dari router ${routerConfig.name}` : ''));
            const result = await mikrotikManager.setPPPoEProfile(username, null, true);

            if (result && result.success) {
                await ctx.reply(
                    `✅ *PPPoE User Berhasil Dinonaktifkan!*\n\n` +
                    `👤 Username: ${username}\n` +
                    `🔒 Status: Disabled`,
                    { parse_mode: 'Markdown' }
                );
            } else {
                await ctx.reply(`❌ Gagal menonaktifkan PPPoE user: ${result ? result.message : 'Terjadi kesalahan'}`);
            }
        } catch (error) {
            console.error('PPPoE disable error:', error);
            await ctx.reply('❌ Gagal menonaktifkan PPPoE user: ' + error.message);
        }
    }

    /**
     * Handle pppoe restore
     */
    async handlePPPoERestore(ctx, username, params = []) {
        try {
            const { params: _, routerConfig } = await mikrotikManager.extractRouterFromParams([...params]);
            await ctx.reply('⏳ Merestore PPPoE user...' + (routerConfig ? ` dari router ${routerConfig.name}` : ''));
            const result = await mikrotikManager.setPPPoEProfile(username, null, false);

            if (result && result.success) {
                await ctx.reply(
                    `✅ *PPPoE User Berhasil Direstore!*\n\n` +
                    `👤 Username: ${username}\n` +
                    `🔄 Status: Restored to original profile`,
                    { parse_mode: 'Markdown' }
                );
            } else {
                await ctx.reply(`❌ Gagal merestore PPPoE user: ${result ? result.message : 'Terjadi kesalahan'}`);
            }
        } catch (error) {
            console.error('PPPoE restore error:', error);
            await ctx.reply('❌ Gagal merestore PPPoE user: ' + error.message);
        }
    }

    /**
     * Handle /hotspot command
     */
    async handleHotspot(ctx) {
        const session = await this.checkAuth(ctx);
        if (!session) return;

        const args = ctx.message.text.split(' ').slice(1);

        if (args.length === 0) {
            await ctx.reply(
                '🎫 *Perintah Hotspot:*\n\n' +
                '• `/hotspot list` - List hotspot users\n' +
                '• `/hotspot status <username>` - Cek status\n' +
                '• `/hotspot add <user> <pass> <profile>` - Tambah user\n' +
                '• `/hotspot delete <username>` - Hapus user\n' +
                '• `/voucher <username> <profile>` - Buat voucher',
                { parse_mode: 'Markdown' }
            );
            return;
        }

        const subCommand = args[0];

        try {
            switch (subCommand) {
                case 'list':
                    await this.handleHotspotList(ctx, args.slice(1));
                    break;
                case 'status':
                    if (args.length < 2) {
                        await ctx.reply('❌ Format: /hotspot status <username>');
                        return;
                    }
                    await this.handleHotspotStatus(ctx, args[1], args.slice(2));
                    break;
                case 'add':
                    if (args.length < 3) {
                        await ctx.reply('❌ Format: /hotspot add <username> <password> <profile>');
                        return;
                    }
                    await this.handleHotspotAdd(ctx, args[1], args[2], args[3], args.slice(4));
                    break;
                case 'delete':
                    if (args.length < 2) {
                        await ctx.reply('❌ Format: /hotspot delete <username>');
                        return;
                    }
                    await this.handleHotspotDelete(ctx, args[1], args.slice(2));
                    break;
                default:
                    await ctx.reply('❌ Sub-command tidak dikenal. Gunakan: list, status, add, delete');
            }
        } catch (error) {
            console.error('Hotspot command error:', error);
            await ctx.reply('❌ Terjadi kesalahan: ' + error.message);
        }
    }

    /**
     * Handle hotspot list
     */
    async handleHotspotList(ctx, params = []) {
        try {
            const { params: _, routerConfig } = await mikrotikManager.extractRouterFromParams([...params]);
            await ctx.reply('⏳ Memuat hotspot users...' + (routerConfig ? ` dari router ${routerConfig.name}` : ''));
            const result = await mikrotikManager.getActiveHotspotUsers(routerConfig);

            if (!result || !result.success || !result.data) {
                await ctx.reply('ℹ️ Tidak ada hotspot user aktif.');
                return;
            }

            const users = result.data;

            if (!Array.isArray(users)) {
                await ctx.reply('ℹ️ Data hotspot tidak valid.');
                return;
            }

            if (users.length === 0) {
                await ctx.reply('ℹ️ Tidak ada hotspot user aktif.');
                return;
            }

            const displayUsers = users.slice(0, 15);

            let message = `🎫 *Hotspot Users Aktif* (${users.length} total)\n\n`;

            displayUsers.forEach((user, index) => {
                message += `${index + 1}. 👤 ${user.user || user.name || 'Unknown'}\n`;
                message += `   📊 Profile: ${user.profile || 'default'}\n`;
                message += `   ⏰ Uptime: ${user.uptime || 'N/A'}\n\n`;
            });

            if (users.length > 15) {
                message += `\n_Menampilkan 15 dari ${users.length} users_`;
            }

            await ctx.replyWithMarkdown(message);
        } catch (error) {
            await ctx.reply('❌ Gagal mengambil data hotspot: ' + error.message);
        }
    }

    /**
     * Handle hotspot status
     */
    async handleHotspotStatus(ctx, username, params = []) {
        try {
            const { params: _, routerConfig } = await mikrotikManager.extractRouterFromParams([...params]);
            await ctx.reply('⏳ Mengecek status hotspot...' + (routerConfig ? ` dari router ${routerConfig.name}` : ''));
            const users = await mikrotikManager.getActiveHotspotUsers(routerConfig);
            const user = users.find(u => (u.username === username || u.name === username));

            if (!user) {
                await ctx.reply(`❌ Hotspot user ${username} tidak ditemukan atau tidak aktif.`);
                return;
            }

            let message = `✅ *Hotspot Status*\n\n`;
            message += `👤 Username: ${user.username || user.name}\n`;
            message += `📊 Profile: ${user.profile || 'default'}\n`;
            message += `📡 IP Address: ${user.address || 'N/A'}\n`;
            message += `⏰ Uptime: ${user.uptime || 'N/A'}\n`;
            message += `📥 Bytes In: ${user.bytes_in || '0'}\n`;
            message += `📤 Bytes Out: ${user.bytes_out || '0'}`;

            await ctx.replyWithMarkdown(message);
        } catch (error) {
            await ctx.reply('❌ Gagal mengecek status: ' + error.message);
        }
    }

    /**
     * Handle hotspot add
     */
    async handleHotspotAdd(ctx, username, password, profile, params = []) {
        try {
            const { params: _, routerConfig } = await mikrotikManager.extractRouterFromParams([...params]);
            await ctx.reply('⏳ Menambahkan hotspot user...' + (routerConfig ? ` dari router ${routerConfig.name}` : ''));
            const result = await mikrotikManager.addHotspotUser(username, password, profile, '', routerConfig);

            if (result && result.success) {
                await ctx.reply(
                    `✅ *Hotspot User Berhasil Ditambahkan!*\n\n` +
                    `👤 Username: ${username}\n` +
                    `📊 Profile: ${profile}\n` +
                    `🔒 Password: ${'•'.repeat(password.length)}`,
                    { parse_mode: 'Markdown' }
                );
            } else {
                await ctx.reply(`❌ Gagal menambahkan hotspot user: ${result ? result.message : 'Terjadi kesalahan'}`);
            }
        } catch (error) {
            console.error('Hotspot add error:', error);
            await ctx.reply('❌ Gagal menambahkan hotspot user: ' + error.message);
        }
    }

    /**
     * Handle hotspot delete
     */
    async handleHotspotDelete(ctx, username, params = []) {
        try {
            const { params: _, routerConfig } = await mikrotikManager.extractRouterFromParams([...params]);
            await ctx.reply('⏳ Menghapus hotspot user...' + (routerConfig ? ` dari router ${routerConfig.name}` : ''));
            const result = await mikrotikManager.deleteHotspotUser(username, routerConfig);

            if (result && result.success) {
                await ctx.reply(
                    `✅ *Hotspot User Berhasil Dihapus!*\n\n` +
                    `👤 Username: ${username}\n` +
                    `🗑️ Status: Dihapus dari MikroTik`,
                    { parse_mode: 'Markdown' }
                );
            } else {
                await ctx.reply(`❌ Gagal menghapus hotspot user: ${result ? result.message : 'Terjadi kesalahan'}`);
            }
        } catch (error) {
            console.error('Hotspot delete error:', error);
            await ctx.reply('❌ Gagal menghapus hotspot user: ' + error.message);
        }
    }

    /**
     * Handle /voucher command
     */
    async handleVoucher(ctx) {
        const session = await this.checkAuth(ctx);
        if (!session) return;

        const args = ctx.message.text.split(' ').slice(1);

        if (args.length < 2) {
            await ctx.reply(
                '🎫 *Format Voucher:*\n\n' +
                '• `/voucher <username> <profile>` - Buat voucher hotspot\n\n' +
                'Contoh:\n' +
                '• `/voucher user123 1hour`\n' +
                '• `/voucher guest456 2hour`',
                { parse_mode: 'Markdown' }
            );
            return;
        }

        const [username, profile] = args;

        await ctx.reply('⏳ Membuat voucher hotspot...');

        try {
            const date = new Date();
            const dateStr = localDate(date).replace(/-/g, '');
            const timeStr = date.toTimeString().slice(0, 5).replace(/:/g, '');
            const creator = session.username || 'telegram';

            const comment = `vc-${username}-${dateStr}-${timeStr}-${creator}`;

            const { routerConfig } = await mikrotikManager.extractRouterFromParams([]);
            const result = await mikrotikManager.addHotspotUser(username, profile, comment, '', routerConfig);

            if (result && result.success) {
                await ctx.reply(
                    `✅ *Voucher Berhasil Dibuat!*\n\n` +
                    `👤 Username: ${username}\n` +
                    `📊 Profile: ${profile}\n` +
                    `🔑 Comment: ${comment}\n\n` +
                    `📝 Catatan: Voucher ini otomatis dibuat dengan sistem comment tracking.`,
                    { parse_mode: 'Markdown' }
                );
            } else {
                await ctx.reply(`❌ Gagal membuat voucher: ${result ? result.message : 'Terjadi kesalahan'}`);
            }
        } catch (error) {
            console.error('Voucher creation error:', error);
            await ctx.reply('❌ Gagal membuat voucher: ' + error.message);
        }
    }

    /**
     * Handle /mikrotik command
     */
    async handleMikrotik(ctx) {
        const session = await this.checkAuth(ctx);
        if (!session) return;

        const args = ctx.message.text.split(' ').slice(1);

        if (args.length === 0) {
            await ctx.reply(
                '⚙️ *Perintah MikroTik:*\n\n' +
                '• `/mikrotik info` - Info sistem\n' +
                '• `/mikrotik cpu` - CPU usage\n' +
                '• `/mikrotik memory` - Memory usage\n' +
                '• `/mikrotik interfaces` - Daftar interface\n' +
                '• `/mikrotik active` - Koneksi aktif\n' +
                '• `/mikrotik bandwidth` - Bandwidth usage\n' +
                '• `/mikrotik reboot` - Reboot router\n' +
                '• `/mikrotik logs` - Lihat logs',
                { parse_mode: 'Markdown' }
            );
            return;
        }

        const subCommand = args[0];

        try {
            switch (subCommand) {
                case 'info':
                    await this.handleMikrotikInfo(ctx, args.slice(1));
                    break;
                case 'cpu':
                    await this.handleMikrotikCPU(ctx, args.slice(1));
                    break;
                case 'memory':
                    await this.handleMikrotikMemory(ctx, args.slice(1));
                    break;
                case 'interfaces':
                    await this.handleMikrotikInterfaces(ctx, args.slice(1));
                    break;
                case 'active':
                    await this.handleMikrotikActive(ctx, args.slice(1));
                    break;
                case 'bandwidth':
                    await this.handleMikrotikBandwidth(ctx, args.slice(1));
                    break;
                case 'reboot':
                    await this.handleMikrotikReboot(ctx, args.slice(1));
                    break;
                case 'logs':
                    await this.handleMikrotikLogs(ctx, args.slice(1));
                    break;
                default:
                    await ctx.reply('❌ Sub-command tidak dikenal. Gunakan: info, cpu, memory, interfaces, active, bandwidth, reboot, logs');
            }
        } catch (error) {
            console.error('MikroTik command error:', error);
            await ctx.reply('❌ Terjadi kesalahan: ' + error.message);
        }
    }

    /**
     * Handle mikrotik info
     */
    async handleMikrotikInfo(ctx, params = []) {
        try {
            const { params: _, routerConfig } = await mikrotikManager.extractRouterFromParams([...params]);
            await ctx.reply('⏳ Mengambil info MikroTik...' + (routerConfig ? ` dari router ${routerConfig.name}` : ''));
            const info = await mikrotikManager.getSystemInfo(routerConfig);

            let message = `⚙️ *MikroTik System Info*\n\n`;
            message += `📛 Identity: ${info.identity || 'N/A'}\n`;
            message += `📦 Version: ${info.version || 'N/A'}\n`;
            message += `⏰ Uptime: ${info.uptime || 'N/A'}\n`;
            message += `🔧 Board: ${info['board-name'] || 'N/A'}`;

            await ctx.replyWithMarkdown(message);
        } catch (error) {
            await ctx.reply('❌ Gagal mengambil info: ' + error.message);
        }
    }

    /**
     * Handle mikrotik cpu
     */
    async handleMikrotikCPU(ctx, params = []) {
        try {
            const { params: _, routerConfig } = await mikrotikManager.extractRouterFromParams([...params]);
            await ctx.reply('⏳ Mengecek CPU usage...' + (routerConfig ? ` dari router ${routerConfig.name}` : ''));
            const resources = await mikrotikManager.getSystemResources(routerConfig);

            let message = `💻 *CPU Usage*\n\n`;
            message += `📊 CPU Load: ${resources['cpu-load'] || 'N/A'}%\n`;
            message += `🔢 CPU Count: ${resources['cpu-count'] || 'N/A'}\n`;
            message += `⚡ CPU Frequency: ${resources['cpu-frequency'] || 'N/A'} MHz`;

            await ctx.replyWithMarkdown(message);
        } catch (error) {
            await ctx.reply('❌ Gagal mengecek CPU: ' + error.message);
        }
    }

    /**
     * Handle mikrotik memory
     */
    async handleMikrotikMemory(ctx, params = []) {
        try {
            const { params: _, routerConfig } = await mikrotikManager.extractRouterFromParams([...params]);
            await ctx.reply('⏳ Mengecek memory usage...' + (routerConfig ? ` dari router ${routerConfig.name}` : ''));
            const resources = await mikrotikManager.getSystemResources(routerConfig);

            const totalMemory = parseInt(resources['total-memory']) || 0;
            const freeMemory = parseInt(resources['free-memory']) || 0;
            const usedMemory = totalMemory - freeMemory;
            const usagePercent = totalMemory > 0 ? ((usedMemory / totalMemory) * 100).toFixed(1) : 0;

            let message = `💾 *Memory Usage*\n\n`;
            message += `📊 Usage: ${usagePercent}%\n`;
            message += `📦 Total: ${(totalMemory / 1024 / 1024).toFixed(0)} MB\n`;
            message += `✅ Free: ${(freeMemory / 1024 / 1024).toFixed(0)} MB\n`;
            message += `🔴 Used: ${(usedMemory / 1024 / 1024).toFixed(0)} MB`;

            await ctx.replyWithMarkdown(message);
        } catch (error) {
            await ctx.reply('❌ Gagal mengecek memory: ' + error.message);
        }
    }

    /**
     * Handle mikrotik interfaces
     */
    async handleMikrotikInterfaces(ctx, params = []) {
        try {
            const { params: _, routerConfig } = await mikrotikManager.extractRouterFromParams([...params]);
            await ctx.reply('⏳ Mengambil daftar interface...' + (routerConfig ? ` dari router ${routerConfig.name}` : ''));
            const result = await mikrotikManager.getInterfaces();

            if (!result || !result.success || !result.data) {
                await ctx.reply('ℹ️ Tidak ada interface ditemukan.');
                return;
            }

            const interfaces = result.data;

            if (!Array.isArray(interfaces)) {
                await ctx.reply('ℹ️ Data interface tidak valid.');
                return;
            }

            if (interfaces.length === 0) {
                await ctx.reply('ℹ️ Tidak ada interface ditemukan.');
                return;
            }

            let message = `🌐 *Daftar Interface* (${interfaces.length} total)\n\n`;

            interfaces.forEach((iface, index) => {
                const statusEmoji = iface.running === 'true' ? '✅' : '❌';
                message += `${index + 1}. ${statusEmoji} ${iface.name || 'Unknown'}\n`;
                message += `   📊 Type: ${iface.type || 'N/A'}\n`;
                message += `   🔗 MTU: ${iface.mtu || 'N/A'}\n`;
                message += `   📡 Running: ${iface.running === 'true' ? 'Yes' : 'No'}\n\n`;
            });

            await ctx.replyWithMarkdown(message);
        } catch (error) {
            await ctx.reply('❌ Gagal mengambil interface: ' + error.message);
        }
    }

    /**
     * Handle mikrotik active connections
     */
    async handleMikrotikActive(ctx, params = []) {
        try {
            const { params: _, routerConfig } = await mikrotikManager.extractRouterFromParams([...params]);
            await ctx.reply('⏳ Mengambil koneksi aktif...' + (routerConfig ? ` dari router ${routerConfig.name}` : ''));
            const result = await mikrotikManager.getActivePPPoEConnections();

            if (!result || !result.success || !result.data) {
                await ctx.reply('ℹ️ Tidak ada koneksi aktif.');
                return;
            }

            const connections = result.data;

            if (!Array.isArray(connections)) {
                await ctx.reply('ℹ️ Data koneksi tidak valid.');
                return;
            }

            if (connections.length === 0) {
                await ctx.reply('ℹ️ Tidak ada koneksi aktif.');
                return;
            }

            const displayConnections = connections.slice(0, 15);

            let message = `📡 *Koneksi Aktif* (${connections.length} total)\n\n`;

            displayConnections.forEach((conn, index) => {
                message += `${index + 1}. 👤 ${conn.name || 'Unknown'}\n`;
                message += `   📊 Address: ${conn.address || 'N/A'}\n`;
                message += `   ⏰ Uptime: ${conn.uptime || 'N/A'}\n\n`;
            });

            if (connections.length > 15) {
                message += `\n_Menampilkan 15 dari ${connections.length} koneksi_`;
            }

            await ctx.replyWithMarkdown(message);
        } catch (error) {
            await ctx.reply('❌ Gagal mengambil koneksi aktif: ' + error.message);
        }
    }

    /**
     * Handle mikrotik bandwidth
     */
    async handleMikrotikBandwidth(ctx, params = []) {
        try {
            const { params: _, routerConfig } = await mikrotikManager.extractRouterFromParams([...params]);
            await ctx.reply('⏳ Mengambil info bandwidth...' + (routerConfig ? ` dari router ${routerConfig.name}` : ''));
            const interfaceName = 'ether1';
            const traffic = await mikrotikManager.getInterfaceTraffic(interfaceName);

            const rxMbps = (traffic.rx / 1024 / 1024).toFixed(2);
            const txMbps = (traffic.tx / 1024 / 1024).toFixed(2);

            let message = `📊 *Bandwidth Usage (${interfaceName})*\n\n`;
            message += `📥 Download: ${rxMbps} Mbps\n`;
            message += `📤 Upload: ${txMbps} Mbps\n`;
            message += `🔄 Total: ${(parseFloat(rxMbps) + parseFloat(txMbps)).toFixed(2)} Mbps`;

            await ctx.replyWithMarkdown(message);
        } catch (error) {
            await ctx.reply('❌ Gagal mengambil bandwidth: ' + error.message);
        }
    }

    /**
     * Handle mikrotik reboot
     */
    async handleMikrotikReboot(ctx, params = []) {
        const session = await this.checkAuth(ctx);
        if (!session) return;

        try {
            await ctx.reply('⚠️ Fitur reboot MikroTik belum tersedia via bot.');
        } catch (error) {
            await ctx.reply('❌ Terjadi kesalahan: ' + error.message);
        }
    }

    /**
     * Handle /buat_invoice
     */
    async handleBuatInvoice(ctx) {
        const session = await this.checkAuth(ctx);
        if (!session) return;

        if (!telegramAuth.isAdmin(session)) {
            return ctx.reply('❌ Hanya admin yang dapat membuat invoice manual.');
        }

        const userId = ctx.from.id;
        if (telegramManualInvoice.isInWizard(userId)) {
            return ctx.reply('⚠️ Anda sudah memulai proses pembuatan invoice.\n\nKetik /batalkan untuk membatalkan dan mulai ulang.');
        }

        telegramManualInvoice.startSession(userId);
        const invSession = telegramManualInvoice.getSession(userId);
        await telegramManualInvoice.promptNextStep(ctx, invSession);
    }

    async handleDaftar(ctx) {
        const session = await this.checkAuth(ctx);
        if (!session) return;
        telegramRegistration.startSession(ctx.from.id);
        const regSession = telegramRegistration.getSession(ctx.from.id);
        await telegramRegistration.promptNextStep(ctx, regSession);
    }

    async handleBatalkan(ctx) {
        telegramRegistration.cancelSession(ctx.from.id);
        telegramManualInvoice.cancelSession(ctx.from.id);
        await ctx.reply("❌ Proses dibatalkan.");
    }

    async handleSkipPhoto(ctx) {
        const regSession = telegramRegistration.getSession(ctx.from.id);
        if (regSession && regSession.step === 'ktp_photo') {
            await telegramRegistration.handlePhotoInput(ctx, true);
        } else {
            await ctx.reply("ℹ️ Tidak ada proses upload foto yang bisa dilewati.");
        }
    }

    async handleCallbackQuery(ctx) {
        if (!ctx.callbackQuery || !ctx.callbackQuery.data) return;
        const data = ctx.callbackQuery.data;

        try {
            if (data.startsWith('pay_inv_')) {
                const invoiceId = data.split('_')[2];
                // Pastikan ada logic handleProcessPayment / manual flow
                await ctx.reply(`Pembayaran invoice ID ${invoiceId} sedang diproses... (fitur dalam pengembangan)`);
            } else if (data.startsWith('wifi_info_')) {
                const phone = data.split('_')[2];
                await ctx.reply(`Akan menampilkan info wifi untuk ${phone}... (fitur dalam pengembangan)`);
            } else if (data.startsWith('reboot_onu_')) {
                const phone = data.split('_')[2];
                await this.handleOnuRestart(ctx, phone);
            }
            // Panggil answerCbQuery agar loading indicator di tombol hilang
            await ctx.answerCbQuery();
        } catch (error) {
            console.error('Callback query error:', error);
            await ctx.answerCbQuery('Terjadi kesalahan.');
        }
    }
}

module.exports = TelegramCommands;
