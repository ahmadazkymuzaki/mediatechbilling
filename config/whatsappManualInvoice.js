/**
 * WhatsApp Manual Invoice Wizard
 * Handles step-by-step manual invoice creation via WhatsApp
 */

const { localDate } = require('../utils/billingPeriod');
const path = require('path');
const fs = require('fs');
const billingManager = require('./billing');
const logger = require('./logger');

// In-memory state store: remoteJid -> invoiceState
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

function startSession(jid) {
    const session = { 
        step: 0, 
        data: { 
            items: [],
            total_amount: 0
        } 
    };
    invoiceSessions.set(jid, session);
    return session;
}

function getSession(jid) {
    return invoiceSessions.get(jid);
}

function cancelSession(jid) {
    return invoiceSessions.delete(jid);
}

function isInWizard(jid) {
    return invoiceSessions.has(jid);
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

async function promptNextStep(sock, jid, session) {
    const step = STEPS[session.step];

    switch (step) {
        case 'customer_type':
            await sendFormatted(sock, jid,
                `🧾 *BUAT INVOICE MANUAL*\n\nPilih tipe pelanggan:\n1. *Pelanggan Terdaftar* (Cari di sistem)\n2. *Pelanggan Umum* (Input nama manual)\n\nKetik nomor pilihan Anda:`
            );
            break;

        case 'select_customer':
            await sendFormatted(sock, jid,
                `🔍 *CARI PELANGGAN*\n\nMasukkan Nama, Username, atau Nomor HP pelanggan yang ingin dicari:`
            );
            break;

        case 'general_name':
            await sendFormatted(sock, jid,
                `👤 *NAMA PELANGGAN*\n\nMasukkan nama pelanggan umum:`
            );
            break;

        case 'item_name':
            await sendFormatted(sock, jid,
                `📦 *ITEM #${session.data.items.length + 1}*\n\nMasukkan nama item/barang/layanan:`
            );
            break;

        case 'item_price':
            await sendFormatted(sock, jid,
                `💰 *HARGA ITEM*\n\nMasukkan harga unit (angka saja):\n_Contoh: 150000_`
            );
            break;

        case 'item_qty':
            await sendFormatted(sock, jid,
                `🔢 *JUMLAH (QTY)*\n\nMasukkan jumlah/quantity:\n_Default: 1_`
            );
            break;

        case 'more_items':
            await sendFormatted(sock, jid,
                `➕ *TAMBAH ITEM LAGI?*\n\nApakah ada item lain yang ingin ditambahkan?\n1. *Ya* (Tambah item baru)\n2. *Selesai* (Lanjut ke tahap akhir)\n\nKetik nomor pilihan Anda:`
            );
            break;

        case 'due_date':
            const today = localDate(new Date());
            await sendFormatted(sock, jid,
                `📅 *TANGGAL JATUH TEMPO*\n\nMasukkan tanggal jatuh tempo (YYYY-MM-DD):\n_Contoh: ${today}_\n\nKetik *0* untuk hari ini.`
            );
            break;

        case 'notes':
            await sendFormatted(sock, jid,
                `📝 *CATATAN (OPTIONAL)*\n\nMasukkan catatan untuk invoice ini atau ketik *skip* untuk melewati:`
            );
            break;

        case 'confirmation':
            await showConfirmation(sock, jid, session);
            break;

        case 'print_type':
            await sendFormatted(sock, jid,
                `🖨️ *INVOICE BERHASIL DIBUAT*\n\nSilakan pilih metode cetak:\n1. *Cetak PDF* (Document)\n2. *Struk Thermal* (Teks/Thermal)\n\nKetik nomor pilihan Anda:`
            );
            break;
    }
}

async function showConfirmation(sock, jid, session) {
    const d = session.data;
    let itemList = "";
    d.items.forEach((item, i) => {
        itemList += `${i + 1}. ${item.description} (${item.quantity} x ${Math.round(item.price).toLocaleString('id-ID')}) = Rp ${Math.round(item.total).toLocaleString('id-ID')}\n`;
    });

    const msg =
        `✅ *KONFIRMASI INVOICE*\n\n` +
        `👤 Pelanggan: *${d.customer_name || d.non_customer_name}*\n` +
        `📅 Jatuh Tempo: *${d.due_date}*\n` +
        `📝 Catatan: *${d.notes || '-'}*\n\n` +
        `📦 *DAFTAR ITEM:*\n${itemList}\n` +
        `───────────────\n` +
        `💰 *TOTAL: Rp ${Math.round(d.total_amount).toLocaleString('id-ID')}*\n\n` +
        `Ketik *SIMPAN* untuk membuat invoice, atau *BATAL* untuk membatalkan.`;

    await sendFormatted(sock, jid, msg);
}

async function handleMessage(sock, message) {
    const jid = message.key.remoteJid;
    const session = getSession(jid);
    if (!session) return false;

    let text = "";
    if (message.message?.conversation) text = message.message.conversation;
    else if (message.message?.extendedTextMessage) text = message.message.extendedTextMessage.text;

    const command = text.trim().toLowerCase();
    if (command === 'batal') {
        cancelSession(jid);
        await sock.sendMessage(jid, { text: '❌ Pembuatan invoice dibatalkan.' });
        return true;
    }

    const step = STEPS[session.step];

    switch (step) {
        case 'customer_type':
            if (text === '1') {
                session.step = STEPS.indexOf('select_customer');
            } else if (text === '2') {
                session.step = STEPS.indexOf('general_name');
            } else {
                return await sock.sendMessage(jid, { text: '⚠️ Pilih nomor 1 atau 2:' });
            }
            break;

        case 'select_customer': {
            if (text.length < 3) return await sock.sendMessage(jid, { text: '❌ Pencarian minimal 3 karakter:' });
            
            // Search customers
            const dbService = require('../services/dbService');
            const search = `%${text}%`;
            const customers = await dbService.dbAll(
                'SELECT id, name, username, phone FROM customers WHERE name LIKE ? OR username LIKE ? OR phone LIKE ? LIMIT 5',
                [search, search, search]
            );

            if (customers.length === 0) {
                return await sock.sendMessage(jid, { text: '❌ Pelanggan tidak ditemukan. Masukkan kata kunci lain atau ketik *batal*:' });
            }

            if (customers.length === 1 && text.toLowerCase() === customers[0].name.toLowerCase()) {
                // Auto select if exact match and only one
                session.data.customer_id = customers[0].id;
                session.data.customer_name = customers[0].name;
                session.step = STEPS.indexOf('item_name');
            } else {
                let list = `🔍 *PILIH PELANGGAN (Ketik Nomor)*:\n\n`;
                customers.forEach((c, i) => {
                    list += `${i + 1}. *${c.name}* (${c.phone})\n`;
                });
                session._tempCustomers = customers;
                session.step = 99; // Temporary state for selection
                return await sock.sendMessage(jid, { text: list });
            }
            break;
        }

        case 'general_name':
            if (text.length < 3) return await sock.sendMessage(jid, { text: '❌ Nama terlalu pendek:' });
            session.data.non_customer_name = text;
            session.data.customer_id = null;
            session.step = STEPS.indexOf('item_name');
            break;

        case 'item_name':
            if (text.length < 2) return await sock.sendMessage(jid, { text: '❌ Nama item terlalu pendek:' });
            session._currentItem = { description: text };
            session.step++;
            break;

        case 'item_price': {
            const price = parseInt(text.replace(/\D/g, ''));
            if (isNaN(price) || price <= 0) return await sock.sendMessage(jid, { text: '❌ Masukkan angka harga yang valid:' });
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

        case 'more_items':
            if (text === '1') {
                session.step = STEPS.indexOf('item_name');
            } else if (text === '2') {
                session.step = STEPS.indexOf('due_date');
            } else {
                return await sock.sendMessage(jid, { text: '⚠️ Pilih nomor 1 atau 2:' });
            }
            break;

        case 'due_date':
            if (text === '0') {
                session.data.due_date = localDate(new Date());
            } else {
                if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) return await sock.sendMessage(jid, { text: '❌ Format salah. Gunakan YYYY-MM-DD atau ketik 0:' });
                session.data.due_date = text;
            }
            session.step++;
            break;

        case 'notes':
            session.data.notes = text.toLowerCase() === 'skip' ? '' : text;
            session.step++;
            break;

        case 'confirmation':
            if (command === 'simpan') {
                const invoice = await saveInvoice(sock, jid, session);
                if (invoice) {
                    session.data.saved_invoice_id = invoice.id;
                    session.step++; // Move to print_type
                } else {
                    return true; // Error already handled in saveInvoice
                }
            } else {
                return await sock.sendMessage(jid, { text: '⚠️ Ketik *SIMPAN* atau *BATAL*:' });
            }
            break;

        case 'print_type':
            if (text === '1') {
                await generateAndSendPDF(sock, jid, session.data.saved_invoice_id);
                cancelSession(jid);
                return true;
            } else if (text === '2') {
                await generateAndSendThermal(sock, jid, session.data.saved_invoice_id);
                cancelSession(jid);
                return true;
            } else {
                return await sock.sendMessage(jid, { text: '⚠️ Pilih nomor 1 atau 2:' });
            }
            break;

        case 99: { // Selection handler
            const choice = parseInt(text);
            const customers = session._tempCustomers || [];
            if (isNaN(choice) || choice < 1 || choice > customers.length) {
                return await sock.sendMessage(jid, { text: `❌ Pilihan tidak valid (1-${customers.length}):` });
            }
            const c = customers[choice - 1];
            session.data.customer_id = c.id;
            session.data.customer_name = c.name;
            session.step = STEPS.indexOf('item_name');
            break;
        }

        default:
            return false;
    }

    await promptNextStep(sock, jid, session);
    return true;
}

async function saveInvoice(sock, jid, session) {
    const d = session.data;
    try {
        await sock.sendMessage(jid, { text: '⏳ Menyimpan invoice...' });
        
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
        return result;
    } catch (err) {
        logger.error('Error saving manual invoice via WA:', err);
        await sock.sendMessage(jid, { text: `❌ Gagal menyimpan: ${err.message}` });
        return null;
    }
}

async function generateAndSendPDF(sock, jid, invoiceId) {
    const pdfReportService = require('../services/pdfReportService');
    const fs = require('fs');
    const path = require('path');

    try {
        await sock.sendMessage(jid, { text: '⏳ Men-generate PDF...' });
        const invoice = await billingManager.getInvoiceById(invoiceId);
        
        if (invoice.items && typeof invoice.items === 'string') {
            invoice.items = JSON.parse(invoice.items);
        }

        const fileName = `Invoice_${invoice.invoice_number}.pdf`;
        const tempPath = path.join(__dirname, '../temp', fileName);
        
        if (!fs.existsSync(path.join(__dirname, '../temp'))) fs.mkdirSync(path.join(__dirname, '../temp'));

        await pdfReportService.generateInvoicePDF(invoice, tempPath);

        await sock.sendMessage(jid, {
            document: fs.readFileSync(tempPath),
            mimetype: 'application/pdf',
            fileName: fileName,
            caption: `📄 Invoice ${invoice.invoice_number}`
        });

        setTimeout(() => { if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath); }, 10000);
    } catch (err) {
        logger.error('PDF generation error:', err);
        await sock.sendMessage(jid, { text: `❌ Gagal cetak PDF: ${err.message}` });
    }
}

async function generateAndSendThermal(sock, jid, invoiceId) {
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

        await sock.sendMessage(jid, { text: msg });
    } catch (err) {
        logger.error('Thermal generation error:', err);
        await sock.sendMessage(jid, { text: `❌ Gagal cetak Thermal: ${err.message}` });
    }
}

module.exports = {
    isInWizard,
    startSession,
    handleMessage
};
