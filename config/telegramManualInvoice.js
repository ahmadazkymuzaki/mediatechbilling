/**
 * Telegram Manual Invoice Wizard
 * Handles step-by-step manual invoice creation via Telegram bot
 */

const { localDate } = require('../utils/billingPeriod');
const { Markup } = require('telegraf');
const billingManager = require('./billing');
const logger = require('./logger');
const dbService = require('../services/dbService');

// In-memory state store: userId -> invoiceState
const invoiceSessions = new Map();

const STEPS = [
    'customer_type',  // Registered or General
    'select_customer', // If registered, search and select
    'general_name',    // If general, input name
    'item_name',       // Loop starts here
    'item_price',
    'item_qty',
    'more_items',      // Loop ends here
    'due_date',
    'notes',
    'confirmation',
    'print_type'       // Thermal or PDF
];

function startSession(userId) {
    const session = { 
        step: 0, 
        data: { 
            items: [],
            total_amount: 0
        } 
    };
    invoiceSessions.set(userId, session);
    return session;
}

function getSession(userId) {
    return invoiceSessions.get(userId);
}

function cancelSession(userId) {
    return invoiceSessions.delete(userId);
}

function isInWizard(userId) {
    return invoiceSessions.has(userId);
}

async function promptNextStep(ctx, session) {
    const step = STEPS[session.step];

    switch (step) {
        case 'customer_type':
            await ctx.replyWithMarkdown(
                `🧾 *BUAT INVOICE MANUAL*\n\nPilih tipe pelanggan:`,
                Markup.inlineKeyboard([
                    [Markup.button.callback('👥 Pelanggan Terdaftar', 'inv_type_reg')],
                    [Markup.button.callback('👤 Pelanggan Umum (Tanpa Akun)', 'inv_type_gen')],
                    [Markup.button.callback('❌ Batalkan', 'inv_batal')]
                ])
            );
            break;

        case 'select_customer':
            await ctx.replyWithMarkdown(
                `🔍 *CARI PELANGGAN*\n\nMasukkan Nama, Username, atau Nomor HP pelanggan yang ingin dicari:\n\n_(Ketik pesan teks)_`
            );
            break;

        case 'general_name':
            await ctx.replyWithMarkdown(
                `👤 *NAMA PELANGGAN*\n\nMasukkan nama pelanggan umum:\n\n_(Ketik pesan teks)_`
            );
            break;

        case 'item_name':
            await ctx.replyWithMarkdown(
                `📦 *ITEM #${session.data.items.length + 1}*\n\nMasukkan nama item/barang/layanan:`
            );
            break;

        case 'item_price':
            await ctx.replyWithMarkdown(
                `💰 *HARGA ITEM*\n\nMasukkan harga unit (angka saja):\n_Contoh: 150000_`
            );
            break;

        case 'item_qty':
            await ctx.replyWithMarkdown(
                `🔢 *JUMLAH (QTY)*\n\nMasukkan jumlah/quantity:\n_Default: 1_`
            );
            break;

        case 'more_items':
            await ctx.replyWithMarkdown(
                `➕ *TAMBAH ITEM LAGI?*\n\nApakah ada item lain yang ingin ditambahkan?`,
                Markup.inlineKeyboard([
                    [Markup.button.callback('➕ Tambah Item', 'inv_item_add')],
                    [Markup.button.callback('✅ Selesai (Lanjut)', 'inv_item_done')],
                    [Markup.button.callback('❌ Batalkan', 'inv_batal')]
                ])
            );
            break;

        case 'due_date':
            const today = localDate(new Date());
            await ctx.replyWithMarkdown(
                `📅 *TANGGAL JATUH TEMPO*\n\nMasukkan tanggal jatuh tempo (YYYY-MM-DD):\n_Contoh: ${today}_\n\nAtau pilih opsi cepat:`,
                Markup.inlineKeyboard([
                    [Markup.button.callback('🕒 Hari Ini', `inv_date_${today}`)],
                    [Markup.button.callback('🕒 Besok', `inv_date_tomorrow`)],
                    [Markup.button.callback('❌ Batalkan', 'inv_batal')]
                ])
            );
            break;

        case 'notes':
            await ctx.replyWithMarkdown(
                `📝 *CATATAN (OPTIONAL)*\n\nMasukkan catatan untuk invoice ini:\n\n_(Gunakan /skip jika tidak ada catatan)_`
            );
            break;

        case 'confirmation':
            await showConfirmation(ctx, session);
            break;

        case 'print_type':
            await ctx.replyWithMarkdown(
                `🖨️ *INVOICE BERHASIL DIBUAT*\n\nSilakan pilih metode cetak:`,
                Markup.inlineKeyboard([
                    [Markup.button.callback('📄 Cetak PDF (Document)', 'inv_print_pdf')],
                    [Markup.button.callback('🧾 Struk Thermal (Teks)', 'inv_print_thermal')],
                    [Markup.button.callback('✅ Selesai', 'inv_done')]
                ])
            );
            break;
    }
}

async function showConfirmation(ctx, session) {
    const d = session.data;
    let itemList = "";
    d.items.forEach((item, i) => {
        itemList += `${i + 1}. ${item.description} (${item.quantity} x ${Math.round(item.price).toLocaleString('id-ID')}) = Rp ${Math.round(item.total).toLocaleString('id-ID')}\n`;
    });

    const msg =
        `✅ *KONFIRMASI INVOICE MANUAL*\n\n` +
        `👤 Pelanggan: *${d.customer_name || d.non_customer_name}*\n` +
        `📅 Jatuh Tempo: *${d.due_date}*\n` +
        `📝 Catatan: *${d.notes || '-'}*\n\n` +
        `📦 *DAFTAR ITEM:*\n${itemList}\n` +
        `───────────────\n` +
        `💰 *TOTAL: Rp ${Math.round(d.total_amount).toLocaleString('id-ID')}*\n\n` +
        `Apakah data sudah benar?`;

    await ctx.replyWithMarkdown(msg, Markup.inlineKeyboard([
        [
            Markup.button.callback('✅ SIMPAN', 'inv_confirm_save'),
            Markup.button.callback('❌ BATAL', 'inv_batal')
        ]
    ]));
}

async function handleTextInput(ctx) {
    const userId = ctx.from.id;
    const session = getSession(userId);
    if (!session) return false;

    const text = ctx.message.text;
    const step = STEPS[session.step];

    // Intercept cancel/commands
    if (text === '/batalkan' || text === '/batal') {
        cancelSession(userId);
        await ctx.reply('❌ Pembuatan invoice dibatalkan.');
        return true;
    }

    if (text.startsWith('/') && text !== '/skip') {
        await ctx.reply('⚠️ Anda sedang dalam proses pembuatan invoice. Ketik /batalkan untuk keluar.');
        return true;
    }

    switch (step) {
        case 'select_customer': {
            if (text.length < 3) {
                await ctx.reply('❌ Pencarian minimal 3 karakter:');
                return true;
            }
            const search = `%${text}%`;
            const customers = await dbService.dbAll(
                'SELECT id, name, username, phone FROM customers WHERE name LIKE ? OR username LIKE ? OR phone LIKE ? LIMIT 8',
                [search, search, search]
            );

            if (customers.length === 0) {
                await ctx.reply('❌ Pelanggan tidak ditemukan. Masukkan kata kunci lain:');
                return true;
            }

            const buttons = customers.map(c => [
                Markup.button.callback(`👤 ${c.name} (${c.phone || c.username})`, `inv_sel_cust_${c.id}`)
            ]);
            buttons.push([Markup.button.callback('❌ Batalkan', 'inv_batal')]);

            await ctx.replyWithMarkdown(`🔍 *Hasil Pencarian:*`, Markup.inlineKeyboard(buttons));
            return true;
        }

        case 'general_name':
            if (text.length < 3) {
                await ctx.reply('❌ Nama terlalu pendek:');
                return true;
            }
            session.data.non_customer_name = text;
            session.data.customer_id = null;
            session.step = STEPS.indexOf('item_name');
            break;

        case 'item_name':
            if (text.length < 2) {
                await ctx.reply('❌ Nama item terlalu pendek:');
                return true;
            }
            session._currentItem = { description: text };
            session.step++;
            break;

        case 'item_price': {
            const price = parseInt(text.replace(/\D/g, ''));
            if (isNaN(price) || price <= 0) {
                await ctx.reply('❌ Masukkan angka harga yang valid:');
                return true;
            }
            session._currentItem.price = price;
            session.step++;
            break;
        }

        case 'item_qty': {
            let qty = parseInt(text.replace(/\D/g, ''));
            if (isNaN(qty) || qty <= 0) qty = 1;
            session._currentItem.quantity = qty;
            session._currentItem.total = session._currentItem.price * qty;
            
            session.data.items.push(session._currentItem);
            session.data.total_amount += session._currentItem.total;
            session.step++;
            break;
        }

        case 'due_date':
            if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) {
                await ctx.reply('❌ Format salah. Gunakan YYYY-MM-DD:');
                return true;
            }
            session.data.due_date = text;
            session.step++;
            break;

        case 'notes':
            session.data.notes = text.toLowerCase() === '/skip' ? '' : text;
            session.step++;
            break;

        default:
            return true;
    }

    await promptNextStep(ctx, session);
    return true;
}

async function handleCallback(ctx, data) {
    const userId = ctx.from.id;
    const session = getSession(userId);
    if (!session && !data.startsWith('inv_')) return false;

    if (data === 'inv_batal') {
        cancelSession(userId);
        await ctx.editMessageText('❌ Pembuatan invoice dibatalkan.');
        return true;
    }

    if (data === 'inv_done') {
        cancelSession(userId);
        await ctx.editMessageText('✅ Selesai.');
        return true;
    }

    if (!session) return true;

    if (data === 'inv_type_reg') {
        session.step = STEPS.indexOf('select_customer');
        await ctx.editMessageText('🔍 *Mode: Pelanggan Terdaftar*', { parse_mode: 'Markdown' });
        await promptNextStep(ctx, session);
        return true;
    }

    if (data === 'inv_type_gen') {
        session.step = STEPS.indexOf('general_name');
        await ctx.editMessageText('👤 *Mode: Pelanggan Umum*', { parse_mode: 'Markdown' });
        await promptNextStep(ctx, session);
        return true;
    }

    if (data.startsWith('inv_sel_cust_')) {
        const custId = parseInt(data.replace('inv_sel_cust_', ''));
        const customer = await dbService.dbGet('SELECT id, name FROM customers WHERE id = ?', [custId]);
        if (!customer) {
            await ctx.answerCbQuery('❌ Pelanggan tidak ditemukan');
            return true;
        }
        session.data.customer_id = customer.id;
        session.data.customer_name = customer.name;
        session.step = STEPS.indexOf('item_name');
        await ctx.editMessageText(`✅ Pelanggan: *${customer.name}*`, { parse_mode: 'Markdown' });
        await promptNextStep(ctx, session);
        return true;
    }

    if (data === 'inv_item_add') {
        session.step = STEPS.indexOf('item_name');
        await ctx.editMessageText('➕ Menambah item baru...');
        await promptNextStep(ctx, session);
        return true;
    }

    if (data === 'inv_item_done') {
        session.step = STEPS.indexOf('due_date');
        await ctx.editMessageText(`📦 Total ${session.data.items.length} item ditambahkan.`);
        await promptNextStep(ctx, session);
        return true;
    }

    if (data.startsWith('inv_date_')) {
        let dateVal = data.replace('inv_date_', '');
        if (dateVal === 'tomorrow') {
            const tmr = new Date();
            tmr.setDate(tmr.getDate() + 1);
            dateVal = localDate(tmr);
        }
        session.data.due_date = dateVal;
        session.step = STEPS.indexOf('notes');
        await ctx.editMessageText(`📅 Jatuh tempo: *${dateVal}*`, { parse_mode: 'Markdown' });
        await promptNextStep(ctx, session);
        return true;
    }

    if (data === 'inv_confirm_save') {
        await ctx.editMessageText('⏳ Menyimpan invoice...');
        const invoice = await saveInvoice(ctx, session);
        if (invoice) {
            session.data.saved_invoice_id = invoice.id;
            session.step = STEPS.indexOf('print_type');
            await promptNextStep(ctx, session);
        } else {
            cancelSession(userId);
        }
        return true;
    }

    if (data === 'inv_print_pdf') {
        await generateAndSendPDF(ctx, session.data.saved_invoice_id);
        // Don't cancel immediately let them choose thermal too if they want
        await ctx.answerCbQuery('✅ PDF terkirim');
        return true;
    }

    if (data === 'inv_print_thermal') {
        await generateAndSendThermal(ctx, session.data.saved_invoice_id);
        await ctx.answerCbQuery('✅ Struk terkirim');
        return true;
    }

    return false;
}

async function saveInvoice(ctx, session) {
    const d = session.data;
    try {
        const invoiceData = {
            customer_id: d.customer_id,
            non_customer_name: d.non_customer_name,
            amount: d.total_amount,
            due_date: d.due_date,
            items: JSON.stringify(d.items),
            notes: d.notes,
            invoice_type: 'manual'
        };

        const result = await billingManager.createManualInvoice(invoiceData);
        await ctx.reply(`✅ Invoice *#${result.invoice_number}* berhasil dibuat!`, { parse_mode: 'Markdown' });
        return result;
    } catch (err) {
        logger.error('Error saving manual invoice via Telegram:', err);
        await ctx.reply(`❌ Gagal menyimpan: ${err.message}`);
        return null;
    }
}

async function generateAndSendPDF(ctx, invoiceId) {
    const pdfReportService = require('../services/pdfReportService');
    const fs = require('fs');
    const path = require('path');

    try {
        await ctx.reply('⏳ Men-generate PDF...');
        const invoice = await billingManager.getInvoiceById(invoiceId);
        
        if (invoice.items && typeof invoice.items === 'string') {
            invoice.items = JSON.parse(invoice.items);
        }

        const fileName = `Invoice_${invoice.invoice_number}.pdf`;
        const tempPath = path.join(__dirname, '../temp', fileName);
        
        if (!fs.existsSync(path.join(__dirname, '../temp'))) {
            fs.mkdirSync(path.join(__dirname, '../temp'), { recursive: true });
        }

        await pdfReportService.generateInvoicePDF(invoice, tempPath);

        await ctx.replyWithDocument({
            source: fs.readFileSync(tempPath),
            filename: fileName
        }, {
            caption: `📄 Invoice *#${invoice.invoice_number}*`,
            parse_mode: 'Markdown'
        });

        setTimeout(() => { if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath); }, 30000);
    } catch (err) {
        logger.error('Telegram PDF generation error:', err);
        await ctx.reply(`❌ Gagal cetak PDF: ${err.message}`);
    }
}

async function generateAndSendThermal(ctx, invoiceId) {
    try {
        const invoice = await billingManager.getInvoiceById(invoiceId);
        const { getSetting } = require('./settingsManager');
        const header = getSetting('company_header', 'BILLING SYSTEM');
        
        if (invoice.items && typeof invoice.items === 'string') {
            invoice.items = JSON.parse(invoice.items);
        }

        let msg = `*${header}*\n`;
        msg += `────────────────\n`;
        msg += `No: #${invoice.invoice_number}\n`;
        msg += `Tgl: ${new Date(invoice.created_at).toLocaleDateString('id-ID')}\n`;
        msg += `Pel: ${invoice.customer_name || invoice.non_customer_name}\n`;
        msg += `────────────────\n`;
        
        invoice.items.forEach(item => {
            msg += `${item.description}\n`;
            msg += ` ${item.quantity} x ${Math.round(item.price).toLocaleString('id-ID')} = ${Math.round(item.total).toLocaleString('id-ID')}\n`;
        });

        msg += `────────────────\n`;
        msg += `*TOTAL: Rp ${Math.round(invoice.amount).toLocaleString('id-ID')}*\n`;
        msg += `────────────────\n`;
        msg += `_Terima kasih atas pembayarannya._`;

        await ctx.replyWithMarkdown(msg);
    } catch (err) {
        logger.error('Telegram Thermal generation error:', err);
        await ctx.reply(`❌ Gagal cetak Thermal: ${err.message}`);
    }
}

module.exports = {
    isInWizard,
    startSession,
    cancelSession,
    promptNextStep,
    handleTextInput,
    handleCallback,
    getSession
};
