const express = require('express');
const crypto = require('crypto');
const fs = require('fs');
const router = express.Router();
const path = require('path');
const multer = require('multer');
const billingManager = require('../config/billing');
const PaymentGatewayManager = require('../config/paymentGateway');
const paymentGateway = new PaymentGatewayManager();
const { getSetting } = require('../config/settingsManager');
const logger = require('../config/logger');
const invoiceBalance = require('../services/invoiceBalance');
const tripayPrefs = require('../services/tripayChannelPrefs');
const { publicApiRateLimit } = require('../middleware/security');
const { toWhatsAppJid } = require('../utils/phone');
const { resolveTrustedClientIp } = require('../utils/ipSecurityUtils');

const paymentProofDir = path.join(__dirname, '../private_uploads/payments');
if (!fs.existsSync(paymentProofDir)) {
    fs.mkdirSync(paymentProofDir, { recursive: true });
}

// Konfigurasi Multer untuk Upload Bukti Transfer (disimpan di folder non-public yang dilindungi uploadAuth)
const storage = multer.diskStorage({
    destination: function (req, file, cb) {
        cb(null, paymentProofDir);
    },
    filename: function (req, file, cb) {
        const safeExt = path.extname(file.originalname).toLowerCase().replace(/[^a-z0-9.]/g, '') || '.jpg';
        const uniqueSuffix = Date.now() + '-' + crypto.randomBytes(6).toString('hex');
        cb(null, 'proof-' + uniqueSuffix + safeExt);
    }
});

const upload = multer({
    storage: storage,
    limits: { fileSize: 10 * 1024 * 1024 }, // 10MB
    fileFilter: (req, file, cb) => {
        const extOk = /\.(jpeg|jpg|png|webp|pdf)$/i.test(path.extname(file.originalname));
        const mimeOk = /^(image\/(jpeg|jpg|png|webp)|application\/pdf)$/i.test(file.mimetype);
        if (mimeOk && extOk) return cb(null, true);
        cb(new Error("Format file harus Gambar (JPG/PNG/WEBP) atau PDF!"));
    }
});

function isQuickPayCustomerAuthorized(req, customerId) {
    if (req.session?.isAdmin) return true;
    if (Number(req.session?.detected_customer_id) === Number(customerId)) return true;
    if (Array.isArray(req.session?.quickPayAllowedCustomerIds) &&
        req.session.quickPayAllowedCustomerIds.includes(Number(customerId))) {
        return true;
    }
    return false;
}

// Helper: Mask customer name
function maskName(name) {
    if (!name) return "***";
    const parts = name.split(' ');
    return parts.map(p => p[0] + "*".repeat(Math.max(0, p.length - 1))).join(' ');
}

/** Tagihan terbuka (tertua dulu) beserta totalnya. Tiap baris hanya sisa bulan itu. */
async function openBill(customerId) {
    const all = await billingManager.getInvoicesByCustomer(customerId);
    const invoices = all
        .filter(inv => invoiceBalance.OPEN_STATUSES.includes(inv.status))
        .sort((a, b) => String(a.due_date).localeCompare(String(b.due_date)) || a.id - b.id)
        .map(inv => ({
            id: inv.id,
            invoice_number: inv.invoice_number,
            amount: invoiceBalance.remaining(inv),
            due_date: inv.due_date,
            status: inv.status,
            package_name: inv.package_name
        }));
    return { invoices, total: invoices.reduce((sum, inv) => sum + inv.amount, 0) };
}

function allowCustomer(req, customerId) {
    if (!req.session) return;
    req.session.quickPayAllowedCustomerIds = req.session.quickPayAllowedCustomerIds || [];
    if (!req.session.quickPayAllowedCustomerIds.includes(Number(customerId))) {
        req.session.quickPayAllowedCustomerIds.push(Number(customerId));
    }
}

/** Bayar satu bulan harus dari yang tertua; bayar semua memakai invoice terbaru sebagai acuan. */
async function checkScope(invoice, scope) {
    const open = await invoiceBalance.openInvoices(billingManager.db, invoice.customer_id);
    const anchor = scope === 'all' ? open[open.length - 1] : open[0];
    if (!anchor || anchor.id !== invoice.id) return { error: 'Daftar tagihan berubah. Silakan cek tagihan lagi.' };
    return { open };
}

// GET: Render Public Payment Portal
router.get('/', async (req, res) => {
    try {
        const companyHeader = getSetting('company_header', 'MediaTech Digital');
        
        const clientIp = resolveTrustedClientIp(req) || '';
        
        let customerId = req.query.id || (req.session ? req.session.detected_customer_id : '') || '';
        
        // Auto-detect via IP if no ID provided (Seamless Detection)
        if (!customerId) {
            logger.info(`[PAY_DETECTION] Attempting auto-detect for IP: ${clientIp}`);

            try {
                const mikrotik = require('../config/mikrotik');
                const activeConns = await mikrotik.getActivePPPoEConnections();
                if (activeConns && activeConns.success && Array.isArray(activeConns.data)) {
                    const match = activeConns.data.find(c => c.address === clientIp);
                    if (match) {
                        logger.info(`[PAY_DETECTION] Found MikroTik match: ${match.name} for IP ${clientIp}`);
                        let customer = await billingManager.getCustomerByPPPoE(match.name);
                        if (!customer) customer = await billingManager.getCustomerByUsername(match.name);
                        
                        if (customer) {
                            customerId = customer.id;
                            if (req.session) req.session.detected_customer_id = customerId;
                            logger.info(`[PAY_DETECTION] Auto-detected Customer ID: ${customerId} (${customer.name})`);
                        }
                    }
                }
            } catch (e) {
                logger.error('Seamless detection error in /pay:', e);
            }
        }

        res.render('public/quick-pay', { companyHeader, customerId, detectedIp: clientIp, prefill: null });
    } catch (error) {
        logger.error('Error rendering quick-pay portal:', error);
        res.status(500).send("Portal sedang dalam pemeliharaan.");
    }
});

// POST: Check Bill by Phone or Username
router.post('/check-bill', publicApiRateLimit, async (req, res) => {
    try {
        const { searchTerm } = req.body;
        if (!searchTerm) return res.json({ success: false, message: 'Masukkan ID/No WA!' });

        let customer = await billingManager.getCustomerByPhone(searchTerm);
        if (!customer) customer = await billingManager.getCustomerByUsername(searchTerm);
        if (!customer && !isNaN(searchTerm)) customer = await billingManager.getCustomerById(parseInt(searchTerm));

        if (!customer) return res.json({ success: false, message: 'Pelanggan tidak ditemukan.' });

        const bill = await openBill(customer.id);
        if (bill.invoices.length === 0) return res.json({ success: false, message: 'Tidak ada tagihan yang belum dibayar.' });

        allowCustomer(req, customer.id);
        res.json({
            success: true,
            customer: { id: customer.id, name: maskName(customer.name) },
            ...bill
        });
    } catch (error) {
        logger.error('Error checking bill:', error);
        res.status(500).json({ success: false, message: 'Gagal mengecek tagihan.' });
    }
});

// POST: Generate Unique Code for Manual Payment
router.post('/generate-unique-code', publicApiRateLimit, async (req, res) => {
    try {
        const { invoice_id } = req.body;
        const invoice = await billingManager.getInvoiceById(invoice_id);
        if (!invoice) return res.json({ success: false, message: 'Tagihan tidak ditemukan.' });
        if (!isQuickPayCustomerAuthorized(req, invoice.customer_id)) {
            return res.status(403).json({ success: false, message: 'Silakan cek tagihan terlebih dahulu.' });
        }
        if (invoice.status === 'paid') {
            return res.status(400).json({ success: false, message: 'Tagihan sudah lunas.' });
        }

        const scope = req.body.scope === 'all' ? 'all' : 'single';
        const check = await checkScope(invoice, scope);
        if (check.error) return res.status(409).json({ success: false, message: check.error });
        const base = await invoiceBalance.payable(billingManager.db, invoice, scope);

        // If already has unique code, reuse it
        if (invoice.unique_code && invoice.unique_code > 0) {
            return res.json({ success: true, unique_code: invoice.unique_code, total: base + invoice.unique_code });
        }

        // Generate cryptographically random 1-999
        const uniqueCode = crypto.randomInt(1, 1000);
        await new Promise((resolve, reject) => {
            billingManager.db.run(
                "UPDATE invoices SET unique_code = ? WHERE id = ?",
                [uniqueCode, invoice_id],
                (err) => err ? reject(err) : resolve()
            );
        });

        res.json({ success: true, unique_code: uniqueCode, total: base + uniqueCode });
    } catch (error) {
        logger.error('Error generating unique code:', error);
        res.status(500).json({ success: false, message: 'Gagal membuat kode unik.' });
    }
});

// POST: Confirm Manual Payment with Proof
router.post('/confirm-manual', publicApiRateLimit, upload.single('payment_proof'), async (req, res) => {
    try {
        const { invoice_id } = req.body;
        const payment_proof = req.file ? req.file.filename : null;

        if (!invoice_id || !payment_proof) {
            if (req.file && req.file.path) fs.unlink(req.file.path, () => {});
            return res.status(400).json({ success: false, message: 'Data konfirmasi tidak lengkap.' });
        }

        const invoice = await billingManager.getInvoiceById(invoice_id);
        if (!invoice) {
            if (req.file && req.file.path) fs.unlink(req.file.path, () => {});
            return res.status(404).json({ success: false, message: 'Tagihan tidak ditemukan.' });
        }

        if (!isQuickPayCustomerAuthorized(req, invoice.customer_id)) {
            if (req.file && req.file.path) fs.unlink(req.file.path, () => {});
            return res.status(403).json({ success: false, message: 'Akses ditolak. Cek tagihan terlebih dahulu.' });
        }

        if (invoice.status === 'paid' || invoice.status === 'pending_verification') {
            if (req.file && req.file.path) fs.unlink(req.file.path, () => {});
            return res.status(400).json({
                success: false,
                message: invoice.status === 'paid' ? 'Tagihan sudah lunas.' : 'Bukti pembayaran sedang menunggu verifikasi admin.'
            });
        }

        const customer = await billingManager.getCustomerById(invoice.customer_id);
        const scope = req.body.scope === 'all' ? 'all' : 'single';
        const check = await checkScope(invoice, scope);
        if (check.error) {
            fs.unlink(req.file.path, () => {});
            return res.status(409).json({ success: false, message: check.error });
        }
        const total = await invoiceBalance.payable(billingManager.db, invoice, scope) + (invoice.unique_code || 0);

        // Atomically transition status only from unpaid/partial to pending_verification
        const changes = await new Promise((resolve, reject) => {
            billingManager.db.run(
                "UPDATE invoices SET payment_proof = ?, status = 'pending_verification', payment_method = 'Manual' WHERE id = ? AND status IN ('unpaid', 'partial', 'partially_paid', 'overdue')",
                [payment_proof, invoice_id],
                function (err) {
                    if (err) reject(err);
                    else resolve(this.changes);
                }
            );
        });

        if (changes === 0) {
            if (req.file && req.file.path) fs.unlink(req.file.path, () => {});
            return res.status(409).json({ success: false, message: 'Status tagihan telah berubah dan tidak dapat dikonfirmasi.' });
        }

        // Bayar semua: bulan lain ikut menunggu verifikasi dengan bukti yang sama, tanpa kode unik tambahan
        if (scope === 'all') {
            for (const other of check.open.filter(row => row.id !== invoice.id)) {
                await new Promise((resolve, reject) => billingManager.db.run(
                    "UPDATE invoices SET payment_proof = ?, status = 'pending_verification', payment_method = 'Manual', unique_code = 0 WHERE id = ? AND status IN ('unpaid', 'partial', 'partially_paid', 'overdue')",
                    [payment_proof, other.id], (err) => err ? reject(err) : resolve()));
            }
        }

        // WhatsApp Notification to Admin
        if (global.whatsappSocket) {
            const message = `*PEMBAYARAN BARU (PORTAL)*\n\nInvoice: #${invoice.invoice_number}${scope === 'all' && check.open.length > 1 ? ` (+${check.open.length - 1} bulan lain)` : ''}\nPelanggan: ${customer.name}\nTotal: Rp ${total.toLocaleString('id-ID')}\n\nSilakan cek dashboard admin untuk verifikasi.`;
            const admins = getSetting('admins', ['6285225849110']);
            for (const admin of admins) {
                const adminJid = toWhatsAppJid(admin);
                if (adminJid) await global.whatsappSocket.sendMessage(adminJid, { text: message });
            }
        }

        res.json({ success: true, message: 'Bukti transfer berhasil diunggah. Menunggu verifikasi admin.' });
    } catch (error) {
        logger.error('Error in confirm-manual:', error);
        res.status(500).json({ success: false, message: 'Terjadi kesalahan sistem saat memproses bukti.' });
    }
});

// GET: Get Available Payment Methods for Gateway
router.get('/payment-methods', async (req, res) => {
    try {
        const methods = await paymentGateway.getAvailablePaymentMethods();
        res.json({ success: true, methods });
    } catch (error) {
        logger.error('Error fetching payment methods:', error);
        res.status(500).json({ success: false, message: 'Gagal mengambil metode pembayaran.' });
    }
});

// GET: Public API for payment methods
router.get('/methods', async (req, res) => {
    try {
        const PaymentGatewayManager = require('../config/paymentGateway');
        const paymentGateway = new PaymentGatewayManager();
        const methods = await paymentGateway.getAvailablePaymentMethods();
        res.json({ success: true, methods });
    } catch (error) {
        logger.error('Error getting public payment methods:', error);
        res.status(500).json({ success: false, message: 'Gagal memuat metode pembayaran.' });
    }
});

// GET: Direct QuickPay by Invoice Number
router.get('/direct/:invoice_number', async (req, res) => {
    try {
        const { invoice_number } = req.params;
        logger.info(`[QUICKPAY-DIRECT] Request for invoice: ${invoice_number}`);

        // 1. Fetch Invoice
        const invoice = await billingManager.getInvoiceByNumber(invoice_number);
        if (!invoice) {
            return res.status(404).render('error', { 
                message: 'Tagihan tidak ditemukan.',
                error: { status: 404 }
            });
        }

        // Lebih dari satu bulan terbuka: biarkan pelanggan memilih satu per satu atau semua
        if (invoice.status !== 'paid') {
            const bill = await openBill(invoice.customer_id);
            if (bill.invoices.length > 1) {
                allowCustomer(req, invoice.customer_id);
                return res.render('public/quick-pay', {
                    companyHeader: getSetting('company_header', 'MediaTech Digital'),
                    customerId: invoice.customer_id,
                    detectedIp: resolveTrustedClientIp(req) || '',
                    prefill: { customer: { id: invoice.customer_id, name: maskName(invoice.customer_name) }, ...bill }
                });
            }
        }

        // 2. Check if already paid
        if (invoice.status === 'paid') {
            const { getSettingsWithCache } = require('../config/settingsManager');
            return res.render('customer/billing/payment-finish', {
                title: 'Pembayaran Berhasil',
                appSettings: getSettingsWithCache(),
                status: 'success',
                message: `Tagihan #${invoice_number} sudah lunas.`,
                order_id: invoice.invoice_number,
                transaction_status: 'SETTLEMENT',
                invoice: invoice
            });
        }

        // 3. Check for existing TriPay transaction and its expiry
        try {
            const txSql = `
                SELECT * FROM payment_gateway_transactions 
                WHERE invoice_id = ? AND gateway = 'tripay' AND status = 'pending'
                ORDER BY created_at DESC LIMIT 1
            `;
            const latestTx = await new Promise((resolve, reject) => {
                billingManager.db.get(txSql, [invoice.id], (err, row) => {
                    if (err) reject(err);
                    else resolve(row);
                });
            });

            if (latestTx && (latestTx.payment_url || latestTx.payment_data)) {
                // Check if it's "expired" (more than 23 hours old, TriPay default is 24h)
                const createdAt = new Date(latestTx.created_at);
                const now = new Date();
                const hoursOld = (now - createdAt) / (1000 * 60 * 60);

                // Transaksi lama dipakai lagi hanya bila nominalnya masih sama
                const expected = await invoiceBalance.payable(billingManager.db, invoice);
                // ...dan channelnya masih channel QuickPay yang dipilih admin
                const sameMethod = String(latestTx.payment_type || '').toUpperCase() === tripayPrefs.quickpayMethod();
                if (hoursOld < 23 && Number(latestTx.amount) === expected && sameMethod) {
                    logger.info(`[QUICKPAY-DIRECT] Using existing transaction for ${invoice_number} (${Math.round(hoursOld)}h old)`);
                    
                    // If we have payment_data, render our local checkout page
                    if (latestTx.gateway === 'tripay' && latestTx.payment_data) {
                        const { getSettingsWithCache } = require('../config/settingsManager');
                        return res.render('public/tripay-checkout', {
                            invoice: invoice,
                            transaction: latestTx,
                            paymentData: tripayPrefs.relabel(JSON.parse(latestTx.payment_data)),
                            appSettings: getSettingsWithCache()
                        });
                    }
                    
                    return res.redirect(latestTx.payment_url);
                }
                logger.info(`[QUICKPAY-DIRECT] Previous transaction for ${invoice_number} is old (${Math.round(hoursOld)}h), generating new one.`);
            }
        } catch (e) {
            logger.error('[QUICKPAY-DIRECT] Error checking existing transaction:', e);
            // Continue to generate new one as fallback
        }

        // 4. Generate TriPay QRIS payment (New or Regenerated)
        logger.info(`[QUICKPAY-DIRECT] Preparing TriPay session for ${invoice_number}`);
        
        const customRef = `INV-${invoice.invoice_number}-T${Math.floor(Date.now() / 1000)}`;
        
        try {
            const result = await billingManager.createOnlinePaymentWithMethod(
                invoice.id, 
                'tripay', 
                tripayPrefs.quickpayMethod(), 
                'invoice', 
                null, 
                customRef
            );
            
            if (result && result.payment_url) {
                logger.info(`[QUICKPAY-DIRECT] Successfully generated transaction: ${customRef}`);
                
                // If we have payment_data, render our local checkout page
                if (result.gateway === 'tripay' && result.payment_data) {
                    const { getSettingsWithCache } = require('../config/settingsManager');
                    return res.render('public/tripay-checkout', {
                        invoice: invoice,
                        transaction: result,
                        paymentData: tripayPrefs.relabel(result.payment_data),
                        appSettings: getSettingsWithCache()
                    });
                }

                return res.redirect(result.payment_url);
            } else {
                throw new Error('Gagal mendapatkan payment_url dari createOnlinePaymentWithMethod');
            }
        } catch (error) {
            logger.error('[QUICKPAY-DIRECT] TriPay generation failed:', error);
            throw error;
        }

    } catch (error) {
        logger.error('[QUICKPAY-DIRECT] Error:', error);
        res.status(500).render('error', {
            message: 'Terjadi kesalahan saat menyiapkan pembayaran.',
            error: process.env.NODE_ENV === 'development' ? error : {}
        });
    }
});

module.exports = router;
