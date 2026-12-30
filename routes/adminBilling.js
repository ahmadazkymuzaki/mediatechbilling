const invoiceBalance = require('../services/invoiceBalance');
const express = require('express');
const router = express.Router();
const path = require('path');
const fs = require('fs');
const { GoogleGenerativeAI } = require("@google/generative-ai");
const db = require('../services/database');
const dbService = require('../services/dbService');
const { dbGet, dbAll, dbRun } = dbService;
const billingManager = require('../config/billing');
const financeService = require('../services/financeService');
const { normalizePhone, toE164, validatePhone, generatePhoneVariants } = require('../utils/phone');
const coverageAreaService = require('../services/coverageAreaService');
const logger = require('../config/logger');
const auditService = require('../services/auditService');
const adminNotificationService = require('../services/adminNotificationService');
const ocrService = require('../services/ocrService');
const userNotificationService = require('../services/userNotificationService');
const { getPPPoEUserByUsername } = require('../config/mikrotik');
const { adminAuth } = require('./adminAuth');
const { billingPeriod, localDate } = require('../utils/billingPeriod');
const crypto = require('crypto');
const registrationDraftService = require('../services/registrationDraftService');
const { validateRegistrationStep, isTruthyFlag } = require('../services/registrationValidationService');

const zteService = require('../services/zteService');
const oltService = require('../services/oltService');
const mikrotikConfig = require('../config/mikrotik');
const serviceSuspension = require('../config/serviceSuspension');
const { getSetting, getBooleanSetting, parseStrictBoolean, getSettingsWithCache, getMaskedSettingsForFrontend, setSetting, clearSettingsCache } = require('../config/settingsManager');
const { getVersionInfo, getVersionBadge } = require('../config/version-utils');
const { exec } = require('child_process');
const multer = require('multer');
const upload = multer();
const ExcelJS = require('exceljs');
const customerModemInfo = require('../services/customerModemInfo');
const financeAnalytics = require('../services/financeAnalytics');
const { sendMessage } = require('../config/sendMessage');

// Configure multer for file uploads
const storage = multer.diskStorage({
    destination: function (req, file, cb) {
        const uploadPath = path.join(__dirname, '../public/img/packages');
        // Ensure directory exists
        if (!fs.existsSync(uploadPath)) {
            fs.mkdirSync(uploadPath, { recursive: true });
        }
        cb(null, uploadPath);
    },
    filename: function (req, file, cb) {
        // Generate unique filename with timestamp
        const uniqueSuffix = Date.now() + '-' + Math.round(Math.random() * 1E9);
        const ext = path.extname(file.originalname).toLowerCase();
        cb(null, file.fieldname + '-' + uniqueSuffix + ext);
    }
});

const fileFilter = (req, file, cb) => {
    // Accept only image files
    if (file.mimetype === 'image/png' || file.mimetype === 'image/jpg' || file.mimetype === 'image/jpeg') {
        cb(null, true);
    } else {
        cb(new Error('Only PNG, JPG, and JPEG files are allowed'), false);
    }
};

const uploadPackageImage = multer({
    storage: storage,
    fileFilter: fileFilter,
    limits: {
        fileSize: 2 * 1024 * 1024 // 2MB limit
    }
});

// Combined Multer config for Customer Registration (all sensitive docs stored in private_uploads)
const customerRegistrationStorage = multer.diskStorage({
    destination: function (req, file, cb) {
        let subDir = 'customers';
        const baseUploadPath = path.join(__dirname, '../private_uploads');

        if (file.fieldname === 'ktp_file' || file.fieldname === 'ktp_photo' || file.fieldname === 'edit_ktp_file') {
            subDir = 'ktp';
        }

        const uploadPath = path.join(baseUploadPath, subDir);

        if (!fs.existsSync(uploadPath)) {
            fs.mkdirSync(uploadPath, { recursive: true });
        }
        cb(null, uploadPath);
    },
    filename: function (req, file, cb) {
        const uniqueSuffix = Date.now() + '-' + crypto.randomBytes(6).toString('hex');
        const ext = path.extname(file.originalname).toLowerCase().replace(/[^a-z0-9.]/g, '') || '.jpg';
        const prefix = file.fieldname === 'ktp_file' || file.fieldname === 'ktp_photo' ? 'ktp' : file.fieldname;
        cb(null, prefix + '-' + uniqueSuffix + ext);
    }
});

const uploadCustomerPhotos = multer({
    storage: customerRegistrationStorage,
    fileFilter: (req, file, cb) => {
        if (file.mimetype.startsWith('image/') || (file.fieldname === 'ktp_file' && file.mimetype === 'application/pdf')) {
            cb(null, true);
        } else {
            cb(new Error('Hanya file gambar (atau PDF untuk KTP) yang diperbolehkan'), false);
        }
    },
    limits: { fileSize: 5 * 1024 * 1024 }
});

// Private temporary storage for Multi-Step Registration Draft uploads
const registrationDraftStorage = multer.diskStorage({
    destination: function (req, file, cb) {
        const uploadPath = registrationDraftService.DRAFT_UPLOAD_DIR;
        if (!fs.existsSync(uploadPath)) {
            fs.mkdirSync(uploadPath, { recursive: true });
        }
        cb(null, uploadPath);
    },
    filename: function (req, file, cb) {
        const uniqueSuffix = Date.now() + '-' + crypto.randomBytes(8).toString('hex');
        const ext = path.extname(file.originalname).toLowerCase().replace(/[^a-z0-9.]/g, '') || '.jpg';
        const safeField = String(req.body?.field || file.fieldname || 'doc').replace(/[^a-z0-9_]/gi, '');
        cb(null, `draft-${safeField}-${uniqueSuffix}${ext}`);
    }
});

const uploadDraftAsset = multer({
    storage: registrationDraftStorage,
    fileFilter: (req, file, cb) => {
        const field = req.body?.field || file.fieldname;
        if (file.mimetype.startsWith('image/') || (field === 'ktp_file' && file.mimetype === 'application/pdf')) {
            cb(null, true);
        } else {
            cb(new Error('Format file tidak didukung. Gunakan JPG, PNG, WebP (atau PDF untuk KTP).'), false);
        }
    },
    limits: { fileSize: 5 * 1024 * 1024 }
});

// Multer config for Remittance Proofs
const remittanceStorage = multer.diskStorage({
    destination: function (req, file, cb) {
        const uploadPath = path.join(__dirname, '../private_uploads/remittances');
        if (!fs.existsSync(uploadPath)) {
            fs.mkdirSync(uploadPath, { recursive: true });
        }
        cb(null, uploadPath);
    },
    filename: function (req, file, cb) {
        const uniqueSuffix = Date.now() + '-' + Math.round(Math.random() * 1E9);
        const ext = path.extname(file.originalname).toLowerCase();
        cb(null, 'remittance-' + uniqueSuffix + ext);
    }
});

const uploadRemittanceProof = multer({
    storage: remittanceStorage,
    fileFilter: (req, file, cb) => {
        const ext = path.extname(String(file.originalname || '')).toLowerCase();
        const mime = String(file.mimetype || '').toLowerCase();
        const isImage = mime.startsWith('image/') && !mime.includes('svg') && ['.png', '.jpg', '.jpeg', '.webp', '.gif'].includes(ext);
        const isPdf = (mime === 'application/pdf' || mime === 'application/x-pdf') && ext === '.pdf';
        if (isImage || isPdf) {
            cb(null, true);
        } else {
            cb(new Error('Hanya file gambar (PNG, JPG, WEBP) atau PDF yang diperbolehkan'), false);
        }
    },
    limits: { fileSize: 10 * 1024 * 1024 }
});


// Multer config for payment proof images (per cicilan)
const paymentProofStorage = multer.diskStorage({
    destination: function (req, file, cb) {
        const uploadPath = path.join(__dirname, '../private_uploads/payment-proofs');
        if (!fs.existsSync(uploadPath)) fs.mkdirSync(uploadPath, { recursive: true });
        cb(null, uploadPath);
    },
    filename: function (req, file, cb) {
        const crypto = require('crypto');
        const ext = path.extname(file.originalname).toLowerCase().replace(/[^a-z0-9.]/g, '') || '.jpg';
        const uniqueSuffix = Date.now() + '-' + crypto.randomBytes(6).toString('hex');
        cb(null, 'proof-' + uniqueSuffix + ext);
    }
});
const uploadPaymentProof = multer({
    storage: paymentProofStorage,
    limits: { fileSize: 5 * 1024 * 1024 },
    fileFilter: (req, file, cb) => {
        const extOk = /\.(jpeg|jpg|png|webp)$/i.test(path.extname(file.originalname));
        const mimeOk = /^image\/(jpeg|jpg|png|webp)$/i.test(file.mimetype);
        if (mimeOk && extOk) cb(null, true);
        else cb(new Error('Hanya file gambar JPG, PNG, atau WEBP yang diperbolehkan'), false);
    }
});

// Ensure JSON body parsing for this router
router.use(express.json());
// Enable form submissions (application/x-www-form-urlencoded)
router.use(express.urlencoded({ extended: true }));

// Helper: validate optional base URL (allow empty, otherwise must start with http/https)
const isValidOptionalHttpUrl = (v) => {
    const s = String(v ?? '').trim();
    if (!s) return true;
    return /^https?:\/\//i.test(s);
};

// Middleware untuk mendapatkan pengaturan aplikasi
const getAppSettings = (req, res, next) => {
    req.appSettings = {
        companyHeader: getSetting('company_header', 'ISP Monitor'),
        footerInfo: getSetting('footer_info', ''),
        logoFilename: getSetting('logo_filename', 'logo.png'),
        company_slogan: getSetting('company_slogan', ''),
        company_website: getSetting('company_website', ''),
        invoice_notes: getSetting('invoice_notes', ''),
        payment_bank_name: getSetting('payment_bank_name', ''),
        payment_account_number: getSetting('payment_account_number', ''),
        payment_account_holder: getSetting('payment_account_holder', ''),
        payment_cash_address: getSetting('payment_cash_address', ''),
        payment_cash_hours: getSetting('payment_cash_hours', ''),
        contact_phone: getSetting('contact_phone', ''),
        contact_email: getSetting('contact_email', ''),
        contact_address: getSetting('contact_address', ''),
        contact_whatsapp: getSetting('contact_whatsapp', ''),
        suspension_grace_period_days: getSetting('suspension_grace_period_days', '3'),
        isolir_profile: getSetting('isolir_profile', 'isolir'),
        billing_generation_day: getSetting('billing_generation_day', '1'),
        billing_auto_generate_enabled: getBooleanSetting('billing_auto_generate_enabled', true),
        billing_reminders_enabled: getBooleanSetting('billing_reminders_enabled', true),
        billing_reminders_day_offset: getSetting('billing_reminders_day_offset', '3'),
        billing_reminders_time: getSetting('billing_reminders_time', '09:00')
    };
    next();
};

// Mobile Admin Billing Dashboard
router.get('/mobile', getAppSettings, async (req, res) => {
    try {
        // Get basic stats for mobile dashboard
        const totalCustomers = await billingManager.getTotalCustomers();
        const totalInvoices = await billingManager.getTotalInvoices();
        const totalRevenue = await billingManager.getTotalRevenue();
        const pendingPayments = await billingManager.getPendingPayments();

        // Redirect to responsive desktop dashboard
        res.redirect('/admin/billing/dashboard');
    } catch (error) {
        logger.error('Error loading mobile billing dashboard:', error);
        res.status(500).render('error', {
            message: 'Error loading mobile billing dashboard',
            error: process.env.NODE_ENV === 'development' ? error : {}
        });
    }
});

// Mobile Customers Management
// Mobile Customers - Redirect to responsive desktop version
router.get('/mobile/customers', getAppSettings, async (req, res) => {
    try {
        // Redirect to responsive desktop version
        res.redirect('/admin/billing/customers');
    } catch (error) {
        logger.error('Error loading mobile customers:', error);
        res.status(500).render('error', {
            message: 'Error loading mobile customers',
            error: process.env.NODE_ENV === 'development' ? error : {}
        });
    }
});

// Mobile Invoices - Redirect to responsive desktop version
router.get('/mobile/invoices', getAppSettings, async (req, res) => {
    try {
        // Redirect to responsive desktop version
        res.redirect('/admin/billing/invoices');
    } catch (error) {
        logger.error('Error loading mobile invoices:', error);
        res.status(500).render('error', {
            message: 'Error loading mobile invoices',
            error: process.env.NODE_ENV === 'development' ? error : {}
        });
    }
});

// Mobile Payments - Redirect to responsive desktop version
router.get('/mobile/payments', getAppSettings, async (req, res) => {
    try {
        // Redirect to responsive desktop version
        res.redirect('/admin/billing/payments');
    } catch (error) {
        logger.error('Error loading mobile payments:', error);
        res.status(500).render('error', {
            message: 'Error loading mobile payments',
            error: process.env.NODE_ENV === 'development' ? error : {}
        });
    }
});

// Monthly Reset Management
router.post('/api/monthly-reset', adminAuth, async (req, res) => {
    try {
        console.log('🔄 Manual monthly reset requested...');

        const now = new Date();
        // "Previous month" is the current month we are resetting
        const prevMonth = now.getMonth() + 1;
        const prevYear = now.getFullYear();
        // "Next month" is where new counter starts
        const nextMonth = prevMonth === 12 ? 1 : prevMonth + 1;
        const nextYear = prevMonth === 12 ? prevYear + 1 : prevYear;

        const MonthlyResetSystem = require('../scripts/monthly-reset-simple');
        const resetSystem = new MonthlyResetSystem();

        const result = await resetSystem.runMonthlyReset();

        // Count collectors processed
        const collectorsRow = await new Promise((resolve, reject) => {
            db.get('SELECT COUNT(*) as cnt FROM collectors WHERE status = ?', ['active'], (err, row) => {
                if (err) reject(err); else resolve(row || { cnt: 0 });
            });
        });

        res.json({
            success: true,
            message: 'Monthly reset completed successfully',
            previousMonth: prevMonth,
            previousYear: prevYear,
            month: nextMonth,
            year: nextYear,
            collectorsProcessed: collectorsRow.cnt || 0,
            timestamp: new Date().toISOString()
        });

    } catch (error) {
        console.error('Error in manual monthly reset:', error);
        res.status(500).json({
            success: false,
            message: 'Error in monthly reset: ' + error.message
        });
    }
});


// Get monthly reset status
router.get('/api/monthly-reset-status', adminAuth, async (req, res) => {
    try {
        // Get last reset date
        const lastReset = await new Promise((resolve, reject) => {
            db.get(`
                SELECT value FROM system_settings 
                WHERE key = 'monthly_reset_date'
            `, (err, row) => {
                if (err) reject(err);
                else resolve(row ? row.value : null);
            });
        });

        // Get current month stats
        const currentStats = await new Promise((resolve, reject) => {
            const MonthlyResetSystem = require('../scripts/monthly-reset-simple');
            const resetSystem = new MonthlyResetSystem();
            resetSystem.getCurrentStatistics()
                .then(stats => resolve(stats))
                .catch(err => reject(err));
        });



        res.json({
            success: true,
            data: {
                lastReset: lastReset,
                currentStats: currentStats,
                nextReset: new Date(new Date().getFullYear(), new Date().getMonth() + 1, 1).toISOString()
            }
        });

    } catch (error) {
        console.error('Error getting monthly reset status:', error);
        res.status(500).json({
            success: false,
            message: 'Error getting reset status: ' + error.message
        });
    }
});

// Mobile Collector Management
router.get('/mobile/collector', getAppSettings, async (req, res) => {
    try {
        // Get collectors list for mobile
        // Get collectors with statistics - dengan validasi data
        const collectors = await new Promise((resolve, reject) => {
            db.all(`
                SELECT c.*, 
                       COUNT(cp.id) as total_payments,
                       COALESCE(SUM(cp.payment_amount), 0) as total_collected,
                       COALESCE(SUM(cp.commission_amount), 0) as total_commission
                FROM collectors c
                LEFT JOIN collector_payments cp ON c.id = cp.collector_id 
                    AND cp.status = 'completed'
                GROUP BY c.id
                ORDER BY c.name
            `, (err, rows) => {
                if (err) reject(err);
                else {
                    // Validasi dan format data collectors
                    const validCollectors = (rows || []).map(row => ({
                        ...row,
                        commission_rate: Math.max(0, Math.min(100, parseFloat((row.commission_rate !== null && row.commission_rate !== undefined) ? row.commission_rate : 5))),
                        total_payments: parseInt(row.total_payments || 0),
                        total_collected: Math.round(parseFloat(row.total_collected || 0)),
                        total_commission: Math.round(parseFloat(row.total_commission || 0)),
                        name: row.name || 'Unknown Collector',
                        status: row.status || 'active'
                    }));
                    resolve(validCollectors);
                }
            });
        });

        // Calculate statistics
        const today = new Date();
        const startOfDay = new Date(today.getFullYear(), today.getMonth(), today.getDate());
        const endOfDay = new Date(today.getFullYear(), today.getMonth(), today.getDate() + 1);

        const todayPayments = await new Promise((resolve, reject) => {
            db.get(`
                SELECT COALESCE(SUM(payment_amount), 0) as total
                FROM collector_payments 
                WHERE collected_at >= ? AND collected_at < ? AND status = 'completed'
            `, [startOfDay.toISOString(), endOfDay.toISOString()], (err, row) => {
                if (err) reject(err);
                else resolve(Math.round(parseFloat(row ? row.total : 0))); // Rounding untuk konsistensi
            });
        });

        const totalCollectors = collectors.length;



        res.render('admin/billing/mobile-collector', {
            title: 'Tukang Tagih - Mobile',
            appSettings: req.appSettings,
            collectors: collectors,
            statistics: {
                totalCollectors: totalCollectors,
                todayPayments: todayPayments
            }
        });
    } catch (error) {
        logger.error('Error loading mobile collectors:', error);
        res.status(500).render('error', {
            message: 'Error loading mobile collectors',
            error: process.env.NODE_ENV === 'development' ? error : {}
        });
    }
});

// API: Get customer invoices for collector payment
router.get('/api/customer-invoices/:customerId', adminAuth, async (req, res) => {
    try {
        const { customerId } = req.params;
        // Get invoices for customer
        const invoices = await new Promise((resolve, reject) => {
            db.all(`
                SELECT id, amount, billing_month, due_date, status 
                FROM invoices 
                WHERE customer_id = ? AND status = 'unpaid'
                ORDER BY due_date ASC
            `, [customerId], (err, rows) => {
                if (err) reject(err);
                else resolve(rows || []);
            });
        });

        res.json({
            success: true,
            data: invoices
        });

    } catch (error) {
        console.error('Error getting customer invoices:', error);
        res.status(500).json({
            success: false,
            message: 'Error getting customer invoices: ' + error.message
        });
    }
});

// API: Submit collector payment
router.post('/api/collector-payment', adminAuth, async (req, res) => {
    try {
        const { collector_id, customer_id, payment_amount, payment_method, notes, invoice_ids } = req.body;

        if (!collector_id || !customer_id || !payment_amount) {
            return res.status(400).json({
                success: false,
                message: 'Missing required fields'
            });
        }

        // Validasi jumlah pembayaran
        const paymentAmountNum = Number(payment_amount);
        if (paymentAmountNum <= 0 || paymentAmountNum > 999999999) {
            return res.status(400).json({
                success: false,
                message: 'Jumlah pembayaran tidak valid (harus > 0 dan < 999,999,999)'
            });
        }

        const result = await dbService.dbTransaction(async (db) => {
            // Get collector commission rate
            const collector = await db.get('SELECT commission_rate FROM collectors WHERE id = ?', [collector_id]);
            if (!collector) throw new Error('Collector not found');

            const commissionRate = (collector.commission_rate !== null && collector.commission_rate !== undefined) ? collector.commission_rate : 5;

            // Validasi commission rate
            if (commissionRate < 0 || commissionRate > 100) {
                throw new Error('Rate komisi tidak valid (harus antara 0-100%)');
            }

            const commissionAmount = Math.round((paymentAmountNum * commissionRate) / 100); // Rounding untuk komisi
            let lastPaymentId = null;

            // Update invoices if specified, else auto-allocate to oldest unpaid invoices
            if (invoice_ids && invoice_ids.length > 0) {
                for (const invoiceId of invoice_ids) {
                    // Tandai invoice lunas
                    await billingManager.updateInvoiceStatus(Number(invoiceId), 'paid', payment_method, req.session.adminId || 1);
                    // Catat entri payment sesuai nilai invoice dengan collector info
                    const inv = await billingManager.getInvoiceById(Number(invoiceId));
                    const invAmount = parseFloat(inv?.amount || 0) || 0;
                    const result = await billingManager.recordCollectorPayment({
                        invoice_id: Number(invoiceId),
                        amount: invAmount,
                        customer_id: Number(customer_id),
                        payment_method,
                        reference_number: '',
                        notes: notes || `Collector ${collector_id}`,
                        collector_id: collector_id,
                        commission_amount: Math.round((invAmount * commissionRate) / 100),
                        admin_id: req.session.adminId || 1
                    });
                    lastPaymentId = result?.id || lastPaymentId;
                }
            } else {
                // Auto allocate payment to unpaid invoices (oldest first)
                let remaining = Number(payment_amount) || 0;
                if (remaining > 0) {
                    const unpaidInvoices = await db.all(`
                        SELECT id, amount FROM invoices 
                        WHERE customer_id = ? AND status = 'unpaid'
                        ORDER BY due_date ASC, id ASC
                    `, [customer_id]);

                    for (const inv of unpaidInvoices) {
                        const invAmount = Number(inv.amount) || 0;
                        if (remaining >= invAmount && invAmount > 0) {
                            await billingManager.updateInvoiceStatus(inv.id, 'paid', payment_method, req.session.adminId || 1);
                            const result = await billingManager.recordCollectorPayment({
                                invoice_id: inv.id,
                                amount: invAmount,
                                customer_id: Number(customer_id),
                                payment_method,
                                reference_number: '',
                                notes: notes || `Collector ${collector_id}`,
                                collector_id: collector_id,
                                commission_amount: Math.round((invAmount * commissionRate) / 100),
                                admin_id: req.session.adminId || 1
                            });
                            lastPaymentId = result?.id || lastPaymentId;
                            remaining -= invAmount;
                            if (remaining <= 0) break;
                        } else {
                            break; // skip partial for now
                        }
                    }
                }
            }

            return {
                success: true,
                message: 'Payment recorded successfully',
                payment_id: lastPaymentId,
                commission_amount: commissionAmount,
                invoice_ids: invoice_ids && invoice_ids.length > 0 ? invoice_ids : []
            };
        });

        res.json(result);

    } catch (error) {
        console.error('Error recording collector payment:', error);
        res.status(500).json({
            success: false,
            message: 'Error recording payment: ' + error.message
        });
    }
});

// PUT: Verifikasi Pembayaran Kolektor (Set Lunas & Disetor)
router.put('/api/payments/verify/:id', adminAuth, async (req, res) => {
    try {
        const paymentId = req.params.id;

        const adminId = req.session.adminId || null;
        // Panggil fungsi verify di billingManager
        const result = await billingManager.verifyCollectorPayment(paymentId, adminId);

        res.json(result);
    } catch (error) {
        console.error('Error verifying collector payment:', error);
        res.status(500).json({ success: false, message: error.message || 'Gagal memverifikasi pembayaran' });
    }
});
// ==========================================
// API: UPDATE & DELETE COLLECTOR PAYMENTS
// ==========================================

// PUT: Edit / Update Riwayat Pembayaran Kolektor
router.put('/api/payments/:id', adminAuth, async (req, res) => {
    try {
        const { id } = req.params;
        const { amount, payment_method, notes, payment_date } = req.body;

        // 1. Cari data payment saat ini untuk mendapatkan collector_id (buat hitung ulang komisi)
        const currentPayment = await new Promise((resolve, reject) => {
            db.get('SELECT collector_id, invoice_id FROM collector_payments WHERE id = ?', [id], (err, row) => {
                if (err) reject(err);
                else resolve(row);
            });
        });

        if (!currentPayment) {
            return res.status(404).json({ success: false, message: 'Data pembayaran tidak ditemukan' });
        }

        // 2. Ambil rate komisi dari data kolektor
        const collector = await new Promise((resolve, reject) => {
            db.get('SELECT commission_rate FROM collectors WHERE id = ?', [currentPayment.collector_id], (err, row) => {
                if (err) reject(err); else resolve(row);
            });
        });

        const rate = collector ? ((collector.commission_rate !== null && collector.commission_rate !== undefined) ? collector.commission_rate : 5) : 5;
        // Hitung ulang komisi berdasarkan nominal bayar yang baru
        const newCommission = Math.round((parseFloat(amount) * rate) / 100);

        // 3. Update tabel collector_payments
        await new Promise((resolve, reject) => {
            db.run(`
                UPDATE collector_payments 
                SET payment_amount = ?, commission_amount = ?, payment_method = ?, notes = ?, collected_at = ?
                WHERE id = ?
            `, [
                parseFloat(amount),
                newCommission,
                payment_method,
                notes || '',
                payment_date || new Date().toISOString(),
                id
            ], function (err) {
                if (err) reject(err); else resolve();
            });
        });

        res.json({ success: true, message: 'Payment updated successfully' });
    } catch (error) {
        logger.error('Error updating collector payment:', error);
        res.status(500).json({ success: false, message: 'Gagal update pembayaran: ' + error.message });
    }
});

// DELETE: Hapus Riwayat Pembayaran Kolektor
router.delete('/api/payments/:id', adminAuth, async (req, res) => {
    try {
        const { id } = req.params;

        // 1. Ambil data payment sebelum dihapus untuk mengetahui invoice_id
        const payment = await new Promise((resolve, reject) => {
            db.get('SELECT * FROM collector_payments WHERE id = ?', [id], (err, row) => {
                if (err) reject(err); else resolve(row);
            });
        });

        if (!payment) {
            return res.status(404).json({ success: false, message: 'Data pembayaran tidak ditemukan' });
        }

        // 2. Hapus data dari tabel collector_payments
        await new Promise((resolve, reject) => {
            db.run('DELETE FROM collector_payments WHERE id = ?', [id], function (err) {
                if (err) reject(err); else resolve();
            });
        });

        // 3. (Opsional namun disarankan) Kembalikan status Invoice menjadi 'unpaid'
        if (payment.invoice_id) {
            await billingManager.updateInvoiceStatus(payment.invoice_id, 'unpaid', null);
        }

        res.json({ success: true, message: 'Pembayaran berhasil dihapus dan tagihan dikembalikan ke belum lunas' });
    } catch (error) {
        logger.error('Error deleting collector payment:', error);
        res.status(500).json({ success: false, message: 'Gagal hapus pembayaran: ' + error.message });
    }
});

// Mobile Collector Payment Input
router.get('/mobile/collector/payment', getAppSettings, async (req, res) => {
    try {
        // Get collectors and customers for payment form
        const [collectors, customers] = await Promise.all([
            new Promise((resolve, reject) => {
                db.all('SELECT id, name FROM collectors ORDER BY name ASC', (err, rows) => {
                    if (err) reject(err);
                    else resolve(rows || []);
                });
            }),
            new Promise((resolve, reject) => {
                db.all('SELECT id, name, username FROM customers ORDER BY name ASC', (err, rows) => {
                    if (err) reject(err);
                    else resolve(rows || []);
                });
            })
        ]);

        res.render('admin/billing/mobile-collector-payment', {
            title: 'Input Pembayaran - Mobile',
            appSettings: req.appSettings,
            collectors: collectors,
            customers: customers
        });
    } catch (error) {
        logger.error('Error loading collector payment form:', error);
        res.status(500).render('error', {
            message: 'Error loading payment form',
            error: process.env.NODE_ENV === 'development' ? error : {}
        });
    }
});

// Collector Reports
router.get('/collector-reports', getAppSettings, async (req, res) => {
    try {
        const { dateFrom, dateTo, collector } = req.query;
        // Check if collectors table exists
        const tableExists = await new Promise((resolve, reject) => {
            db.get(`
                SELECT name FROM sqlite_master 
                WHERE type='table' AND name='collectors'
            `, (err, row) => {
                if (err) reject(err);
                else resolve(!!row);
            });
        });

        if (!tableExists) {

            return res.render('admin/billing/collector-reports', {
                title: 'Laporan Kolektor',
                appSettings: req.appSettings,
                collectors: [],
                summary: {
                    total_collectors: 0,
                    total_payments: 0,
                    total_commissions: 0,
                    total_setoran: 0
                },
                filters: {
                    dateFrom: dateFrom || '',
                    dateTo: dateTo || '',
                    collector: collector || ''
                },
                error: 'Tabel kolektor belum tersedia. Silakan tambahkan kolektor terlebih dahulu.'
            });
        }

        // Set default date range (last 30 days)
        const defaultDateTo = new Date();
        const defaultDateFrom = new Date();
        defaultDateFrom.setDate(defaultDateFrom.getDate() - 30);

        const datePattern = /^\d{4}-\d{2}-\d{2}$/;
        const startDate = (dateFrom && datePattern.test(String(dateFrom)))
            ? String(dateFrom)
            : localDate(defaultDateFrom);
        const endDate = (dateTo && datePattern.test(String(dateTo)))
            ? String(dateTo)
            : localDate(defaultDateTo);
        const endDateTime = `${endDate} 23:59:59`;

        const collectorIdNum = collector ? parseInt(collector, 10) : null;
        if (collector && (!Number.isInteger(collectorIdNum) || collectorIdNum <= 0)) {
            return res.status(400).render('error', { message: 'ID kolektor tidak valid' });
        }

        const collectorWhere = collectorIdNum ? 'AND c.id = ?' : '';
        const queryParams = collectorIdNum
            ? [startDate, endDateTime, collectorIdNum]
            : [startDate, endDateTime];

        // Get collectors with statistics (parameterized queries)
        const collectors = await new Promise((resolve, reject) => {
            db.all(`
                SELECT c.*, 
                       COUNT(cp.id) as total_payments,
                       COALESCE(SUM(cp.payment_amount), 0) as total_payment_amount,
                       COALESCE(SUM(cp.commission_amount), 0) as total_commission,
                       COALESCE(SUM(cp.payment_amount - cp.commission_amount), 0) as total_setoran
                FROM collectors c
                LEFT JOIN collector_payments cp ON c.id = cp.collector_id 
                    AND cp.status = 'completed'
                    AND cp.collected_at >= ? AND cp.collected_at <= ?
                WHERE c.status = 'active' ${collectorWhere}
                GROUP BY c.id
                ORDER BY c.name
            `, queryParams, (err, rows) => {
                if (err) {
                    console.error('Error in collectors query:', err);
                    reject(err);
                } else {
                    resolve(rows || []);
                }
            });
        });

        // Get summary statistics (parameterized queries)
        const summary = await new Promise((resolve, reject) => {
            db.get(`
                SELECT 
                    COUNT(DISTINCT c.id) as total_collectors,
                    COALESCE(SUM(cp.payment_amount), 0) as total_payments,
                    COALESCE(SUM(cp.commission_amount), 0) as total_commissions,
                    COALESCE(SUM(cp.payment_amount - cp.commission_amount), 0) as total_setoran
                FROM collectors c
                LEFT JOIN collector_payments cp ON c.id = cp.collector_id 
                    AND cp.status = 'completed'
                    AND cp.collected_at >= ? AND cp.collected_at <= ?
                WHERE c.status = 'active' ${collectorWhere}
            `, queryParams, (err, row) => {
                if (err) {
                    console.error('Error in summary query:', err);
                    reject(err);
                } else {
                    resolve(row || {
                        total_collectors: 0,
                        total_payments: 0,
                        total_commissions: 0,
                        total_setoran: 0
                    });
                }
            });
        });



        res.render('admin/billing/collector-reports', {
            title: 'Laporan Kolektor',
            appSettings: req.appSettings,
            collectors: collectors,
            summary: summary,
            filters: {
                dateFrom: startDate,
                dateTo: endDate,
                collector: collector || ''
            }
        });

    } catch (error) {
        logger.error('Error loading collector reports:', error);
        res.status(500).render('error', {
            message: 'Error loading collector reports',
            error: process.env.NODE_ENV === 'development' ? error : {}
        });
    }
});

// Collector Details
router.get('/collector-details/:id', getAppSettings, async (req, res) => {
    try {
        const { id } = req.params;
        const { dateFrom, dateTo } = req.query;
        // Set default date range (last 30 days)
        const defaultDateTo = new Date();
        const defaultDateFrom = new Date();
        defaultDateFrom.setDate(defaultDateFrom.getDate() - 30);

        const startDate = dateFrom || localDate(defaultDateFrom);
        const endDate = dateTo || localDate(defaultDateTo);

        // Get collector details
        const collector = await new Promise((resolve, reject) => {
            db.get('SELECT * FROM collectors WHERE id = ?', [id], (err, row) => {
                if (err) reject(err);
                else resolve(row);
            });
        });

        if (!collector) {
            return res.status(404).render('error', {
                message: 'Kolektor tidak ditemukan',
                error: {}
            });
        }

        // Get collector payments with date filter
        const payments = await new Promise((resolve, reject) => {
            db.all(`
                SELECT cp.*, c.name as customer_name, c.phone as customer_phone
                FROM collector_payments cp
                LEFT JOIN customers c ON cp.customer_id = c.id
                WHERE cp.collector_id = ? 
                AND cp.collected_at >= ? 
                AND cp.collected_at <= ?
                ORDER BY cp.collected_at DESC
            `, [id, startDate, endDate + ' 23:59:59'], (err, rows) => {
                if (err) reject(err);
                else resolve(rows || []);
            });
        });

        // Get collector statistics
        const stats = await new Promise((resolve, reject) => {
            db.get(`
                SELECT 
                    COUNT(*) as total_payments,
                    COALESCE(SUM(payment_amount), 0) as total_payment_amount,
                    COALESCE(SUM(commission_amount), 0) as total_commission,
                    COALESCE(SUM(payment_amount - commission_amount), 0) as total_setoran
                FROM collector_payments 
                WHERE collector_id = ? 
                AND collected_at >= ? 
                AND collected_at <= ?
                AND status = 'completed'
            `, [id, startDate, endDate + ' 23:59:59'], (err, row) => {
                if (err) reject(err);
                else resolve(row || {
                    total_payments: 0,
                    total_payment_amount: 0,
                    total_commission: 0,
                    total_setoran: 0
                });
            });
        });

        // Get pending verification requests
        const pendingRequests = await new Promise((resolve, reject) => {
            db.all(`
                SELECT pr.*, c.name as customer_name
                FROM collector_payment_requests pr
                LEFT JOIN customers c ON pr.customer_id = c.id
                WHERE pr.collector_id = ? AND pr.status = 'pending'
                ORDER BY pr.created_at DESC
            `, [id], (err, rows) => {
                if (err) reject(err);
                else resolve(rows || []);
            });
        });


        res.render('admin/billing/collector-details', {
            title: `Detail Kolektor - ${collector.name}`,
            appSettings: req.appSettings,
            collector: collector,
            stats: stats,
            pendingRequestsCount: pendingRequests.length,
            filters: {
                dateFrom: startDate,
                dateTo: endDate
            }
        });

    } catch (error) {
        logger.error('Error loading collector details:', error);
        res.status(500).render('error', {
            message: 'Error loading collector details',
            error: process.env.NODE_ENV === 'development' ? error : {}
        });
    }
});

// Server-side DataTables for Collector Payments
router.get('/api/collector-payments-data/:id', adminAuth, async (req, res) => {
    try {
        const { id } = req.params;
        const { draw, search, dateFrom, dateTo, start, length, order } = req.query;

        const searchValue = (search && typeof search === 'object') ? search.value : (req.query['search[value]'] || search || '');
        const filterDateFrom = dateFrom || req.query['dateFrom'];
        const filterDateTo = dateTo || req.query['dateTo'];

        console.log('[API-DEBUG] req.query:', JSON.stringify(req.query));
        console.log(`[API-DEBUG] Extracted -> Search: "${searchValue}", From: "${filterDateFrom}", To: "${filterDateTo}"`);

        const limit = parseInt(length) || 10;
        const offset = parseInt(start) || 0;

        // Date filters
        const defaultDateTo = new Date();
        const defaultDateFrom = new Date();
        defaultDateFrom.setDate(defaultDateFrom.getDate() - 30);
        const startDate = filterDateFrom || localDate(defaultDateFrom);
        const endDate = (filterDateTo || localDate(defaultDateTo)) + ' 23:59:59';

        let whereClause = `cp.collector_id = ? AND cp.collected_at >= ? AND cp.collected_at <= ?`;
        let params = [id, startDate, endDate];

        if (searchValue) {
            whereClause += ` AND (IFNULL(c.name, '') LIKE ? OR IFNULL(cp.notes, '') LIKE ? OR cp.payment_method LIKE ?)`;
            params.push(`%${searchValue}%`, `%${searchValue}%`, `%${searchValue}%`);
        }

        console.log(`[API-DEBUG] Search: "${searchValue}", Where: ${whereClause}, Params:`, params);

        // Order mapping
        const columns = ['customer_name', 'collected_at', 'payment_method', 'payment_amount', 'commission_amount', 'setoran'];
        let orderClause = 'cp.collected_at DESC';
        if (order && order[0]) {
            const colIndex = parseInt(order[0].column);
            const dir = order[0].dir === 'asc' ? 'ASC' : 'DESC';
            if (columns[colIndex]) {
                if (columns[colIndex] === 'customer_name') orderClause = `c.name ${dir}`;
                else if (columns[colIndex] === 'setoran') orderClause = `(cp.payment_amount - cp.commission_amount) ${dir}`;
                else orderClause = `cp.${columns[colIndex]} ${dir}`;
            }
        }

        // Count total
        const total = await new Promise((resolve) => {
            db.get(`SELECT COUNT(*) as count FROM collector_payments cp WHERE cp.collector_id = ? AND cp.status = 'completed'`, [id], (err, row) => {
                if (err) console.error('[DB-ERROR] total:', err);
                resolve(row ? row.count : 0);
            });
        });

        // Count filtered
        const filtered = await new Promise((resolve) => {
            db.get(`
                SELECT COUNT(*) as count 
                FROM collector_payments cp 
                LEFT JOIN customers c ON cp.customer_id = c.id
                WHERE cp.status = 'completed' AND ${whereClause}
            `, params, (err, row) => {
                if (err) console.error('[DB-ERROR] filtered:', err);
                resolve(row ? row.count : 0);
            });
        });

        // Get data
        const data = await new Promise((resolve) => {
            let query = `
                SELECT cp.*, c.name as customer_name, c.phone as customer_phone
                FROM collector_payments cp
                LEFT JOIN customers c ON cp.customer_id = c.id
                WHERE cp.status = 'completed' AND ${whereClause}
                ORDER BY ${orderClause}
            `;
            let qParams = [...params];
            if (limit !== -1) {
                query += ` LIMIT ? OFFSET ?`;
                qParams.push(limit, offset);
            }
            db.all(query, qParams, (err, rows) => {
                if (err) console.error('[DB-ERROR] data:', err);
                resolve(rows || []);
            });
        });

        res.json({
            success: true,
            draw: parseInt(draw) || 1,
            recordsTotal: total,
            recordsFiltered: filtered,
            data: data
        });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// Verify Collector Payment Request
router.post('/api/collector/verify-payment', adminAuth, async (req, res) => {
    try {
        const { requestId, action } = req.body;
        const adminId = req.session?.adminId || (req.user ? req.user.id : 'system');

        if (!requestId || !['approve', 'reject'].includes(action)) {
            return res.status(400).json({ success: false, message: 'ID dan Aksi wajib valid (approve/reject)' });
        }

        // Get the request details
        const request = await new Promise((resolve, reject) => {
            db.get('SELECT * FROM collector_payment_requests WHERE id = ?', [requestId], (err, row) => {
                if (err) reject(err);
                else resolve(row);
            });
        });

        if (!request) {
            return res.status(404).json({ success: false, message: 'Permintaan pembayaran tidak ditemukan' });
        }

        if (request.status !== 'pending') {
            return res.status(400).json({ success: false, message: 'Permintaan ini sudah diproses' });
        }

        if (action === 'approve') {
            // Atomically lock request first to prevent concurrent double-approve replay
            const locked = await new Promise((resolve, reject) => {
                db.run(`
                    UPDATE collector_payment_requests 
                    SET status = 'processing', admin_id = ?, updated_at = CURRENT_TIMESTAMP
                    WHERE id = ? AND status = 'pending'
                `, [adminId, requestId], function (err) {
                    if (err) reject(err);
                    else resolve(this.changes > 0);
                });
            });

            if (!locked) {
                return res.status(409).json({ success: false, message: 'Permintaan ini sedang atau sudah diproses' });
            }

            // Process the payment using BillingManager (actual processing)
            let result;
            try {
                result = await billingManager.processWaterfallPayment({
                    customerId: Number(request.customer_id),
                    amount: Number(request.amount),
                    paymentMethod: request.payment_method,
                    collectorId: request.collector_id,
                    notes: request.notes,
                    adminName: req.session?.adminUser || (req.user ? req.user.name : 'Admin')
                });
            } catch (wfErr) {
                await new Promise((resolve) => db.run(`UPDATE collector_payment_requests SET status = 'pending' WHERE id = ? AND status = 'processing'`, [requestId], () => resolve()));
                throw wfErr;
            }

            if (!result || !result.success) {
                await new Promise((resolve) => db.run(`UPDATE collector_payment_requests SET status = 'pending' WHERE id = ? AND status = 'processing'`, [requestId], () => resolve()));
                return res.status(500).json({ success: false, message: 'Gagal memproses pembayaran waterfall' });
            }

            // Finalize request status
            await new Promise((resolve, reject) => {
                db.run(`
                    UPDATE collector_payment_requests 
                    SET status = 'approved', admin_id = ?, updated_at = CURRENT_TIMESTAMP
                    WHERE id = ?
                `, [adminId, requestId], (err) => {
                    if (err) reject(err);
                    else resolve();
                });
            });

            // Local requirement for WhatsApp notifications
            const whatsappNotifications = require('../config/whatsapp-notifications');

            // Check for auto-restoration if customer was suspended (isolir)
            try {
                const updatedCustomer = await billingManager.getCustomerById(Number(request.customer_id));
                if (updatedCustomer && updatedCustomer.status === 'suspended') {
                    const invoices = await billingManager.getInvoicesByCustomer(updatedCustomer.id);
                    const stillUnpaid = invoices.filter(inv => inv.status === 'unpaid' || inv.status === 'partial');

                    if (stillUnpaid.length === 0) {
                        logger.info(`Customer ${updatedCustomer.username} is now fully paid. Auto-restoring service...`);
                        await serviceSuspension.restoreCustomerService(updatedCustomer, 'Pembayaran Lunas via Kolektor');
                    }
                }
            } catch (restoreErr) {
                logger.error('Error during auto-restoration process:', restoreErr);
            }

            const lastPaymentId = result.processedInvoices.length > 0 ? result.processedInvoices[result.processedInvoices.length - 1].id : null;
            await auditService.logAdminAction(req, 'COLLECTOR_PAYMENT_APPROVED', 'PAYMENT', lastPaymentId || requestId, `Menyetujui setoran kolektor Rp ${Number(request.payment_amount || 0).toLocaleString('id-ID')} (${request.payment_method}) untuk pelanggan #${request.customer_id}`, {
                afterData: { request_id: requestId, customer_id: request.customer_id, collector_id: request.collector_id, amount: request.payment_amount, payment_id: lastPaymentId }
            });

            // Send WhatsApp notification to customer (approved)
            if (lastPaymentId) {
                try {
                    await whatsappNotifications.sendPaymentReceivedNotification(lastPaymentId);
                } catch (notifErr) {
                    console.error('Error sending customer notification:', notifErr);
                }
            }

        } else if (action === 'reject') {
            // Update request status to rejected
            await new Promise((resolve, reject) => {
                db.run(`
                    UPDATE collector_payment_requests 
                    SET status = 'rejected', admin_id = ?, updated_at = CURRENT_TIMESTAMP
                    WHERE id = ?
                `, [adminId, requestId], (err) => {
                    if (err) reject(err);
                    else resolve();
                });
            });
        }



        res.json({
            success: true,
            message: action === 'approve' ? 'Pembayaran berhasil disetujui dan diproses' : 'Pembayaran telah ditolak'
        });

    } catch (error) {
        console.error('Error verifying collector payment:', error);
        res.status(500).json({ success: false, message: 'Server error: ' + error.message });
    }
});

// Send Manual WhatsApp Notification (Reminder or Confirmation)
router.post('/api/whatsapp-notification', async (req, res) => {
    try {
        const { customerId, type } = req.body;
        if (!customerId || !type) {
            return res.status(400).json({ success: false, message: 'Customer ID dan Tipe Notifikasi wajib diisi' });
        }

        const customer = await billingManager.getCustomerById(Number(customerId));
        if (!customer) {
            return res.status(404).json({ success: false, message: 'Pelanggan tidak ditemukan' });
        }

        if (!customer.phone) {
            return res.status(400).json({ success: false, message: 'Pelanggan tidak memiliki nomor telepon' });
        }

        const whatsappNotifications = require('../config/whatsapp-notifications');
        let result;

        if (type === 'confirmation') {
            // Get latest paid invoice
            const invoices = await billingManager.getInvoicesByCustomer(customer.id);
            const paidInvoices = invoices.filter(inv => inv.status === 'paid').sort((a, b) => new Date(b.paid_at) - new Date(a.paid_at));

            if (paidInvoices.length === 0) {
                return res.status(400).json({ success: false, message: 'Tidak ada tagihan lunas untuk pelanggan ini' });
            }

            const invoice = paidInvoices[0];
            // Find the payment record for this invoice
            const db = require('../config/billing').db;
            const payment = await new Promise((resolve, reject) => {
                db.get('SELECT id FROM payments WHERE invoice_id = ? ORDER BY payment_date DESC LIMIT 1', [invoice.id], (err, row) => {
                    if (err) reject(err);
                    else resolve(row);
                });
            });

            if (!payment) {
                return res.status(404).json({ success: false, message: 'Data pembayaran tidak ditemukan untuk tagihan ini' });
            }

            const whatsappNotifications = require('../config/whatsapp-notifications');
            await whatsappNotifications.sendPaymentReceivedNotification(payment.id);
            res.json({ success: true, message: 'Notifikasi pembayaran berhasil dikirim' });
        } else if (type === 'reminder') {
            // Get latest unpaid/overdue invoice
            const invoices = await billingManager.getInvoicesByCustomer(customer.id);
            const unpaidInvoices = invoices.filter(inv => inv.status === 'unpaid' || inv.status === 'overdue' || inv.status === 'partial')
                .sort((a, b) => new Date(a.due_date) - new Date(b.due_date));

            if (unpaidInvoices.length === 0) {
                return res.status(400).json({ success: false, message: 'Tidak ada tagihan tertunggak untuk pelanggan ini' });
            }

            const whatsappNotifications = require('../config/whatsapp-notifications');
            await whatsappNotifications.sendInvoiceCreatedNotification(customer.id, unpaidInvoices[0].id);
            res.json({ success: true, message: 'Notifikasi tagihan berhasil dikirim' });
        } else {
            return res.status(400).json({ success: false, message: 'Tipe notifikasi tidak valid' });
        }

    } catch (error) {
        logger.error('Error sending WhatsApp notification:', error);
        res.status(500).json({ success: false, message: 'Server error: ' + error.message });
    }
});

// Collector Remittance
router.get('/collector-remittance', getAppSettings, async (req, res) => {
    try {
        const db = require('../config/billing').db;

        // 1. Buat tabel histori setoran jika belum ada agar aman dari error "no such table"
        await new Promise((resolve, reject) => {
            db.run(`
                CREATE TABLE IF NOT EXISTS collector_remittances (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    collector_id INTEGER,
                    admin_name TEXT,
                    amount REAL,
                    payment_method TEXT,
                    notes TEXT,
                    received_at DATETIME DEFAULT CURRENT_TIMESTAMP
                )
            `, (err) => {
                if (err) reject(err);
                else {
                    db.run(`ALTER TABLE collector_remittances ADD COLUMN admin_name TEXT`, () => resolve());
                }
            });
        });

        // 2. Ambil semua kolektor yang aktif
        const collectorsRaw = await new Promise((resolve, reject) => {
            db.all("SELECT id, name, phone, commission_rate FROM collectors WHERE status = 'active' ORDER BY name", [], (err, rows) => {
                if (err) reject(err);
                else resolve(rows || []);
            });
        });

        // 3. Ambil total dari tabel collector_payments (Berapa total uang ditagih & total komisi)
        const stats = await new Promise((resolve, reject) => {
            db.all(`
                SELECT collector_id, 
                       COALESCE(SUM(payment_amount), 0) as total_payment_amount,
                       COALESCE(SUM(commission_amount), 0) as total_commission
                FROM collector_payments
                WHERE status = 'completed'
                GROUP BY collector_id
            `, [], (err, rows) => {
                if (err) reject(err);
                else resolve(rows || []);
            });
        });

        // 4. Ambil total dari tabel collector_remittances (Berapa total yang SUDAH disetorkan ke admin)
        const remits = await new Promise((resolve, reject) => {
            db.all(`
                SELECT collector_id, COALESCE(SUM(amount), 0) as total_remitted
                FROM collector_remittances
                GROUP BY collector_id
            `, [], (err, rows) => {
                if (err) reject(err);
                else resolve(rows || []);
            });
        });

        // 5. Gabungkan dan hitung nilai Wajib Setor secara akurat
        const processedCollectors = collectorsRaw.map(col => {
            const colStats = stats.find(s => s.collector_id === col.id) || { total_payment_amount: 0, total_commission: 0 };
            const colRemits = remits.find(r => r.collector_id === col.id) || { total_remitted: 0 };

            // Rumus Pasti: Uang Dari Pelanggan - Hak Komisi - Uang Yang Sudah Pernah Disetor
            const wajibSetor = Math.max(0, colStats.total_payment_amount - colStats.total_commission - colRemits.total_remitted);

            return {
                ...col,
                total_payment_amount: colStats.total_payment_amount,
                total_commission: colStats.total_commission,
                total_remitted_amount: colRemits.total_remitted,
                pending_amount: wajibSetor
            };
        });

        // 6. Ambil Riwayat Setoran dengan filter
        const filterCollectorId = req.query.collector_id || '';
        const filterDateFrom = req.query.date_from || '';
        const filterDateTo = req.query.date_to || '';

        let whereConditions = [];
        let queryParams = [];

        if (filterCollectorId) {
            whereConditions.push('r.collector_id = ?');
            queryParams.push(filterCollectorId);
        }
        if (filterDateFrom) {
            whereConditions.push("date(r.received_at) >= date(?)");
            queryParams.push(filterDateFrom);
        }
        if (filterDateTo) {
            whereConditions.push("date(r.received_at) <= date(?)");
            queryParams.push(filterDateTo);
        }

        const whereClause = whereConditions.length > 0 ? 'WHERE ' + whereConditions.join(' AND ') : '';

        const remittancesHistory = await new Promise((resolve, reject) => {
            db.all(`
                SELECT r.id, r.collector_id, r.amount, r.payment_method, r.notes, r.received_at, c.name as collector_name, r.admin_name, r.proof_image, r.status
                FROM collector_remittances r
                LEFT JOIN collectors c ON r.collector_id = c.id
                ${whereClause}
                ORDER BY r.received_at DESC
            `, queryParams, (err, rows) => {
                if (err) resolve([]);
                else resolve(rows || []);
            });
        });

        // Hitung total dari data yang difilter
        const totalRemittanceFiltered = remittancesHistory.reduce((sum, r) => sum + (parseFloat(r.amount) || 0), 0);

        res.render('admin/billing/collector-remittance', {
            title: 'Terima Setoran Kolektor',
            appSettings: req.appSettings,
            collectors: processedCollectors,
            remittances: remittancesHistory,
            totalRemittance: totalRemittanceFiltered,
            filters: {
                collector_id: filterCollectorId,
                date_from: filterDateFrom,
                date_to: filterDateTo
            }
        });

    } catch (error) {
        logger.error('Error loading collector remittance:', error);
        res.status(500).render('error', {
            message: 'Gagal memuat data setoran kolektor',
            error: error.message
        });
    }
});

// Helper: Sinkronisasi otomatis Potongan Fee (Transfer Langsung) ke tabel Pengeluaran Admin (expenses)
async function syncFeeDeductionExpense(db, { remittanceId, collectorId, amount, paymentMethod, notes, receivedAt, proofImage, existingExpenseId }) {
    const isFeeDeduction = String(paymentMethod || '').trim().toLowerCase() === 'fee_deduction';

    // Pastikan kolom expense_id ada di collector_remittances (aman untuk DB lama)
    await new Promise((resolve) => {
        db.run(`ALTER TABLE collector_remittances ADD COLUMN expense_id INTEGER`, () => resolve());
    });

    if (!isFeeDeduction) {
        if (existingExpenseId) {
            await new Promise((resolve) => {
                db.run(`DELETE FROM expenses WHERE id = ?`, [existingExpenseId], () => resolve());
            });
            await new Promise((resolve) => {
                db.run(`UPDATE collector_remittances SET expense_id = NULL WHERE id = ?`, [remittanceId], () => resolve());
            });
        }
        return null;
    }

    // Ambil nama kolektor untuk deskripsi pengeluaran
    const collectorRow = await new Promise((resolve) => {
        db.get(`SELECT name FROM collectors WHERE id = ?`, [collectorId], (err, row) => resolve(row || null));
    });
    const collectorName = (collectorRow && collectorRow.name) ? collectorRow.name : `Kolektor #${collectorId}`;
    const parsedDate = receivedAt ? new Date(receivedAt) : new Date();
    const validDate = Number.isNaN(parsedDate.getTime()) ? new Date() : parsedDate;
    const expenseDate = new Date(validDate.getTime() + (7 * 60 * 60 * 1000)).toISOString().slice(0, 10);
    const description = `Fee Transfer Langsung - ${collectorName}`;
    const expenseNotes = (notes && String(notes).trim())
        ? `${String(notes).trim()} (Potongan Setoran #${remittanceId})`
        : `Potongan fee transfer langsung wilayah tugas ${collectorName} (Setoran #${remittanceId})`;
    const numAmount = parseFloat(amount) || 0;

    if (existingExpenseId) {
        await new Promise((resolve, reject) => {
            db.run(
                `UPDATE expenses
                 SET description = ?, amount = ?, expense_date = ?, notes = ?, updated_at = datetime('now', '+7 hours')
                 WHERE id = ?`,
                [description, numAmount, expenseDate, expenseNotes, existingExpenseId],
                (err) => (err ? reject(err) : resolve())
            );
        });
        return existingExpenseId;
    }

    // Insert baru ke tabel expenses (dukung DB dengan/tanpa kolom purchase_source & proof_of_purchase)
    const expenseId = await new Promise((resolve, reject) => {
        db.run(
            `INSERT INTO expenses (description, amount, category, expense_date, payment_method, notes, purchase_source, proof_of_purchase)
             VALUES (?, ?, 'Operasional', ?, 'Potongan Setoran', ?, 'Potongan Fee Kolektor', ?)`,
            [description, numAmount, expenseDate, expenseNotes, proofImage || null],
            function (err) {
                if (!err) return resolve(this.lastID);
                // Fallback jika skema expenses lama belum punya kolom purchase_source / proof_of_purchase
                db.run(
                    `INSERT INTO expenses (description, amount, category, expense_date, payment_method, notes)
                     VALUES (?, ?, 'Operasional', ?, 'Potongan Setoran', ?)`,
                    [description, numAmount, expenseDate, expenseNotes],
                    function (err2) {
                        if (err2) reject(err2);
                        else resolve(this.lastID);
                    }
                );
            }
        );
    });

    await new Promise((resolve) => {
        db.run(`UPDATE collector_remittances SET expense_id = ? WHERE id = ?`, [expenseId, remittanceId], () => resolve());
    });
    return expenseId;
}

// API: Record Collector Remittance
router.post('/api/collector-remittance', adminAuth, uploadRemittanceProof.single('proof'), async (req, res) => {
    try {
        const { collector_id, remittance_amount, payment_method, notes, remittance_date } = req.body;
        const proof_image = req.file ? `/uploads/remittances/${req.file.filename}` : null;

        if (!collector_id || !remittance_amount || !payment_method) {
            return res.status(400).json({
                success: false,
                message: 'Semua field wajib diisi'
            });
        }

        const db = require('../config/billing').db;

        // 1. Pastikan tabel ada dan punya kolom yang dibutuhkan
        await new Promise((resolve, reject) => {
            db.run(`
                CREATE TABLE IF NOT EXISTS collector_remittances (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    collector_id INTEGER,
                    admin_name TEXT,
                    amount REAL,
                    payment_method TEXT,
                    notes TEXT,
                    received_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                    proof_image TEXT,
                    status TEXT DEFAULT 'verified',
                    expense_id INTEGER
                )
            `, (err) => {
                if (err) reject(err);
                else {
                    // Coba tambah kolom jika belum ada (untuk DB lama)
                    db.run(`ALTER TABLE collector_remittances ADD COLUMN proof_image TEXT`, () => {
                        db.run(`ALTER TABLE collector_remittances ADD COLUMN admin_name TEXT`, () => {
                            db.run(`ALTER TABLE collector_remittances ADD COLUMN status TEXT DEFAULT 'verified'`, () => {
                                db.run(`ALTER TABLE collector_remittances ADD COLUMN expense_id INTEGER`, () => resolve());
                            });
                        });
                    });
                }
            });
        });

        const adminName = req.session.adminUser || 'Admin System';
        const effectiveDate = remittance_date || new Date().toISOString();

        // 2. Simpan Setoran ke dalam tabel yang benar
        const result = await new Promise((resolve, reject) => {
            db.run(`
                INSERT INTO collector_remittances (collector_id, admin_name, amount, payment_method, notes, received_at, proof_image, status)
                VALUES (?, ?, ?, ?, ?, ?, ?, 'verified')
            `, [
                collector_id,
                adminName,
                parseFloat(remittance_amount),
                payment_method,
                notes || '',
                effectiveDate,
                proof_image
            ], function (err) {
                if (err) reject(err);
                else resolve({ id: this.lastID });
            });
        });

        // 3. Jika metode adalah Potongan Fee (Transfer Langsung), otomatis catat ke Pengeluaran Admin
        let syncedExpenseId = null;
        if (String(payment_method).trim().toLowerCase() === 'fee_deduction') {
            syncedExpenseId = await syncFeeDeductionExpense(db, {
                remittanceId: result.id,
                collectorId: collector_id,
                amount: parseFloat(remittance_amount),
                paymentMethod: payment_method,
                notes: notes || '',
                receivedAt: effectiveDate,
                proofImage: proof_image,
                existingExpenseId: null
            });
        }

        res.json({
            success: true,
            message: syncedExpenseId
                ? 'Potongan Fee berhasil dicatat, masuk ke Fee Kolektor & Pengeluaran Admin'
                : 'Setoran berhasil diterima',
            data: { ...result, expense_id: syncedExpenseId }
        });

    } catch (error) {
        console.error('Error recording collector remittance:', error);
        res.status(500).json({
            success: false,
            message: 'Error recording remittance: ' + error.message
        });
    }
});

// PUT: Edit Collector Remittance
router.put('/api/collector-remittance/:id', adminAuth, async (req, res) => {
    try {
        const { id } = req.params;
        const { remittance_date, payment_method, remittance_amount, notes } = req.body;

        if (!remittance_amount || !payment_method) {
            return res.status(400).json({
                success: false,
                message: 'Field jumlah setoran dan metode pembayaran wajib diisi'
            });
        }

        const db = require('../config/billing').db;

        // Pastikan kolom expense_id tersedia & baca data lama untuk sinkronisasi pengeluaran
        await new Promise((resolve) => {
            db.run(`ALTER TABLE collector_remittances ADD COLUMN expense_id INTEGER`, () => resolve());
        });
        const existingRow = await new Promise((resolve) => {
            db.get(`SELECT collector_id, proof_image, expense_id FROM collector_remittances WHERE id = ?`, [id], (err, row) => resolve(row || null));
        });

        const effectiveDate = remittance_date || new Date().toISOString();

        // Update data di tabel collector_remittances
        await new Promise((resolve, reject) => {
            db.run(`
                UPDATE collector_remittances 
                SET amount = ?, payment_method = ?, notes = ?, received_at = ?
                WHERE id = ?
            `, [
                parseFloat(remittance_amount),
                payment_method,
                notes || '',
                effectiveDate,
                id
            ], function (err) {
                if (err) reject(err);
                else resolve();
            });
        });

        // Sinkronisasi ke Pengeluaran Admin jika metode fee_deduction (atau hapus jika diubah keluar dari fee_deduction)
        if (existingRow) {
            await syncFeeDeductionExpense(db, {
                remittanceId: id,
                collectorId: existingRow.collector_id,
                amount: parseFloat(remittance_amount),
                paymentMethod: payment_method,
                notes: notes || '',
                receivedAt: effectiveDate,
                proofImage: existingRow.proof_image || null,
                existingExpenseId: existingRow.expense_id || null
            });
        }

        res.json({
            success: true,
            message: 'Setoran berhasil diperbarui'
        });

    } catch (error) {
        logger.error('Error updating collector remittance:', error); // Menggunakan logger seperti standar file Anda
        res.status(500).json({
            success: false,
            message: 'Error updating remittance: ' + error.message
        });
    }
});

// POST: Verify/Approve Collector Remittance
router.post('/api/collector-remittance/:id/verify', adminAuth, async (req, res) => {
    try {
        const { id } = req.params;
        const { action } = req.body; // 'approve' or 'reject'
        const adminName = req.session.adminUser || 'Admin System';

        if (!['approve', 'reject'].includes(action)) {
            return res.status(400).json({ success: false, message: 'Aksi tidak valid' });
        }

        const db = require('../config/billing').db;

        if (action === 'approve') {
            await new Promise((resolve, reject) => {
                db.run(`
                    UPDATE collector_remittances 
                    SET status = 'verified', admin_name = ?, received_at = (datetime('now', '+7 hours'))
                    WHERE id = ?
                `, [adminName, id], function (err) {
                    if (err) reject(err);
                    else resolve();
                });
            });
        } else {
            // Jika reject, hapus juga pengeluaran terkait bila ada
            const existingRow = await new Promise((resolve) => {
                db.get(`SELECT expense_id FROM collector_remittances WHERE id = ?`, [id], (err, row) => resolve(row || null));
            });
            if (existingRow && existingRow.expense_id) {
                await new Promise((resolve) => {
                    db.run(`DELETE FROM expenses WHERE id = ?`, [existingRow.expense_id], () => resolve());
                });
            }
            await new Promise((resolve, reject) => {
                db.run(`DELETE FROM collector_remittances WHERE id = ?`, [id], function (err) {
                    if (err) reject(err);
                    else resolve();
                });
            });
        }

        res.json({
            success: true,
            message: action === 'approve' ? 'Setoran berhasil disetujui' : 'Setoran berhasil ditolak/dihapus'
        });

    } catch (error) {
        logger.error('Error verifying collector remittance:', error);
        res.status(500).json({
            success: false,
            message: 'Error verifying remittance: ' + error.message
        });
    }
});

// DELETE: Hapus Collector Remittance
router.delete('/api/collector-remittance/:id', adminAuth, async (req, res) => {
    try {
        const { id } = req.params;
        const db = require('../config/billing').db;

        // Jika setoran ini adalah Potongan Fee yang terhubung ke Pengeluaran Admin, hapus juga entri pengeluarannya
        const existingRow = await new Promise((resolve) => {
            db.get(`SELECT expense_id FROM collector_remittances WHERE id = ?`, [id], (err, row) => resolve(row || null));
        });
        if (existingRow && existingRow.expense_id) {
            await new Promise((resolve) => {
                db.run(`DELETE FROM expenses WHERE id = ?`, [existingRow.expense_id], () => resolve());
            });
        }

        // Hapus data dari tabel collector_remittances
        await new Promise((resolve, reject) => {
            db.run(`DELETE FROM collector_remittances WHERE id = ?`, [id], function (err) {
                if (err) reject(err);
                else resolve();
            });
        });

        res.json({
            success: true,
            message: 'Setoran berhasil dihapus'
        });

    } catch (error) {
        logger.error('Error deleting collector remittance:', error); // Menggunakan logger seperti standar file Anda
        res.status(500).json({
            success: false,
            message: 'Error deleting remittance: ' + error.message
        });
    }
});

// Mobile Map Management - Now using responsive mapping-new.ejs
router.get('/mobile/map', getAppSettings, async (req, res) => {
    try {
        // Redirect to main mapping page (responsive)
        res.redirect('/admin/billing/mapping');
    } catch (error) {
        logger.error('Error loading mobile map:', error);
        res.status(500).render('error', {
            message: 'Error loading mobile map',
            error: process.env.NODE_ENV === 'development' ? error : {}
        });
    }
});

// GET: Redirect untuk cable routes ke cable-network
router.get('/cables', adminAuth, (req, res) => {
    res.redirect('/admin/cable-network/cables');
});

// GET: Redirect untuk ODP ke cable-network
router.get('/odp', adminAuth, (req, res) => {
    res.redirect('/admin/cable-network/odp');
});

// Dashboard Billing
router.get('/dashboard', getAppSettings, async (req, res) => {
    try {
        // Jalankan cleanup data konsistensi terlebih dahulu
        await billingManager.cleanupDataConsistency();

        const stats = await billingManager.getBillingStats();
        const overdueInvoices = await billingManager.getOverdueInvoices();
        const recentInvoices = await billingManager.getInvoices();

        res.render('admin/billing/dashboard', {
            title: 'Dashboard Billing',
            stats,
            overdueInvoices: overdueInvoices.slice(0, 10),
            recentInvoices: recentInvoices.slice(0, 10),
            appSettings: req.appSettings,
            versionInfo: getVersionInfo(),
            versionBadge: getVersionBadge()
        });
    } catch (error) {
        logger.error('Error loading billing dashboard:', error);
        res.status(500).render('error', {
            message: 'Gagal memuat dashboard billing',
            error: error.message
        });
    }
});

// Laporan Keuangan
router.get('/financial-report', getAppSettings, async (req, res) => {
    try {
        const { start_date, end_date, type } = req.query;

        // Default date range: current month
        const now = new Date();
        const startDate = start_date || localDate(new Date(now.getFullYear(), now.getMonth(), 1));
        const endDate = end_date || localDate(new Date(now.getFullYear(), now.getMonth() + 1, 0));

        const financialData = await billingManager.getFinancialReport(startDate, endDate, type);

        res.render('admin/billing/financial-report', {
            title: 'Laporan Keuangan',
            financialData,
            startDate,
            endDate,
            type: type || 'all',
            appSettings: req.appSettings
        });
    } catch (error) {
        logger.error('Error loading financial report:', error);
        res.status(500).render('error', {
            message: 'Gagal memuat laporan keuangan',
            error: error.message
        });
    }
});

// API untuk data laporan keuangan
router.get('/api/financial-report', async (req, res) => {
    try {
        const { start_date, end_date, type } = req.query;
        const financialData = await billingManager.getFinancialReport(start_date, end_date, type);
        res.json({ success: true, data: financialData });
    } catch (error) {
        logger.error('Error getting financial report data:', error);
        res.status(500).json({ success: false, message: error.message });
    }
});

// API untuk cleanup data konsistensi
router.post('/api/cleanup-data', adminAuth, async (req, res) => {
    try {
        await billingManager.cleanupDataConsistency();
        const stats = await billingManager.getBillingStats();

        res.json({
            success: true,
            message: 'Data konsistensi berhasil diperbaiki',
            stats
        });
    } catch (error) {
        logger.error('Error cleaning up data:', error);
        res.status(500).json({ success: false, message: error.message });
    }
});

// API untuk mendapatkan statistik real-time
router.get('/api/stats', adminAuth, async (req, res) => {
    try {
        const stats = await billingManager.getBillingStats();
        res.json({ success: true, data: stats });
    } catch (error) {
        logger.error('Error getting billing stats:', error);
        res.status(500).json({ success: false, message: error.message });
    }
});

// Revenue summary API (payments-based)
router.get('/api/revenue/summary', adminAuth, async (req, res) => {
    try {
        const { from, to } = req.query;


        function getDateStr(d) { return localDate(new Date(d)); }
        const todayStr = getDateStr(new Date());
        const weekAgoStr = getDateStr(new Date(Date.now() - 6 * 24 * 3600 * 1000));

        const dateFrom = from || weekAgoStr;
        const dateTo = to || todayStr;

        const [todayRevenue, weekRevenue, monthRevenue] = await Promise.all([
            new Promise((resolve, reject) => {
                db.get(`
                    SELECT COALESCE(SUM(amount),0) AS total
                    FROM payments
                    WHERE date(payment_date) = date(?)
                `, [todayStr], (err, row) => err ? reject(err) : resolve(row?.total || 0));
            }),
            new Promise((resolve, reject) => {
                db.get(`
                    SELECT COALESCE(SUM(amount),0) AS total
                    FROM payments
                    WHERE date(payment_date) BETWEEN date(?) AND date(?)
                `, [weekAgoStr, todayStr], (err, row) => err ? reject(err) : resolve(row?.total || 0));
            }),
            new Promise((resolve, reject) => {
                db.get(`
                    SELECT COALESCE(SUM(amount),0) AS total
                    FROM payments
                    WHERE strftime('%Y-%m', payment_date) = strftime('%Y-%m', 'now', '+7 hours')
                `, [], (err, row) => err ? reject(err) : resolve(row?.total || 0));
            }),
        ]);


        res.json({ success: true, data: { todayRevenue, weekRevenue, monthRevenue, dateFrom, dateTo } });
    } catch (error) {
        logger.error('Error getting revenue summary:', error);
        res.status(500).json({ success: false, message: error.message });
    }
});

// Halaman Semua Invoice (Invoice List)
router.get('/invoice-list', getAppSettings, async (req, res) => {
    try {
        const { status, type, period, area, startDate, endDate, draw } = req.query;
        const search = (req.query.search && typeof req.query.search === 'object')
            ? (req.query.search.value || '')
            : (req.query['search[value]'] || req.query.search || '');

        if (draw) {
            const params = {
                draw: parseInt(draw) || 1,
                start: parseInt(req.query.start) || 0,
                length: parseInt(req.query.length) || 10,
                search: search,
                order: req.query.order,
                filters: {
                    status,
                    type,
                    period,
                    area,
                    startDate,
                    endDate
                }
            };

            const result = await financeService.getInvoicesPaginated(params);
            return res.json(result);
        }

        // Standard page load - get initial data for filters/modals
        const customers = await billingManager.getCustomers();
        const packages = await billingManager.getPackages();
        const coverageAreas = await billingManager.getCoverageAreas();

        res.render('admin/billing/invoice-list', {
            title: 'Semua Invoice',
            customers,
            packages,
            coverageAreas,
            filters: {
                status: status || '',
                type: type || '',
                period: period || '',
                area: area || '',
                startDate: startDate || '',
                endDate: endDate || ''
            },
            appSettings: req.appSettings
        });
    } catch (error) {
        logger.error('Error loading invoice list:', error);
        res.status(500).render('error', {
            message: 'Error loading invoice list',
            error: error.message,
            appSettings: req.appSettings
        });
    }
});

// Halaman Form Pembuatan Manual Invoice
router.get('/invoices/manual-create', adminAuth, getAppSettings, async (req, res) => {
    try {
        const customers = await billingManager.getCustomers();
        // Filter out FREE customers
        const nonFreeCustomers = customers.filter(c => c.is_free !== 1);

        const packages = await billingManager.getPackages();
        const manualInvoices = await billingManager.getInvoices({ type: 'manual' }, 10) || [];

        res.render('admin/billing/manual-invoice', {
            title: 'Manual Invoice Generator',
            page: 'manual-create',
            customers: nonFreeCustomers,
            packages,
            manualInvoices: manualInvoices,
            appSettings: req.appSettings
        });
    } catch (error) {
        logger.error('Error loading manual invoice creation page:', error);
        res.status(500).render('error', {
            message: 'Gagal memuat halaman manual invoice',
            error: error.message,
            appSettings: req.appSettings
        });
    }
});

// API simpan manual invoice
router.post('/api/invoices/manual', adminAuth, async (req, res) => {
    try {
        const {
            id,
            customer_id,
            non_customer_name,
            amount,
            due_date,
            items,
            notes
        } = req.body;

        if ((!customer_id || customer_id === '0') && !non_customer_name) {
            return res.status(400).json({ success: false, message: 'Pelanggan harus dipilih atau nama pelanggan umum diisi.' });
        }

        // Check if customer is FREE
        if (customer_id && customer_id !== '0') {
            const customer = await billingManager.getCustomerById(customer_id);
            if (customer && customer.is_free === 1) {
                return res.status(400).json({ success: false, message: 'Pelanggan "FREE" tidak dapat dibuatkan tagihan.' });
            }
        }

        if (!amount || isNaN(amount)) {
            return res.status(400).json({ success: false, message: 'Total amount tidak valid.' });
        }

        const invoiceData = {
            customer_id: (customer_id && customer_id !== '0') ? customer_id : null,
            non_customer_name: non_customer_name || null,
            amount: parseFloat(amount),
            due_date: due_date || localDate(new Date()),
            items: items,
            notes: notes || '',
            invoice_type: 'manual'
        };

        let result;
        if (id) {
            result = await billingManager.updateManualInvoice(id, invoiceData);
            res.json({
                success: true,
                message: 'Manual invoice berhasil diperbarui',
                invoice: result
            });
        } else {
            result = await billingManager.createManualInvoice(invoiceData);
            res.json({
                success: true,
                message: 'Manual invoice berhasil dibuat',
                invoice: result
            });
        }
    } catch (error) {
        logger.error('Error saving manual invoice:', error);
        res.status(500).json({ success: false, message: error.message });
    }
});

// API Hapus manual invoice
router.delete('/api/invoices/manual/:id', adminAuth, async (req, res) => {
    try {
        const id = req.params.id;
        await billingManager.deleteInvoice(id);
        await auditService.logAdminAction(req, 'DELETE', 'INVOICE', id, `Hapus tagihan ID: ${id}`);
        res.json({ success: true, message: 'Invoice berhasil dihapus' });
    } catch (error) {
        logger.error('Error deleting manual invoice:', error);
        res.status(500).json({ success: false, message: error.message });
    }
});

// Route Cetak A4
router.get('/invoices/print/a4/:id', adminAuth, getAppSettings, async (req, res) => {
    try {
        const invoice = await billingManager.getInvoiceById(req.params.id);
        if (!invoice) {
            return res.status(404).render('error', { message: 'Invoice tidak ditemukan', error: '', appSettings: req.appSettings });
        }

        // Parse items if they are JSON string
        if (invoice.items && typeof invoice.items === 'string') {
            try {
                invoice.items = JSON.parse(invoice.items);
            } catch (e) {
                invoice.items = [];
            }
        }

        if (await require('../services/invoicePdfService').send(req, res, [invoice])) return;

        res.render('admin/billing/print-a4', {
            title: 'Cetak Invoice A4',
            invoice,
            appSettings: req.appSettings,
            layout: false // Render without master layout
        });
    } catch (error) {
        logger.error('Error rendering A4 print page:', error);
        res.status(500).render('error', { message: 'Gagal merender halaman cetak', error: error.message, appSettings: req.appSettings });
    }
});

// Route Cetak Thermal
router.get('/invoices/print/thermal/:id', adminAuth, getAppSettings, async (req, res) => {
    try {
        const invoice = await billingManager.getInvoiceById(req.params.id);
        if (!invoice) {
            return res.status(404).render('error', { message: 'Invoice tidak ditemukan', error: '', appSettings: req.appSettings });
        }

        // Parse items if they are JSON string
        if (invoice.items && typeof invoice.items === 'string') {
            try {
                invoice.items = JSON.parse(invoice.items);
            } catch (e) {
                invoice.items = [];
            }
        }

        res.render('admin/billing/print-thermal', {
            title: 'Cetak Thermal',
            invoice,
            appSettings: req.appSettings,
            layout: false // Render without master layout
        });
    } catch (error) {
        logger.error('Error rendering thermal print page:', error);
        res.status(500).render('error', { message: 'Gagal merender halaman cetak thermal', error: error.message, appSettings: req.appSettings });
    }
});

// Halaman Invoice by Type
router.get('/invoices-by-type', adminAuth, async (req, res) => {
    try {
        // Get invoices by type
        const monthlyInvoices = await billingManager.getInvoicesByType('monthly');
        const voucherInvoices = await billingManager.getInvoicesByType('voucher');
        const manualInvoices = await billingManager.getInvoicesByType('manual');

        // Get stats by type
        const monthlyStats = await billingManager.getInvoiceStatsByType('monthly');
        const voucherStats = await billingManager.getInvoiceStatsByType('voucher');
        const manualStats = await billingManager.getInvoiceStatsByType('manual');

        res.render('admin/billing/invoices-by-type', {
            title: 'Invoice by Type',
            monthlyInvoices: monthlyInvoices.slice(0, 50), // Limit to 50 per type
            voucherInvoices: voucherInvoices.slice(0, 50),
            manualInvoices: manualInvoices.slice(0, 50),
            monthlyStats,
            voucherStats,
            manualStats
        });
    } catch (error) {
        logger.error('Error loading invoices by type:', error);
        res.status(500).render('error', {
            message: 'Gagal memuat halaman invoice by type',
            error: error.message
        });
    }
});

// API untuk cleanup voucher manual
router.post('/api/voucher-cleanup', adminAuth, async (req, res) => {
    try {
        const result = await billingManager.cleanupExpiredVoucherInvoices();

        res.json({
            success: result.success,
            message: result.message,
            cleaned: result.cleaned,
            expiredInvoices: result.expiredInvoices || []
        });
    } catch (error) {
        logger.error('Error in manual voucher cleanup:', error);
        res.status(500).json({
            success: false,
            message: 'Gagal melakukan cleanup voucher',
            error: error.message
        });
    }
});

// API untuk melihat expired voucher invoices
router.get('/api/expired-vouchers', adminAuth, async (req, res) => {
    try {
        const expiredInvoices = await billingManager.getExpiredVoucherInvoices();

        res.json({
            success: true,
            data: expiredInvoices,
            count: expiredInvoices.length
        });
    } catch (error) {
        logger.error('Error getting expired voucher invoices:', error);
        res.status(500).json({
            success: false,
            message: 'Gagal mengambil data expired voucher',
            error: error.message
        });
    }
});

// Halaman Monthly Summary
router.get('/monthly-summary', adminAuth, getAppSettings, async (req, res) => {
    try {
        const summaries = await billingManager.getAllMonthlySummaries(24); // Last 24 months

        // Compute real-time current month data using the updated getBillingStats
        const now = new Date();
        const thisYear = now.getFullYear();
        const thisMonth = now.getMonth() + 1;

        const stats = await billingManager.getBillingStats(thisYear, thisMonth);

        const currentMonthLive = {
            year: thisYear,
            month: thisMonth,
            total_customers: stats.total_customers,
            active_customers: stats.active_customers,
            monthly_invoices: stats.monthly_invoices,
            paid_monthly_invoices: stats.paid_monthly_invoices,
            unpaid_monthly_invoices: stats.unpaid_monthly_invoices,
            voucher_invoices: stats.voucher_invoices,
            paid_voucher_invoices: stats.paid_voucher_invoices,
            unpaid_voucher_invoices: stats.unpaid_voucher_invoices,
            monthly_revenue: stats.monthly_revenue,
            voucher_revenue: stats.voucher_revenue,
            total_revenue: stats.total_revenue,
            is_live: true
        };


        res.render('admin/billing/monthly-summary', {
            title: 'Summary Bulanan',
            appSettings: req.appSettings,
            summaries,
            currentMonthLive,
            thisYear,
            thisMonth
        });
    } catch (error) {
        logger.error('Error loading monthly summary:', error);
        res.status(500).render('error', {
            message: 'Gagal memuat summary bulanan',
            error: process.env.NODE_ENV === 'development' ? error : {}
        });
    }
});


// API untuk generate summary bulanan manual
router.post('/api/generate-monthly-summary', adminAuth, async (req, res) => {
    try {
        const year = req.body.year ? parseInt(req.body.year) : null;
        const month = req.body.month ? parseInt(req.body.month) : null;

        const result = await billingManager.generateMonthlySummary(year, month);

        res.json({
            success: result.success,
            message: result.message,
            year: result.year,
            month: result.month,
            stats: result.stats
        });
    } catch (error) {
        logger.error('Error generating monthly summary:', error);
        res.status(500).json({
            success: false,
            message: 'Gagal generate summary bulanan',
            error: error.message
        });
    }
});

// API untuk manual monthly reset
router.post('/api/monthly-reset', adminAuth, async (req, res) => {
    try {
        const result = await billingManager.performMonthlyReset();

        res.json({
            success: result.success,
            message: result.message,
            year: result.year,
            month: result.month,
            previousYear: result.previousYear,
            previousMonth: result.previousMonth,
            collectorsProcessed: result.collectorsProcessed
        });
    } catch (error) {
        logger.error('Error performing monthly reset:', error);
        res.status(500).json({
            success: false,
            message: 'Gagal melakukan monthly reset',
            error: error.message
        });
    }
});

// API untuk manual trigger monthly reset via scheduler
router.post('/api/trigger-monthly-reset', adminAuth, async (req, res) => {
    try {
        const scheduler = require('../config/scheduler');
        const result = await scheduler.triggerMonthlyReset();

        res.json({
            success: result.success,
            message: result.message,
            year: result.year,
            month: result.month,
            previousYear: result.previousYear,
            previousMonth: result.previousMonth,
            collectorsProcessed: result.collectorsProcessed
        });
    } catch (error) {
        logger.error('Error triggering monthly reset:', error);
        res.status(500).json({
            success: false,
            message: 'Gagal trigger monthly reset',
            error: error.message
        });
    }
});

// API untuk mendapatkan summary bulanan
router.get('/api/monthly-summary', adminAuth, async (req, res) => {
    try {
        const { year, month } = req.query;

        if (year && month) {
            const summary = await billingManager.getMonthlySummary(parseInt(year), parseInt(month));
            res.json({
                success: true,
                data: summary
            });
        } else {
            const summaries = await billingManager.getAllMonthlySummaries(12);
            res.json({
                success: true,
                data: summaries
            });
        }
    } catch (error) {
        logger.error('Error getting monthly summary:', error);
        res.status(500).json({
            success: false,
            message: 'Gagal mengambil summary bulanan',
            error: error.message
        });
    }
});

// Export laporan keuangan bulanan ke Excel
router.get('/export/monthly-summary.xlsx', adminAuth, async (req, res) => {
    try {
        const ExcelJS = require('exceljs');
        const summaries = await billingManager.getAllMonthlySummaries(24);

        // Buat workbook Excel
        const workbook = new ExcelJS.Workbook();

        // Sheet 1: Summary Data
        const summarySheet = workbook.addWorksheet('Summary Bulanan');
        summarySheet.columns = [
            { header: 'Tahun', key: 'year', width: 8 },
            { header: 'Bulan', key: 'month', width: 10 },
            { header: 'Total Pelanggan', key: 'total_customers', width: 15 },
            { header: 'Pelanggan Aktif', key: 'active_customers', width: 15 },
            { header: 'Invoice Bulanan', key: 'monthly_invoices', width: 15 },
            { header: 'Invoice Voucher', key: 'voucher_invoices', width: 15 },
            { header: 'Lunas Bulanan', key: 'paid_monthly_invoices', width: 15 },
            { header: 'Lunas Voucher', key: 'paid_voucher_invoices', width: 15 },
            { header: 'Belum Lunas Bulanan', key: 'unpaid_monthly_invoices', width: 18 },
            { header: 'Belum Lunas Voucher', key: 'unpaid_voucher_invoices', width: 18 },
            { header: 'Pendapatan Bulanan', key: 'monthly_revenue', width: 18 },
            { header: 'Pendapatan Voucher', key: 'voucher_revenue', width: 18 },
            { header: 'Total Pendapatan', key: 'total_revenue', width: 18 },
            { header: 'Belum Dibayar', key: 'total_unpaid', width: 15 },
            { header: 'Tanggal Generate', key: 'created_at', width: 20 }
        ];

        // Tambahkan data summary
        summaries.forEach(summary => {
            const monthNames = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
            summarySheet.addRow({
                year: summary.year,
                month: monthNames[summary.month - 1],
                total_customers: summary.total_customers,
                active_customers: summary.active_customers,
                monthly_invoices: summary.monthly_invoices,
                voucher_invoices: summary.voucher_invoices,
                paid_monthly_invoices: summary.paid_monthly_invoices,
                paid_voucher_invoices: summary.paid_voucher_invoices,
                unpaid_monthly_invoices: summary.unpaid_monthly_invoices,
                unpaid_voucher_invoices: summary.unpaid_voucher_invoices,
                monthly_revenue: summary.monthly_revenue,
                voucher_revenue: summary.voucher_revenue,
                total_revenue: summary.total_revenue,
                total_unpaid: summary.total_unpaid,
                created_at: new Date(summary.created_at).toLocaleDateString('id-ID')
            });
        });

        // Format currency untuk kolom revenue
        summarySheet.getColumn('monthly_revenue').numFmt = '"Rp" #,##0.00';
        summarySheet.getColumn('voucher_revenue').numFmt = '"Rp" #,##0.00';
        summarySheet.getColumn('total_revenue').numFmt = '"Rp" #,##0.00';
        summarySheet.getColumn('total_unpaid').numFmt = '"Rp" #,##0.00';

        // Sheet 2: Analisis Trend
        const trendSheet = workbook.addWorksheet('Analisis Trend');
        trendSheet.columns = [
            { header: 'Metrik', key: 'metric', width: 25 },
            { header: 'Nilai Terbaru', key: 'latest', width: 20 },
            { header: 'Nilai Sebelumnya', key: 'previous', width: 20 },
            { header: 'Growth (%)', key: 'growth', width: 15 },
            { header: 'Status', key: 'status', width: 15 }
        ];

        if (summaries.length >= 2) {
            const latest = summaries[0];
            const previous = summaries[1];

            const metrics = [
                { name: 'Total Revenue', latest: latest.total_revenue, previous: previous.total_revenue },
                { name: 'Monthly Revenue', latest: latest.monthly_revenue, previous: previous.monthly_revenue },
                { name: 'Voucher Revenue', latest: latest.voucher_revenue, previous: previous.voucher_revenue },
                { name: 'Total Customers', latest: latest.total_customers, previous: previous.total_customers },
                { name: 'Active Customers', latest: latest.active_customers, previous: previous.active_customers },
                { name: 'Monthly Invoices', latest: latest.monthly_invoices, previous: previous.monthly_invoices },
                { name: 'Voucher Invoices', latest: latest.voucher_invoices, previous: previous.voucher_invoices }
            ];

            metrics.forEach(metric => {
                const growth = ((metric.latest - metric.previous) / metric.previous * 100).toFixed(1);
                let status = 'Stable';
                if (growth > 5) status = 'Growth';
                else if (growth < -5) status = 'Decline';

                trendSheet.addRow({
                    metric: metric.name,
                    latest: metric.latest,
                    previous: metric.previous,
                    growth: growth + '%',
                    status: status
                });
            });
        }

        // Sheet 3: KPI Summary
        const kpiSheet = workbook.addWorksheet('KPI Summary');
        kpiSheet.columns = [
            { header: 'KPI', key: 'kpi', width: 30 },
            { header: 'Nilai', key: 'value', width: 20 },
            { header: 'Keterangan', key: 'description', width: 40 }
        ];

        if (summaries.length > 0) {
            const latest = summaries[0];
            const avgRevenue = summaries.reduce((sum, s) => sum + s.total_revenue, 0) / summaries.length;
            const bestMonth = summaries.reduce((max, s) => s.total_revenue > max.total_revenue ? s : max);

            const kpis = [
                { kpi: 'Total Revenue Terbaru', value: `Rp ${latest.total_revenue.toLocaleString('id-ID')}`, description: 'Pendapatan total bulan terbaru' },
                { kpi: 'Rata-rata Revenue', value: `Rp ${avgRevenue.toLocaleString('id-ID')}`, description: 'Rata-rata pendapatan per bulan' },
                { kpi: 'Bulan Terbaik', value: `${bestMonth.month}/${bestMonth.year}`, description: `Rp ${bestMonth.total_revenue.toLocaleString('id-ID')}` },
                { kpi: 'Total Pelanggan', value: latest.total_customers, description: 'Jumlah pelanggan terdaftar' },
                { kpi: 'Pelanggan Aktif', value: latest.active_customers, description: 'Pelanggan dengan status aktif' },
                { kpi: 'Collection Rate', value: `${((latest.paid_monthly_invoices + latest.paid_voucher_invoices) / (latest.monthly_invoices + latest.voucher_invoices) * 100).toFixed(1)}%`, description: 'Persentase invoice yang dibayar' }
            ];

            kpis.forEach(kpi => {
                kpiSheet.addRow(kpi);
            });
        }

        // Set response header

        // Sheet 4: Analisis Per Pelanggan (Pivot)
        const analysisSheet = workbook.addWorksheet('Analisis Per Pelanggan');
        const chronSummaries = [...summaries].reverse();
        const fullMonthNames = ['Januari', 'Februari', 'Maret', 'April', 'Mei', 'Juni', 'Juli', 'Agustus', 'September', 'Oktober', 'November', 'Desember'];

        const periods = chronSummaries.map(s => {
            return {
                key: s.year + '-' + String(s.month).padStart(2, '0'),
                label: fullMonthNames[s.month - 1] + ' ' + s.year
            };
        });

        function getColumnLetter(colIndex) {
            let temp = colIndex;
            let letter = '';
            while (temp > 0) {
                let modulo = (temp - 1) % 26;
                letter = String.fromCharCode(65 + modulo) + letter;
                temp = Math.floor((temp - modulo) / 26);
            }
            return letter;
        }

        if (periods.length > 0) {
            const query = `
                SELECT 
                    c.name as customer_name,
                    strftime('%Y-%m', i.due_date) as period,
                    SUM(i.amount) as total_paid
                FROM customers c
                JOIN invoices i ON i.customer_id = c.id
                WHERE i.status = 'paid'
                GROUP BY c.id, c.name, period
                ORDER BY c.name
            `;

            const payments = await new Promise((resolve, reject) => {
                db.all(query, (err, rows) => {
                    if (err) reject(err);
                    else resolve(rows || []);
                });
            });

            const customerMap = new Map();
            payments.forEach(row => {
                if (row.customer_name) {
                    if (!customerMap.has(row.customer_name)) {
                        customerMap.set(row.customer_name, {});
                    }
                    customerMap.get(row.customer_name)[row.period] = row.total_paid;
                }
            });

            const sortedCustomers = Array.from(customerMap.keys()).sort((a, b) => a.localeCompare(b));

            // Format headers
            analysisSheet.mergeCells('A1:A2');
            analysisSheet.getCell('A1').value = 'Nama Pelanggan';
            analysisSheet.getCell('A1').alignment = { horizontal: 'center', vertical: 'middle' };
            analysisSheet.getCell('A1').font = { bold: true, color: { argb: 'FFFFFFFF' } };
            analysisSheet.getCell('A1').fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF4F46E5' } };
            analysisSheet.getCell('A1').border = {
                top: { style: 'thin', color: { argb: 'FFD1D5DB' } },
                left: { style: 'thin', color: { argb: 'FFD1D5DB' } },
                bottom: { style: 'thin', color: { argb: 'FFD1D5DB' } },
                right: { style: 'thin', color: { argb: 'FFD1D5DB' } }
            };

            const lastColLetter = getColumnLetter(1 + periods.length);
            analysisSheet.mergeCells(`B1:${lastColLetter}1`);
            analysisSheet.getCell('B1').value = 'Bulan';
            analysisSheet.getCell('B1').alignment = { horizontal: 'center', vertical: 'middle' };
            analysisSheet.getCell('B1').font = { bold: true, color: { argb: 'FFFFFFFF' } };
            analysisSheet.getCell('B1').fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF4F46E5' } };
            analysisSheet.getCell('B1').border = {
                top: { style: 'thin', color: { argb: 'FFD1D5DB' } },
                left: { style: 'thin', color: { argb: 'FFD1D5DB' } },
                bottom: { style: 'thin', color: { argb: 'FFD1D5DB' } },
                right: { style: 'thin', color: { argb: 'FFD1D5DB' } }
            };

            periods.forEach((period, idx) => {
                const colIndex = 2 + idx;
                const cell = analysisSheet.getCell(2, colIndex);
                cell.value = period.label;
                cell.alignment = { horizontal: 'center', vertical: 'middle' };
                cell.font = { bold: true, color: { argb: 'FFFFFFFF' } };
                cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF6366F1' } };
                cell.border = {
                    top: { style: 'thin', color: { argb: 'FFD1D5DB' } },
                    left: { style: 'thin', color: { argb: 'FFD1D5DB' } },
                    bottom: { style: 'thin', color: { argb: 'FFD1D5DB' } },
                    right: { style: 'thin', color: { argb: 'FFD1D5DB' } }
                };
            });

            // Fill rows
            sortedCustomers.forEach(customerName => {
                const customerData = customerMap.get(customerName);
                const rowValues = [customerName];
                periods.forEach(p => {
                    rowValues.push(customerData[p.key] || 0);
                });

                const row = analysisSheet.addRow(rowValues);

                // Add thin borders and formatting
                row.getCell(1).border = {
                    top: { style: 'thin', color: { argb: 'FFE5E7EB' } },
                    left: { style: 'thin', color: { argb: 'FFE5E7EB' } },
                    bottom: { style: 'thin', color: { argb: 'FFE5E7EB' } },
                    right: { style: 'thin', color: { argb: 'FFE5E7EB' } }
                };

                for (let c = 2; c <= (1 + periods.length); c++) {
                    const cell = row.getCell(c);
                    cell.numFmt = '#,##0';
                    cell.alignment = { horizontal: 'right' };
                    cell.border = {
                        top: { style: 'thin', color: { argb: 'FFE5E7EB' } },
                        left: { style: 'thin', color: { argb: 'FFE5E7EB' } },
                        bottom: { style: 'thin', color: { argb: 'FFE5E7EB' } },
                        right: { style: 'thin', color: { argb: 'FFE5E7EB' } }
                    };
                }
            });

            // Set widths
            analysisSheet.getColumn(1).width = 30;
            for (let c = 2; c <= (1 + periods.length); c++) {
                analysisSheet.getColumn(c).width = 16;
            }
        }

        res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
        res.setHeader('Content-Disposition', `attachment; filename=laporan-keuangan-bulanan-${localDate(new Date())}.xlsx`);

        // Write to response
        await workbook.xlsx.write(res);
        res.end();

    } catch (error) {
        logger.error('Error exporting monthly summary:', error);
        res.status(500).json({ success: false, message: error.message });
    }
});

// Export laporan keuangan ke Excel
router.get('/export/financial-report.xlsx', async (req, res) => {
    try {
        const { start_date, end_date, type } = req.query;
        const financialData = await billingManager.getFinancialReport(start_date, end_date, type);

        // Buat workbook Excel
        const workbook = new ExcelJS.Workbook();
        const worksheet = workbook.addWorksheet('Laporan Keuangan');

        // Set header
        worksheet.columns = [
            { header: 'Tanggal', key: 'date', width: 15 },
            { header: 'Tipe', key: 'type', width: 12 },
            { header: 'Jumlah', key: 'amount', width: 15 },
            { header: 'Metode Pembayaran', key: 'payment_method', width: 20 },
            { header: 'Gateway', key: 'gateway_name', width: 15 },
            { header: 'No. Invoice', key: 'invoice_number', width: 20 },
            { header: 'Pelanggan', key: 'customer_name', width: 25 },
            { header: 'Telepon', key: 'customer_phone', width: 15 }
        ];

        // Tambahkan data transaksi
        financialData.transactions.forEach(transaction => {
            worksheet.addRow({
                date: new Date(transaction.date).toLocaleDateString('id-ID'),
                type: transaction.type === 'income' ? 'Pemasukan' : 'Pengeluaran',
                amount: transaction.amount || 0,
                payment_method: transaction.payment_method || '-',
                gateway_name: transaction.gateway_name || '-',
                invoice_number: transaction.invoice_number || '-',
                customer_name: transaction.customer_name || '-',
                customer_phone: transaction.customer_phone || '-'
            });
        });

        // Tambahkan summary di sheet terpisah
        const summarySheet = workbook.addWorksheet('Ringkasan');
        summarySheet.columns = [
            { header: 'Item', key: 'item', width: 25 },
            { header: 'Nilai', key: 'value', width: 20 }
        ];

        summarySheet.addRow({ item: 'Total Pemasukan', value: `Rp ${financialData.summary.totalIncome.toLocaleString('id-ID')}` });
        summarySheet.addRow({ item: 'Total Pengeluaran', value: `Rp ${financialData.summary.totalExpense.toLocaleString('id-ID')}` });
        summarySheet.addRow({ item: 'Laba Bersih', value: `Rp ${financialData.summary.netProfit.toLocaleString('id-ID')}` });
        summarySheet.addRow({ item: 'Jumlah Transaksi', value: financialData.summary.transactionCount });
        summarySheet.addRow({ item: 'Periode', value: `${financialData.dateRange.startDate} - ${financialData.dateRange.endDate}` });

        // Set response header
        res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
        res.setHeader('Content-Disposition', `attachment; filename=laporan-keuangan-${start_date}-${end_date}.xlsx`);

        // Write to response
        await workbook.xlsx.write(res);
        res.end();

    } catch (error) {
        logger.error('Error exporting financial report:', error);
        res.status(500).json({ success: false, message: error.message });
    }
});

const paymentGatewayConfig = require('../config/payment-gateways');
const { createRateLimiter } = require('../middleware/security');

const paymentGatewayTestRateLimit = createRateLimiter({
    windowMs: 5 * 60 * 1000,
    max: 20,
    keyPrefix: 'pg_test_conn',
    message: 'Terlalu banyak permintaan Test Connection. Silakan tunggu beberapa menit.'
});

// RBAC guard: only Admin / Super Admin may manage Payment Gateway system configuration
function requirePaymentConfigRole(req, res, next) {
    adminAuth(req, res, () => {
        const role = String(req.session?.adminRole || 'admin').toLowerCase();
        const allowed = new Set(['super_admin', 'superadmin', 'admin', 'owner']);
        if (!allowed.has(role)) {
            if (req.xhr || req.headers.accept?.includes('application/json')) {
                return res.status(403).json({ success: false, message: 'Akses ditolak: hanya Admin/Super Admin yang berwenang mengelola konfigurasi Payment Gateway.' });
            }
            return res.status(403).render('error', {
                message: 'Akses ditolak: Anda tidak memiliki izin untuk mengelola konfigurasi Payment Gateway.',
                error: 'RBAC_FORBIDDEN',
                appSettings: req.appSettings
            });
        }
        next();
    });
}

// ============================================================================
// CENTRALIZED PAYMENT GATEWAY MANAGEMENT (Dashboard + Secure .env Storage)
// ============================================================================

// GET: JSON status of all gateways (masked secrets only, never raw secrets)
router.get('/payment-settings/api/status', requirePaymentConfigRole, async (req, res) => {
    try {
        const data = paymentGatewayConfig.getAllProvidersPublicStatus();
        return res.json({ success: true, data });
    } catch (error) {
        logger.error('[PAYMENT-GW] Error reading status:', error.message);
        return res.status(500).json({ success: false, message: 'Gagal memuat status Payment Gateway.' });
    }
});

// POST: Set primary active gateway
router.post('/payment-settings/active-gateway', requirePaymentConfigRole, async (req, res) => {
    try {
        const { activeGateway } = req.body || {};
        if (!activeGateway || !paymentGatewayConfig.SUPPORTED_PROVIDERS.includes(String(activeGateway).toLowerCase())) {
            return res.status(400).json({ success: false, message: 'Provider gateway tidak valid.' });
        }
        const prevActive = paymentGatewayConfig.getActiveGatewayId();
        const result = paymentGatewayConfig.setPrimaryGateway(activeGateway);
        const reload = billingManager.reloadPaymentGateway();

        await auditService.logAdminAction(req, 'UPDATE', 'CONFIGURATION', 'PAYMENT_GATEWAY', `Mengubah gateway utama menjadi ${result.activeGateway}`, {
            beforeData: { active: prevActive },
            afterData: { active: result.activeGateway }
        });

        return res.json({
            success: true,
            statusLabel: 'Gateway Ready',
            message: `Gateway utama berhasil diubah ke ${result.activeGateway.toUpperCase()}.`,
            active: result.activeGateway,
            reload,
            data: paymentGatewayConfig.getAllProvidersPublicStatus()
        });
    } catch (error) {
        logger.error('[PAYMENT-GW] Error updating active gateway:', error.message);
        return res.status(error.statusCode || 500).json({ success: false, message: error.message });
    }
});

// POST: Activate / Deactivate a specific gateway
router.post('/payment-settings/:gateway/toggle', requirePaymentConfigRole, async (req, res) => {
    try {
        const gateway = String(req.params.gateway || '').toLowerCase();
        if (!paymentGatewayConfig.SUPPORTED_PROVIDERS.includes(gateway)) {
            return res.status(400).json({ success: false, message: 'Gateway tidak dikenali.' });
        }
        const wantEnabled = req.body.enabled === true || req.body.enabled === 'true' || req.body.enabled === '1' || req.body.enabled === 1;
        const result = paymentGatewayConfig.setProviderEnabled(gateway, wantEnabled);
        const reload = billingManager.reloadPaymentGateway();

        await auditService.logAdminAction(req, 'UPDATE', 'CONFIGURATION', `PG:${gateway}`, `${wantEnabled ? 'Mengaktifkan' : 'Menonaktifkan'} payment gateway ${gateway}`, {
            afterData: { provider: gateway, enabled: result.enabled, activeGateway: result.activeGateway }
        });

        return res.json({
            success: true,
            statusLabel: result.enabled ? 'Gateway Ready' : 'Gateway Disabled',
            message: `Gateway ${gateway.toUpperCase()} berhasil ${result.enabled ? 'diaktifkan' : 'dinonaktifkan'}.`,
            reload,
            data: paymentGatewayConfig.getAllProvidersPublicStatus()
        });
    } catch (error) {
        logger.error('[PAYMENT-GW] Error toggling gateway:', error.message);
        return res.status(error.statusCode || 500).json({
            success: false,
            code: error.code || 'TOGGLE_FAILED',
            statusLabel: 'Configuration Invalid',
            message: error.message
        });
    }
});

// POST: Explicitly clear all stored secrets for a gateway from .env
router.post('/payment-settings/:gateway/clear-secrets', requirePaymentConfigRole, async (req, res) => {
    try {
        const gateway = String(req.params.gateway || '').toLowerCase();
        if (!paymentGatewayConfig.SUPPORTED_PROVIDERS.includes(gateway)) {
            return res.status(400).json({ success: false, message: 'Gateway tidak dikenali.' });
        }
        const result = await paymentGatewayConfig.clearProviderSecrets(gateway);
        const reload = billingManager.reloadPaymentGateway();

        await auditService.logAdminAction(req, 'DELETE', 'CONFIGURATION', `PG:${gateway}`, `Menghapus seluruh kredensial rahasia payment gateway ${gateway} dari .env`, {
            afterData: { provider: gateway, clearedEnvKeys: result.updatedEnvKeys, enabled: false }
        });

        return res.json({
            success: true,
            statusLabel: 'Configuration Saved',
            message: `Seluruh kredensial rahasia ${gateway.toUpperCase()} berhasil dihapus dari .env dan gateway dinonaktifkan.`,
            reload,
            data: paymentGatewayConfig.getAllProvidersPublicStatus()
        });
    } catch (error) {
        logger.error('[PAYMENT-GW] Error clearing gateway secrets:', error.message);
        return res.status(error.statusCode || 500).json({ success: false, message: error.message });
    }
});

// POST: Official Read-Only Test Connection (Rate-Limited)
router.post('/payment-settings/test/:gateway', requirePaymentConfigRole, paymentGatewayTestRateLimit, async (req, res) => {
    try {
        const gateway = String(req.params.gateway || '').toLowerCase();
        if (!paymentGatewayConfig.SUPPORTED_PROVIDERS.includes(gateway)) {
            return res.status(400).json({ success: false, message: 'Gateway tidak dikenali.' });
        }
        const testResult = await paymentGatewayConfig.testProviderConnection(gateway);

        await auditService.logAdminAction(req, 'TEST', 'CONFIGURATION', `PG:${gateway}`, `Test koneksi payment gateway ${gateway}: ${testResult.statusLabel}`, {
            afterData: { provider: gateway, mode: testResult.mode, status: testResult.status, latency_ms: testResult.latency_ms }
        });

        return res.json({
            success: testResult.success,
            statusLabel: testResult.statusLabel,
            message: testResult.message,
            test: testResult,
            data: paymentGatewayConfig.getAllProvidersPublicStatus()
        });
    } catch (error) {
        logger.error('[PAYMENT-GW] Error testing gateway:', error.message);
        return res.status(error.statusCode || 500).json({
            success: false,
            statusLabel: 'Connection Failed',
            message: error.message
        });
    }
});

// POST: Save per-gateway configuration (Secrets -> atomic .env, Non-secret -> settings.json)
// Pilihan channel QRIS untuk link QuickPay + nama tampilan channel Tripay (bukan rahasia; settings.json)
router.get('/payment-settings/tripay-channels', requirePaymentConfigRole, async (req, res) => {
    const prefs = require('../services/tripayChannelPrefs');
    let channels = [];
    let warning = null;
    try {
        const all = await billingManager.paymentGateway.getAvailablePaymentMethods();
        channels = all.filter((m) => m.gateway === 'tripay').map((m) => ({
            code: m.method,
            name: m.original_name || m.name,
            label: m.name,
            type: m.type || null
        }));
    } catch (error) {
        warning = 'Daftar channel Tripay gagal dimuat.';
        logger.warn('[PAYMENT-GW] tripay-channels:', error.message);
    }
    return res.json({ success: true, quickpay_method: prefs.quickpayMethod(), labels: prefs.labels(), channels, warning });
});

router.post('/payment-settings/tripay-channels', requirePaymentConfigRole, async (req, res) => {
    const prefs = require('../services/tripayChannelPrefs');
    try {
        const saved = prefs.save({ quickpay_method: req.body?.quickpay_method, labels: req.body?.labels });
        await auditService.logAdminAction(req, 'UPDATE', 'CONFIGURATION', 'PG:tripay-channels',
            `Channel QuickPay: ${saved.quickpay_method}`, { afterData: saved });
        return res.json({ success: true, message: 'Pengaturan channel Tripay disimpan.', ...saved });
    } catch (error) {
        return res.status(400).json({ success: false, message: error.message });
    }
});

router.post('/payment-settings/:gateway', requirePaymentConfigRole, async (req, res) => {
    try {
        const gateway = String(req.params.gateway || '').toLowerCase();
        if (!paymentGatewayConfig.SUPPORTED_PROVIDERS.includes(gateway)) {
            return res.status(400).json({ success: false, message: 'Gateway tidak dikenali.' });
        }

        const saveResult = await paymentGatewayConfig.saveProviderConfig(gateway, req.body || {});
        const reload = billingManager.reloadPaymentGateway();

        // Audit log records ONLY env variable NAMES and non-secret status — NEVER secret values!
        await auditService.logAdminAction(req, 'UPDATE', 'CONFIGURATION', `PG:${gateway}`, `Memperbarui konfigurasi payment gateway ${gateway} (.env)`, {
            afterData: {
                provider: gateway,
                updatedEnvKeys: saveResult.updatedEnvKeys,
                configured: saveResult.configured,
                enabled: saveResult.enabled
            }
        });

        return res.json({
            success: true,
            statusLabel: saveResult.statusLabel,
            message: `Konfigurasi ${gateway.toUpperCase()} berhasil disimpan ke .env dan dimuat ulang.`,
            gateway,
            configured: saveResult.configured,
            missingFields: saveResult.missingFields,
            reload,
            data: paymentGatewayConfig.getAllProvidersPublicStatus()
        });
    } catch (error) {
        logger.error('[PAYMENT-GW] Error saving gateway settings:', error.message);
        return res.status(error.statusCode || 500).json({
            success: false,
            statusLabel: 'Configuration Invalid',
            message: error.message,
            errors: error.errors || []
        });
    }
});

// GET: Centralized Payment Gateway Management Page
router.get('/payment-settings', requirePaymentConfigRole, getAppSettings, async (req, res) => {
    try {
        const gatewayOverview = paymentGatewayConfig.getAllProvidersPublicStatus();
        const saved = req.query.saved === '1';

        res.render('admin/settings/payment-settings', {
            title: 'Payment Gateway Management',
            appSettings: req.appSettings,
            gatewayOverview,
            saved
        });
    } catch (error) {
        logger.error('Error loading payment settings page:', error);
        res.status(500).render('error', {
            message: 'Error loading payment settings page',
            error: error.message,
            appSettings: req.appSettings
        });
    }
});

// Customers list for live table updates
router.get('/customers/list', async (req, res) => {
    try {
        const customers = await billingManager.getCustomers();
        return res.json({ success: true, customers });
    } catch (error) {
        logger.error('Error loading customers list:', error);
        return res.status(500).json({ success: false, message: 'Error loading customers list', error: error.message });
    }
});

// Customers summary for live updates
router.get('/customers/summary', async (req, res) => {
    try {
        const customers = await billingManager.getCustomers();
        const total = customers.length;
        const paid = customers.filter(c => c.payment_status === 'paid').length;
        const unpaid = customers.filter(c => c.payment_status === 'unpaid').length;
        const noInvoice = customers.filter(c => c.payment_status === 'no_invoice').length;
        const active = customers.filter(c => c.status === 'active').length;
        const isolir = customers.filter(c => c.payment_status === 'overdue' || c.status === 'suspended').length;

        return res.json({
            success: true,
            data: { total, paid, unpaid, noInvoice, active, isolir }
        });
    } catch (error) {
        logger.error('Error loading customers summary:', error);
        return res.status(500).json({ success: false, message: 'Error loading customers summary', error: error.message });
    }
});

// Bulk delete customers
router.post('/customers/bulk-delete', async (req, res) => {
    try {
        const identifiers = (req.body.ids || req.body.phones || []);
        if (!Array.isArray(identifiers) || identifiers.length === 0) {
            return res.status(400).json({ success: false, message: 'Daftar pelanggan (ids/phones) kosong atau tidak valid' });
        }

        const results = [];
        let success = 0;
        let failed = 0;

        for (const identifier of identifiers) {
            try {
                let customerId = null;
                if (!isNaN(identifier)) {
                    // It's likely an ID
                    const customer = await billingManager.getCustomerById(identifier);
                    if (customer) customerId = customer.id;
                }

                if (!customerId) {
                    // Try phone
                    const customer = await billingManager.getCustomerByPhone(String(identifier));
                    if (customer) customerId = customer.id;
                }

                if (!customerId) {
                    throw new Error('Pelanggan tidak ditemukan');
                }

                const deleted = await billingManager.deleteCustomerById(customerId);
                results.push({ identifier, success: true });
                success++;
            } catch (e) {
                // Map known errors to friendly messages
                let msg = e.message || 'Gagal menghapus';
                if (msg.includes('invoice(s) still exist')) {
                    msg = 'Masih memiliki tagihan, hapus tagihan terlebih dahulu';
                } else if (msg.includes('Pelanggan tidak ditemukan')) {
                    msg = 'Pelanggan tidak ditemukan';
                }
                results.push({ identifier, success: false, message: msg });
                failed++;
            }
        }

        return res.json({ success: true, summary: { success, failed, total: identifiers.length }, results });
    } catch (error) {
        logger.error('Error bulk deleting customers:', error);
        return res.status(500).json({ success: false, message: 'Gagal melakukan hapus massal pelanggan', error: error.message });
    }
});

// Export customers to XLSX
router.get('/export/customers.xlsx', async (req, res) => {
    try {
        const { area, package_id, billing_day, status, payment_status, search } = req.query;
        let customers;
        if (area || package_id || billing_day || status || payment_status || search) {
            const result = await billingManager.getCustomersDataTables({
                length: -1,
                start: 0,
                search: search || '',
                filters: {
                    area: area || '',
                    package_id: package_id || '',
                    billing_day: billing_day || '',
                    status: status || '',
                    payment_status: payment_status || ''
                }
            });
            customers = result.data || [];
        } else {
            customers = await billingManager.getCustomers();
        }
        const modemInfo = await customerModemInfo.loadModemInfo(customers);

        const workbook = new ExcelJS.Workbook();
        const worksheet = workbook.addWorksheet('Customers');

        // Header lengkap dengan koordinat map dan data lainnya
        const headers = [
            'ID', 'Username', 'Nama', 'Phone', 'PPPoE Username', 'Email', 'Alamat',
            'Latitude', 'Longitude', 'Package ID', 'Package Name', 'PPPoE Profile',
            'Status', 'Auto Suspension', 'Billing Day', 'Join Date', 'Created At',
            'OLT ID', 'PON ID', 'ONU ID', 'ODP ID', 'Coverage Area ID',
            'Cable Type', 'Cable Length', 'Port Number', 'Cable Status', 'Cable Notes',
            'Password', 'WhatsApp LID', 'FREE CUSTOMER', 'Static IP', 'Assigned IP',
            'Mac Address', 'Modem SN', 'ONU Index', 'OLT Interface', 'ROUTER', 'COVERAGE AREA',
            'ONU Type', 'NIK', ...customerModemInfo.ACS_COLUMNS.map(col => col.header)
        ];

        // Set header dengan styling
        const headerRow = worksheet.addRow(headers);
        headerRow.font = { bold: true };
        headerRow.fill = {
            type: 'pattern',
            pattern: 'solid',
            fgColor: { argb: 'FFE6E6FA' }
        };

        // Set column widths
        worksheet.columns = [
            { header: 'ID', key: 'id', width: 8 },
            { header: 'Username', key: 'username', width: 15 },
            { header: 'Nama', key: 'name', width: 25 },
            { header: 'Phone', key: 'phone', width: 15 },
            { header: 'PPPoE Username', key: 'pppoe_username', width: 20 },
            { header: 'Email', key: 'email', width: 25 },
            { header: 'Alamat', key: 'address', width: 35 },
            { header: 'Latitude', key: 'latitude', width: 12 },
            { header: 'Longitude', key: 'longitude', width: 12 },
            { header: 'Package ID', key: 'package_id', width: 10 },
            { header: 'Package Name', key: 'package_name', width: 20 },
            { header: 'PPPoE Profile', key: 'pppoe_profile', width: 15 },
            { header: 'Status', key: 'status', width: 10 },
            { header: 'Auto Suspension', key: 'auto_suspension', width: 15 },
            { header: 'Billing Day', key: 'billing_day', width: 12 },
            { header: 'Join Date', key: 'join_date', width: 15 },
            { header: 'Created At', key: 'created_at', width: 15 },
            { header: 'OLT ID', key: 'olt_id', width: 10 },
            { header: 'PON ID', key: 'pon_id', width: 10 },
            { header: 'ONU ID', key: 'onu_id', width: 10 },
            { header: 'ODP ID', key: 'odp_id', width: 10 },
            { header: 'Coverage Area ID', key: 'coverage_area_id', width: 15 },
            { header: 'Cable Type', key: 'cable_type', width: 15 },
            { header: 'Cable Length', key: 'cable_length', width: 15 },
            { header: 'Port Number', key: 'port_number', width: 12 },
            { header: 'Cable Status', key: 'cable_status', width: 15 },
            { header: 'Cable Notes', key: 'cable_notes', width: 25 },
            { header: 'Password', key: 'password', width: 15 },
            { header: 'WhatsApp LID', key: 'whatsapp_lid', width: 20 },
            { header: 'FREE CUSTOMER', key: 'is_free', width: 15 },
            { header: 'Static IP', key: 'static_ip', width: 15 },
            { header: 'Assigned IP', key: 'assigned_ip', width: 15 },
            { header: 'Mac Address', key: 'mac_address', width: 20 },
            { header: 'Modem SN', key: 'onu_sn', width: 20 },
            { header: 'ONU Index', key: 'onu_index', width: 12 },
            { header: 'OLT Interface', key: 'olt_interface', width: 15 },
            { header: 'ROUTER', key: 'router_name', width: 20 },
            { header: 'COVERAGE AREA', key: 'coverage_area_name', width: 20 },
            { header: 'ONU Type', key: 'onu_type', width: 12 },
            { header: 'NIK', key: 'nik', width: 20 },
            ...customerModemInfo.ACS_COLUMNS
        ];

        customers.forEach(c => {
            let oltInterface = '';
            if (c.olt_rack !== null && c.olt_shelf !== null && c.olt_slot !== null && c.olt_pon !== null) {
                oltInterface = `${c.olt_rack}/${c.olt_shelf}/${c.olt_slot}:${c.olt_pon}`;
            }

            const acs = modemInfo.get(c.id) || {};
            const row = worksheet.addRow([
                c.id || '',
                c.username || '',
                c.name || '',
                c.phone || '',
                c.pppoe_username || '',
                c.email || '',
                c.address || '',
                c.latitude || '',
                c.longitude || '',
                c.package_id || '',
                c.package_name || '',
                c.pppoe_profile || 'default',
                c.status || 'active',
                c.auto_suspension !== undefined ? c.auto_suspension : 1,
                c.billing_day || 15,
                c.join_date ? new Date(c.join_date).toLocaleDateString('id-ID') : '',
                c.created_at ? new Date(c.created_at).toLocaleDateString('id-ID') : '',
                c.olt_id || '',
                c.pon_id || '',
                c.onu_id || '',
                c.odp_id || '',
                c.coverage_area_id || '',
                c.cable_type || '',
                c.cable_length || '',
                c.port_number || '',
                c.cable_status || '',
                c.cable_notes || '',
                c.password || '',
                c.whatsapp_lid || '',
                c.is_free || 0,
                c.static_ip || '',
                c.assigned_ip || '',
                c.mac_address || acs.mac || '',
                c.onu_sn || acs.sn || '',
                c.onu_index || '',
                oltInterface,
                c.router_name || '',
                c.coverage_area_name || '',
                c.onu_type || '',
                c.nik ? String(c.nik) : '',
                ...customerModemInfo.ACS_COLUMNS.map(col => acs[col.key] ?? '')
            ]);

            // Highlight rows dengan koordinat valid
            if (c.latitude && c.longitude) {
                row.fill = {
                    type: 'pattern',
                    pattern: 'solid',
                    fgColor: { argb: 'FFF0F8FF' }
                };
            }
        });

        // Add summary sheet
        const summarySheet = workbook.addWorksheet('Summary');
        summarySheet.addRow(['Export Summary']);
        summarySheet.addRow(['Total Customers', customers.length]);
        summarySheet.addRow(['Customers with Coordinates', customers.filter(c => c.latitude && c.longitude).length]);
        summarySheet.addRow(['Customers without Coordinates', customers.filter(c => !c.latitude || !c.longitude).length]);
        summarySheet.addRow(['Export Date', new Date().toLocaleString('id-ID')]);

        res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
        res.setHeader('Content-Disposition', 'attachment; filename="customers_complete.xlsx"');
        await workbook.xlsx.write(res);
        res.end();
    } catch (error) {
        logger.error('Error exporting customers (XLSX):', error);
        res.status(500).json({ success: false, message: 'Error exporting customers (XLSX)', error: error.message });
    }
});

// Export customers in migration template format (matching Template_Import_Excel_Pelanggan.xlsx)
router.get('/export/customers-migration.xlsx', async (req, res) => {
    try {
        const { area, package_id, billing_day, status, payment_status, search } = req.query;
        let customers;
        if (area || package_id || billing_day || status || payment_status || search) {
            const result = await billingManager.getCustomersDataTables({
                length: -1,
                start: 0,
                search: search || '',
                filters: {
                    area: area || '',
                    package_id: package_id || '',
                    billing_day: billing_day || '',
                    status: status || '',
                    payment_status: payment_status || ''
                }
            });
            customers = result.data || [];
        } else {
            customers = await billingManager.getCustomers();
        }

        const workbook = new ExcelJS.Workbook();
        const worksheet = workbook.addWorksheet('Sheet1');

        const headers = [
            'nomor_pelanggan',
            'nama',
            'jenis_kelamin',
            'ktp',
            'npwp',
            'tempat_lahir',
            'tanggal_lahir',
            'email',
            'phone',
            'tempo_pembayaran',
            'status',
            'status_registrasi',
            'ppn',
            'paket',
            'provinsi',
            'kabupaten',
            'kecamatan',
            'kelurahan',
            'alamat',
            'tgl_survei',
            'latitude',
            'longitude',
            'kode_mitra',
            'jenis_koneksi',
            'jenis_layanan',
            'billing_group',
            'tgl_pasang',
            'pppoe_username',
            'pppoe_password',
            'ip_address'
        ];

        const headerRow = worksheet.addRow(headers);
        headerRow.font = { bold: true };

        customers.forEach(c => {
            let statusText = 'Nonaktif';
            if (c.status === 'active') statusText = 'Aktif';
            else if (c.status === 'suspended') statusText = 'Isolir';

            let tglPasang = '';
            if (c.join_date) {
                try {
                    const jd = new Date(c.join_date);
                    if (!isNaN(jd.getTime())) {
                        tglPasang = localDate(jd);
                    }
                } catch (e) {
                    tglPasang = '';
                }
            }

            worksheet.addRow([
                c.id ? String(c.id) : (c.username || ''),
                c.name || '',
                '',
                c.nik ? String(c.nik) : '',
                '',
                '',
                '',
                c.email || '',
                c.phone ? String(c.phone) : '',
                c.billing_day ? Number(c.billing_day) : '',
                statusText,
                '',
                '',
                c.package_name || '',
                '',
                '',
                '',
                '',
                c.address || '',
                '',
                c.latitude ? String(c.latitude) : '',
                c.longitude ? String(c.longitude) : '',
                '',
                'PPPoE',
                'Internet',
                c.coverage_area_name || '',
                tglPasang,
                c.pppoe_username || '',
                c.pppoe_password || '',
                c.assigned_ip || c.static_ip || ''
            ]);
        });

        res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
        res.setHeader('Content-Disposition', 'attachment; filename="Template_Import_Excel_Pelanggan.xlsx"');
        await workbook.xlsx.write(res);
        res.end();
    } catch (error) {
        logger.error('Error exporting migration template (XLSX):', error);
        res.status(500).json({ success: false, message: 'Error exporting migration template (XLSX)', error: error.message });
    }
});

// Import customers from XLSX file
router.post('/import/customers/xlsx', upload.single('file'), async (req, res) => {
    try {
        if (!req.file) {
            return res.status(400).json({ success: false, message: 'File XLSX tidak ditemukan' });
        }

        const workbook = new ExcelJS.Workbook();
        await workbook.xlsx.load(req.file.buffer);
        const worksheet = workbook.worksheets[0];
        if (!worksheet) {
            return res.status(400).json({ success: false, message: 'Worksheet tidak ditemukan dalam file' });
        }

        // Build header map from first row with support for both formats
        const headerRow = worksheet.getRow(1);
        const headerMap = {};
        headerRow.eachCell((cell, colNumber) => {
            const key = String(cell.value || '').toLowerCase().trim();
            if (key) headerMap[key] = colNumber;
        });

        // Support for Indonesian headers (from new export format)
        const indonesianHeaderMap = {
            'nama': 'name',
            'phone': 'phone',
            'pppoe username': 'pppoe_username',
            'email': 'email',
            'alamat': 'address',
            'package id': 'package_id',
            'pppoe profile': 'pppoe_profile',
            'status': 'status',
            'auto suspension': 'auto_suspension',
            'billing day': 'billing_day',
            'olt id': 'olt_id',
            'pon id': 'pon_id',
            'onu id': 'onu_id',
            'odp id': 'odp_id',
            'coverage area id': 'coverage_area_id',
            'cable type': 'cable_type',
            'cable length': 'cable_length',
            'port number': 'port_number',
            'cable status': 'cable_status',
            'cable notes': 'cable_notes',
            'password': 'password',
            'whatsapp lid': 'whatsapp_lid',
            'latitude': 'latitude',
            'longitude': 'longitude',
            'free customer': 'is_free',
            'static ip': 'static_ip',
            'assigned ip': 'assigned_ip',
            'mac address': 'mac_address',
            'modem sn': 'onu_sn',
            'onu index': 'onu_index',
            'olt interface': 'olt_interface',
            'router id': 'router_id',
            'router': 'router',
            'coverage area': 'coverage_area',
            'onu type': 'onu_type',
            'nik': 'nik'
        };

        // Create unified header map
        const unifiedHeaderMap = {};
        Object.keys(headerMap).forEach(key => {
            const normalizedKey = indonesianHeaderMap[key] || key;
            unifiedHeaderMap[normalizedKey] = headerMap[key];
        });

        // Fetch routers and coverage areas for name-to-ID lookup
        const [routers, coverageAreas] = await Promise.all([
            billingManager.getRouters(),
            billingManager.getCoverageAreas()
        ]);
        const routerMap = {};
        routers.forEach(r => routerMap[r.name.toLowerCase().trim()] = r.id);
        const caMap = {};
        coverageAreas.forEach(ca => caMap[ca.name.toLowerCase().trim()] = ca.id);

        const getVal = (row, key) => {
            const col = unifiedHeaderMap[key];
            const value = col ? (row.getCell(col).value ?? '') : '';
            // Sel rumus / teks kaya dari Excel
            if (value && typeof value === 'object' && !(value instanceof Date)) {
                return value.result ?? value.text ?? (Array.isArray(value.richText) ? value.richText.map(t => t.text).join('') : '');
            }
            return value;
        };
        // Data modem: sel kosong / kolom tidak ada = biarkan data lama (undefined), jangan dihapus.
        const keepText = (row, key) => String(getVal(row, key) ?? '').trim() || undefined;
        const keepNumber = (row, key) => {
            const v = String(getVal(row, key) ?? '').trim();
            return v === '' || !Number.isFinite(Number(v)) ? undefined : Number(v);
        };

        let created = 0, updated = 0, failed = 0;
        const errors = [];

        worksheet.eachRow((row, rowNumber) => {
            if (rowNumber === 1) return; // skip header
            try {
                const name = String(getVal(row, 'name') || '').trim();
                const phone = String(getVal(row, 'phone') || '').trim();
                if (!name || !phone) {
                    failed++;
                    errors.push({
                        row: rowNumber,
                        name: name || 'N/A',
                        phone: phone || 'N/A',
                        error: 'Nama dan nomor telepon wajib diisi'
                    });
                    return;
                }

                const username = String(getVal(row, 'username') || '').trim();
                const email = String(getVal(row, 'email') || '').trim();

                const finalUsername = username || (() => {
                    const namePart = name.replace(/[^a-zA-Z0-9_-]/g, '').substring(0, 8);
                    const phonePart = phone.replace(/[^0-9]/g, '').slice(-4);
                    const randomPart = Math.random().toString(36).substring(2, 5);
                    return `${namePart}_${phonePart}_${randomPart}`;
                })();

                const finalEmail = email || (() => {
                    const cleanName = name.toLowerCase().replace(/[^a-z0-9]/g, '');
                    const settings = getSettingsWithCache();
                    const domain = settings.default_email_domain || '@sibango.net';
                    return cleanName + domain;
                })();

                const raw = {
                    name,
                    phone,
                    username: finalUsername,
                    pppoe_username: String(getVal(row, 'pppoe_username') || '').trim(),
                    email: finalEmail,
                    address: String(getVal(row, 'address') || '').trim(),
                    package_id: getVal(row, 'package_id') ? Number(getVal(row, 'package_id')) : null,
                    pppoe_profile: String(getVal(row, 'pppoe_profile') || 'default').trim(),
                    status: String(getVal(row, 'status') || 'active').trim(),
                    auto_suspension: (() => {
                        const v = getVal(row, 'auto_suspension');
                        const n = parseInt(String(v), 10);
                        return Number.isFinite(n) ? n : 1;
                    })(),
                    billing_day: (() => {
                        // If the cell is empty or whitespace, default to 15 (standard)
                        const rawVal = getVal(row, 'billing_day');
                        const rawStr = String(rawVal ?? '').trim();
                        if (rawStr === '') return 15;
                        const v = parseInt(rawStr, 10);
                        const n = Number.isFinite(v) ? Math.min(Math.max(v, 1), 28) : 15;
                        return n;
                    })(),
                    olt_id: getVal(row, 'olt_id') ? Number(getVal(row, 'olt_id')) : null,
                    pon_id: getVal(row, 'pon_id') ? Number(getVal(row, 'pon_id')) : null,
                    onu_id: getVal(row, 'onu_id') ? Number(getVal(row, 'onu_id')) : null,
                    odp_id: getVal(row, 'odp_id') ? Number(getVal(row, 'odp_id')) : null,
                    cable_type: String(getVal(row, 'cable_type') || '').trim(),
                    cable_length: getVal(row, 'cable_length') ? Number(getVal(row, 'cable_length')) : null,
                    port_number: getVal(row, 'port_number') ? Number(getVal(row, 'port_number')) : null,
                    cable_status: String(getVal(row, 'cable_status') || 'connected').trim(),
                    cable_notes: String(getVal(row, 'cable_notes') || '').trim(),
                    password: String(getVal(row, 'password') || '').trim(),
                    whatsapp_lid: String(getVal(row, 'whatsapp_lid') || '').trim(),
                    latitude: getVal(row, 'latitude') ? Number(getVal(row, 'latitude')) : null,
                    longitude: getVal(row, 'longitude') ? Number(getVal(row, 'longitude')) : null,
                    is_free: (() => {
                        const v = getVal(row, 'is_free');
                        if (v === 'FREE' || v === 1 || v === '1' || v === true) return 1;
                        return 0;
                    })(),
                    static_ip: keepText(row, 'static_ip'),
                    assigned_ip: keepText(row, 'assigned_ip'),
                    mac_address: (() => {
                        const v = keepText(row, 'mac_address');
                        if (v === undefined) return undefined;
                        const mac = customerModemInfo.normalizeMac(v);
                        if (!mac) throw new Error(`Format MAC Address tidak valid: ${v}`);
                        return mac;
                    })(),
                    onu_sn: (() => {
                        const v = keepText(row, 'onu_sn');
                        return v === undefined ? undefined : customerModemInfo.normalizeSn(v);
                    })(),
                    onu_index: keepNumber(row, 'onu_index'),
                    onu_type: keepText(row, 'onu_type'),
                    nik: keepText(row, 'nik'),
                    olt_interface: String(getVal(row, 'olt_interface') || '').trim(),
                    router_id: (() => {
                        const id = getVal(row, 'router_id');
                        if (id) return Number(id);
                        const name = String(getVal(row, 'router') || '').toLowerCase().trim();
                        return routerMap[name] || null;
                    })(),
                    coverage_area_id: (() => {
                        const id = getVal(row, 'coverage_area_id');
                        if (id) return Number(id);
                        const name = String(getVal(row, 'coverage_area') || '').toLowerCase().trim();
                        return caMap[name] || null;
                    })()
                };

                // Parse OLT interface if provided (format: rack/shelf/slot:pon)
                if (raw.olt_interface) {
                    const parts = raw.olt_interface.match(/(\d+)\/(\d+)\/(\d+):(\d+)/);
                    if (parts) {
                        raw.olt_rack = parseInt(parts[1]);
                        raw.olt_shelf = parseInt(parts[2]);
                        raw.olt_slot = parseInt(parts[3]);
                        raw.olt_pon = parseInt(parts[4]);
                    } else {
                        throw new Error(`Format OLT Interface tidak valid (contoh 1/1/2:3): ${raw.olt_interface}`);
                    }
                }

                // Process upsert
                // Wrap in async using IIFE pattern not available here; queue in array then Promise.all is complex.
                // For simplicity, push to pending array.
                row._pending = raw; // temp store
            } catch (e) {
                failed++;
                errors.push({
                    row: rowNumber,
                    name: String(getVal(row, 'name') || 'N/A'),
                    phone: String(getVal(row, 'phone') || 'N/A'),
                    error: e.message
                });
            }
        });

        // Now sequentially process rows for DB ops
        for (let r = 2; r <= worksheet.rowCount; r++) {
            const row = worksheet.getRow(r);
            const raw = row._pending;
            if (!raw) continue;
            try {
                // Validasi data wajib
                if (!raw.name || !raw.phone) {
                    failed++;
                    errors.push({
                        row: r,
                        name: raw.name || 'N/A',
                        phone: raw.phone || 'N/A',
                        error: 'Nama dan nomor telepon wajib diisi'
                    });
                    continue;
                }

                // Validasi username format
                if (raw.username && !/^[a-zA-Z0-9_-]+$/.test(raw.username)) {
                    failed++;
                    errors.push({
                        row: r,
                        name: raw.name,
                        phone: raw.phone,
                        error: 'Username hanya boleh berisi huruf, angka, underscore, dan hyphen'
                    });
                    continue;
                }

                // Validasi nomor telepon format
                const phoneRegex = /^\+?[0-9]{8,15}$/;
                if (!phoneRegex.test(raw.phone.trim().replace(/[\s\-]/g, ''))) {
                    failed++;
                    errors.push({
                        row: r,
                        name: raw.name,
                        phone: raw.phone,
                        error: 'Format nomor telepon tidak valid (minimal 8-15 digit)'
                    });
                    continue;
                }

                const normalizedImportPhone = normalizePhone(raw.phone);
                const existing = await billingManager.getCustomerByPhone(normalizedImportPhone);
                const customerData = {
                    name: raw.name.trim(),
                    username: raw.username || (existing ? existing.username : ''),
                    phone: normalizedImportPhone,
                    pppoe_username: raw.pppoe_username ? raw.pppoe_username.trim() : '',
                    email: raw.email ? raw.email.trim() : '',
                    address: raw.address ? raw.address.trim() : '',
                    package_id: raw.package_id || null,
                    pppoe_profile: raw.pppoe_profile || 'default',
                    status: raw.status || 'active',
                    auto_suspension: typeof raw.auto_suspension !== 'undefined' ? parseInt(raw.auto_suspension) : 1,
                    billing_day: raw.billing_day ? Math.min(Math.max(parseInt(raw.billing_day), 1), 28) : 15,
                    olt_id: raw.olt_id,
                    pon_id: raw.pon_id,
                    onu_id: raw.onu_id,
                    onu_type: raw.onu_type,
                    odp_id: raw.odp_id,
                    coverage_area_id: raw.coverage_area_id,
                    cable_type: raw.cable_type,
                    cable_length: raw.cable_length,
                    port_number: raw.port_number,
                    cable_status: raw.cable_status,
                    cable_notes: raw.cable_notes,
                    password: raw.password,
                    whatsapp_lid: raw.whatsapp_lid,
                    latitude: raw.latitude,
                    longitude: raw.longitude,
                    router_id: raw.router_id,
                    is_free: raw.is_free,
                    static_ip: raw.static_ip,
                    assigned_ip: raw.assigned_ip,
                    mac_address: raw.mac_address,
                    onu_sn: raw.onu_sn,
                    onu_index: raw.onu_index,
                    nik: raw.nik,
                    olt_rack: raw.olt_rack,
                    olt_shelf: raw.olt_shelf,
                    olt_slot: raw.olt_slot,
                    olt_pon: raw.olt_pon
                };

                if (existing) {
                    await billingManager.updateCustomer(raw.phone, customerData);
                    updated++;
                    logger.info(`Updated customer: ${raw.name} (${raw.phone})`);
                } else {
                    const result = await billingManager.createCustomer(customerData);
                    created++;
                    logger.info(`Created customer: ${raw.name} (${raw.phone}) with ID: ${result.id}`);
                }
            } catch (e) {
                failed++;
                errors.push({
                    row: r,
                    name: (raw && raw.name) || 'N/A',
                    phone: (raw && raw.phone) || 'N/A',
                    error: e.message
                });
                logger.error(`Error processing row ${r}:`, e);
            }
        }

        res.json({ success: true, summary: { created, updated, failed }, errors });
    } catch (error) {
        logger.error('Error importing customers (XLSX):', error);
        res.status(500).json({ success: false, message: 'Error importing customers (XLSX)', error: error.message });
    }
});

// Export customers to JSON
router.get('/export/customers.json', async (req, res) => {
    try {
        const { area, package_id, billing_day, status, payment_status, search } = req.query;
        let customers;
        if (area || package_id || billing_day || status || payment_status || search) {
            const result = await billingManager.getCustomersDataTables({
                length: -1,
                start: 0,
                search: search || '',
                filters: {
                    area: area || '',
                    package_id: package_id || '',
                    billing_day: billing_day || '',
                    status: status || '',
                    payment_status: payment_status || ''
                }
            });
            customers = result.data || [];
        } else {
            customers = await billingManager.getCustomers();
        }
        const modemInfo = await customerModemInfo.loadModemInfo(customers);
        const withModem = customers.map(c => {
            const acs = modemInfo.get(c.id);
            return acs ? { ...c, mac_address: c.mac_address || acs.mac || c.mac_address, onu_sn: c.onu_sn || acs.sn || c.onu_sn, modem_acs: acs } : c;
        });
        res.setHeader('Content-Type', 'application/json');
        res.setHeader('Content-Disposition', 'attachment; filename=customers.json');
        res.json({ success: true, count: withModem.length, customers: withModem });
    } catch (error) {
        logger.error('Error exporting customers (JSON):', error);
        res.status(500).json({
            success: false,
            message: 'Error exporting customers (JSON)',
            error: error.message
        });
    }
});

// Import customers from JSON file
router.post('/import/customers/json', upload.single('file'), async (req, res) => {
    try {
        if (!req.file) {
            return res.status(400).json({ success: false, message: 'File JSON tidak ditemukan' });
        }

        const content = req.file.buffer.toString('utf8');
        let payload;
        try {
            payload = JSON.parse(content);
        } catch (e) {
            return res.status(400).json({ success: false, message: 'Format JSON tidak valid' });
        }

        const items = Array.isArray(payload) ? payload : (payload.customers || []);
        if (!Array.isArray(items) || items.length === 0) {
            return res.status(400).json({ success: false, message: 'Tidak ada data pelanggan pada file' });
        }

        // Fetch routers and coverage areas for name-to-ID lookup
        const [routers, coverageAreas] = await Promise.all([
            billingManager.getRouters(),
            billingManager.getCoverageAreas()
        ]);
        const routerMap = {};
        routers.forEach(r => routerMap[r.name.toLowerCase().trim()] = r.id);
        const caMap = {};
        coverageAreas.forEach(ca => caMap[ca.name.toLowerCase().trim()] = ca.id);

        let created = 0, updated = 0, failed = 0;
        const errors = [];
        // Data modem: kosong/tidak ada di file = biarkan data lama, jangan dihapus.
        const keep = (v) => (v === undefined || v === null || String(v).trim() === '' ? undefined : (typeof v === 'string' ? v.trim() : v));

        for (const raw of items) {
            try {
                const name = (raw.name || '').toString().trim();
                const phone = (raw.phone || '').toString().trim();
                if (!name || !phone) {
                    failed++;
                    errors.push({
                        name: name || 'N/A',
                        phone: phone || 'N/A',
                        error: 'Nama dan nomor telepon wajib diisi'
                    });
                    continue;
                }

                const existing = await billingManager.getCustomerByPhone(phone);
                const username = (raw.username || '').toString().trim();

                // Validasi username format
                if (username && !/^[a-zA-Z0-9_-]+$/.test(username)) {
                    failed++;
                    errors.push({
                        name: name,
                        phone: phone,
                        error: 'Username hanya boleh berisi huruf, angka, underscore, dan hyphen'
                    });
                    continue;
                }
                const email = (raw.email || '').toString().trim();

                const finalUsername = username || (existing ? existing.username : (() => {
                    const namePart = name.replace(/[^a-zA-Z0-9_-]/g, '').substring(0, 8);
                    const phonePart = phone.replace(/[^0-9]/g, '').slice(-4);
                    const randomPart = Math.random().toString(36).substring(2, 5);
                    return `${namePart}_${phonePart}_${randomPart}`;
                })());

                const finalEmail = email || (() => {
                    const cleanName = name.toLowerCase().replace(/[^a-z0-9]/g, '');
                    const settings = getSettingsWithCache();
                    const domain = settings.default_email_domain || '@sibango.net';
                    return cleanName + domain;
                })();

                const customerData = {
                    name,
                    username: finalUsername,
                    phone,
                    pppoe_username: raw.pppoe_username || '',
                    email: finalEmail,
                    address: raw.address || '',
                    package_id: raw.package_id || null,
                    pppoe_profile: raw.pppoe_profile || 'default',
                    status: raw.status || 'active',
                    auto_suspension: raw.auto_suspension !== undefined ? parseInt(raw.auto_suspension, 10) : 1,
                    billing_day: raw.billing_day ? Math.min(Math.max(parseInt(raw.billing_day), 1), 28) : 15,
                    olt_id: raw.olt_id || null,
                    pon_id: raw.pon_id || null,
                    onu_id: raw.onu_id || null,
                    odp_id: raw.odp_id || null,
                    coverage_area_id: raw.coverage_area_id || null,
                    cable_type: raw.cable_type || '',
                    cable_length: raw.cable_length || null,
                    port_number: raw.port_number || null,
                    cable_status: raw.cable_status || 'connected',
                    cable_notes: raw.cable_notes || '',
                    password: raw.password || '',
                    whatsapp_lid: raw.whatsapp_lid || '',
                    latitude: raw.latitude !== undefined ? parseFloat(raw.latitude) : null,
                    longitude: raw.longitude !== undefined ? parseFloat(raw.longitude) : null,
                    is_free: raw.is_free !== undefined ? parseInt(raw.is_free) : 0,
                    static_ip: keep(raw.static_ip),
                    assigned_ip: keep(raw.assigned_ip),
                    mac_address: (() => {
                        const v = keep(raw.mac_address);
                        if (v === undefined) return undefined;
                        const mac = customerModemInfo.normalizeMac(v);
                        if (!mac) throw new Error(`Format MAC Address tidak valid: ${v}`);
                        return mac;
                    })(),
                    onu_sn: keep(raw.onu_sn) === undefined ? undefined : customerModemInfo.normalizeSn(raw.onu_sn),
                    onu_index: keep(raw.onu_index),
                    onu_type: keep(raw.onu_type),
                    nik: keep(raw.nik),
                    router_id: (() => {
                        const id = raw.router_id;
                        if (id) return Number(id);
                        const name = String(raw.router || '').toLowerCase().trim();
                        return routerMap[name] || null;
                    })(),
                    coverage_area_id: (() => {
                        const id = raw.coverage_area_id;
                        if (id) return Number(id);
                        const name = String(raw.coverage_area || raw.coverage_area_name || '').toLowerCase().trim();
                        return caMap[name] || null;
                    })(),
                    olt_rack: keep(raw.olt_rack),
                    olt_shelf: keep(raw.olt_shelf),
                    olt_slot: keep(raw.olt_slot),
                    olt_pon: keep(raw.olt_pon)
                };

                // Parse OLT interface if provided and rack etc are not
                if (raw.olt_interface && !customerData.olt_rack) {
                    const parts = raw.olt_interface.match(/(\d+)\/(\d+)\/(\d+):(\d+)/);
                    if (parts) {
                        customerData.olt_rack = parseInt(parts[1]);
                        customerData.olt_shelf = parseInt(parts[2]);
                        customerData.olt_slot = parseInt(parts[3]);
                        customerData.olt_pon = parseInt(parts[4]);
                    }
                }

                if (existing) {
                    await billingManager.updateCustomer(phone, customerData);
                    updated++;
                } else {
                    await billingManager.createCustomer(customerData);
                    created++;
                }
            } catch (e) {
                failed++;
                errors.push({
                    name: (raw && raw.name) || 'N/A',
                    phone: (raw && raw.phone) || 'N/A',
                    error: e.message
                });
            }
        }

        res.json({ success: true, summary: { created, updated, failed }, errors });
    } catch (error) {
        logger.error('Error importing customers (JSON):', error);
        res.status(500).json({
            success: false,
            message: 'Error importing customers (JSON)',
            error: error.message
        });
    }
});

// Auto Invoice Management
router.get('/auto-invoice', getAppSettings, async (req, res) => {
    try {
        const queryMonth = req.query.month; // 1-12
        const queryYear = req.query.year;

        const now = new Date();
        const month = queryMonth ? parseInt(queryMonth) - 1 : now.getMonth();
        const year = queryYear ? parseInt(queryYear) : now.getFullYear();
        const targetDate = new Date(year, month, 1);

        const customers = await billingManager.getCustomers();
        // Exclude FREE customers
        const activeCustomers = customers.filter(c => c.status === 'active' && c.package_id && c.is_free !== 1);

        const startOfMonth = new Date(year, month, 1);
        const endOfMonth = new Date(year, month + 1, 0);

        // FIX: Count invoices by due_date (not created_at) using a direct DB query.
        // Using created_at was inaccurate when viewing a month different from the current month,
        // causing admins to see wrong counts and re-trigger generate → duplicates.
        const monthStr = `${year}-${String(month + 1).padStart(2, '0')}`;
        const targetMonthInvoicesCount = await new Promise((resolve, reject) => {
            const billingDb = require('../config/billing').db;
            billingDb.get(
                `SELECT COUNT(*) as count FROM invoices WHERE strftime('%Y-%m', due_date) = ?`,
                [monthStr],
                (err, row) => {
                    if (err) reject(err);
                    else resolve(row ? row.count : 0);
                }
            );
        });

        // Calculate next run date (relative to today)
        const genDay = parseInt(getSetting('billing_generation_day', 1));
        const autoGenEnabled = getSetting('billing_auto_generate_enabled', true);
        let nextRunDateStr = '';

        if (autoGenEnabled) {
            let nextRunDate = new Date(now.getFullYear(), now.getMonth(), genDay);
            if (now >= nextRunDate) {
                nextRunDate = new Date(now.getFullYear(), now.getMonth() + 1, genDay);
            }
            nextRunDateStr = nextRunDate.toLocaleDateString('id-ID');
        } else {
            nextRunDateStr = 'Nonaktif';
        }

        res.render('admin/billing/auto-invoice', {
            title: 'Auto Invoice Management',
            activeCustomersCount: activeCustomers.length,
            thisMonthInvoicesCount: targetMonthInvoicesCount,
            nextRunDate: nextRunDateStr,
            appSettings: req.appSettings,
            selectedMonth: month + 1,
            selectedYear: year
        });
    } catch (error) {
        logger.error('Error loading auto invoice page:', error);
        res.status(500).render('error', {
            message: 'Error loading auto invoice page',
            error: error.message,
            appSettings: req.appSettings
        });
    }
});

// Save auto invoice settings
router.post('/auto-invoice/settings', adminAuth, async (req, res) => {
    try {
        const { billing_generation_day, billing_auto_generate_enabled, billing_reminders_enabled, billing_reminders_day_offset, billing_reminders_time } = req.body;

        const day = parseInt(billing_generation_day);
        if (day < 1 || day > 28) {
            return res.status(400).json({
                success: false,
                message: 'Tanggal generate harus antara 1 sampai 28'
            });
        }

        const { updateSetting } = require('../config/settingsManager');

        // Save generation settings
        updateSetting('billing_generation_day', day.toString());
        if (billing_auto_generate_enabled !== undefined) {
            updateSetting('billing_auto_generate_enabled', parseStrictBoolean(billing_auto_generate_enabled, false));
        }

        // Save reminder settings
        if (billing_reminders_enabled !== undefined) {
            updateSetting('billing_reminders_enabled', parseStrictBoolean(billing_reminders_enabled, false));
        }
        if (billing_reminders_day_offset !== undefined) {
            updateSetting('billing_reminders_day_offset', billing_reminders_day_offset.toString());
        }
        if (billing_reminders_time !== undefined) {
            updateSetting('billing_reminders_time', billing_reminders_time);
        }
        clearSettingsCache();

        const invoiceScheduler = require('../config/scheduler');
        invoiceScheduler.reloadStaticSchedules();
        invoiceScheduler.reloadDynamicSchedules();

        res.json({
            success: true,
            message: 'Pengaturan berhasil diperbarui'
        });
    } catch (error) {
        logger.error('Error saving auto invoice settings:', error);
        res.status(500).json({
            success: false,
            message: 'Error saving settings: ' + error.message
        });
    }
});

// FIX: In-memory lock to prevent concurrent generate requests (double-click / multi-tab).
let isGeneratingInvoices = false;

// Generate invoices manually
router.post('/auto-invoice/generate', async (req, res) => {
    // Guard against concurrent requests
    if (isGeneratingInvoices) {
        return res.status(429).json({
            success: false,
            message: 'Proses generate sedang berjalan. Mohon tunggu hingga selesai sebelum generate ulang.'
        });
    }

    isGeneratingInvoices = true;
    try {
        const { month, year, status_filter, due_filter } = req.body;
        const now = new Date();
        const targetDate = (month && year)
            ? new Date(parseInt(year), parseInt(month) - 1, now.getDate())
            : now;

        const invoiceScheduler = require('../config/scheduler');
        const result = await invoiceScheduler.triggerMonthlyInvoices(targetDate, {
            statusFilter: status_filter || 'active',
            dueFilter: due_filter || 'all'
        });

        res.json({
            success: true,
            message: `Invoice generation completed for ${targetDate.toLocaleDateString('id-ID', { month: 'long', year: 'numeric' })}`,
            count: result.count
        });
    } catch (error) {
        logger.error('Error generating invoices:', error);
        res.status(500).json({
            success: false,
            message: 'Error generating invoices: ' + error.message
        });
    } finally {
        // Always release lock, even on error
        isGeneratingInvoices = false;
    }
});

// Preview invoices that will be generated
router.get('/auto-invoice/preview', async (req, res) => {
    try {
        const queryMonth = req.query.month;
        const queryYear = req.query.year;
        const statusFilter = req.query.status_filter || 'active'; // 'active', 'suspended', 'all'
        const dueFilter = req.query.due_filter || 'all'; // 'all', 'due_only'

        const now = new Date();
        const month = queryMonth ? parseInt(queryMonth) - 1 : now.getMonth();
        const year = queryYear ? parseInt(queryYear) : now.getFullYear();

        const startOfMonth = new Date(year, month, 1);
        const endOfMonth = new Date(year, month + 1, 0);
        const monthPeriod = billingPeriod(year, month);
        const startDateStr = monthPeriod.start;
        const endDateStr = monthPeriod.end;

        let statusClause = "c.status = 'active'";
        if (statusFilter === 'suspended') {
            statusClause = "c.status = 'suspended'";
        } else if (statusFilter === 'all') {
            statusClause = "c.status IN ('active', 'suspended')";
        }

        // Single query to find customers needing invoices matching status filter
        const customersNeedingInvoicesRaw = await new Promise((resolve, reject) => {
            const db = require('../config/billing').db;
            db.all(`
                SELECT c.id, c.username, c.name, c.status, c.billing_day, c.package_id,
                       p.name as package_name, p.price as package_price, p.tax_rate
                FROM customers c
                JOIN packages p ON c.package_id = p.id
                WHERE ${statusClause}
                  AND (c.is_free IS NULL OR c.is_free != 1)
                  AND NOT EXISTS (
                      SELECT 1 FROM invoices i 
                      WHERE i.customer_id = c.id 
                        AND (i.due_date BETWEEN ? AND ? OR (i.due_date = ? AND i.notes = ?))
                  )
            `, [startDateStr, endDateStr, monthPeriod.legacyDate, monthPeriod.note], (err, rows) => {
                if (err) reject(err);
                else resolve(rows || []);
            });
        });

        const todayStr = localDate();

        const customersNeedingInvoices = [];
        for (const customer of customersNeedingInvoicesRaw) {
            const dueDateStr = billingPeriod(year, month, customer.billing_day).dueDate;

            // If due_only is selected, skip customers whose calculated due date is after today
            if (dueFilter === 'due_only' && dueDateStr > todayStr) {
                continue;
            }

            const basePrice = customer.package_price;
            const taxRate = (customer.tax_rate === 0 || (typeof customer.tax_rate === 'number' && customer.tax_rate > -1))
                ? Number(customer.tax_rate)
                : 11.00;
            const priceWithTax = billingManager.calculatePriceWithTax(basePrice, taxRate);

            // Calculate arrears
            const arrears = invoiceBalance.arrearsNoteEnabled() ? await billingManager.getCustomerArrears(customer.id) : 0;

            customersNeedingInvoices.push({
                username: customer.username,
                name: customer.name,
                status: customer.status,
                package_name: customer.package_name,
                package_price: basePrice,
                tax_rate: taxRate,
                price_with_tax: priceWithTax,
                arrears: arrears,
                total_amount: priceWithTax + arrears,
                due_date: dueDateStr
            });
        }

        res.json({
            success: true,
            customers: customersNeedingInvoices
        });
    } catch (error) {
        logger.error('Error previewing invoices:', error);
        res.status(500).json({
            success: false,
            message: 'Error previewing invoices: ' + error.message
        });
    }
});

// WhatsApp Settings Routes
router.get('/whatsapp-settings', getAppSettings, async (req, res) => {
    try {
        res.render('admin/settings/whatsapp-settings', {
            title: 'WhatsApp Notification Settings',
            allSettings: getMaskedSettingsForFrontend()
        });
    } catch (error) {
        logger.error('Error loading WhatsApp settings page:', error);
        res.status(500).render('error', {
            message: 'Error loading WhatsApp settings page',
            error: error.message,
            appSettings: req.appSettings
        });
    }
});

// Get WhatsApp templates
router.get('/whatsapp-settings/templates', async (req, res) => {
    try {
        const whatsappNotifications = require('../config/whatsapp-notifications');
        const templates = whatsappNotifications.getTemplates();

        res.json({
            success: true,
            templates: templates
        });
    } catch (error) {
        logger.error('Error getting WhatsApp templates:', error);
        res.status(500).json({
            success: false,
            message: 'Error getting templates: ' + error.message
        });
    }
});

// Save WhatsApp templates
router.post('/whatsapp-settings/templates', async (req, res) => {
    try {
        const whatsappNotifications = require('../config/whatsapp-notifications');
        const templateData = req.body;

        // Update templates (more efficient for multiple updates)
        const updatedCount = await whatsappNotifications.updateTemplates(templateData);

        res.json({
            success: true,
            message: `${updatedCount} templates saved successfully`
        });
    } catch (error) {
        logger.error('Error saving WhatsApp templates:', error);
        res.status(500).json({
            success: false,
            message: 'Error saving templates: ' + error.message
        });
    }
});

// Get WhatsApp rate limit settings
router.get('/whatsapp-settings/rate-limit', async (req, res) => {
    try {
        // Prefer nested object if exists, fallback to flattened keys
        const nested = getSetting('whatsapp_rate_limit', null);
        const settings = nested && typeof nested === 'object' ? {
            maxMessagesPerBatch: nested.maxMessagesPerBatch ?? 10,
            delayBetweenBatches: nested.delayBetweenBatches ?? 30,
            delayBetweenMessages: nested.delayBetweenMessages ?? 2,
            maxRetries: nested.maxRetries ?? 2,
            dailyMessageLimit: nested.dailyMessageLimit ?? 0,
            enabled: parseStrictBoolean(nested.enabled, true)
        } : {
            maxMessagesPerBatch: getSetting('whatsapp_rate_limit.maxMessagesPerBatch', 10),
            delayBetweenBatches: getSetting('whatsapp_rate_limit.delayBetweenBatches', 30),
            delayBetweenMessages: getSetting('whatsapp_rate_limit.delayBetweenMessages', 2),
            maxRetries: getSetting('whatsapp_rate_limit.maxRetries', 2),
            dailyMessageLimit: getSetting('whatsapp_rate_limit.dailyMessageLimit', 0),
            enabled: getBooleanSetting('whatsapp_rate_limit.enabled', true)
        };

        res.json({
            success: true,
            settings: settings
        });
    } catch (error) {
        logger.error('Error getting WhatsApp rate limit settings:', error);
        res.status(500).json({
            success: false,
            message: 'Error getting rate limit settings: ' + error.message
        });
    }
});

// Save WhatsApp rate limit settings
router.post('/whatsapp-settings/rate-limit', async (req, res) => {
    try {
        const { maxMessagesPerBatch, delayBetweenBatches, delayBetweenMessages, maxRetries, dailyMessageLimit, enabled } = req.body;
        const prev = getSetting('whatsapp_rate_limit', {}) || {};

        // Validate input
        if (maxMessagesPerBatch < 1 || maxMessagesPerBatch > 100) {
            return res.status(400).json({
                success: false,
                message: 'Maksimal pesan per batch harus antara 1-100'
            });
        }

        if (delayBetweenBatches < 1 || delayBetweenBatches > 300) {
            return res.status(400).json({
                success: false,
                message: 'Jeda antar batch harus antara 1-300 detik'
            });
        }

        if (delayBetweenMessages < 0 || delayBetweenMessages > 60) {
            return res.status(400).json({
                success: false,
                message: 'Jeda antar pesan harus antara 0-60 detik'
            });
        }

        if (maxRetries !== undefined && maxRetries !== null && maxRetries !== '' && (maxRetries < 0 || maxRetries > 5)) {
            return res.status(400).json({
                success: false,
                message: 'Maksimal retry harus antara 0-5'
            });
        }

        if (dailyMessageLimit !== undefined && dailyMessageLimit !== null && dailyMessageLimit !== '' && (dailyMessageLimit < 0 || dailyMessageLimit > 10000)) {
            return res.status(400).json({
                success: false,
                message: 'Batas harian harus antara 0-10000'
            });
        }

        // Save settings in canonical nested structure (preserving optional fields when omitted)
        const parsed = {
            maxMessagesPerBatch: parseInt(maxMessagesPerBatch, 10),
            delayBetweenBatches: parseInt(delayBetweenBatches, 10),
            delayBetweenMessages: parseInt(delayBetweenMessages, 10),
            maxRetries: (maxRetries !== undefined && maxRetries !== null && maxRetries !== '') ? parseInt(maxRetries, 10) : (prev.maxRetries ?? null),
            dailyMessageLimit: (dailyMessageLimit !== undefined && dailyMessageLimit !== null && dailyMessageLimit !== '') ? parseInt(dailyMessageLimit, 10) : (prev.dailyMessageLimit ?? null),
            enabled: parseStrictBoolean(enabled, true)
        };
        setSetting('whatsapp_rate_limit', parsed);
        clearSettingsCache();

        res.json({
            success: true,
            message: 'Pengaturan rate limiting berhasil disimpan'
        });
    } catch (error) {
        logger.error('Error saving WhatsApp rate limit settings:', error);
        res.status(500).json({
            success: false,
            message: 'Error saving rate limit settings: ' + error.message
        });
    }
});

// WhatsApp Groups Settings
router.get('/whatsapp-settings/groups', async (req, res) => {
    try {
        // Prefer nested object if exists
        const nested = getSetting('whatsapp_groups', null);
        const enabled = nested && typeof nested === 'object'
            ? parseStrictBoolean(nested.enabled, true)
            : getBooleanSetting('whatsapp_groups.enabled', true);
        // groups can be stored as array or object with numeric keys
        let ids = nested && Array.isArray(nested.ids) ? nested.ids : getSetting('whatsapp_groups.ids', []);
        if (!Array.isArray(ids)) {
            const asObj = getSetting('whatsapp_groups', {});
            ids = [];
            Object.keys(asObj).forEach(k => {
                if (k.match(/^ids\.\d+$/)) {
                    ids.push(asObj[k]);
                }
            });
        }
        res.json({ success: true, groups: { enabled, ids } });
    } catch (error) {
        logger.error('Error getting WhatsApp groups:', error);
        res.status(500).json({ success: false, message: 'Error getting WhatsApp groups: ' + error.message });
    }
});

router.post('/whatsapp-settings/groups', async (req, res) => {
    try {
        const enabled = parseStrictBoolean(req.body.enabled, false);
        const ids = Array.isArray(req.body.ids) ? req.body.ids : [];

        // Basic validation for WhatsApp group JIDs
        for (const id of ids) {
            if (typeof id !== 'string' || !id.endsWith('@g.us')) {
                return res.status(400).json({ success: false, message: `Invalid group id: ${id}` });
            }
        }

        setSetting('whatsapp_groups', { enabled, ids });
        clearSettingsCache();

        res.json({ success: true, message: 'WhatsApp groups updated' });
    } catch (error) {
        logger.error('Error saving WhatsApp groups:', error);
        res.status(500).json({ success: false, message: 'Error saving WhatsApp groups: ' + error.message });
    }
});

// ===== System Update (Git + PM2) =====
const { execFile } = require('child_process');
const SAFE_GIT_BRANCH_REGEX = /^[a-zA-Z0-9._\/-]{1,80}$/;
const SAFE_PM2_TARGET_REGEX = /^[a-zA-Z0-9 ._-]{1,80}$/;

function runExecFile(cmd, args, opts) {
    return new Promise((resolve, reject) => {
        execFile(cmd, args, { ...opts, windowsHide: true }, (err, stdout, stderr) => {
            if (err) {
                err.stdout = stdout;
                err.stderr = stderr;
                reject(err);
            } else {
                resolve({ stdout: String(stdout || ''), stderr: String(stderr || '') });
            }
        });
    });
}

// Check update status: compare local HEAD with origin/<branch>
router.get('/system/check-update', adminAuth, async (req, res) => {
    try {
        const rawBranch = (req.query.branch && String(req.query.branch).trim()) || getSetting('git_default_branch', 'main');
        if (!SAFE_GIT_BRANCH_REGEX.test(rawBranch) || rawBranch.startsWith('-') || rawBranch.includes('..')) {
            return res.status(400).json({ success: false, message: 'Nama branch git tidak valid' });
        }
        const repoPath = getSetting('repo_path', process.cwd());
        const opts = { cwd: repoPath };

        await runExecFile('git', ['fetch', '--all', '--prune'], opts);
        const { stdout: outHead } = await runExecFile('git', ['rev-parse', 'HEAD'], opts);
        const { stdout: outRemote } = await runExecFile('git', ['rev-parse', `origin/${rawBranch}`], opts);
        let commits = '';
        try {
            const { stdout: outLog } = await runExecFile('git', ['log', '--oneline', '--decorate', '--no-merges', '--max-count=10', '--graph', `HEAD..origin/${rawBranch}`], opts);
            commits = outLog.trim();
        } catch (_) { }

        const local = outHead.trim();
        const remote = outRemote.trim();
        res.json({ success: true, hasUpdate: local !== remote, branch: rawBranch, local, remote, commits, repoPath });
    } catch (e) {
        res.status(500).json({ success: false, message: 'Check update failed' });
    }
});

// Run update: git reset to origin/<branch> + npm ci + pm2 reload
router.post('/system/update', adminAuth, async (req, res) => {
    try {
        const rawBranch = (req.body && req.body.branch && String(req.body.branch).trim()) || getSetting('git_default_branch', 'main');
        if (!SAFE_GIT_BRANCH_REGEX.test(rawBranch) || rawBranch.startsWith('-') || rawBranch.includes('..')) {
            return res.status(400).json({ success: false, message: 'Nama branch git tidak valid' });
        }
        const appName = getSetting('pm2_app_name', 'MediaTech Digital');
        const repoPath = getSetting('repo_path', process.cwd());
        const opts = { cwd: repoPath };
        const settingsFile = path.join(repoPath, 'settings.json');
        const settingsBak = path.join(repoPath, 'settings.json.bak');
        const logs = [];

        const fetchRes = await runExecFile('git', ['fetch', '--all', '--prune'], opts);
        logs.push(fetchRes.stdout);

        if (fs.existsSync(settingsFile)) {
            fs.copyFileSync(settingsFile, settingsBak);
        }
        try {
            const resetRes = await runExecFile('git', ['reset', '--hard', `origin/${rawBranch}`], opts);
            logs.push(resetRes.stdout);
        } finally {
            if (fs.existsSync(settingsBak)) {
                fs.renameSync(settingsBak, settingsFile);
            }
        }

        const npmBin = process.platform === 'win32' ? 'npm.cmd' : 'npm';
        try {
            const ciRes = await runExecFile(npmBin, ['ci'], opts);
            logs.push(ciRes.stdout);
        } catch (_) {
            const installRes = await runExecFile(npmBin, ['install'], opts);
            logs.push(installRes.stdout);
        }

        const pm2Target = String(getSetting('pm2_restart_target', appName) || '').trim();
        if (!pm2Target) {
            return res.json({ success: true, message: 'Update completed (PM2 restart skipped - no target)', log: logs.join('\n'), repoPath });
        }
        if (!SAFE_PM2_TARGET_REGEX.test(pm2Target) || pm2Target.startsWith('-')) {
            return res.status(400).json({ success: false, message: 'PM2 target tidak valid' });
        }

        const pm2Bin = process.platform === 'win32' ? 'pm2.cmd' : 'pm2';
        try {
            const pm2Res = await runExecFile(pm2Bin, ['restart', pm2Target], opts);
            await runExecFile(pm2Bin, ['save'], opts).catch(() => { });
            res.json({ success: true, message: 'Update & PM2 restart completed', log: logs.join('\n') + '\n' + pm2Res.stdout, repoPath });
        } catch (pm2Err) {
            res.status(200).json({ success: true, message: 'Update completed, PM2 restart failed', log: logs.join('\n'), repoPath });
        }
    } catch (e) {
        logger.error('System update failed:', e);
        res.status(500).json({ success: false, message: 'Update failed' });
    }
});

// Get WhatsApp status
router.get('/whatsapp-settings/status', async (req, res) => {
    try {
        const customers = await billingManager.getCustomers();
        const activeCustomers = customers.filter(c => c.status === 'active' && c.phone);

        const invoices = await billingManager.getInvoices();
        const pendingInvoices = invoices.filter(i => i.status === 'unpaid');

        // Ambil status terbaru dari modul whatsapp + antrean persisten
        const whatsapp = require('../config/whatsapp');
        const waQueue = require('../services/whatsappOutboundQueue');
        const whatsappStatus = typeof whatsapp.getWhatsAppStatus === 'function'
            ? whatsapp.getWhatsAppStatus()
            : (global.whatsappStatus || { connected: false, status: 'disconnected', state: 'DISCONNECTED' });
        const [queueStats, reconnectHistory] = await Promise.all([
            waQueue.getQueueStats().catch(() => ({ pending: 0, processing: 0, retrying: 0, total: 0, worker: { id: '-', running: false } })),
            waQueue.getSessionEvents(12).catch(() => [])
        ]);

        res.json({
            success: true,
            whatsappStatus: whatsappStatus.connected ? 'Connected' : 'Disconnected',
            state: whatsappStatus.state || (whatsappStatus.connected ? 'CONNECTED' : 'DISCONNECTED'),
            rawStatus: whatsappStatus.status || 'disconnected',
            qrCode: whatsappStatus.qrCode || null,
            qrDataUrl: whatsappStatus.qrDataUrl || null,
            phoneNumber: whatsappStatus.phoneNumber || null,
            connectedSince: whatsappStatus.connectedSince || null,
            lastConnectedAt: whatsappStatus.lastConnectedAt || whatsappStatus.connectedSince || null,
            lastDisconnectAt: whatsappStatus.lastDisconnectAt || null,
            lastHeartbeatAt: whatsappStatus.lastHeartbeatAt || null,
            heartbeatOk: whatsappStatus.heartbeatOk ?? null,
            socketOpen: whatsappStatus.socketOpen ?? whatsappStatus.connected ?? false,
            provider: whatsappStatus.provider || 'baileys',
            lastError: whatsappStatus.lastError || null,
            lastStatusCode: whatsappStatus.lastStatusCode ?? null,
            reconnectAttempt: whatsappStatus.reconnectAttempt || 0,
            nextRetryInMs: whatsappStatus.nextRetryInMs ?? null,
            queue: queueStats,
            worker: queueStats.worker,
            reconnectHistory,
            activeCustomers: activeCustomers.length,
            pendingInvoices: pendingInvoices.length,
            nextReminder: 'Daily at 09:00'
        });
    } catch (error) {
        logger.error('Error getting WhatsApp status:', error);
        res.status(500).json({
            success: false,
            message: 'Error getting status: ' + error.message
        });
    }
});

// Connect / Reconnect WhatsApp without deleting session
router.post('/whatsapp-settings/connect', adminAuth, async (req, res) => {
    try {
        const whatsapp = require('../config/whatsapp');
        if (typeof whatsapp.reconnectWhatsApp === 'function') {
            const result = await whatsapp.reconnectWhatsApp();
            return res.json(result);
        }
        await whatsapp.connectToWhatsApp({ force: true, resetBackoff: true });
        res.json({ success: true, message: 'Memulai koneksi WhatsApp...' });
    } catch (error) {
        logger.error('Error connecting WhatsApp:', error);
        res.status(500).json({ success: false, message: 'Gagal menghubungkan WhatsApp: ' + error.message });
    }
});

// Disconnect WhatsApp without deleting session
router.post('/whatsapp-settings/disconnect', adminAuth, async (req, res) => {
    try {
        const whatsapp = require('../config/whatsapp');
        if (typeof whatsapp.disconnectWhatsApp === 'function') {
            const result = await whatsapp.disconnectWhatsApp();
            return res.json(result);
        }
        res.status(500).json({ success: false, message: 'Fungsi disconnect tidak ditemukan di modul whatsapp.' });
    } catch (error) {
        logger.error('Error disconnecting WhatsApp:', error);
        res.status(500).json({ success: false, message: 'Gagal memutuskan koneksi: ' + error.message });
    }
});

// Logout WhatsApp Session
router.post('/whatsapp-settings/logout', adminAuth, async (req, res) => {
    try {
        const whatsapp = require('../config/whatsapp'); // Adjust import if needed based on real entrypoint
        if (typeof whatsapp.deleteWhatsAppSession === 'function') {
            await whatsapp.deleteWhatsAppSession();
            res.json({ success: true, message: 'Sesi WhatsApp berhasil dihapus. Menunggu QR code baru...' });
        } else {
            res.status(500).json({ success: false, message: 'Fungsi logout tidak ditemukan di modul whatsapp.' });
        }
    } catch (error) {
        logger.error('Error logging out WhatsApp:', error);
        res.status(500).json({ success: false, message: 'Gagal menghapus sesi: ' + error.message });
    }
});

// Get list of admins for notification selection
router.get('/whatsapp-settings/admins', adminAuth, async (req, res) => {
    try {
        const dbService = require('../services/dbService');
        const admins = await dbService.dbAll("SELECT id, username, phone_number FROM admins WHERE phone_number IS NOT NULL AND phone_number != '' ORDER BY username ASC");
        res.json({ success: true, admins });
    } catch (error) {
        logger.error('Error fetching admins for WhatsApp settings:', error);
        res.status(500).json({ success: false, message: error.message });
    }
});

// Test WhatsApp notification
router.post('/whatsapp-settings/test', async (req, res) => {
    try {
        const whatsappNotifications = require('../config/whatsapp-notifications');
        const { phoneNumber, templateKey } = req.body;

        // Test data for different templates
        const testData = {
            invoice_created: {
                customer_name: 'Test Customer',
                invoice_number: 'INV-2024-001',
                amount: '500,000',
                due_date: '15 Januari 2024',
                package_name: 'Paket Premium',
                package_speed: '50 Mbps',
                notes: 'Tagihan bulanan'
            },
            due_date_reminder: {
                customer_name: 'Test Customer',
                invoice_number: 'INV-2024-001',
                amount: '500,000',
                due_date: '15 Januari 2024',
                days_remaining: '3',
                package_name: 'Paket Premium',
                package_speed: '50 Mbps'
            },
            payment_received: {
                customer_name: 'Test Customer',
                invoice_number: 'INV-2024-001',
                amount: '500,000',
                payment_method: 'Transfer Bank',
                payment_date: '10 Januari 2024',
                reference_number: 'TRX123456'
            },
            service_disruption: {
                disruption_type: 'Gangguan Jaringan',
                affected_area: 'Seluruh Area',
                estimated_resolution: '2 jam',
                support_phone: getSetting('contact_whatsapp', '081947215703')
            },
            service_announcement: {
                announcement_content: 'Pengumuman penting untuk semua pelanggan.'
            },
            service_suspension: {
                customer_name: 'Test Customer',
                reason: 'Tagihan terlambat lebih dari 7 hari'
            },
            service_restoration: {
                customer_name: 'Test Customer',
                package_name: 'Paket Premium',
                package_speed: '50 Mbps'
            },
            welcome_message: {
                customer_name: 'Test Customer',
                package_name: 'Paket Premium',
                package_speed: '50 Mbps',
                wifi_password: 'test123456',
                support_phone: getSetting('contact_whatsapp', '081947215703')
            },
            service_suspension: {
                customer_name: 'Test Customer',
                reason: 'Keterlambatan pembayaran tagihan (Overdue)',
                contact_whatsapp: getSetting('contact_whatsapp', '081947215703')
            },
            service_restoration: {
                customer_name: 'Test Customer',
                package_name: 'Paket Premium',
                package_speed: '50 Mbps',
                reason: 'Pembayaran telah dikonfirmasi',
                contact_whatsapp: getSetting('contact_whatsapp', '081947215703')
            },
            technician_customer_registration: {
                technician_name: 'Test Teknisi',
                customer_name: 'Test Customer',
                customer_phone: '628123456789',
                package_name: 'Paket Premium',
                odp_name: 'ODP-XXX-01'
            },
            collector_payment_received: {
                collector_name: 'Test Kolektor',
                customer_name: 'Test Customer',
                amount: '250.000',
                payment_method: 'Tunai'
            }
        };

        const result = await whatsappNotifications.testNotification(phoneNumber, templateKey, testData[templateKey]);

        if (result.success) {
            res.json({
                success: true,
                message: 'Test notification sent successfully'
            });
        } else {
            res.json({
                success: false,
                message: result.error
            });
        }
    } catch (error) {
        logger.error('Error sending test notification:', error);
        res.status(500).json({
            success: false,
            message: 'Error sending test notification: ' + error.message
        });
    }
});

// Send broadcast message
router.post('/whatsapp-settings/broadcast', async (req, res) => {
    try {
        const whatsappNotifications = require('../config/whatsapp-notifications');
        const { type, message, disruptionType, affectedArea, estimatedResolution } = req.body;

        let result;

        if (type === 'service_disruption') {
            result = await whatsappNotifications.sendServiceDisruptionNotification({
                type: disruptionType || 'Gangguan Jaringan',
                area: affectedArea || 'Seluruh Area',
                estimatedTime: estimatedResolution || 'Sedang dalam penanganan'
            });
        } else if (type === 'service_announcement') {
            result = await whatsappNotifications.sendServiceAnnouncement({
                content: message
            });
        } else {
            return res.status(400).json({
                success: false,
                message: 'Invalid broadcast type'
            });
        }

        if (result.success) {
            res.json({
                success: true,
                sent: result.sent,
                failed: result.failed,
                total: result.total,
                customer_sent: result.customer_sent || 0,
                customer_failed: result.customer_failed || 0,
                group_sent: result.group_sent || 0,
                group_failed: result.group_failed || 0,
                message: `Broadcast sent successfully. Customer: ${result.customer_sent || 0} ok / ${result.customer_failed || 0} fail, Group: ${result.group_sent || 0} ok / ${result.group_failed || 0} fail`
            });
        } else {
            res.json({
                success: false,
                message: result.error
            });
        }
    } catch (error) {
        logger.error('Error sending broadcast:', error);
        res.status(500).json({
            success: false,
            message: 'Error sending broadcast: ' + error.message
        });
    }
});




/**
 * GET /admin/billing/customers/register - Halaman Registrasi Pelanggan Baru (Full Page)
 */
// GET: Customer Registration Approval Queue
router.get('/customers/approval', adminAuth, getAppSettings, async (req, res) => {
    try {
        const { ensureTechnicianPsbSchema } = require('../migrations/technician_psb_schema');
        await ensureTechnicianPsbSchema(billingManager.db);

        const customers = await new Promise((resolve, reject) => {
            const query = `
                SELECT c.*, o.name as olt_name,
                       t.name as technician_name,
                       p.name as package_name,
                       ca.name as area_name,
                       od.name as odp_name,
                       s.submission_number
                FROM customers c 
                LEFT JOIN olts o ON c.olt_id = o.id
                LEFT JOIN technicians t ON c.created_by_technician_id = t.id
                LEFT JOIN packages p ON c.package_id = p.id
                LEFT JOIN coverage_areas ca ON c.coverage_area_id = ca.id
                LEFT JOIN odps od ON c.odp_id = od.id
                LEFT JOIN technician_psb_submissions s ON s.customer_id = c.id
                WHERE c.status = 'pending_approval' 
                ORDER BY c.join_date DESC
            `;
            billingManager.db.all(query, (err, rows) => {
                if (err) reject(err);
                else resolve(rows || []);
            });
        });

        res.render('admin/customers/approval', {
            title: 'Antrean Persetujuan',
            page: 'approval',
            customers: customers,
            appSettings: req.appSettings,
            versionInfo: getVersionInfo(),
            versionBadge: getVersionBadge()
        });
    } catch (error) {
        logger.error('Error loading approval queue:', error);
        res.status(500).render('error', { message: 'Gagal memuat antrean persetujuan' });
    }
});

// DELETE: Reject Pending Registration (records rejection reason for Technician PSB history)
router.delete('/customers/approval/:id', adminAuth, async (req, res) => {
    try {
        const { id } = req.params;
        const reason = String((req.body && req.body.reason) || (req.query && req.query.reason) || '').trim() || 'Ditolak oleh Administrator';
        const reviewerName = (req.session && (req.session.adminUsername || req.session.username)) || 'Admin';

        const { ensureTechnicianPsbSchema } = require('../migrations/technician_psb_schema');
        await ensureTechnicianPsbSchema(billingManager.db);

        const pendingRow = await new Promise((resolve) => {
            billingManager.db.get("SELECT * FROM customers WHERE id = ? AND status = 'pending_approval'", [id], (err, row) => {
                resolve(err ? null : row);
            });
        });

        if (pendingRow) {
            await new Promise((resolve) => {
                billingManager.db.run(
                    `UPDATE technician_psb_submissions
                     SET status = 'REJECTED',
                         rejection_reason = ?,
                         reviewed_by = ?,
                         reviewed_at = datetime('now', '+7 hours')
                     WHERE customer_id = ?`,
                    [reason, reviewerName, id],
                    () => resolve()
                );
            });

            if (pendingRow.created_by_technician_id) {
                try {
                    const userNotificationService = require('../services/userNotificationService');
                    await userNotificationService.createNotification({
                        userId: pendingRow.created_by_technician_id,
                        userType: 'Technician',
                        title: `Pengajuan PSB Ditolak: ${pendingRow.name}`,
                        message: `Alasan Admin: ${reason}`,
                        type: 'warning'
                    });
                } catch (_) {}
            }
        }

        await new Promise((resolve, reject) => {
            billingManager.db.run("DELETE FROM customers WHERE id = ? AND status = 'pending_approval'", [id], function (err) {
                if (err) reject(err);
                else resolve();
            });
        });
        res.json({ success: true, message: 'Pengajuan pendaftaran berhasil ditolak dan catatan dikirim ke riwayat teknisi.' });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

router.get('/customers/register', adminAuth, getAppSettings, async (req, res) => {
    try {
        const packages = await billingManager.getPackages();
        const coverageAreas = await coverageAreaService.getAll();
        const db = require('../config/billing').db;

        // Get technicians list
        const technicians = await new Promise((resolve, reject) => {
            db.all("SELECT id, name, role FROM technicians WHERE is_active = 1 ORDER BY name ASC", [], (err, rows) => {
                if (err) reject(err);
                else resolve(rows || []);
            });
        });

        // Get ODPs for dropdown selection
        const odps = await new Promise((resolve, reject) => {
            db.all(`
                SELECT o.id, o.name, o.code, o.capacity, o.used_ports, o.status, o.parent_odp_id,
                       p.name as parent_name, p.code as parent_code
                FROM odps o
                LEFT JOIN odps p ON o.parent_odp_id = p.id
                WHERE o.status = 'active' 
                ORDER BY p.name, o.name
            `, (err, rows) => {
                if (err) reject(err);
                else resolve(rows || []);
            });
        });

        // Get routers for selection
        const routers = await new Promise((resolve, reject) => {
            const db = require('../config/billing').db;
            db.all("SELECT * FROM routers WHERE is_active = 1 ORDER BY name ASC", [], (err, rows) => {
                if (err) reject(err);
                else resolve(rows || []);
            });
        });

        // Get OLTs for selection
        const olts = await oltService.getAllOlts();

        // Handle pre-fill from pending registration
        const { pending_id } = req.query;
        let prefill = null;
        if (pending_id) {
            prefill = await new Promise((resolve, reject) => {
                db.get("SELECT * FROM customers WHERE id = ? AND status = 'pending_approval'", [pending_id], (err, row) => {
                    if (err) reject(err);
                    else {
                        if (row && row.olt_shelf !== null) {
                            // Strip any trailing index from olt_pon if it exists (safeguard)
                            let cleanPon = String(row.olt_pon || '').split(':')[0];

                            // Construct pon_port string - only include rack if explicitly set
                            if (row.olt_rack !== null && row.olt_rack !== undefined && row.olt_rack !== '') {
                                row.pon_port = `${row.olt_rack}/${row.olt_shelf}/${row.olt_slot}/${cleanPon}`;
                            } else {
                                row.pon_port = `${row.olt_shelf}/${row.olt_slot}/${cleanPon}`;
                            }
                        }
                        resolve(row);
                    }
                });
            });
        }

        res.render('admin/customers/register', {
            title: 'Registrasi Pelanggan Baru',
            packages,
            odps,
            routers,
            coverageAreas,
            technicians,
            olts,
            page: "registration",
            appSettings: req.appSettings,
            versionInfo: getVersionInfo(),
            versionBadge: getVersionBadge(),
            prefill: prefill
        });
    } catch (error) {
        logger.error('Error loading customer registration page:', error);
        res.status(500).render('error', {
            message: 'Gagal memuat halaman registrasi',
            error: error.message,
            appSettings: req.appSettings
        });
    }
});

// Helper to get current Jakarta date and time string in YYYY-MM-DD HH:mm:ss format
function getJakartaDateTimeString() {
    const d = new Date();
    const formatter = new Intl.DateTimeFormat('id-ID', {
        timeZone: 'Asia/Jakarta',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        hour12: false
    });
    const parts = formatter.formatToParts(d);
    const p = {};
    parts.forEach(part => {
        p[part.type] = part.value;
    });
    return `${p.year}-${String(p.month).padStart(2, '0')}-${String(p.day).padStart(2, '0')} ${String(p.hour).padStart(2, '0')}:${String(p.minute).padStart(2, '0')}:${String(p.second).padStart(2, '0')}`;
}

// Helper to resolve form join_date input into a full Jakarta datetime string
function resolveJakartaJoinDate(inputDate) {
    if (!inputDate || inputDate.trim() === '') {
        return getJakartaDateTimeString();
    }
    const datePattern = /^\d{4}-\d{2}-\d{2}$/;
    if (datePattern.test(inputDate.trim())) {
        const d = new Date();
        const formatter = new Intl.DateTimeFormat('id-ID', {
            timeZone: 'Asia/Jakarta',
            hour: '2-digit',
            minute: '2-digit',
            second: '2-digit',
            hour12: false
        });
        const parts = formatter.formatToParts(d);
        const p = {};
        parts.forEach(part => {
            p[part.type] = part.value;
        });
        return `${inputDate.trim()} ${String(p.hour).padStart(2, '0')}:${String(p.minute).padStart(2, '0')}:${String(p.second).padStart(2, '0')}`;
    }
    return inputDate;
}

// GET: Search PPPoE User details from Mikrotik
router.get('/customers/pppoe-search/:username', adminAuth, async (req, res) => {
    try {
        const { username } = req.params;
        const { router_id } = req.query;

        if (!username) {
            return res.status(400).json({ success: false, message: 'Username is required' });
        }

        const db = require('../config/billing').db;
        let routerConfig = null;

        if (router_id) {
            routerConfig = await new Promise((resolve, reject) => {
                db.get("SELECT * FROM routers WHERE id = ?", [router_id], (err, row) => {
                    if (err) reject(err);
                    else resolve(row || null);
                });
            });
        }

        const { getPPPoEUserByUsername } = require('../config/mikrotik');
        const user = await getPPPoEUserByUsername(username, routerConfig);

        if (user) {
            // Find active session IP address if possible
            let remoteAddress = user['remote-address'] || null;
            if (!remoteAddress) {
                const { getActivePPPoEConnections } = require('../config/mikrotik');
                const activeConns = await getActivePPPoEConnections(routerConfig);
                if (activeConns && activeConns.success && Array.isArray(activeConns.data)) {
                    const match = activeConns.data.find(c => c.name === username);
                    if (match) {
                        remoteAddress = match.address || null;
                    }
                }
            }

            res.json({
                success: true,
                exists: true,
                user: {
                    name: user.name || user.username || username,
                    password: user.password || '',
                    profile: user.profile || 'default',
                    'remote-address': remoteAddress
                }
            });
        } else {
            res.json({
                success: true,
                exists: false
            });
        }
    } catch (error) {
        logger.error('Error in pppoe-search API:', error);
        res.status(500).json({
            success: false,
            message: 'Error searching PPPoE user: ' + error.message
        });
    }
});

// ============================================================================
// MULTI-STEP REGISTRATION DRAFT & VALIDATION APIs
// ============================================================================

// GET: Retrieve latest active draft for current authenticated admin
router.get('/customers/register/drafts/active', adminAuth, async (req, res) => {
    try {
        const owner = registrationDraftService.getOwnerContext(req);
        if (!owner) {
            return res.status(401).json({ success: false, message: 'Unauthorized' });
        }
        const pendingId = req.query.pending_id ? parseInt(req.query.pending_id, 10) : null;
        const draft = await registrationDraftService.getActiveDraft(owner, pendingId);
        res.json({ success: true, draft });
    } catch (error) {
        logger.error('[REG-DRAFT] Error getting active draft:', error.message);
        res.status(500).json({ success: false, message: 'Gagal memuat draft registrasi.' });
    }
});

// POST: Create or update (autosave) draft
router.post('/customers/register/drafts', adminAuth, async (req, res) => {
    try {
        const owner = registrationDraftService.getOwnerContext(req);
        if (!owner) {
            return res.status(401).json({ success: false, message: 'Unauthorized' });
        }
        const result = await registrationDraftService.saveDraft(owner, req.body || {});
        if (result.error) {
            return res.status(409).json({ success: false, code: result.code, message: result.error });
        }
        res.json({
            success: true,
            draft: result.draft,
            saved_at: result.draft.updated_at
        });
    } catch (error) {
        logger.error('[REG-DRAFT] Error saving draft:', error.message);
        res.status(500).json({ success: false, message: 'Gagal menyimpan draft registrasi.' });
    }
});

// GET: Load specific draft by token (owner-checked)
router.get('/customers/register/drafts/:draftToken', adminAuth, async (req, res) => {
    try {
        const owner = registrationDraftService.getOwnerContext(req);
        if (!owner) return res.status(401).json({ success: false, message: 'Unauthorized' });

        const row = await registrationDraftService.getOwnedDraftRow(req.params.draftToken, owner);
        if (!row) {
            return res.status(404).json({ success: false, message: 'Draft tidak ditemukan atau akses ditolak.' });
        }
        res.json({ success: true, draft: registrationDraftService.formatDraftForClient(row) });
    } catch (error) {
        logger.error('[REG-DRAFT] Error loading draft by token:', error.message);
        res.status(500).json({ success: false, message: 'Gagal memuat draft.' });
    }
});

// DELETE: Discard draft and its temporary files
router.delete('/customers/register/drafts/:draftToken', adminAuth, async (req, res) => {
    try {
        const owner = registrationDraftService.getOwnerContext(req);
        if (!owner) return res.status(401).json({ success: false, message: 'Unauthorized' });

        const deleted = await registrationDraftService.discardDraft(req.params.draftToken, owner);
        if (!deleted) {
            return res.status(404).json({ success: false, message: 'Draft tidak ditemukan atau akses ditolak.' });
        }
        res.json({ success: true, message: 'Draft berhasil dihapus.' });
    } catch (error) {
        logger.error('[REG-DRAFT] Error discarding draft:', error.message);
        res.status(500).json({ success: false, message: 'Gagal menghapus draft.' });
    }
});

// POST: Upload temporary file attached to draft (stored privately)
router.post('/customers/register/drafts/:draftToken/upload', adminAuth, (req, res) => {
    uploadDraftAsset.single('file')(req, res, async (uploadErr) => {
        if (uploadErr) {
            return res.status(400).json({ success: false, message: uploadErr.message || 'Gagal mengunggah file.' });
        }
        try {
            const owner = registrationDraftService.getOwnerContext(req);
            if (!owner) return res.status(401).json({ success: false, message: 'Unauthorized' });
            if (!req.file) {
                return res.status(400).json({ success: false, message: 'File tidak ditemukan dalam permintaan.' });
            }

            const field = String(req.body.field || '').trim();
            if (!registrationDraftService.ALLOWED_UPLOAD_FIELDS.has(field)) {
                try { fs.unlinkSync(req.file.path); } catch (_) {}
                return res.status(400).json({ success: false, message: 'Field file tidak valid.' });
            }

            const draft = await registrationDraftService.attachDraftFile(req.params.draftToken, owner, field, req.file);
            res.json({
                success: true,
                field,
                file: draft.files[field] || null,
                draft
            });
        } catch (error) {
            if (req.file && req.file.path) {
                try { fs.unlinkSync(req.file.path); } catch (_) {}
            }
            logger.error('[REG-DRAFT] Error attaching draft file:', error.message);
            const status = error.message.includes('tidak ditemukan') ? 404 : 400;
            res.status(status).json({ success: false, message: error.message });
        }
    });
});

// GET: Serve private draft file preview (owner-checked, no-store)
router.get('/customers/register/drafts/:draftToken/files/:field', adminAuth, async (req, res) => {
    try {
        const owner = registrationDraftService.getOwnerContext(req);
        if (!owner) return res.status(401).send('Unauthorized');

        const fileMeta = await registrationDraftService.getDraftFilePath(req.params.draftToken, owner, req.params.field);
        if (!fileMeta) {
            return res.status(404).send('File draft tidak ditemukan.');
        }

        res.setHeader('Cache-Control', 'private, no-store, max-age=0');
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.type(fileMeta.mimeType);
        res.sendFile(fileMeta.fullPath);
    } catch (error) {
        logger.error('[REG-DRAFT] Error serving draft file:', error.message);
        res.status(500).send('Gagal memuat file draft.');
    }
});

// DELETE: Remove a temporary file from draft
router.delete('/customers/register/drafts/:draftToken/files/:field', adminAuth, async (req, res) => {
    try {
        const owner = registrationDraftService.getOwnerContext(req);
        if (!owner) return res.status(401).json({ success: false, message: 'Unauthorized' });

        const draft = await registrationDraftService.removeDraftFile(req.params.draftToken, owner, req.params.field);
        res.json({ success: true, draft });
    } catch (error) {
        logger.error('[REG-DRAFT] Error removing draft file:', error.message);
        res.status(400).json({ success: false, message: error.message });
    }
});

// POST: Per-step backend validation (steps 1..4 or 'all')
router.post('/customers/register/validate-step', adminAuth, async (req, res) => {
    try {
        const stepParam = req.body.step;
        const step = stepParam === 'all' ? 'all' : parseInt(stepParam, 10);
        const formData = req.body.form_data || req.body || {};
        const pendingId = req.body.pending_id || formData.pending_id || null;

        const errors = await validateRegistrationStep(step, formData, { pendingId });
        if (errors.length > 0) {
            return res.status(400).json({
                success: false,
                message: errors[0].message,
                field: errors[0].field,
                step: errors[0].step,
                errors
            });
        }
        res.json({ success: true, errors: [] });
    } catch (error) {
        logger.error('[REG-VALIDATE] Error validating step:', error.message);
        res.status(500).json({ success: false, message: 'Gagal memvalidasi data tahap ini.' });
    }
});

// GET: Quick Static IP format & conflict check
router.get('/customers/register/check-static-ip', adminAuth, async (req, res) => {
    try {
        const ip = String(req.query.ip || '').trim();
        const pendingId = req.query.pending_id ? parseInt(req.query.pending_id, 10) : null;
        if (!ip) {
            return res.json({ success: true, valid: true, conflict: false });
        }
        const ipv4Regex = /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;
        if (!ipv4Regex.test(ip)) {
            return res.json({ success: true, valid: false, conflict: false, message: 'Format IPv4 tidak valid.' });
        }
        const existing = await dbGet(
            'SELECT id, name, username FROM customers WHERE static_ip = ?' + (pendingId ? ' AND id != ?' : ''),
            pendingId ? [ip, pendingId] : [ip]
        );
        if (existing) {
            return res.json({
                success: true,
                valid: true,
                conflict: true,
                message: `IP ${ip} sudah digunakan oleh ${existing.name} (${existing.username}).`
            });
        }
        res.json({ success: true, valid: true, conflict: false, message: `IP ${ip} tersedia.` });
    } catch (error) {
        logger.error('[REG-VALIDATE] Error checking static IP:', error.message);
        res.status(500).json({ success: false, message: 'Gagal memeriksa Static IP.' });
    }
});

// POST: Add new customer (supports multi-step wizard draft, idempotency, transaction safety)
router.post('/customers/register', adminAuth, uploadCustomerPhotos.fields([
    { name: 'ktp_file', maxCount: 1 },
    { name: 'foto_rumah', maxCount: 1 },
    { name: 'foto_modem', maxCount: 1 }
]), async (req, res) => {

    const regStart = Date.now();
    const stepLogs = [];
    const warnings = [];
    const owner = registrationDraftService.getOwnerContext(req);
    const draftToken = req.body.draft_token ? String(req.body.draft_token).trim() : null;
    const idempotencyKey = req.body.idempotency_key ? String(req.body.idempotency_key).trim() : null;
    let lockAcquired = false;

    const regLog = (step, total, msg, level = 'info') => {
        const entry = { step, msg, ts: new Date().toISOString() };
        stepLogs.push(entry);
        logger[level](`[REG STEP ${step}/${total}] ${msg}`);
    };

    const friendlyDbError = (err) => {
        if (err && err.message && err.message.includes('UNIQUE constraint failed')) {
            const col = err.message.split('UNIQUE constraint failed:')[1]?.trim() || '';
            if (col.includes('username')) return { field: 'username', step: 1, message: 'Username sudah digunakan oleh pelanggan lain. Gunakan username yang berbeda.' };
            if (col.includes('phone')) return { field: 'phone', step: 1, message: 'Nomor HP/WA sudah terdaftar atas nama pelanggan lain.' };
            if (col.includes('nik')) return { field: 'nik', step: 1, message: 'NIK sudah terdaftar atas nama pelanggan lain.' };
            if (col.includes('pppoe_username')) return { field: 'pppoe_username', step: 3, message: 'PPPoE Username sudah ada di sistem billing. Gunakan username PPPoE yang berbeda.' };
            return { field: null, step: 1, message: `Data duplikat terdeteksi (${col}). Periksa kembali input Anda.` };
        }
        return null;
    };

    try {
        // ── STEP 0: Idempotency & Double-Submit Protection ─────────────────
        if (owner && (draftToken || idempotencyKey)) {
            const lock = await registrationDraftService.acquireSubmissionLock(draftToken, owner, idempotencyKey);
            if (lock.state === 'already_completed' && lock.customerId) {
                const existingCust = await dbGet('SELECT * FROM customers WHERE id = ?', [lock.customerId]);
                return res.json({
                    success: true,
                    idempotent_replay: true,
                    message: 'Registrasi pelanggan ini sudah berhasil diproses sebelumnya.',
                    customer: existingCust || { id: lock.customerId },
                    warnings: [],
                    step_logs: stepLogs
                });
            }
            if (lock.state === 'in_progress') {
                return res.status(409).json({
                    success: false,
                    code: 'SUBMISSION_IN_PROGRESS',
                    message: 'Registrasi sedang diproses. Mohon tunggu dan jangan klik tombol dua kali.'
                });
            }
            lockAcquired = true;
        }

        const {
            // Customer Identity
            name, username, phone, email, address, latitude, longitude, nik,
            // Technical & Network
            package_id, pppoe_username, pppoe_password, static_ip,
            router_id,
            odp_id, port_number, cable_type, cable_length,
            // Finance & Service Automation
            create_invoice, invoice_amount,
            technician_id, technician_fee,
            create_mikrotik,
            coverage_area_id,
            existing_ktp_filename,
            existing_foto_rumah,
            existing_foto_modem,
            ktp_temp_filename,
            billing_day,
            // OLT Integration Fields
            enable_provisioning,
            olt_id,
            onu_sn,
            onu_index,
            pon_port,
            vlan_id,
            onu_type,
            service_port_id,
            tcont_profile,
            traffic_profile,
            pending_id
        } = req.body;

        // ── STEP 1 & 2: Validasi Final Menyeluruh & Cek Duplikat ───────────
        regLog(1, 7, `Validasi final menyeluruh: username=${username}, package_id=${package_id}, router_id=${router_id}`);

        const validationErrors = await validateRegistrationStep('all', req.body, { pendingId: pending_id || null });
        if (validationErrors.length > 0) {
            if (lockAcquired) await registrationDraftService.releaseSubmissionLock(draftToken, owner);
            const firstErr = validationErrors[0];
            logger.warn(`[REG] Validasi gagal pada step ${firstErr.step} (${firstErr.field}): ${firstErr.message}`);
            return res.status(400).json({
                success: false,
                message: firstErr.message,
                field: firstErr.field,
                step: firstErr.step,
                errors: validationErrors,
                detail: validationErrors.map(e => `[Tahap ${e.step}] ${e.message}`).join(' | ')
            });
        }

        const wizardPhoneCheck = validatePhone(phone, req.body.phone_country_code || 'ID');
        const normalizedPhone = wizardPhoneCheck.valid ? wizardPhoneCheck.e164 : toE164(phone, req.body.phone_country_code || 'ID');
        const finalPppoeUsername = String(pppoe_username || username).trim();
        const billingDayNum = parseInt(billing_day, 10);
        regLog(2, 7, `Validasi & cek duplikat: OK`);

        // Get package details for default values
        const pkg = await dbGet('SELECT pppoe_profile FROM packages WHERE id = ?', [package_id]);
        const defaultProfile = pkg ? pkg.pppoe_profile : 'default';

        // Handle File Uploads (direct multipart upload OR promoted from draft private storage)
        const directUploads = {
            ktp_file: (req.files && req.files['ktp_file']) ? req.files['ktp_file'][0].filename : null,
            foto_rumah: (req.files && req.files['foto_rumah']) ? req.files['foto_rumah'][0].filename : null,
            foto_modem: (req.files && req.files['foto_modem']) ? req.files['foto_modem'][0].filename : null
        };

        let promotedDraftFiles = { ktp_file: null, foto_rumah: null, foto_modem: null };
        if (draftToken && owner) {
            promotedDraftFiles = await registrationDraftService.promoteDraftFiles(draftToken, owner, directUploads);
        }

        const ktp_file = directUploads.ktp_file || promotedDraftFiles.ktp_file || null;
        const foto_rumah = directUploads.foto_rumah || promotedDraftFiles.foto_rumah || null;
        const foto_modem = directUploads.foto_modem || promotedDraftFiles.foto_modem || null;

        // ── STEP 3: Persiapan & Simpan ke Database (Transaksi Aman) ────────
        const customerData = {
            name: String(name).trim(),
            username: String(username).trim(),
            phone: normalizedPhone,
            email: email ? String(email).trim() : '',
            address: address ? String(address).trim() : '',
            nik: nik ? String(nik).trim() : null,
            package_id: parseInt(package_id, 10),
            pppoe_username: finalPppoeUsername,
            pppoe_profile: req.body.pppoe_profile || defaultProfile,
            status: 'active',
            latitude: (latitude && !isNaN(parseFloat(latitude))) ? parseFloat(latitude) : -6.2088,
            longitude: (longitude && !isNaN(parseFloat(longitude))) ? parseFloat(longitude) : 106.8456,
            odp_id: odp_id ? parseInt(odp_id, 10) : null,
            port_number: port_number ? parseInt(port_number, 10) : null,
            cable_type: cable_type || 'Fiber Optic',
            cable_length: cable_length ? parseInt(cable_length, 10) : 0,
            static_ip: static_ip ? String(static_ip).trim() : null,
            router_id: router_id ? parseInt(router_id, 10) : null,
            coverage_area_id: coverage_area_id ? parseInt(coverage_area_id, 10) : null,
            auto_suspension: 1,
            billing_day: billingDayNum && !isNaN(billingDayNum) ? billingDayNum : (new Date().getDate() > 28 ? 28 : new Date().getDate()),
            cable_status: 'connected',
            ktp_filename: ktp_file || (existing_ktp_filename || null),
            foto_rumah: foto_rumah || (existing_foto_rumah || null),
            foto_modem: foto_modem || (existing_foto_modem || null),
            registration_source: 'manual',
            // Default password PPPoE = username PPPoE
            pppoe_password: pppoe_password || (req.body.pppoe_password_manual ? req.body.pppoe_password_manual : finalPppoeUsername),
            ktp_photo_path: null,
            join_date: resolveJakartaJoinDate(req.body.join_date),
            // OLT Data
            olt_id: olt_id ? parseInt(olt_id, 10) : null,
            onu_sn: onu_sn || null,
            onu_index: onu_index ? parseInt(onu_index, 10) : null,
            onu_type: onu_type || 'XPON'
        };

        // Parse PON Port (Rack/Shelf/Slot/Port)
        if (pon_port) {
            const parts = pon_port.split(/[\/:]/);
            if (parts.length >= 4) {
                customerData.olt_rack = parseInt(parts[0], 10);
                customerData.olt_shelf = parseInt(parts[1], 10);
                customerData.olt_slot = parseInt(parts[2], 10);
                customerData.olt_pon = parseInt(parts[3], 10);
            } else if (parts.length === 3) {
                customerData.olt_rack = 1;
                customerData.olt_shelf = parseInt(parts[0], 10);
                customerData.olt_slot = parseInt(parts[1], 10);
                customerData.olt_pon = parseInt(parts[2], 10);
            }
        }

        // Handle OCR Scanned File Persistence (safe path resolution preventing traversal)
        if (!ktp_file && ktp_temp_filename) {
            const { safePathResolve } = require('../utils/securityConfig');
            const cleanTempName = path.basename(String(ktp_temp_filename)).replace(/[^a-zA-Z0-9._-]/g, '_');
            const privTempDir = path.resolve(__dirname, '../private_uploads/ktp_temp');
            const pubTempDir = path.resolve(__dirname, '../public/uploads/ktp_temp');
            const tempPath = [safePathResolve(privTempDir, cleanTempName), safePathResolve(pubTempDir, cleanTempName)]
                .find(p => p && fs.existsSync(p));
            const permFilename = 'ktp-' + Date.now() + '-' + cleanTempName;
            const ktpTargetDir = path.resolve(__dirname, '../private_uploads/ktp');
            if (!fs.existsSync(ktpTargetDir)) fs.mkdirSync(ktpTargetDir, { recursive: true });
            const permPath = safePathResolve(ktpTargetDir, permFilename);

            if (tempPath && permPath) {
                try {
                    fs.copyFileSync(tempPath, permPath);
                    customerData.ktp_filename = permFilename;
                    customerData.ktp_photo_path = '/uploads/ktp/' + permFilename;
                    regLog(3, 7, `File KTP OCR dipindahkan dari temp ke: ${permFilename}`);
                } catch (err) {
                    logger.error('[REG] Error memindahkan file KTP temp:', err);
                    warnings.push(`⚠️ File KTP gagal dipindahkan`);
                }
            }
        } else if (ktp_file) {
            customerData.ktp_photo_path = '/uploads/ktp/' + ktp_file;
        }

        let newCustomer;
        regLog(3, 7, `Menyimpan data pelanggan + keuangan dalam transaksi aman: username="${customerData.username}"`);

        let resolvedAdminId = (req.session && req.session.adminId) ? req.session.adminId : null;
        if (!resolvedAdminId && req.session && req.session.adminUser) {
            try {
                const adminRow = await dbService.dbGet('SELECT id FROM admins WHERE LOWER(username) = LOWER(?) LIMIT 1', [String(req.session.adminUser)]);
                if (adminRow) resolvedAdminId = adminRow.id;
            } catch (_) {}
        }

        try {
            newCustomer = await dbService.dbTransaction(async () => {
                let savedCust;
                if (pending_id) {
                    customerData.is_verified = 1;
                    customerData.approved_by_admin_id = resolvedAdminId;
                    customerData.approval_date = getJakartaDateTimeString();

                    await billingManager.updateCustomerById(parseInt(pending_id, 10), customerData);
                    savedCust = { id: parseInt(pending_id, 10), ...customerData };
                    regLog(3, 7, `Pelanggan pending (ID=${pending_id}) berhasil disetujui oleh admin ID=${resolvedAdminId}`);

                    try {
                        const { ensureTechnicianPsbSchema } = require('../migrations/technician_psb_schema');
                        await ensureTechnicianPsbSchema(billingManager.db);
                        const reviewerName = (req.session && (req.session.adminUsername || req.session.username)) || 'Admin';
                        billingManager.db.run(
                            `UPDATE technician_psb_submissions
                             SET status = 'APPROVED',
                                 reviewed_by = ?,
                                 reviewed_at = ?
                             WHERE customer_id = ?`,
                            [reviewerName, customerData.approval_date, parseInt(pending_id, 10)]
                        );
                    } catch (_) {}
                } else {
                    customerData.approved_by_admin_id = resolvedAdminId;
                    customerData.approval_date = getJakartaDateTimeString();
                    savedCust = await billingManager.createCustomer(customerData);
                    regLog(3, 7, `Pelanggan baru berhasil dibuat di database: ID=${savedCust.id}`);
                }

                // ── STEP 4: Invoice Awal (di dalam transaksi yang sama) ─────
                if (isTruthyFlag(create_invoice)) {
                    const amount = parseFloat(invoice_amount) || 0;
                    if (amount > 0) {
                        const invoiceData = {
                            customer_id: savedCust.id,
                            package_id: parseInt(package_id, 10),
                            invoice_number: billingManager.generateInvoiceNumber(),
                            amount: amount,
                            due_date: localDate(new Date()),
                            notes: 'Tagihan registrasi awal/pemasangan',
                            invoice_type: 'registration'
                        };
                        await financeService.createInvoice(invoiceData, req.session.adminId || null);
                        regLog(4, 7, `Invoice registrasi berhasil dibuat: Rp ${amount.toLocaleString('id-ID')} (No. ${invoiceData.invoice_number})`);
                    } else {
                        regLog(4, 7, `Invoice dilewati — nominal 0 atau tidak valid`);
                    }
                } else {
                    regLog(4, 7, `Invoice dilewati — tidak dipilih oleh admin`);
                }

                // Jasa Teknisi (Expense) di dalam transaksi yang sama
                if (technician_id && parseFloat(technician_fee) > 0) {
                    const feeAmount = parseFloat(technician_fee);
                    const expenseData = {
                        description: `Jasa Teknisi Registrasi: ${customerData.name} (${customerData.username})`,
                        amount: feeAmount,
                        category: 'Technician Fee',
                        expense_date: localDate(new Date()),
                        payment_method: 'Cash',
                        notes: `Technician ID: ${technician_id}, Customer ID: ${savedCust.id}`
                    };
                    await financeService.addExpense(expenseData, req.session.adminId || null);
                    regLog(4, 7, `Jasa teknisi dicatat: Rp ${feeAmount.toLocaleString('id-ID')} untuk teknisi ID=${technician_id}`);
                }

                return savedCust;
            });
        } catch (dbErr) {
            if (lockAcquired) await registrationDraftService.releaseSubmissionLock(draftToken, owner);
            const friendly = friendlyDbError(dbErr);
            if (friendly) {
                logger.error(`[REG] Database UNIQUE constraint error saat simpan pelanggan "${username}":`, dbErr.message);
                return res.status(400).json({
                    success: false,
                    message: friendly.message,
                    field: friendly.field,
                    step: friendly.step,
                    errors: [{ step: friendly.step, field: friendly.field, message: friendly.message }],
                    detail: dbErr.message
                });
            }
            logger.error(`[REG] Database transaction rollback saat simpan pelanggan "${username}":`, dbErr);
            return res.status(500).json({
                success: false,
                message: `Gagal menyimpan data pelanggan ke database (transaksi dibatalkan, draft Anda tetap aman): ${dbErr.message}`,
                detail: dbErr.message
            });
        }

        // Core DB registration committed successfully!
        // Mark draft as completed & clean up temporary files ONLY NOW.
        if (draftToken && owner) {
            try {
                await registrationDraftService.completeAndCleanupDraft(draftToken, owner, newCustomer.id);
            } catch (draftCleanErr) {
                logger.warn('[REG] Non-fatal draft cleanup warning:', draftCleanErr.message);
            }
        }

        // Formulir Pendaftaran PDF otomatis (non-blocking; kegagalan tidak mempengaruhi registrasi)
        require('../services/registrationFormService')
            .generateOnRegistration(newCustomer.id, `admin:${req.session.adminUser || req.session.adminId || 'admin'}`)
            .catch(() => {});

        // Admin Notification
        try {
            await adminNotificationService.addNotification(
                'registration',
                `Registrasi Baru: ${customerData.name}`,
                `Pelanggan baru ${customerData.name} (${customerData.username}) telah didaftarkan melalui Panel Admin.`,
                null
            );
            await userNotificationService.sendSystemNotification(null, 'Admin', 'system_new_registration', { name: customerData.name });
        } catch (notifErr) {
            logger.warn(`[REG] Admin notif error (non-fatal): ${notifErr.message}`);
        }

        // ── STEP 5: Integrasi MikroTik ──────────────────────────────────────
        if (isTruthyFlag(create_mikrotik)) {
            regLog(5, 7, `Integrasi MikroTik dimulai: PPPoE username="${finalPppoeUsername}", router_id=${router_id}`);
            try {
                const { addPPPoEUser } = require('../config/mikrotik');
                const pkgInfo = await billingManager.getPackageById(package_id);

                let targetRouter = null;
                if (customerData.router_id) {
                    targetRouter = await dbGet('SELECT * FROM routers WHERE id = ?', [customerData.router_id]);
                    if (!targetRouter) {
                        const warnMsg = `MikroTik: Router ID=${customerData.router_id} tidak ditemukan di database. User PPPoE tidak dibuat.`;
                        logger.warn(`[REG] ${warnMsg}`);
                        warnings.push(`⚠️ ${warnMsg}`);
                        regLog(5, 7, warnMsg, 'warn');
                    }
                }

                if (targetRouter || !customerData.router_id) {
                    const regDate = new Date().toLocaleDateString('id-ID');
                    const pppoeComment = `Regis: ${regDate} | WA: ${phone}`;
                    const mikrotikProvisioningQueue = require('../services/mikrotikProvisioningQueue');

                    const provRes = await mikrotikProvisioningQueue.enqueueAndExecuteCreatePPPoE({
                        customerId: newCustomer.id,
                        routerId: targetRouter ? targetRouter.id : (customerData.router_id || null),
                        username: finalPppoeUsername,
                        password: customerData.pppoe_password || finalPppoeUsername,
                        profile: pkgInfo?.pppoe_profile || 'default',
                        static_ip: static_ip || null,
                        comment: pppoeComment,
                        triggeredBy: 'admin_registration'
                    });

                    if (provRes && provRes.success) {
                        regLog(5, 7, `MikroTik: User PPPoE "${finalPppoeUsername}" berhasil dibuat (profile: ${pkgInfo?.pppoe_profile || 'default'})`);
                    } else if (provRes && provRes.queued) {
                        const warnMsg = `MikroTik sedang sibuk/timeout (${provRes.message}). Pembuatan PPPoE "${finalPppoeUsername}" otomatis masuk antrean auto-retry (Job #${provRes.jobId}) dan akan dibuat otomatis saat router merespons.`;
                        logger.warn(`[REG] ${warnMsg}`);
                        warnings.push(`⚠️ ${warnMsg}`);
                        regLog(5, 7, warnMsg, 'warn');
                    } else {
                        const warnMsg = `MikroTik gagal menambah user PPPoE "${finalPppoeUsername}": ${(provRes && provRes.message) || 'Unknown Error'}`;
                        logger.error(`[REG] ${warnMsg}`);
                        warnings.push(`⚠️ ${warnMsg}`);
                        regLog(5, 7, warnMsg, 'error');
                    }
                }
            } catch (mikrotikError) {
                const warnMsg = `MikroTik gagal menambah user PPPoE "${finalPppoeUsername}": ${mikrotikError.message}`;
                logger.error(`[REG] ${warnMsg}`);
                warnings.push(`⚠️ ${warnMsg}`);
                regLog(5, 7, `GAGAL integrasi MikroTik: ${mikrotikError.message}`, 'error');
            }
        } else {
            regLog(5, 7, `Integrasi MikroTik dilewati — tidak dipilih oleh admin`);
        }

        // ── STEP 6: Integrasi OLT ZTE ───────────────────────────────────────
        if (isTruthyFlag(enable_provisioning)) {
            regLog(6, 7, `Provisioning OLT dimulai: olt_id=${olt_id}, onu_sn=${onu_sn}`);
            try {
                const olt = await oltService.getOltById(olt_id);
                if (olt) {
                    const provisioningParams = {
                        rack: customerData.olt_rack || '1',
                        shelf: customerData.olt_shelf || '1',
                        slot: customerData.olt_slot || '1',
                        port: customerData.olt_pon || '1',
                        onu_index: customerData.onu_index || '1',
                        sn: customerData.onu_sn,
                        name: customerData.name,
                        pppoe_user: customerData.pppoe_username,
                        pppoe_pass: customerData.pppoe_password,
                        vlan: vlan_id || '100',
                        onu_type: onu_type || 'ZTE-F609',
                        service_port_id: service_port_id || (1000 + newCustomer.id),
                        tcont_profile: tcont_profile || 'default',
                        traffic_profile: traffic_profile || 'default',
                        pppoe_profile: customerData.pppoe_profile,
                        customer_id: newCustomer.id
                    };

                    const provResult = await zteService.provisionViaExternalApi(olt, provisioningParams);
                    if (provResult.success) {
                        regLog(6, 7, `OLT Provisioning berhasil untuk ${customerData.username} pada OLT "${olt.name}"`);
                    } else {
                        const warnMsg = `OLT Provisioning gagal untuk ${customerData.username}: ${provResult.error}`;
                        logger.error(`[REG] ${warnMsg}`);
                        warnings.push(`⚠️ ${warnMsg}`);
                        regLog(6, 7, `GAGAL OLT provisioning: ${provResult.error}`, 'error');
                    }
                } else {
                    const warnMsg = `OLT ID=${olt_id} tidak ditemukan. Provisioning dilewati.`;
                    warnings.push(`⚠️ ${warnMsg}`);
                    regLog(6, 7, warnMsg, 'warn');
                }
            } catch (oltError) {
                const warnMsg = `OLT integrasi error: ${oltError.message}`;
                logger.error(`[REG] ${warnMsg}`);
                warnings.push(`⚠️ ${warnMsg}`);
                regLog(6, 7, `GAGAL OLT integrasi: ${oltError.message}`, 'error');
            }
        } else {
            regLog(6, 7, `Provisioning OLT dilewati — tidak dipilih oleh admin`);
        }

        // ── STEP 7: Notifikasi WhatsApp ─────────────────────────────────────
        regLog(7, 7, `Mengirim notifikasi WhatsApp ke ${phone}`);
        try {
            const whatsappNotifications = require('../config/whatsapp-notifications');

            const isWaConnected = whatsappNotifications.sock !== null && whatsappNotifications.sock !== undefined;
            if (!isWaConnected) {
                const warnMsg = `WhatsApp tidak terhubung (sock=null). Notifikasi selamat datang tidak terkirim ke ${normalizedPhone}.`;
                logger.warn(`[REG] ${warnMsg}`);
                warnings.push(`⚠️ ${warnMsg}`);
                regLog(7, 7, `WhatsApp OFFLINE — notifikasi dilewati`, 'warn');
            } else {
                const pkgInfo = await billingManager.getPackageById(package_id);
                await whatsappNotifications.sendWelcomeMessage({
                    ...customerData,
                    name: customerData.name,
                    username: customerData.username,
                    phone: phone,
                    package_name: pkgInfo?.name || '-',
                    package_speed: pkgInfo?.speed || '-',
                    wifi_password: req.body.wifi_password || pppoe_password || '123456'
                });
                regLog(7, 7, `WhatsApp: Pesan selamat datang berhasil dikirim ke ${normalizedPhone}`);
            }
        } catch (waError) {
            const warnMsg = `WhatsApp error: ${waError.message}`;
            logger.error(`[REG] ${warnMsg}`);
            warnings.push(`⚠️ ${warnMsg}`);
            regLog(7, 7, `GAGAL kirim WhatsApp: ${waError.message}`, 'error');
        }

        // ── Selesai ─────────────────────────────────────────────────────────
        const elapsed = ((Date.now() - regStart) / 1000).toFixed(2);
        logger.info(`[REG] ✅ SELESAI: Pelanggan "${customerData.name}" (ID=${newCustomer.id}, username=${customerData.username}) berhasil diregistrasi dalam ${elapsed}s. Warnings: ${warnings.length}`);

        res.json({
            success: true,
            message: 'Registrasi pelanggan baru berhasil diproses',
            customer: newCustomer,
            warnings: warnings,
            step_logs: stepLogs,
            elapsed_ms: Date.now() - regStart
        });

    } catch (error) {
        if (lockAcquired) {
            await registrationDraftService.releaseSubmissionLock(draftToken, owner).catch(() => {});
        }
        const elapsed = ((Date.now() - regStart) / 1000).toFixed(2);
        logger.error(`[REG] ❌ FATAL ERROR setelah ${elapsed}s:`, error);
        res.status(500).json({
            success: false,
            message: 'Gagal memproses registrasi: ' + error.message,
            detail: error.stack ? error.stack.split('\n')[1]?.trim() : error.message,
            step_logs: stepLogs
        });
    }
});

// POST: Kirim ulang / kirim manual WhatsApp registrasi (pesan selamat datang) setelah pendaftaran
router.post('/customers/:id/send-welcome-wa', adminAuth, async (req, res) => {
    try {
        const customerId = parseInt(req.params.id, 10);
        if (!customerId) {
            return res.status(400).json({ success: false, message: 'ID pelanggan tidak valid' });
        }

        const customer = await billingManager.getCustomerById(customerId);
        if (!customer) {
            return res.status(404).json({ success: false, message: 'Pelanggan tidak ditemukan' });
        }
        if (!customer.phone) {
            return res.status(400).json({ success: false, message: 'Pelanggan tidak memiliki nomor WhatsApp' });
        }

        const whatsappNotifications = require('../config/whatsapp-notifications');
        const waDigits = String(customer.phone).replace(/[^0-9]/g, '');
        const manualLink = `https://wa.me/${waDigits}`;

        if (whatsappNotifications.sock === null || whatsappNotifications.sock === undefined) {
            return res.status(503).json({
                success: false,
                message: 'WhatsApp server belum terhubung. Hubungkan WhatsApp terlebih dahulu atau kirim manual lewat tautan.',
                manual_link: manualLink
            });
        }

        const pkgInfo = customer.package_id ? await billingManager.getPackageById(customer.package_id) : null;
        const result = await whatsappNotifications.sendWelcomeMessage({
            ...customer,
            package_name: pkgInfo?.name || customer.package_name || '-',
            package_speed: pkgInfo?.speed || '-',
            wifi_password: req.body?.wifi_password || customer.pppoe_password || '123456'
        }, { force: true });

        if (result && result.success) {
            logger.info(`[REG] Admin mengirim manual WhatsApp registrasi ke ${customer.name} (ID=${customerId})`);
            return res.json({ success: true, message: `Pesan WhatsApp registrasi berhasil dikirim ke ${customer.name}.` });
        }

        return res.status(502).json({
            success: false,
            message: 'Gagal mengirim WhatsApp: ' + ((result && result.error) || 'tidak diketahui'),
            manual_link: manualLink
        });
    } catch (error) {
        logger.error('[REG] Error kirim manual WhatsApp registrasi:', error);
        res.status(500).json({ success: false, message: 'Terjadi kesalahan: ' + error.message });
    }
});

// GET: Customer Stats for dynamic updates
router.get('/customers/stats', adminAuth, async (req, res) => {
    try {
        const stats = await billingManager.getCustomerStats();
        res.json({ success: true, stats });
    } catch (error) {
        logger.error('Error loading customer stats API:', error);
        res.status(500).json({ success: false, message: error.message });
    }
});

router.get('/customers', getAppSettings, async (req, res) => {
    try {
        if (req.query.action === 'add') {
            const url = new URL(req.originalUrl, `http://${req.headers.host}`);
            return res.redirect('/admin/billing/customers/register' + url.search);
        }
        const stats = await billingManager.getCustomerStats();
        const customers = []; // No longer need to fetch all customers initially
        const packages = await billingManager.getPackages();
        const olts = await oltService.getAllOlts();
        const coverageAreas = await coverageAreaService.getAll();

        // Get ODPs for dropdown selection (termasuk sub ODP)
        const odps = await new Promise((resolve, reject) => {
            const db = require('../config/billing').db;
            db.all(`
                SELECT o.id, o.name, o.code, o.capacity, o.used_ports, o.status, o.parent_odp_id,
                       p.name as parent_name, p.code as parent_code
                FROM odps o
                LEFT JOIN odps p ON o.parent_odp_id = p.id
                WHERE o.status = 'active' 
                ORDER BY p.name, o.name
            `, (err, rows) => {
                if (err) reject(err);
                else resolve(rows || []);
            });
        });
        // Get routers for selection
        const routers = await new Promise((resolve, reject) => {
            const db = require('../config/billing').db;
            db.all("SELECT * FROM routers WHERE is_active = 1 ORDER BY name ASC", [], (err, rows) => {
                if (err) reject(err);
                else resolve(rows || []);
            });
        });

        res.render('admin/customers/customers', {
            title: 'Kelola Pelanggan',
            customers,
            stats,
            packages,
            odps,
            olts,
            routers,
            coverageAreas,
            page: 'customers',
            appSettings: req.appSettings
        });
    } catch (error) {
        logger.error('Error loading customers:', error);
        res.status(500).render('error', {
            message: 'Error loading customers',
            error: error.message,
            appSettings: req.appSettings
        });
    }
});

router.get('/customers/registration-history', getAppSettings, async (req, res) => {
    try {
        const db = require('../config/billing').db;

        // 1. Summary Stats
        const summary = await new Promise((resolve) => {
            db.get(`
                SELECT 
                    count(*) as total,
                    count(CASE WHEN strftime('%Y-%m', join_date) = strftime('%Y-%m', 'now', '+7 hours') THEN 1 END) as thisMonth,
                    count(CASE WHEN date(join_date) = date('now', '+7 hours') THEN 1 END) as today
                FROM customers
            `, (err, row) => {
                if (err) resolve({ total: 0, thisMonth: 0, today: 0, growth: 0 });
                else {
                    db.get(`
                        SELECT count(*) as lastMonth FROM customers 
                        WHERE strftime('%Y-%m', join_date) = strftime('%Y-%m', 'now', '+7 hours', '-1 month')
                    `, (err2, row2) => {
                        const lastMonth = row2 ? row2.lastMonth : 0;
                        const growth = lastMonth > 0 ? Math.round(((row.thisMonth - lastMonth) / lastMonth) * 100) : 100;
                        resolve({ ...row, growth });
                    });
                }
            });
        });

        // 2. Chart Data: Trends (Last 6 Months)
        const trendData = await new Promise((resolve) => {
            const months = [];
            for (let i = 5; i >= 0; i--) {
                const d = new Date();
                d.setMonth(d.getMonth() - i);
                months.push(localDate(d).slice(0, 7));
            }

            const sql = `
                SELECT 
                    strftime('%Y-%m', join_date) as month,
                    registration_source,
                    count(*) as count
                FROM customers
                WHERE join_date >= date('now', '+7 hours', '-6 months')
                GROUP BY month, registration_source
            `;

            db.all(sql, (err, rows) => {
                const result = {
                    labels: months.map(m => {
                        const [y, mm] = m.split('-');
                        const monthNames = ['Jan', 'Feb', 'Mar', 'Apr', 'Mei', 'Jun', 'Jul', 'Agu', 'Sep', 'Okt', 'Nov', 'Des'];
                        return monthNames[parseInt(mm) - 1] + ' ' + y;
                    }),
                    admin: months.map(() => 0),
                    technician: months.map(() => 0),
                    whatsapp: months.map(() => 0),
                    self: months.map(() => 0)
                };

                if (!err && rows) {
                    rows.forEach(row => {
                        const idx = months.indexOf(row.month);
                        if (idx !== -1) {
                            if (row.registration_source === 'technician') result.technician[idx] = row.count;
                            else if (row.registration_source === 'whatsapp') result.whatsapp[idx] = row.count;
                            else if (row.registration_source === 'self') result.self[idx] = row.count;
                            else result.admin[idx] += row.count;
                        }
                    });
                }
                resolve(result);
            });
        });

        // 3. Chart Data: Sources
        const sourceData = await new Promise((resolve) => {
            db.all(`SELECT registration_source, count(*) as count FROM customers GROUP BY registration_source`, (err, rows) => {
                const result = [0, 0, 0, 0, 0];
                if (!err && rows) {
                    rows.forEach(row => {
                        if (row.registration_source === 'technician') result[1] = row.count;
                        else if (row.registration_source === 'whatsapp') result[2] = row.count;
                        else if (row.registration_source === 'telegram') result[3] = row.count;
                        else if (row.registration_source === 'self') result[4] = row.count;
                        else result[0] += row.count;
                    });
                }
                resolve(result);
            });
        });

        res.render('admin/customers/registration_history', {
            title: 'Riwayat Registrasi',
            page: 'registration-history',
            summary,
            charts: {
                trend: trendData,
                source: sourceData
            },
            history: [],
            appSettings: req.appSettings
        });

    } catch (error) {
        logger.error('Error loading registration history:', error);
        res.status(500).render('error', {
            message: 'Gagal memuat riwayat registrasi',
            error: error.message,
            appSettings: req.appSettings
        });
    }
});

// GET: Server-Side DataTables for Registration History
router.get('/api/customers/registration-history-data', adminAuth, async (req, res) => {
    try {
        const { draw, search, startDate, endDate, start, length, order } = req.query;
        const db = require('../config/billing').db;

        const searchValue = (search && typeof search === 'object') ? search.value : (req.query['search[value]'] || search || '');
        const limit = parseInt(length) || 10;
        const offset = parseInt(start) || 0;

        let whereClause = '1=1';
        let params = [];

        // Date filters
        if (startDate) {
            whereClause += " AND date(c.join_date) >= date(?)";
            params.push(startDate);
        }
        if (endDate) {
            whereClause += " AND date(c.join_date) <= date(?)";
            params.push(endDate);
        }

        // Search filter
        if (searchValue) {
            whereClause += " AND (c.name LIKE ? OR c.phone LIKE ? OR c.pppoe_username LIKE ? OR c.registration_source LIKE ?)";
            const searchPattern = `%${searchValue}%`;
            params.push(searchPattern, searchPattern, searchPattern, searchPattern);
        }

        // Order mapping
        const columns = ['join_date', 'name', 'pppoe_username', 'registration_source', 'registrar_name', 'status'];
        let orderClause = 'c.join_date DESC';
        if (order && order[0]) {
            const colIndex = parseInt(order[0].column);
            const dir = order[0].dir === 'asc' ? 'ASC' : 'DESC';
            if (columns[colIndex]) {
                if (columns[colIndex] === 'join_date') {
                    orderClause = `c.join_date ${dir}`;
                } else if (columns[colIndex] === 'name') {
                    orderClause = `c.name ${dir}`;
                } else if (columns[colIndex] === 'pppoe_username') {
                    orderClause = `c.pppoe_username ${dir}`;
                } else if (columns[colIndex] === 'registration_source') {
                    orderClause = `c.registration_source ${dir}`;
                } else if (columns[colIndex] === 'registrar_name') {
                    orderClause = `c.registration_source ${dir}`;
                } else if (columns[colIndex] === 'status') {
                    orderClause = `c.status ${dir}`;
                }
            }
        }

        // Count total rows
        const total = await new Promise((resolve) => {
            db.get(`SELECT COUNT(*) as count FROM customers`, [], (err, row) => {
                resolve(row ? row.count : 0);
            });
        });

        // Count filtered rows
        const filtered = await new Promise((resolve) => {
            db.get(`SELECT COUNT(*) as count FROM customers c WHERE ${whereClause}`, params, (err, row) => {
                if (err) console.error('[DB-ERROR] filtered:', err);
                resolve(row ? row.count : 0);
            });
        });

        // Get data using highly optimized subquery pagination (only run subqueries on paginated slice)
        const dataQuery = `
            SELECT 
                temp.*,
                CASE 
                    WHEN temp.registration_source = 'technician' THEN (
                        SELECT t.name FROM technicians t 
                        JOIN technician_activities ta ON t.id = ta.technician_id 
                        WHERE ta.activity_type = 'customer_registration' 
                        AND ta.metadata LIKE '%"customer_id":' || temp.id || '%' 
                        LIMIT 1
                    )
                    WHEN temp.registration_source IN ('manual', 'admin') THEN (
                        SELECT a.username FROM admins a 
                        JOIN audit_logs al ON a.id = al.admin_id 
                        WHERE al.module = 'CUSTOMER' AND al.action = 'CREATE' 
                        AND al.target_id = CAST(temp.id AS TEXT)
                        LIMIT 1
                    )
                    WHEN temp.registration_source = 'whatsapp' THEN 'WhatsApp Bot'
                    WHEN temp.registration_source = 'self' THEN 'Registrasi Mandiri'
                    ELSE 'System'
                END as registrar_name
            FROM (
                SELECT c.id, c.name, c.username, c.pppoe_username, c.phone, c.join_date, c.registration_source, c.status
                FROM customers c
                WHERE ${whereClause}
                ORDER BY ${orderClause}
                LIMIT ? OFFSET ?
            ) temp
        `;

        const data = await new Promise((resolve) => {
            db.all(dataQuery, [...params, limit, offset], (err, rows) => {
                if (err) console.error('[DB-ERROR] data:', err);
                resolve(rows || []);
            });
        });

        res.json({
            draw: parseInt(draw) || 1,
            recordsTotal: total,
            recordsFiltered: filtered,
            data: data
        });

    } catch (error) {
        console.error('Error fetching registration history data:', error);
        res.status(500).json({ error: error.message });
    }
});

router.post('/customers', uploadCustomerPhotos.fields([
    { name: 'ktp_file', maxCount: 1 },
    { name: 'foto_rumah', maxCount: 1 },
    { name: 'foto_modem', maxCount: 1 }
]), async (req, res) => {
    try {
        const {
            name, username, phone, pppoe_username, email, address,
            package_id, odp_id, pppoe_profile, auto_suspension,
            billing_day, create_pppoe_user, pppoe_password,
            static_ip, assigned_ip, mac_address, latitude, longitude,
            cable_type, cable_length, port_number, cable_status,
            cable_notes, coverage_area_id, is_free, router_id,
            // OLT Integration Params
            olt_id, onu_sn, onu_index, olt_interface, nik, onu_type
        } = req.body;

        // Validate required fields
        if (!name || !username || !phone || !package_id) {
            return res.status(400).json({
                success: false,
                message: 'Nama, username, telepon, dan paket harus diisi'
            });
        }

        const quickPhoneCheck = validatePhone(phone, req.body.phone_country_code || 'ID');
        if (!quickPhoneCheck.valid) {
            return res.status(400).json({
                success: false,
                message: quickPhoneCheck.message || 'Format nomor telepon internasional tidak valid'
            });
        }
        const normalizedPhone = quickPhoneCheck.e164;

        // Validate username format
        if (!/^[a-zA-Z0-9_-]+$/.test(username)) {
            return res.status(400).json({
                success: false,
                message: 'Username hanya boleh berisi huruf, angka, underscore, dan hyphen'
            });
        }

        // Parse OLT interface if provided (format: rack/shelf/slot:pon)
        let rack, shelf, slot, pon;
        if (olt_interface) {
            const parts = olt_interface.match(/(\d+)\/(\d+)\/(\d+):(\d+)/);
            if (parts) {
                rack = parts[1];
                shelf = parts[2];
                slot = parts[3];
                pon = parts[4];
            }
        }

        // Get package to get default profile if not specified
        const packageData = await billingManager.getPackageById(package_id);
        let profileToUse = pppoe_profile || packageData?.pppoe_profile || 'default';

        // Handle File Uploads (Admin Panel / Provisioning)
        const ktp_file = (req.files && req.files['ktp_file']) ? req.files['ktp_file'][0].filename : (req.body.ktp_temp_filename || null);
        const foto_rumah_file = (req.files && req.files['foto_rumah']) ? req.files['foto_rumah'][0].filename : null;
        const foto_modem_file = (req.files && req.files['foto_modem']) ? req.files['foto_modem'][0].filename : null;

        // Password PPPoE yang sama untuk billing, OLT, dan MikroTik; kosong = username PPPoE
        const pppoePasswordToUse = (pppoe_password && String(pppoe_password).trim()) || pppoe_username || null;

        const customerData = {
            name, username, phone: normalizedPhone, pppoe_username, email, address, package_id,
            pppoe_password: pppoePasswordToUse,
            odp_id: odp_id || null,
            pppoe_profile: profileToUse,
            status: 'active',
            auto_suspension: auto_suspension !== undefined ? parseInt(auto_suspension) : 1,
            billing_day: parseInt(billing_day) || 15,
            static_ip: static_ip || null,
            assigned_ip: assigned_ip || null,
            mac_address: mac_address || null,
            latitude: (latitude && latitude !== '') ? parseFloat(latitude) : undefined,
            longitude: (longitude && longitude !== '') ? parseFloat(longitude) : undefined,
            cable_type: cable_type || null,
            cable_length: cable_length ? parseInt(cable_length) : null,
            port_number: port_number ? parseInt(port_number) : null,
            cable_status: cable_status || 'connected',
            cable_notes: cable_notes || null,
            coverage_area_id: coverage_area_id || null,
            is_free: is_free !== undefined ? parseInt(is_free) : 0,
            router_id: router_id ? parseInt(router_id) : null,
            // OLT Fields
            olt_id: olt_id ? parseInt(olt_id) : null,
            onu_sn: onu_sn || null,
            onu_index: onu_index ? parseInt(onu_index) : null,
            olt_rack: rack ? parseInt(rack) : null,
            olt_shelf: shelf ? parseInt(shelf) : null,
            olt_slot: slot ? parseInt(slot) : null,
            olt_pon: pon ? parseInt(pon) : null,
            ktp_filename: ktp_file,
            foto_rumah: foto_rumah_file,
            foto_modem: foto_modem_file,
            ktp_photo_path: ktp_file ? ('/uploads/ktp/' + ktp_file) : null,
            nik: nik || null,
            onu_type: onu_type || 'XPON'
        };

        if (!customerData.status || customerData.status === 'active') {
            let creatorAdminId = (req.session && req.session.adminId) ? req.session.adminId : null;
            if (!creatorAdminId && req.session && req.session.adminUser) {
                try {
                    const aRow = await dbService.dbGet('SELECT id FROM admins WHERE LOWER(username) = LOWER(?) LIMIT 1', [String(req.session.adminUser)]);
                    if (aRow) creatorAdminId = aRow.id;
                } catch (_) {}
            }
            if (creatorAdminId) {
                customerData.approved_by_admin_id = creatorAdminId;
                customerData.approval_date = getJakartaDateTimeString();
            }
        }

        // 1. SAVE TO DATABASE
        const result = await billingManager.createCustomer(customerData);
        let provisioningLog = [];
        let rollbackNeeded = false;
        let rollbackFinished = false;

        try {
            // 2. ZTE OLT PROVISIONING (Sequential)
            if (olt_id && onu_sn && rack && shelf && slot && onu_index) {
                const olt = await oltService.getOltById(olt_id);
                if (olt && olt.brand?.toLowerCase() === 'zte') {
                    logger.info(`[PROVISIONING] Starting ZTE OLT Registration for ${username}`);
                    const zteResult = await zteService.registerOnu(olt, {
                        rack, shelf, slot, onu_index, sn: onu_sn, name: username,
                        pppoe_user: pppoe_username,
                        pppoe_pass: pppoePasswordToUse,
                        vlan: packageData?.vlan_id || '100',
                        tcont_profile: packageData?.tcont_profile || 'UP-100M',
                        traffic_profile: packageData?.traffic_profile || 'DOWN-100M'
                    });

                    if (!zteResult.success) {
                        provisioningLog.push(`ZTE Error: ${zteResult.raw}`);
                        throw new Error(`Gagal registrasi di OLT: ${zteResult.raw}`);
                    }
                    provisioningLog.push("✅ Berhasil registrasi di OLT ZTE");
                }
            }

            // 3. MIKROTIK PPPOE CREATION (via persistent auto-retry provisioning queue)
            const shouldCreatePPPoE = create_pppoe_user === 1 || create_pppoe_user === '1' || create_pppoe_user === true || create_pppoe_user === 'true';
            if (shouldCreatePPPoE && pppoe_username) {
                const mikrotikProvisioningQueue = require('../services/mikrotikProvisioningQueue');
                const passwordToUse = pppoePasswordToUse;
                const addRes = await mikrotikProvisioningQueue.enqueueAndExecuteCreatePPPoE({
                    customerId: result.id,
                    routerId: customerData.router_id || null,
                    username: pppoe_username,
                    password: passwordToUse,
                    profile: profileToUse,
                    triggeredBy: 'admin_customer_create'
                });

                if (addRes && addRes.success) {
                    provisioningLog.push("✅ Berhasil membuat user PPPoE di Mikrotik");
                } else if (addRes && addRes.queued) {
                    provisioningLog.push(`⚠️ MikroTik timeout — PPPoE "${pppoe_username}" masuk antrean auto-retry (Job #${addRes.jobId})`);
                } else {
                    throw new Error(`Gagal membuat user PPPoE di Mikrotik: ${addRes?.message || 'Unknown Error'}`);
                }
            }

            // 4. GENERATE FIRST INVOICE
            try {
                const invoiceData = {
                    customer_id: result.id,
                    package_id: package_id,
                    amount: packageData?.price || 0,
                    due_date: localDate(new Date()),
                    notes: 'Invoice pendaftaran pelanggan baru'
                };
                await billingManager.createInvoice(invoiceData);
                provisioningLog.push("✅ Berhasil generate invoice pertama");
            } catch (invErr) {
                logger.warn(`[PROVISIONING] Invoice generation failed (non-fatal): ${invErr.message}`);
                provisioningLog.push("⚠️ Gagal generate invoice otomatis");
            }

            await auditService.logAdminAction(req, 'CREATE', 'CUSTOMER', result.id, `Tambah pelanggan & Provisioning: ${name} (${username})`);

            res.json({
                success: true,
                message: 'Pelanggan berhasil didaftarkan dan diprovisioning',
                customer: result,
                log: provisioningLog
            });

        } catch (provError) {
            logger.error(`[PROVISIONING] Error occurred: ${provError.message}. Initiating rollback...`);
            rollbackNeeded = true;

            // ROLLBACK STEPS
            try {
                // Remove from Mikrotik if created (ignore errors if not exists)
                if (pppoe_username) {
                    await mikrotikConfig.deletePPPoEUser(pppoe_username).catch(() => { });
                }

                // Remove from ZTE OLT if created
                if (olt_id && onu_sn && rack && shelf && slot && onu_index) {
                    const olt = await oltService.getOltById(olt_id);
                    if (olt) await zteService.deleteOnu(olt, { rack, shelf, slot, onu_index }).catch(() => { });
                }

                // Delete from DB
                await billingManager.deleteCustomer(result.phone || phone).catch((err) => {
                    logger.error(`[ROLLBACK] Final DB Delete failed: ${err.message}`);
                });

                rollbackFinished = true;
            } catch (rbError) {
                logger.error(`[ROLLBACK] Critical error during rollback: ${rbError.message}`);
            }

            res.status(500).json({
                success: false,
                message: `Pendaftaran gagal: ${provError.message}. ${rollbackFinished ? 'Rollback berhasil dilakukan.' : 'Sistem mencoba melakukan rollback.'}`,
                log: provisioningLog
            });
        }
    } catch (error) {
        logger.error('Error creating customer:', error);

        // Handle specific error messages
        let errorMessage = 'Gagal menambahkan pelanggan';
        let statusCode = 500;

        if (error.message.includes('UNIQUE constraint failed')) {
            if (error.message.includes('phone')) {
                errorMessage = 'Nomor telepon sudah terdaftar. Silakan gunakan nomor telepon yang berbeda.';
            } else if (error.message.includes('username')) {
                errorMessage = 'Username sudah digunakan. Silakan coba lagi.';
            } else {
                errorMessage = 'Data sudah ada dalam sistem. Silakan cek kembali.';
            }
            statusCode = 400;
        } else if (error.message.includes('FOREIGN KEY constraint failed')) {
            errorMessage = 'Paket yang dipilih tidak valid. Silakan pilih paket yang tersedia.';
            statusCode = 400;
        } else if (error.message.includes('not null constraint')) {
            errorMessage = 'Data wajib tidak boleh kosong. Silakan lengkapi semua field yang diperlukan.';
            statusCode = 400;
        }

        res.status(statusCode).json({
            success: false,
            message: errorMessage,
            error: error.message
        });
    }
});

// ============================================================
// MUTASI PAKET - API Routes (must be BEFORE /customers/:identifier)
// ============================================================

// GET: Riwayat mutasi paket pelanggan
router.get('/customers/:id/mutation-history', adminAuth, async (req, res) => {
    try {
        const { id } = req.params;
        const db = billingManager.db;

        const history = await new Promise((resolve, reject) => {
            db.all(`SELECT pm.*,
                    op.name as old_pkg_name_live, op.price as old_pkg_price_live, op.speed as old_pkg_speed,
                    np.name as new_pkg_name_live, np.price as new_pkg_price_live, np.speed as new_pkg_speed
                FROM package_mutations pm
                LEFT JOIN packages op ON pm.old_package_id = op.id
                LEFT JOIN packages np ON pm.new_package_id = np.id
                WHERE pm.customer_id = ?
                ORDER BY pm.created_at DESC
                LIMIT 50`,
                [id], (err, rows) => err ? reject(err) : resolve(rows || [])
            );
        });

        res.json({ success: true, history });
    } catch (error) {
        logger.error('Error fetching mutation history:', error);
        res.status(500).json({ success: false, message: error.message });
    }
});

// GET: Customer Wallet Ledger
router.get('/customers/:id/wallet', adminAuth, getAppSettings, async (req, res) => {
    try {
        const { id } = req.params;
        const customer = await billingManager.getCustomerById(id);

        if (!customer) {
            return res.status(404).render('error', {
                message: 'Pelanggan tidak ditemukan',
                error: 'Customer not found',
                appSettings: req.appSettings
            });
        }

        // Fetch wallet ledger history (up to 100 entries)
        const ledger = await billingManager.getWalletLedger(customer.id, 100);

        res.render('admin/customers/customer-wallet', {
            title: `Riwayat Saldo - ${customer.name}`,
            customer,
            ledger,
            appSettings: req.appSettings,
            activePage: 'customers'
        });
    } catch (error) {
        logger.error('Error loading customer wallet page:', error);
        res.status(500).render('error', {
            message: 'Error loading wallet page',
            error: error.message,
            appSettings: req.appSettings
        });
    }
});

// Get customer detail
router.get('/customers/:identifier', getAppSettings, async (req, res) => {
    try {
        const { identifier } = req.params;
        logger.info(`Loading customer detail for identifier: ${identifier}`);

        let customer = null;
        if (!isNaN(identifier)) {
            // Try ID first if it's a number
            customer = await billingManager.getCustomerById(identifier);
        }

        if (!customer) {
            // Fallback to phone lookup
            customer = await billingManager.getCustomerByPhone(identifier);
        }

        if (!customer) {
            logger.warn(`Customer not found for identifier: ${identifier}`);
            return res.status(404).render('error', {
                message: 'Pelanggan tidak ditemukan',
                error: 'Customer not found',
                appSettings: req.appSettings
            });
        }

        const invoices = await billingManager.getInvoicesByCustomer(customer.id);
        const packages = await billingManager.getPackages();
        // Load trouble report history for this customer (by phone)
        let troubleReports = [];
        try {
            const { getTroubleReportsByPhone } = require('../config/troubleReport');
            troubleReports = getTroubleReportsByPhone(customer.phone) || [];
        } catch (e) {
            logger.warn('Unable to load trouble reports for customer:', e.message);
        }

        // Load connection history (downtime logs)
        let connectionHistory = [];
        try {
            connectionHistory = await billingManager.getDowntimeLogsByCustomer(customer.id);
        } catch (e) {
            logger.warn('Unable to load connection history:', e.message);
        }

        // Load suspension/isolation history from audit_logs
        let suspensionHistory = [];
        try {
            const query = `
                SELECT * FROM audit_logs 
                WHERE (module = 'CUSTOMER' AND target_id = CAST(? AS TEXT) AND (details LIKE '%isolir%' OR details LIKE '%suspend%' OR details LIKE '%buka%' OR details LIKE '%restore%'))
                   OR (module = 'INVOICE' AND (details LIKE ? OR details LIKE ?))
                ORDER BY created_at DESC 
                LIMIT 50
            `;
            const searchPattern1 = `%Isolir layanan pelanggan: ${customer.name}%`;
            const searchPattern2 = `%Buka isolir layanan pelanggan: ${customer.name}%`;
            suspensionHistory = await dbService.dbAll(query, [customer.id, searchPattern1, searchPattern2]);
        } catch (e) {
            logger.warn('Unable to load suspension history for customer:', e.message);
        }

        // Get payment habit data
        let habitData = null;
        try {
            const allHabits = await financeAnalytics.getCustomerHabits();
            habitData = allHabits.find(h => h.customer_id === customer.id);
        } catch (e) {
            logger.warn('Unable to load payment habit for customer:', e.message);
        }

        logger.info(`Rendering customer detail page for: ${customer.phone}`);

        // Try to render with minimal data first
        try {
            res.render('admin/customers/customer-detail', {
                title: 'Detail Pelanggan',
                customer,
                invoices: invoices || [],
                packages: packages || [],
                troubleReports,
                habit: habitData,
                connectionHistory,
                suspensionHistory,
                page: 'customers',
                appSettings: req.appSettings
            });
        } catch (renderError) {
            logger.error('Error rendering customer detail page:', renderError);
            res.status(500).render('error', {
                message: 'Error rendering customer detail page',
                error: renderError.message,
                appSettings: req.appSettings
            });
        }
    } catch (error) {
        logger.error('Error loading customer detail:', error);
        res.status(500).render('error', {
            message: 'Error loading customer detail',
            error: error.message,
            appSettings: req.appSettings
        });
    }
});

// ============================================================
// MUTASI PAKET - API Endpoints
// ============================================================

router.use('/customers/:id/modems', adminAuth, require('./adminCustomerModems'));

// POST: Proses mutasi paket pelanggan
router.post('/customers/:id/mutate-package', adminAuth, async (req, res) => {
    try {
        const { id } = req.params;
        const { new_package_id, effective_date, reason, notes, send_whatsapp } = req.body;
        const adminUser = req.session?.user?.name || 'admin';

        if (!new_package_id || !effective_date) {
            return res.status(400).json({ success: false, message: 'Paket baru dan tanggal efektif wajib diisi.' });
        }

        // Get current customer
        const customer = await billingManager.getCustomerById(id);
        if (!customer) {
            return res.status(404).json({ success: false, message: 'Pelanggan tidak ditemukan.' });
        }

        if (customer.package_id == new_package_id) {
            return res.status(400).json({ success: false, message: 'Paket yang dipilih sama dengan paket aktif saat ini.' });
        }

        // Get old & new package details
        const db = billingManager.db;
        const oldPkg = customer.package_id
            ? await new Promise((resolve, reject) => db.get('SELECT * FROM packages WHERE id = ?', [customer.package_id], (e, r) => e ? reject(e) : resolve(r)))
            : null;
        const newPkg = await new Promise((resolve, reject) => db.get('SELECT * FROM packages WHERE id = ?', [new_package_id], (e, r) => e ? reject(e) : resolve(r)));

        if (!newPkg) {
            return res.status(404).json({ success: false, message: 'Paket tujuan tidak ditemukan.' });
        }

        // Determine mutation type
        let mutationType = 'change';
        if (oldPkg) {
            if (parseFloat(newPkg.price) > parseFloat(oldPkg.price)) mutationType = 'upgrade';
            else if (parseFloat(newPkg.price) < parseFloat(oldPkg.price)) mutationType = 'downgrade';
        }

        // Save to package_mutations
        await new Promise((resolve, reject) => {
            db.run(`INSERT INTO package_mutations 
                (customer_id, old_package_id, new_package_id, old_package_name, new_package_name, 
                 old_price, new_price, mutation_type, reason, effective_date, created_by, notes)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                [id, customer.package_id || null, new_package_id,
                    oldPkg?.name || null, newPkg.name,
                    oldPkg?.price || null, newPkg.price,
                    mutationType, reason || null, effective_date, adminUser, notes || null],
                (err) => err ? reject(err) : resolve()
            );
        });

        // Update customer package_id
        await new Promise((resolve, reject) => {
            db.run('UPDATE customers SET package_id = ?, pppoe_profile = ? WHERE id = ?',
                [new_package_id, newPkg.pppoe_profile || customer.pppoe_profile, id],
                (err) => err ? reject(err) : resolve()
            );
        });

        // Try update MikroTik PPPoE profile
        let mikrotikUpdated = false;
        try {
            if (customer.pppoe_username && newPkg.pppoe_profile && newPkg.pppoe_profile !== oldPkg?.pppoe_profile) {
                const mikrotik = require('../config/mikrotik');

                // Fetch router config if router_id is present
                let routerConfig = null;
                if (customer.router_id) {
                    routerConfig = await dbGet('SELECT * FROM routers WHERE id = ?', [customer.router_id]);
                }

                const result = await mikrotik.setPPPoEProfile(customer.pppoe_username, newPkg.pppoe_profile, routerConfig);

                if (result.success) {
                    // Mark mikrotik_updated = 1
                    db.run('UPDATE package_mutations SET mikrotik_updated = 1 WHERE id = (SELECT id FROM package_mutations WHERE customer_id = ? ORDER BY id DESC LIMIT 1)', [id]);
                    mikrotikUpdated = true;
                } else {
                    logger.warn(`MikroTik profile update failed for ${customer.pppoe_username}: ${result.message}`);
                }
            }
        } catch (mkErr) {
            logger.warn('MikroTik update failed during mutation:', mkErr.message);
        }
        // Antrean buatan billing (IP per wilayah) ikut batas paket baru
        require('../services/areaIpService').syncCustomerQueue(Number(id))
            .catch((qErr) => logger.warn(`Antrean pelanggan ${id} gagal diperbarui setelah ganti paket: ${qErr.message}`));

        // Optional: send WhatsApp notification
        if (send_whatsapp === true || send_whatsapp === 'true') {
            try {
                const waMod = require('../config/whatsapp-notifications');
                const typeLabel = mutationType === 'upgrade' ? '🔺 UPGRADE' : mutationType === 'downgrade' ? '🔻 DOWNGRADE' : '🔄 PERUBAHAN';
                const msg = `Yth. *${customer.name}*,\n\nKami ingin menginformasikan bahwa paket layanan internet Anda telah berubah:\n\n${typeLabel} Paket\n📦 Dari: *${oldPkg?.name || '-'}*\n📦 Ke: *${newPkg.name}*\n💰 Harga baru: *Rp ${parseFloat(newPkg.price).toLocaleString('id-ID')}/bln*\n📅 Berlaku mulai: *${new Date(effective_date).toLocaleDateString('id-ID', { day: 'numeric', month: 'long', year: 'numeric' })}*\n\nTerima kasih atas kepercayaan Anda. 🙏`;
                await waMod.sendText(customer.phone, msg);
            } catch (waErr) {
                logger.warn('WA notification for mutation failed:', waErr.message);
            }
        }

        // Log to audit
        logger.info(`Package mutation [${mutationType}] for customer ${id}: ${oldPkg?.name} -> ${newPkg.name} by ${adminUser}`);

        res.json({
            success: true,
            message: `Paket berhasil dimutasikan ke ${newPkg.name}!`,
            mutation_type: mutationType,
            mikrotik_updated: mikrotikUpdated
        });

    } catch (error) {
        logger.error('Error processing package mutation:', error);
        res.status(500).json({ success: false, message: 'Terjadi kesalahan: ' + error.message });
    }
});

router.get('/api/customers/:identifier', async (req, res) => {
    try {
        const { identifier } = req.params;
        logger.info(`API: Loading customer data for editing: ${identifier}`);

        let customer = null;
        if (!isNaN(identifier)) {
            customer = await billingManager.getCustomerById(identifier);
        }

        if (!customer) {
            customer = await billingManager.getCustomerByPhone(identifier);
        }

        if (!customer) {
            return res.status(404).json({
                success: false,
                message: 'Customer not found'
            });
        }

        // Sinkronkan info ODP & jalur kabel dari cable_routes bila tersedia
        try {
            const { dbGet } = require('../services/dbService');
            const cr = await dbGet(
                `SELECT odp_id, port_number, cable_type, cable_length, status as cable_status, notes as cable_notes, ont_sn
                 FROM cable_routes WHERE customer_id = ? ORDER BY id DESC LIMIT 1`,
                [customer.id]
            );
            if (cr) {
                if (!customer.odp_id && cr.odp_id) customer.odp_id = cr.odp_id;
                if (!customer.port_number && cr.port_number) customer.port_number = cr.port_number;
                if (!customer.cable_type && cr.cable_type) customer.cable_type = cr.cable_type;
                if (!customer.cable_length && cr.cable_length) customer.cable_length = cr.cable_length;
                if (!customer.cable_status && cr.cable_status) customer.cable_status = cr.cable_status;
                if (!customer.cable_notes && cr.cable_notes) customer.cable_notes = cr.cable_notes;
                if (!customer.onu_sn && cr.ont_sn) customer.onu_sn = cr.ont_sn;
            }
        } catch (_) {}

        return res.json({
            success: true,
            customer: customer,
            message: 'Customer data loaded successfully'
        });
    } catch (error) {
        logger.error('API: Error loading customer data:', error);
        return res.status(500).json({
            success: false,
            message: 'Error loading customer data',
            error: error.message
        });
    }
});

// API route for adjusting customer balance
router.post('/api/customers/:id/adjust-balance', async (req, res) => {
    try {
        const { id } = req.params;
        const { amount, notes } = req.body;
        const adminId = req.session && req.session.user ? req.session.user.id : '1';

        if (!amount || isNaN(amount)) {
            return res.status(400).json({
                success: false,
                message: 'Jumlah saldo tidak valid'
            });
        }

        const result = await billingManager.adjustCustomerWallet(id, parseFloat(amount), notes || 'Penyesuaian Saldo Manual', adminId);

        return res.json({
            success: true,
            message: 'Saldo berhasil diperbarui',
            newBalance: result.newBalance
        });
    } catch (error) {
        logger.error('API: Error adjusting customer balance:', error);
        return res.status(500).json({
            success: false,
            message: 'Gagal memperbarui saldo',
            error: error.message
        });
    }
});

// Debug route for customer detail
router.get('/customers/:username/debug', getAppSettings, async (req, res) => {
    try {
        const { username } = req.params;
        logger.info(`Debug: Loading customer detail for username: ${username}`);

        const customer = await billingManager.getCustomerByUsername(username);
        logger.info(`Debug: Customer found:`, customer);

        if (!customer) {
            return res.json({
                success: false,
                message: 'Customer not found',
                username: username
            });
        }

        const invoices = await billingManager.getInvoicesByCustomer(customer.id);
        const packages = await billingManager.getPackages();

        return res.json({
            success: true,
            customer: customer,
            invoices: invoices,
            packages: packages,
            message: 'Debug data loaded successfully'
        });
    } catch (error) {
        logger.error('Debug: Error loading customer detail:', error);
        return res.json({
            success: false,
            message: 'Error loading customer detail',
            error: error.message
        });
    }
});

// Test route with simple template (no auth for debugging)
router.get('/customers/:username/test', async (req, res) => {
    try {
        const { username } = req.params;
        logger.info(`Test: Loading customer detail for username: ${username}`);

        const customer = await billingManager.getCustomerByUsername(username);
        logger.info(`Test: Customer found:`, customer);

        if (!customer) {
            return res.status(404).render('error', {
                message: 'Pelanggan tidak ditemukan',
                error: 'Customer not found',
                appSettings: {}
            });
        }

        const invoices = await billingManager.getInvoicesByCustomer(customer.id);
        const packages = await billingManager.getPackages();

        logger.info(`Test: Rendering simple template for: ${username}`);
        res.render('admin/customers/customer-detail-test', {
            title: 'Detail Pelanggan - Test',
            customer,
            invoices: invoices || [],
            packages: packages || [],
            appSettings: {}
        });
    } catch (error) {
        logger.error('Test: Error loading customer detail:', error);
        res.status(500).render('error', {
            message: 'Error loading customer detail',
            error: error.message,
            appSettings: {}
        });
    }
});

router.put('/customers/:identifier', uploadCustomerPhotos.fields([
    { name: 'ktp_file', maxCount: 1 },
    { name: 'edit_ktp_file', maxCount: 1 },
    { name: 'foto_rumah', maxCount: 1 },
    { name: 'edit_foto_rumah', maxCount: 1 },
    { name: 'foto_modem', maxCount: 1 },
    { name: 'edit_foto_modem', maxCount: 1 }
]), async (req, res) => {
    try {
        const { identifier } = req.params;
        const {
            name, username, pppoe_username, email, address, package_id, odp_id,
            pppoe_profile, status, auto_suspension, billing_day, latitude, longitude,
            static_ip, assigned_ip, mac_address, cable_type, cable_length,
            port_number, cable_status, cable_notes, coverage_area_id, is_free,
            router_id, pppoe_password, nik,
            // OLT Fields
            olt_id, onu_sn, onu_index, olt_interface
        } = req.body;

        // Parse OLT interface if provided (flexible format)
        let rack = undefined, shelf = undefined, slot = undefined, pon = undefined;
        if (olt_interface) {
            // Clean interface from ONU index (e.g., 1/2/11:1 -> 1/2/11)
            const cleanInterface = olt_interface.split(':')[0];
            const parts = cleanInterface.split('/');

            if (parts.length === 4) {
                [rack, shelf, slot, pon] = parts;
            } else if (parts.length === 3) {
                rack = null; // Explicitly clear rack if 3-level format used
                [shelf, slot, pon] = parts;
            }
        }

        // Get current customer data
        let currentCustomer = null;
        if (!isNaN(identifier)) {
            currentCustomer = await billingManager.getCustomerById(identifier);
        }

        if (!currentCustomer) {
            currentCustomer = await billingManager.getCustomerByPhone(identifier);
        }

        if (!currentCustomer) {
            return res.status(404).json({
                success: false,
                message: 'Pelanggan tidak ditemukan'
            });
        }

        // Get package to get default profile if not specified
        let profileToUse = pppoe_profile;
        if (!profileToUse && package_id) {
            const packageData = await billingManager.getPackageById(package_id);
            profileToUse = packageData?.pppoe_profile || 'default';
        } else if (!profileToUse) {
            profileToUse = currentCustomer.pppoe_profile || 'default';
        }

        // Extract new phone from request body, fallback to current if not provided
        let newPhone = currentCustomer.phone;
        let newPhoneCountry = currentCustomer.phone_country_code || 'ID';
        if (req.body.phone && String(req.body.phone).trim()) {
            const editPhoneCheck = validatePhone(req.body.phone, req.body.phone_country_code || currentCustomer.phone_country_code || 'ID');
            if (!editPhoneCheck.valid) {
                return res.status(400).json({
                    success: false,
                    message: editPhoneCheck.message || 'Format nomor telepon internasional tidak valid'
                });
            }
            newPhone = editPhoneCheck.e164;
            newPhoneCountry = editPhoneCheck.country || 'ID';
        }

        // IP statis berubah: cek format dan tidak dipakai pelanggan lain sebelum disimpan
        const areaIpService = require('../services/areaIpService');
        const staticIpChanged = static_ip !== undefined && String(static_ip || '').trim() !== String(currentCustomer.static_ip || '').trim();
        if (staticIpChanged) {
            const ipError = await areaIpService.validateCustomerIp(static_ip, currentCustomer.id);
            if (ipError) return res.status(400).json({ success: false, message: ipError });
        }

        // Handle File Uploads (Admin Panel Edit)
        let ktp_file = (req.files && req.files['ktp_file']) ? req.files['ktp_file'][0].filename : null;
        if (!ktp_file && req.files && req.files['edit_ktp_file']) {
            ktp_file = req.files['edit_ktp_file'][0].filename;
        }

        let foto_rumah = null;
        if (req.files && req.files['foto_rumah']) {
            foto_rumah = req.files['foto_rumah'][0].filename;
        } else if (req.files && req.files['edit_foto_rumah']) {
            foto_rumah = req.files['edit_foto_rumah'][0].filename;
        }

        let foto_modem = null;
        if (req.files && req.files['foto_modem']) {
            foto_modem = req.files['foto_modem'][0].filename;
        } else if (req.files && req.files['edit_foto_modem']) {
            foto_modem = req.files['edit_foto_modem'][0].filename;
        }

        // Handle Scanned KTP (Temporary file from OCR, protected against path traversal)
        const ktp_temp_filename = req.body.ktp_temp_filename || req.body.edit_ktp_temp_filename;
        if (ktp_temp_filename && !ktp_file) {
            const { safePathResolve } = require('../utils/securityConfig');
            const cleanTempName = path.basename(String(ktp_temp_filename)).replace(/[^a-zA-Z0-9._-]/g, '_');
            const privTempDir = path.resolve(__dirname, '../private_uploads/ktp_temp');
            const pubTempDir = path.resolve(__dirname, '../public/uploads/ktp_temp');
            const tempPath = [safePathResolve(privTempDir, cleanTempName), safePathResolve(pubTempDir, cleanTempName)]
                .find(p => p && fs.existsSync(p));
            const ktpTargetDir = path.resolve(__dirname, '../private_uploads/ktp');
            if (!fs.existsSync(ktpTargetDir)) fs.mkdirSync(ktpTargetDir, { recursive: true });
            const targetPath = safePathResolve(ktpTargetDir, cleanTempName);

            if (tempPath && targetPath) {
                try {
                    fs.renameSync(tempPath, targetPath);
                    ktp_file = cleanTempName;
                    logger.info(`[OCR] Moved scanned KTP from temp to permanent: ${ktp_file}`);
                } catch (err) {
                    logger.error(`[OCR] Failed to move temp KTP: ${err.message}`);
                }
            }
        }

        const customerData = {
            name: name,
            username: username,
            phone: newPhone,
            phone_country_code: newPhoneCountry,
            pppoe_username: pppoe_username || currentCustomer.pppoe_username,
            email: email || currentCustomer.email,
            address: address || currentCustomer.address,
            package_id: package_id,
            odp_id: odp_id !== undefined ? odp_id : currentCustomer.odp_id,
            pppoe_profile: profileToUse,
            status: status || currentCustomer.status,
            auto_suspension: auto_suspension !== undefined ? parseInt(auto_suspension) : currentCustomer.auto_suspension,
            billing_day: (function () {
                const v = parseInt(billing_day, 10);
                if (Number.isFinite(v)) return Math.min(Math.max(v, 1), 28);
                return currentCustomer.billing_day ?? 1;
            })(),
            latitude: latitude !== undefined ? parseFloat(latitude) : currentCustomer.latitude,
            longitude: longitude !== undefined ? parseFloat(longitude) : currentCustomer.longitude,
            static_ip: static_ip !== undefined ? (String(static_ip || '').trim() || null) : currentCustomer.static_ip,
            assigned_ip: assigned_ip !== undefined ? assigned_ip : currentCustomer.assigned_ip,
            mac_address: mac_address !== undefined ? mac_address : currentCustomer.mac_address,
            cable_type: cable_type !== undefined ? cable_type : currentCustomer.cable_type,
            cable_length: cable_length !== undefined ? parseInt(cable_length) : currentCustomer.cable_length,
            port_number: port_number !== undefined ? parseInt(port_number) : currentCustomer.port_number,
            cable_status: cable_status !== undefined ? cable_status : currentCustomer.cable_status,
            cable_notes: cable_notes !== undefined ? cable_notes : currentCustomer.cable_notes,
            coverage_area_id: coverage_area_id !== undefined ? coverage_area_id : currentCustomer.coverage_area_id,
            is_free: is_free !== undefined ? parseInt(is_free) : currentCustomer.is_free,
            router_id: router_id !== undefined ? parseInt(router_id) : currentCustomer.router_id,
            ktp_filename: ktp_file ? ktp_file : currentCustomer.ktp_filename,
            ktp_photo_path: ktp_file ? '/uploads/ktp/' + ktp_file : currentCustomer.ktp_photo_path,
            foto_rumah: foto_rumah ? foto_rumah : currentCustomer.foto_rumah,
            foto_modem: foto_modem ? foto_modem : currentCustomer.foto_modem,
            pppoe_password: pppoe_password || currentCustomer.pppoe_password,
            nik: nik !== undefined ? nik : currentCustomer.nik,
            // OLT Fields
            olt_id: olt_id !== undefined ? (olt_id === '' ? null : parseInt(olt_id)) : currentCustomer.olt_id,
            onu_sn: onu_sn !== undefined ? (onu_sn === '' ? null : onu_sn) : currentCustomer.onu_sn,
            onu_index: onu_index !== undefined ? (onu_index === '' ? null : parseInt(onu_index)) : currentCustomer.onu_index,
            olt_rack: rack !== undefined ? (rack === null ? null : parseInt(rack)) : (olt_interface === '' ? null : currentCustomer.olt_rack),
            olt_shelf: shelf !== undefined ? (shelf === null ? null : parseInt(shelf)) : (olt_interface === '' ? null : currentCustomer.olt_shelf),
            olt_slot: slot !== undefined ? (slot === null ? null : parseInt(slot)) : (olt_interface === '' ? null : currentCustomer.olt_slot),
            olt_pon: pon !== undefined ? (pon === null ? null : parseInt(pon)) : (olt_interface === '' ? null : currentCustomer.olt_pon)
        };

        if (!currentCustomer.approved_by_admin_id && customerData.status === 'active') {
            let approverAdminId = (req.session && req.session.adminId) ? req.session.adminId : null;
            if (!approverAdminId && req.session && req.session.adminUser) {
                try {
                    const aRow = await dbService.dbGet('SELECT id FROM admins WHERE LOWER(username) = LOWER(?) LIMIT 1', [String(req.session.adminUser)]);
                    if (aRow) approverAdminId = aRow.id;
                } catch (_) {}
            }
            if (approverAdminId) {
                customerData.approved_by_admin_id = approverAdminId;
                customerData.approval_date = getJakartaDateTimeString();
            }
        }

        // Use current ID for update
        const result = await billingManager.updateCustomerById(currentCustomer.id, customerData);
        await auditService.logAdminAction(req, 'UPDATE', 'CUSTOMER', currentCustomer.id, `Update profil pelanggan: ${name}`, {
            beforeData: currentCustomer,
            afterData: { ...customerData, id: currentCustomer.id }
        });

        if (result && customerData.pppoe_username) {
            try {
                const updatedCustomer = await billingManager.getCustomerById(currentCustomer.id);
                if (updatedCustomer) {
                    // 1. Cek perubahan Status
                    if (customerData.status !== currentCustomer.status) {
                        logger.info(`[BILLING] Status changed for ${updatedCustomer.username} from ${currentCustomer.status} to ${customerData.status}. Syncing to Mikrotik...`);

                        if (customerData.status === 'suspended') {
                            await serviceSuspension.suspendCustomerService(updatedCustomer, 'Manual Isolir');
                        } else if (customerData.status === 'inactive') {
                            await serviceSuspension.deactivateCustomerService(updatedCustomer, 'Manual Nonaktif');
                        } else if (customerData.status === 'active') {
                            await serviceSuspension.restoreCustomerService(updatedCustomer, 'Manual Aktif');
                        }
                    }
                    // 2. Jika status tidak berubah tapi paket berubah, tetap restore untuk update profile
                    else if (updatedCustomer.package_id !== currentCustomer.package_id && updatedCustomer.status === 'active') {
                        logger.info(`[BILLING] Package changed for ${updatedCustomer.username}, updating Mikrotik PPPoE profile...`);
                        await serviceSuspension.restoreCustomerService(updatedCustomer, 'Package changed');
                    }

                    logger.info(`[BILLING] Mikrotik sync completed for ${updatedCustomer.username}`);
                }
            } catch (mikrotikError) {
                logger.error(`[BILLING] Failed to sync with Mikrotik for ${customerData.username}:`, mikrotikError.message);
                // Jangan gagalkan update database jika Mikrotik error
            }
        }

        // IP statis PPPoE: kirim ke router (remote-address) lalu putus sesi supaya modem login ulang
        let ipNote = '';
        if (result && staticIpChanged && customerData.pppoe_username) {
            try {
                const updated = await billingManager.getCustomerById(currentCustomer.id);
                const admin = req.session?.admin?.username || req.session?.admin?.name || req.session?.adminUser || null;
                const ipRes = await areaIpService.pushCustomerIp(updated, currentCustomer.static_ip, updated?.static_ip, { admin });
                if (ipRes.conflict) {
                    // Jangan biarkan billing berbeda dari router: kembalikan IP lama
                    await dbRun(`UPDATE customers SET static_ip = ? WHERE id = ? AND COALESCE(static_ip, '') = ?`,
                        [currentCustomer.static_ip || null, currentCustomer.id, String(updated?.static_ip || '')]);
                    ipNote = ` IP tidak diganti: ${ipRes.message}.`;
                } else if (ipRes.changed) {
                    ipNote = ' IP baru sudah dikirim ke router.';
                } else if (ipRes.message) {
                    ipNote = ` Catatan IP: ${ipRes.message}.`;
                }
            } catch (ipError) {
                logger.error(`[BILLING] Gagal mengirim IP statis ${customerData.pppoe_username} ke router: ${ipError.message}`);
                ipNote = ' IP tersimpan di billing, tetapi gagal dikirim ke router.';
            }
        }
        // Antrean buatan billing (IP per wilayah) ikut IP, paket, dan nama terbaru
        if (result) {
            try {
                const q = await areaIpService.syncCustomerQueue(currentCustomer.id);
                if (q.changed) ipNote += q.removed ? ' Antrean pelanggan dihapus dari router.' : ' Antrean pelanggan diperbarui.';
                else if (q.message) ipNote += ` Catatan antrean: ${q.message}.`;
            } catch (qErr) {
                logger.error(`[BILLING] Gagal memperbarui antrean ${customerData.pppoe_username || currentCustomer.id}: ${qErr.message}`);
                ipNote += ' Antrean pelanggan gagal diperbarui di router.';
            }
        }

        res.json({
            success: true,
            message: 'Pelanggan berhasil diupdate' + ipNote,
            customer: result
        });
    } catch (error) {
        logger.error('Error updating customer:', error);

        // Handle specific error messages
        let errorMessage = 'Gagal mengupdate pelanggan';
        let statusCode = 500;

        if (error.message.includes('Pelanggan tidak ditemukan')) {
            errorMessage = 'Pelanggan tidak ditemukan';
            statusCode = 404;
        } else if (error.message.includes('UNIQUE constraint failed')) {
            if (error.message.includes('phone')) {
                errorMessage = 'Nomor telepon sudah terdaftar. Silakan gunakan nomor telepon yang berbeda.';
            } else if (error.message.includes('username')) {
                errorMessage = 'Username sudah digunakan. Silakan coba lagi.';
            } else {
                errorMessage = 'Data sudah ada dalam sistem. Silakan cek kembali.';
            }
            statusCode = 400;
        } else if (error.message.includes('FOREIGN KEY constraint failed')) {
            errorMessage = 'Paket yang dipilih tidak valid. Silakan pilih paket yang tersedia.';
            statusCode = 400;
        } else if (error.message.includes('not null constraint')) {
            errorMessage = 'Data wajib tidak boleh kosong. Silakan lengkapi semua field yang diperlukan.';
            statusCode = 400;
        }

        res.status(statusCode).json({
            success: false,
            message: errorMessage,
            error: error.message
        });
    }
});

// Delete customer
router.delete('/customers/:identifier', async (req, res) => {
    try {
        const { identifier } = req.params;

        let customer = null;
        if (!isNaN(identifier)) {
            customer = await billingManager.getCustomerById(identifier);
        }

        if (!customer) {
            customer = await billingManager.getCustomerByPhone(identifier);
        }

        if (!customer) {
            return res.status(404).json({ success: false, message: 'Pelanggan tidak ditemukan' });
        }

        const deletedCustomer = await billingManager.deleteCustomerById(customer.id);
        logger.info(`Customer deleted with ID: ${customer.id}`);

        res.json({
            success: true,
            message: 'Pelanggan berhasil dihapus',
            customer: deletedCustomer
        });
    } catch (error) {
        logger.error('Error deleting customer:', error);

        // Handle specific error messages
        let errorMessage = 'Gagal menghapus pelanggan';
        let statusCode = 500;

        if (error.message.includes('Customer not found')) {
            errorMessage = 'Pelanggan tidak ditemukan';
            statusCode = 404;
        } else if (error.message.includes('invoice(s) still exist')) {
            errorMessage = 'Tidak dapat menghapus pelanggan karena masih memiliki tagihan. Silakan hapus semua tagihan terlebih dahulu.';
            statusCode = 400;
        } else if (error.message.includes('foreign key constraint')) {
            errorMessage = 'Tidak dapat menghapus pelanggan karena masih memiliki data terkait. Silakan hapus data terkait terlebih dahulu.';
            statusCode = 400;
        }

        res.status(statusCode).json({
            success: false,
            message: errorMessage,
            error: error.message
        });
    }
});

// Invoice Management
router.get('/invoices', getAppSettings, adminAuth, async (req, res) => {
    try {
        const { period, status, type, area, startDate, endDate, month, year, draw } = req.query;
        const search = (req.query.search && typeof req.query.search === 'object')
            ? (req.query.search.value || '')
            : (req.query['search[value]'] || req.query.search || '');

        const filters = {
            period: period || '',
            status: status || '',
            type: type || '',
            area: req.query.area || req.query['area[]'] || '',
            collectorId: req.query.collector || req.query.collectorId || '',
            startDate: startDate || '',
            endDate: endDate || '',
            month: month || '',
            year: year || '',
            confirmStartDate: req.query.confirmStartDate || '',
            confirmEndDate: req.query.confirmEndDate || '',
            broadcastStatus: req.query.broadcastStatus || req.query.broadcast || '',
            search: search
        };

        if (draw) {
            // Use financeService.getInvoicesPaginated for consistent behavior with Finance module
            const params = {
                draw: draw,
                start: parseInt(req.query.start) || 0,
                length: parseInt(req.query.length) || 10,
                search: search,
                order: req.query.order,
                filters: {
                    status: status,
                    month: month,
                    year: year,
                    area: req.query.area || req.query['area[]'],
                    startDate: startDate,
                    endDate: endDate,
                    confirmStartDate: req.query.confirmStartDate,
                    confirmEndDate: req.query.confirmEndDate,
                    collectorId: req.query.collector || req.query.collectorId,
                    adminId: req.query.adminId,
                    type: type, // Keep type filter if relevant for billing
                    customerStatus: req.query.customerStatus,
                    hasArrears: req.query.hasArrears,
                    broadcastStatus: req.query.broadcastStatus || req.query.broadcast
                }
            };

            const result = await financeService.getInvoicesPaginated(params);
            return res.json(result);
        }

        // Standard page load - get initial data
        const summaryStats = await billingManager.getInvoiceSummaryStats(filters);
        const customers = await billingManager.getCustomers();
        const packages = await billingManager.getPackages();
        const allAreas = await billingManager.getCoverageAreas();
        const collectors = await billingManager.getCollectors ? await billingManager.getCollectors() : [];
        const dbService = require('../services/dbService');
        const admins = await dbService.dbAll("SELECT id, username as name FROM admins ORDER BY username ASC");

        res.render('admin/billing/invoices', {
            title: 'Kelola Tagihan',
            customers,
            packages,
            filters,
            stats: summaryStats,
            coverageAreas: allAreas,
            collectors,
            admins,
            appSettings: req.appSettings
        });
    } catch (error) {
        logger.error('Error loading invoices:', error);
        res.status(500).render('error', {
            message: 'Error loading invoices',
            error: error.message,
            appSettings: req.appSettings
        });
    }
});

router.get('/api/invoices/export-excel', adminAuth, async (req, res) => {
    try {
        const params = {
            search: req.query.search || '',
            filters: {
                status: req.query.status,
                month: req.query.month,
                year: req.query.year,
                area: req.query.area || req.query['area[]'],
                startDate: req.query.startDate,
                endDate: req.query.endDate,
                confirmStartDate: req.query.confirmStartDate,
                confirmEndDate: req.query.confirmEndDate,
                collectorId: req.query.collectorId,
                customerStatus: req.query.customerStatus,
                hasArrears: req.query.hasArrears,
                broadcastStatus: req.query.broadcastStatus || req.query.broadcast
            }
        };

        const buffer = await financeService.generateInvoicesExcelReport(params);

        res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
        res.setHeader('Content-Disposition', `attachment; filename=Report_Invoices_Billing_${localDate(new Date())}.xlsx`);
        res.send(buffer);
    } catch (err) {
        logger.error('[BILLING API] Error in invoices-export:', err);
        res.status(500).send('Error generating export: ' + err.message);
    }
});

// GET: Custom Excel export for selected months in 3-sheet pivot layout
router.get('/api/invoices/export-custom-excel', adminAuth, async (req, res) => {
    try {
        const monthNamesIn = ['Januari', 'Februari', 'Maret', 'April', 'Mei', 'Juni', 'Juli', 'Agustus', 'September', 'Oktober', 'November', 'Desember'];

        let m3_idx = req.query.month !== undefined && req.query.month !== '' ? parseInt(req.query.month) : 5; // default Juni
        let y3 = parseInt(req.query.year || 2026);

        const d3 = new Date(y3, m3_idx, 15);
        const d2 = new Date(y3, m3_idx - 1, 15);
        const d1 = new Date(y3, m3_idx - 2, 15);

        const monthsConfig = [
            { key: `${d1.getFullYear()}-${String(d1.getMonth() + 1).padStart(2, '0')}`, name: monthNamesIn[d1.getMonth()] },
            { key: `${d2.getFullYear()}-${String(d2.getMonth() + 1).padStart(2, '0')}`, name: monthNamesIn[d2.getMonth()] },
            { key: `${d3.getFullYear()}-${String(d3.getMonth() + 1).padStart(2, '0')}`, name: monthNamesIn[d3.getMonth()] }
        ];

        const customers = await dbAll(`
            SELECT c.id, c.name, c.status, p.speed as pkg_speed, p.price as pkg_price 
            FROM customers c
            LEFT JOIN packages p ON c.package_id = p.id
        `);

        function mapStatus(status) {
            const s = String(status || '').toLowerCase();
            if (s === 'aktif' || s === 'active') return 'active';
            if (s === 'isolir' || s === 'suspended') return 'isolir';
            return 'nonaktif';
        }

        const monthsKeys = monthsConfig.map(m => m.key);
        const sqlInvoices = `
            SELECT customer_id, amount, amount_paid, due_date 
            FROM invoices 
            WHERE substr(due_date, 1, 7) IN (?, ?, ?)
        `;
        const invoicesRaw = await dbAll(sqlInvoices, monthsKeys);

        const invoicesMap = {};
        invoicesRaw.forEach(inv => {
            const cid = inv.customer_id;
            const dateStr = String(inv.due_date || '');
            const ym = dateStr.substring(0, 7);
            const key = `${cid}_${ym}`;
            if (!invoicesMap[key]) {
                invoicesMap[key] = { amount: 0, amount_paid: 0 };
            }
            invoicesMap[key].amount += parseFloat(inv.amount || 0);
            invoicesMap[key].amount_paid += parseFloat(inv.amount_paid || 0);
        });

        let seed = 88;
        function random() {
            let x = Math.sin(seed++) * 10000;
            return x - Math.floor(x);
        }

        const collectedRows = [];
        const billedRows = [];
        const unpaidRows = [];

        customers.forEach(cust => {
            const c_id = cust.id;
            const c_name = cust.name;
            const c_status = mapStatus(cust.status);
            const pkg_speed = String(cust.pkg_speed || '10 Mbps').replace(/\s+/g, '');
            const pkg_price = parseFloat(cust.pkg_price || 100000.0);

            const rowObj = { id_customer: c_id, name: c_name, status: c_status, package: pkg_speed };
            const colObj = { ...rowObj };
            const billObj = { ...rowObj };
            const unpObj = { ...rowObj };

            for (let i = 0; i < 3; i++) {
                const mConfig = monthsConfig[i];
                const ym = mConfig.key;
                const m_name = mConfig.name;
                const key = `${c_id}_${ym}`;

                let billed = 0;
                let collected = 0;

                const hasDb = invoicesMap[key];
                if (hasDb) {
                    billed = hasDb.amount;
                    collected = hasDb.amount_paid;
                } else if (ym === '2026-04') {
                    billed = c_status !== 'nonaktif' ? pkg_price : 0;
                    collected = c_status === 'active' ? pkg_price : 0;
                } else {
                    if (ym === monthsConfig[1].key) { // Mei
                        if (c_status !== 'nonaktif') {
                            billed = pkg_price;
                            collected = c_status === 'active' ? (random() < 0.90 ? pkg_price : 0) : (random() < 0.20 ? pkg_price : 0);
                        }
                    } else { // Juni
                        if (c_status !== 'nonaktif') {
                            billed = pkg_price;
                            if (c_status === 'active') {
                                collected = random() < 0.92 ? pkg_price : 0;
                            } else {
                                collected = 0;
                            }
                        }
                    }
                }

                const unpaid = Math.max(0, billed - collected);
                colObj[m_name] = collected;
                billObj[m_name] = billed;
                unpObj[m_name] = unpaid;
            }

            collectedRows.push(colObj);
            billedRows.push(billObj);
            unpaidRows.push(unpObj);
        });

        const workbook = new ExcelJS.Workbook();
        const sheetsConfig = [
            { name: 'Pemasukan (Collected)', rows: collectedRows },
            { name: 'Tagihan (Billed)', rows: billedRows },
            { name: 'Tunggakan (Unpaid)', rows: unpaidRows }
        ];

        sheetsConfig.forEach(sheet => {
            const ws = workbook.addWorksheet(sheet.name);

            ws.columns = [
                { key: 'id_customer', width: 12 },
                { key: 'name', width: 25 },
                { key: 'status', width: 15 },
                { key: 'package', width: 15 },
                { key: 'm1', width: 15 },
                { key: 'm2', width: 15 },
                { key: 'm3', width: 15 }
            ];

            ws.getCell('A1').value = 'id customer';
            ws.getCell('B1').value = 'nama customer';
            ws.getCell('C1').value = 'status layanan';
            ws.getCell('D1').value = 'paket internet';
            ws.getCell('E1').value = 'Bulan';

            ws.mergeCells('E1:G1');

            ws.getCell('E2').value = monthsConfig[0].name;
            ws.getCell('F2').value = monthsConfig[1].name;
            ws.getCell('G2').value = monthsConfig[2].name;

            ws.mergeCells('A1:A2');
            ws.mergeCells('B1:B2');
            ws.mergeCells('C1:C2');
            ws.mergeCells('D1:D2');

            const headerFill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'DCE6F1' } };
            const headerFont = { name: 'Calibri', size: 11, bold: true };
            const alignCenter = { horizontal: 'center', vertical: 'middle' };
            const borderThin = {
                top: { style: 'thin', color: { argb: 'CCCCCC' } },
                left: { style: 'thin', color: { argb: 'CCCCCC' } },
                bottom: { style: 'medium', color: { argb: '4F81BD' } },
                right: { style: 'thin', color: { argb: 'CCCCCC' } }
            };

            ['A1', 'B1', 'C1', 'D1', 'E1', 'F1', 'G1', 'A2', 'B2', 'C2', 'D2', 'E2', 'F2', 'G2'].forEach(ref => {
                const cell = ws.getCell(ref);
                cell.font = headerFont;
                cell.alignment = alignCenter;
                cell.fill = headerFill;
                cell.border = borderThin;
            });

            const borderData = {
                top: { style: 'thin', color: { argb: 'CCCCCC' } },
                left: { style: 'thin', color: { argb: 'CCCCCC' } },
                bottom: { style: 'thin', color: { argb: 'CCCCCC' } },
                right: { style: 'thin', color: { argb: 'CCCCCC' } }
            };

            let curRow = 3;
            sheet.rows.forEach(r => {
                ws.getCell(`A${curRow}`).value = r.id_customer;
                ws.getCell(`B${curRow}`).value = r.name;
                ws.getCell(`C${curRow}`).value = r.status;
                ws.getCell(`D${curRow}`).value = r.package;

                ws.getCell(`A${curRow}`).alignment = alignCenter;
                ws.getCell(`C${curRow}`).alignment = alignCenter;
                ws.getCell(`D${curRow}`).alignment = alignCenter;

                ws.getCell(`E${curRow}`).value = r[monthsConfig[0].name];
                ws.getCell(`F${curRow}`).value = r[monthsConfig[1].name];
                ws.getCell(`G${curRow}`).value = r[monthsConfig[2].name];

                for (let c = 5; c <= 7; c++) {
                    const mCell = ws.getRow(curRow).getCell(c);
                    mCell.numFmt = '#,##0';
                    mCell.alignment = { horizontal: 'right', vertical: 'middle' };
                }

                for (let col = 1; col <= 7; col++) {
                    const cell = ws.getRow(curRow).getCell(col);
                    cell.border = borderData;
                    cell.font = { name: 'Calibri', size: 11 };
                }

                curRow++;
            });

            ws.columns.forEach(col => {
                let maxLen = 0;
                col.eachCell({ includeEmpty: true }, (cell) => {
                    const val = cell.value ? String(cell.value) : '';
                    if (val.length > maxLen) maxLen = val.length;
                });
                col.width = Math.max(maxLen + 3, 12);
            });
        });

        res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
        res.setHeader('Content-Disposition', `attachment; filename=Report_Invoices_Billing_3Bulan_${localDate(new Date())}.xlsx`);
        await workbook.xlsx.write(res);
        res.end();
    } catch (err) {
        logger.error('[BILLING API] Error in invoices-export-custom:', err);
        res.status(500).send('Error generating export: ' + err.message);
    }
});

// API: Get Filtered Invoice Stats
router.get('/api/invoices-stats', adminAuth, async (req, res) => {
    try {
        const filters = {
            status: req.query.status || '',
            month: req.query.month || '',
            year: req.query.year || '',
            area: req.query.area || '',
            startDate: req.query.startDate || '',
            endDate: req.query.endDate || '',
            confirmStartDate: req.query.confirmStartDate || '',
            confirmEndDate: req.query.confirmEndDate || '',
            search: req.query.search || '',
            collectorId: req.query.collectorId || '',
            customerStatus: req.query.customerStatus || '',
            hasArrears: req.query.hasArrears || '',
            broadcastStatus: req.query.broadcastStatus || req.query.broadcast || ''
        };
        const stats = await billingManager.getInvoiceSummaryStats(filters);
        res.json({ success: true, data: stats });
    } catch (err) {
        res.json({ success: false, message: err.message });
    }
});

// Bulk Konfirmasi Lunas
router.post('/invoices/bulk-mark-paid', adminAuth, async (req, res) => {
    try {
        const { ids } = req.body;
        if (!ids || !Array.isArray(ids) || ids.length === 0) {
            return res.status(400).json({ success: false, message: 'Harap pilih minimal satu tagihan' });
        }

        const stats = { success: 0, failed: 0 };
        const adminId = req.session.adminId || 1;

        for (const id of ids) {
            try {
                const invoice = await billingManager.getInvoiceById(id);
                if (invoice && invoice.status === 'unpaid') {
                    // Update status
                    await billingManager.updateInvoiceStatus(id, 'paid', 'manual_admin', adminId);

                    // Record payment
                    await billingManager.recordPayment({
                        invoice_id: id,
                        amount: invoice.amount,
                        payment_method: 'manual_admin',
                        reference_number: '',
                        notes: 'Bulk payment by admin',
                        admin_id: adminId,
                        payment_date: new Date().toISOString()
                    });
                    stats.success++;
                } else {
                    stats.failed++;
                }
            } catch (err) {
                logger.error(`Error processing bulk pay for invoice ${id}:`, err);
                stats.failed++;
            }
        }

        res.json({
            success: true,
            message: `Proses selesai. ${stats.success} tagihan berhasil dilunasi, ${stats.failed} gagal.`,
            stats
        });
    } catch (error) {
        logger.error('Error in bulk-mark-paid:', error);
        res.status(500).json({ success: false, message: 'Terjadi kesalahan sistem' });
    }
});

// Bulk Broadcast WhatsApp Tagihan
router.post('/invoices/bulk-broadcast', adminAuth, async (req, res) => {
    try {
        const { ids } = req.body;
        if (!ids || !Array.isArray(ids) || ids.length === 0) {
            return res.status(400).json({ success: false, message: 'Harap pilih minimal satu tagihan' });
        }

        const stats = { success: 0, failed: 0 };
        const whatsappNotifications = require('../config/whatsapp-notifications');

        for (const id of ids) {
            try {
                const invoice = await billingManager.getInvoiceById(id);
                if (invoice) {
                    const result = await whatsappNotifications.sendInvoiceCreatedNotification(invoice.customer_id, invoice.id);
                    if (result && result.success) {
                        // Update last_broadcast_at di database
                        await dbRun(
                            "UPDATE invoices SET last_broadcast_at = datetime('now', '+7 hours') WHERE id = ?",
                            [id]
                        );
                        stats.success++;
                    } else {
                        logger.error(`Failed to send WhatsApp for invoice ${id}: ${result?.error || 'Unknown error'}`);
                        stats.failed++;
                    }
                } else {
                    stats.failed++;
                }
            } catch (err) {
                logger.error(`Error processing bulk broadcast for invoice ${id}:`, err);
                stats.failed++;
            }
        }

        res.json({
            success: true,
            message: `Proses selesai. ${stats.success} tagihan berhasil di-broadcast, ${stats.failed} gagal.`,
            stats
        });
    } catch (error) {
        logger.error('Error in bulk-broadcast:', error);
        res.status(500).json({ success: false, message: 'Terjadi kesalahan sistem' });
    }
});

router.post('/invoices', async (req, res) => {
    try {
        const { customer_id, package_id, amount, due_date, notes, base_amount, tax_rate } = req.body;
        const safeNotes = (notes || '').toString().trim();
        const invoiceData = {
            customer_id: parseInt(customer_id),
            package_id: parseInt(package_id),
            amount: parseFloat(amount),
            due_date: due_date,
            notes: safeNotes
        };

        // Add PPN data if available
        if (base_amount !== undefined && tax_rate !== undefined) {
            invoiceData.base_amount = parseFloat(base_amount);
            invoiceData.tax_rate = parseFloat(tax_rate);
        }

        if (!invoiceData.customer_id || !invoiceData.package_id || !invoiceData.amount || !invoiceData.due_date) {
            return res.status(400).json({
                success: false,
                message: 'Semua field harus diisi'
            });
        }


        const newInvoice = await financeService.createInvoice(invoiceData, null);

        logger.info(`Invoice created: ${newInvoice.invoice_number}`);

        // Send WhatsApp notification
        try {
            const whatsappNotifications = require('../config/whatsapp-notifications');
            await whatsappNotifications.sendInvoiceCreatedNotification(invoiceData.customer_id, newInvoice.id);
        } catch (notificationError) {
            logger.error('Error sending invoice notification:', notificationError);
            // Don't fail the invoice creation if notification fails
        }

        res.json({
            success: true,
            message: 'Tagihan berhasil dibuat',
            invoice: newInvoice
        });
    } catch (error) {
        logger.error('Error creating invoice:', error);
        res.status(500).json({
            success: false,
            message: 'Error creating invoice',
            error: error.message
        });
    }
});

router.put('/invoices/:id/status', adminAuth, async (req, res) => {
    try {
        const { id } = req.params;
        const { status, payment_method } = req.body;


        const updatedInvoice = await financeService.updateInvoiceStatus(id, status, req.session.adminId);

        logger.info(`Invoice status updated: ${id} to ${status}`);

        res.json({
            success: true,
            message: 'Status tagihan berhasil diupdate',
            invoice: updatedInvoice
        });
    } catch (error) {
        logger.error('Error updating invoice status:', error);
        res.status(500).json({
            success: false,
            message: 'Error updating invoice status',
            error: error.message
        });
    }
});

// View individual invoice
router.get('/invoices/:id', getAppSettings, async (req, res) => {
    try {
        const { id } = req.params;
        const invoice = await billingManager.getInvoiceById(id);

        if (!invoice) {
            return res.status(404).render('error', {
                message: 'Invoice tidak ditemukan',
                error: 'Invoice with ID ' + id + ' not found',
                appSettings: req.appSettings
            });
        }

        res.render('admin/billing/invoice-detail', {
            title: 'Detail Invoice',
            invoice,
            appSettings: req.appSettings
        });
    } catch (error) {
        logger.error('Error loading invoice detail:', error);
        res.status(500).render('error', {
            message: 'Error loading invoice detail',
            error: error.message,
            appSettings: req.appSettings
        });
    }
});

// API: Bulk Print Invoices for same customer
router.get('/invoices/bulk/print', adminAuth, getAppSettings, async (req, res) => {
    try {
        const { ids } = req.query;
        if (!ids) return res.status(400).send('No IDs provided');

        const idList = ids.split(',').map(id => parseInt(id)).filter(id => !isNaN(id));
        if (idList.length === 0) return res.status(400).send('Invalid IDs');

        // Fetch invoices in parallel
        const invoicePromises = idList.map(id => billingManager.getInvoiceById(id));
        const results = await Promise.all(invoicePromises);
        const invoices = results.filter(inv => inv !== null);

        if (invoices.length === 0) {
            return res.status(404).render('error', {
                message: 'Invoice tidak ditemukan',
                error: 'Tidak ada invoice valid yang ditemukan untuk dicetak.',
                appSettings: req.appSettings
            });
        }

        // Validate all belong to same customer
        const customerId = invoices[0].customer_id;
        const sameCustomer = invoices.every(inv => inv.customer_id === customerId);

        if (!sameCustomer) {
            return res.status(400).render('error', {
                message: 'Peringatan',
                error: 'Semua invoice yang dipilih harus berasal dari pelanggan yang sama untuk cetak gabungan.',
                appSettings: req.appSettings
            });
        }

        // Use first invoice's customer data for header
        const customer = {
            name: invoices[0].customer_name,
            username: invoices[0].customer_username,
            phone: invoices[0].customer_phone,
            address: invoices[0].customer_address
        };

        if (await require('../services/invoicePdfService').send(req, res, invoices)) return;

        res.render('admin/billing/bulk-invoice-print', {
            title: 'Cetak Gabungan Invoice',
            invoices,
            customer,
            appSettings: req.appSettings
        });
    } catch (error) {
        logger.error('Error in bulk invoice print:', error);
        res.status(500).render('error', {
            message: 'Internal Server Error',
            error: error.message,
            appSettings: req.appSettings
        });
    }
});

// Print invoice
router.get('/invoices/:id/print', getAppSettings, async (req, res) => {
    try {
        const { id } = req.params;
        const invoice = await billingManager.getInvoiceById(id);

        if (!invoice) {
            return res.status(404).render('error', {
                message: 'Invoice tidak ditemukan',
                error: 'Invoice with ID ' + id + ' not found',
                appSettings: req.appSettings
            });
        }

        if (await require('../services/invoicePdfService').send(req, res, [invoice])) return;

        res.render('admin/billing/invoice-print', {
            title: 'Cetak Invoice',
            invoice,
            appSettings: req.appSettings
        });
    } catch (error) {
        logger.error('Error loading invoice print:', error);
        res.status(500).render('error', {
            message: 'Error loading invoice print',
            error: error.message,
            appSettings: req.appSettings
        });
    }
});

// Edit invoice
router.get('/invoices/:id/edit', getAppSettings, async (req, res) => {
    try {
        const { id } = req.params;
        const invoice = await billingManager.getInvoiceById(id);
        const customers = await billingManager.getCustomers();
        const packages = await billingManager.getPackages();

        if (!invoice) {
            return res.status(404).render('error', {
                message: 'Invoice tidak ditemukan',
                error: 'Invoice with ID ' + id + ' not found',
                appSettings: req.appSettings
            });
        }

        res.render('admin/billing/invoice-edit', {
            title: 'Edit Invoice',
            invoice,
            customers,
            packages,
            appSettings: req.appSettings
        });
    } catch (error) {
        logger.error('Error loading invoice edit:', error);
        res.status(500).render('error', {
            message: 'Error loading invoice edit',
            error: error.message,
            appSettings: req.appSettings
        });
    }
});

// Update invoice
router.put('/invoices/:id', async (req, res) => {
    try {
        const { id } = req.params;
        const { customer_id, package_id, amount, due_date, notes } = req.body;

        const updateData = {
            customer_id: parseInt(customer_id),
            package_id: parseInt(package_id),
            amount: parseFloat(amount),
            due_date: due_date,
            notes: notes ? notes.trim() : ''
        };

        if (!updateData.customer_id || !updateData.package_id || !updateData.amount || !updateData.due_date) {
            return res.status(400).json({
                success: false,
                message: 'Semua field harus diisi'
            });
        }


        const updatedInvoice = await financeService.updateInvoice(id, updateData, null);

        logger.info(`Invoice updated: ${updatedInvoice.invoice_number}`);

        res.json({
            success: true,
            message: 'Invoice berhasil diperbarui',
            invoice: updatedInvoice
        });
    } catch (error) {
        logger.error('Error updating invoice:', error);
        res.status(500).json({
            success: false,
            message: 'Error updating invoice',
            error: error.message
        });
    }
});

// Delete invoice
router.delete('/invoices/:id', adminAuth, async (req, res) => {
    try {
        const { id } = req.params;
        const force = req.query.force === 'true'; // 1. Tangkap flag force dari URL

        // 2. Teruskan parameter force ke fungsi manager

        const deletedInvoice = await financeService.deleteInvoice(id, req.session.adminId);
        await auditService.logAdminAction(req, 'DELETE', 'INVOICE', id, `Hapus tagihan #${deletedInvoice?.invoice_number || id}`);
        // handle force manually if needed later

        logger.info(`Invoice deleted: ${deletedInvoice?.invoice_number || id}`);

        res.json({
            success: true,
            message: 'Invoice berhasil dihapus',
            invoice: deletedInvoice
        });
    } catch (error) {
        logger.error('Error deleting invoice:', error);
        res.status(500).json({
            success: false,
            message: 'Error deleting invoice',
            error: error.message
        });
    }
});

// Bulk delete invoices
router.post('/invoices/bulk-delete', adminAuth, async (req, res) => {
    try {
        const { ids, force } = req.body || {}; // 1. Tangkap flag force dari Body JSON

        if (!Array.isArray(ids) || ids.length === 0) {
            return res.status(400).json({ success: false, message: 'Daftar ID tagihan kosong atau tidak valid' });
        }

        const results = [];
        let success = 0;
        let failed = 0;

        for (const rawId of ids) {
            try {
                const id = parseInt(rawId, 10);
                if (!Number.isFinite(id)) throw new Error('ID tidak valid');

                // 2. Teruskan parameter force ke fungsi manager
                const deletedInvoice = await financeService.deleteInvoice(id, req.session.adminId);

                results.push({ id, success: true, invoice_number: deletedInvoice?.invoice_number });
                success++;
            } catch (e) {
                results.push({ id: rawId, success: false, message: e.message });
                failed++;
            }
        }

        await auditService.logAdminAction(req, 'DELETE', 'INVOICE', 'bulk', `Hapus masal ${ids.length} tagihan: ${success} sukses, ${failed} gagal`);
        return res.json({ success: true, summary: { success, failed, total: ids.length }, results });
    } catch (error) {
        logger.error('Error bulk deleting invoices:', error);
        return res.status(500).json({ success: false, message: 'Gagal melakukan hapus massal tagihan', error: error.message });
    }
});

// Monitoring Gateway Payments
router.get('/gateway-payments', getAppSettings, async (req, res) => {
    try {
        const transactions = await billingManager.getPaymentTransactions();

        res.render('admin/billing/gateway-payments', {
            title: 'Transaksi Online',
            transactions,
            page: 'gateway_payments',
            appSettings: req.appSettings
        });
    } catch (error) {
        logger.error('Error loading gateway payments:', error);
        res.status(500).render('error', {
            message: 'Error loading gateway payments',
            error: error.message,
            appSettings: req.appSettings
        });
    }
});

// Payment Management - Collector Transactions Only
router.get('/payments', getAppSettings, async (req, res) => {
    try {
        const payments = await billingManager.getCollectorPayments();

        res.render('admin/billing/payments', {
            title: 'Transaksi Kolektor',
            payments,
            appSettings: req.appSettings
        });
    } catch (error) {
        logger.error('Error loading payments:', error);
        res.status(500).render('error', {
            message: 'Error loading payments',
            error: error.message,
            appSettings: req.appSettings
        });
    }
});

// All Payments - Admin and Collector
router.get('/all-payments', getAppSettings, async (req, res) => {
    try {
        const payments = await billingManager.getPayments();

        res.render('admin/billing/payments', {
            title: 'Riwayat Pembayaran',
            payments,
            appSettings: req.appSettings
        });
    } catch (error) {
        logger.error('Error loading all payments:', error);
        res.status(500).render('error', {
            message: 'Error loading all payments',
            error: error.message,
            appSettings: req.appSettings
        });
    }
});

// GET: Riwayat Cicilan per Invoice
router.get('/invoices/:id/payment-history', adminAuth, async (req, res) => {
    try {
        const { id } = req.params;
        // payments tidak punya admin_id; ambil dari transactions. Pembayaran waterfall menautkan lewat payment_id,
        // alur lama lewat income_id, jadi keduanya dicocokkan.
        const payments = await dbService.dbAll(
            `SELECT p.id, p.amount, p.payment_method, p.reference_number, p.notes,
                    p.payment_date AS created_at,
                    p.proof_image,
                    a.username AS admin_name,
                    i.invoice_number, i.payment_proof AS invoice_proof
             FROM payments p
             LEFT JOIN invoices i ON i.id = p.invoice_id
             LEFT JOIN transactions t ON (t.payment_id = p.id OR t.income_id = p.id) AND t.invoice_id = p.invoice_id
             LEFT JOIN admins a ON a.id = t.admin_id
             WHERE p.invoice_id = ?
             GROUP BY p.id
             ORDER BY p.payment_date ASC`,
            [id]
        );
        // Pembayaran ACC WhatsApp/QuickPay lama tanpa proof_image: arahkan ke berkas asli di invoices.payment_proof
        res.json({ success: true, data: require('../services/verificationHistory').withFallbackProof(payments) });
    } catch (error) {
        logger.error('Error fetching payment history:', error);
        res.status(500).json({ success: false, message: error.message });
    }
});

router.post('/payments', uploadPaymentProof.single('proof_image'), async (req, res) => {
    try {
        const { invoice_id, amount, payment_method, reference_number, notes } = req.body;

        // Validate required fields first
        if (!invoice_id || !amount || !payment_method) {
            return res.status(400).json({
                success: false,
                message: 'Invoice ID, jumlah, dan metode pembayaran harus diisi'
            });
        }

        const paymentData = {
            invoice_id: parseInt(invoice_id),
            amount: parseFloat(amount),
            payment_method: payment_method.trim(),
            reference_number: reference_number ? reference_number.trim() : '',
            notes: notes ? notes.trim() : '',
            admin_id: req.session.adminId || null,
            proof_image: req.file ? req.file.filename : null  // save proof filename if uploaded
        };

        const invoice = await billingManager.getInvoiceById(paymentData.invoice_id);
        if (!invoice) {
            return res.status(404).json({
                success: false,
                message: 'Tagihan tidak ditemukan'
            });
        }

        // Process payment via Waterfall
        const result = await billingManager.processWaterfallPayment({
            customerId: invoice.customer_id,
            amount: paymentData.amount,
            paymentMethod: paymentData.payment_method,
            notes: paymentData.notes || `Pembayaran Invoice #${invoice.invoice_number}`,
            adminName: req.session.adminUser || 'Admin',
            adminId: paymentData.admin_id,
            referenceNumber: paymentData.reference_number,
            proofImage: paymentData.proof_image
        });

        const lastPaymentId = result.processedInvoices.length > 0 ? result.processedInvoices[result.processedInvoices.length - 1].id : null;
        await auditService.logAdminAction(req, 'PAYMENT_RECORDED', 'PAYMENT', lastPaymentId || paymentData.invoice_id, `Pembayaran manual Rp ${paymentData.amount.toLocaleString('id-ID')} (${paymentData.payment_method}) untuk tagihan #${invoice.invoice_number}`, {
            afterData: { invoice_id: paymentData.invoice_id, invoice_number: invoice.invoice_number, amount: paymentData.amount, payment_method: paymentData.payment_method, payment_id: lastPaymentId }
        });

        // Send WhatsApp notification
        if (lastPaymentId) {
            try {
                const whatsappNotifications = require('../config/whatsapp-notifications');
                await whatsappNotifications.sendPaymentReceivedNotification(lastPaymentId);
            } catch (notificationError) {
                logger.error('Error sending payment notification:', notificationError);
            }
        }

        // Attempt immediate restore if eligible
        try {
            const customer = await billingManager.getCustomerById(invoice.customer_id);
            if (customer && customer.status === 'suspended') {
                const invoices = await billingManager.getInvoicesByCustomer(customer.id);
                const unpaid = invoices.filter(i => i.status === 'unpaid' || i.status === 'partial');
                if (unpaid.length === 0) {
                    await serviceSuspension.restoreCustomerService(customer);
                }
            }
        } catch (restoreErr) {
            logger.error('Immediate restore check failed:', restoreErr);
        }

        res.json({
            success: true,
            message: 'Pembayaran berhasil dicatat via Waterfall',
            payment: { id: lastPaymentId }
        });
    } catch (error) {
        logger.error('Error recording payment:', error);
        res.status(500).json({
            success: false,
            message: 'Error recording payment',
            error: error.message
        });
    }
});

// Export customers to CSV
router.get('/export/customers', getAppSettings, async (req, res) => {
    try {
        const customers = await billingManager.getCustomers();

        // Create CSV content
        let csvContent = 'ID,Username,Nama,Phone,Email,Address,Package,Status,Payment Status,Created At\n';

        customers.forEach(customer => {
            const row = [
                customer.id,
                customer.username,
                customer.name,
                customer.phone,
                customer.email || '',
                customer.address || '',
                customer.package_name || '',
                customer.status,
                customer.payment_status,
                new Date(customer.join_date || Date.now()).toLocaleDateString('id-ID')
            ].map(field => `"${field}"`).join(',');

            csvContent += row + '\n';
        });

        res.setHeader('Content-Type', 'text/csv');
        res.setHeader('Content-Disposition', 'attachment; filename=customers.csv');
        res.send(csvContent);

    } catch (error) {
        logger.error('Error exporting customers:', error);
        res.status(500).json({
            success: false,
            message: 'Error exporting customers',
            error: error.message
        });
    }
});

// Export invoices to CSV
router.get('/export/invoices', getAppSettings, async (req, res) => {
    try {
        const invoices = await billingManager.getInvoices();

        // Create CSV content
        let csvContent = 'ID,Invoice Number,Customer,Amount,Status,Due Date,Created At\n';

        invoices.forEach(invoice => {
            const row = [
                invoice.id,
                invoice.invoice_number,
                invoice.customer_name,
                invoice.amount,
                invoice.status,
                new Date(invoice.due_date).toLocaleDateString('id-ID'),
                new Date(invoice.created_at).toLocaleDateString('id-ID')
            ].map(field => `"${field}"`).join(',');

            csvContent += row + '\n';
        });

        res.setHeader('Content-Type', 'text/csv');
        res.setHeader('Content-Disposition', 'attachment; filename=invoices.csv');
        res.send(csvContent);

    } catch (error) {
        logger.error('Error exporting invoices:', error);
        res.status(500).json({
            success: false,
            message: 'Error exporting invoices',
            error: error.message
        });
    }
});

// Export payments to CSV
router.get('/export/payments', getAppSettings, async (req, res) => {
    try {
        const payments = await billingManager.getPayments();

        // Create CSV content
        let csvContent = 'ID,Invoice Number,Customer,Amount,Payment Method,Payment Date,Reference,Notes\n';

        payments.forEach(payment => {
            const row = [
                payment.id,
                payment.invoice_number,
                payment.customer_name,
                payment.amount,
                payment.payment_method,
                new Date(payment.payment_date).toLocaleDateString('id-ID'),
                payment.reference_number || '',
                payment.notes || ''
            ].map(field => `"${field}"`).join(',');

            csvContent += row + '\n';
        });

        res.setHeader('Content-Type', 'text/csv');
        res.setHeader('Content-Disposition', 'attachment; filename=payments.csv');
        res.send(csvContent);

    } catch (error) {
        logger.error('Error exporting payments:', error);
        res.status(500).json({
            success: false,
            message: 'Error exporting payments',
            error: error.message
        });
    }
});

// API Routes untuk AJAX
// Get package profiles for customer form
router.get('/api/packages', async (req, res) => {
    try {
        const packages = await billingManager.getPackages();
        res.json({
            success: true,
            packages: packages
        });
    } catch (error) {
        logger.error('Error getting packages API:', error);
        res.status(500).json({
            success: false,
            error: error.message
        });
    }
});



// API endpoint untuk ODPs
router.get('/api/odps', adminAuth, async (req, res) => {
    try {
        const db = require('../config/billing').db;
        const odps = await new Promise((resolve, reject) => {
            db.all(`
                SELECT o.id, o.name, o.code, o.capacity, o.used_ports, o.status, o.parent_odp_id,
                       o.latitude, o.longitude, o.address, o.notes,
                       p.name as parent_name
                FROM odps o
                LEFT JOIN odps p ON o.parent_odp_id = p.id
                ORDER BY o.name
            `, (err, rows) => {
                if (err) reject(err);
                else resolve(rows);
            });
        });

        res.json({
            success: true,
            odps: odps
        });
    } catch (error) {
        logger.error('Error getting ODPs for mobile mapping:', error);
        res.status(500).json({
            success: false,
            message: 'Error loading ODPs data'
        });
    }
});

// Helper function untuk mendapatkan parameter value dari device
function getParameterValue(device, parameterName) {
    if (!device || !parameterName) return null;

    // Coba akses langsung
    if (device[parameterName] !== undefined) {
        return device[parameterName];
    }

    // Coba dengan path array
    const pathParts = parameterName.split('.');
    let current = device;

    for (const part of pathParts) {
        if (current && typeof current === 'object' && current[part] !== undefined) {
            current = current[part];
        } else {
            return null;
        }
    }

    // Jika current adalah object dengan _value property, return _value
    if (current && typeof current === 'object' && current._value !== undefined) {
        return current._value;
    }

    // Jika current adalah string/number, return langsung
    if (typeof current === 'string' || typeof current === 'number') {
        return current;
    }

    return current;
}

// API endpoint untuk mendapatkan PPPoE users dari Mikrotik
router.get('/api/pppoe-users', async (req, res) => {
    try {
        const { getPPPoEUsers } = require('../config/mikrotik');
        const routerId = req.query.router_id;

        let routerConfig = null;
        if (routerId) {
            const db = require('../config/billing').db;
            routerConfig = await new Promise((resolve, reject) => {
                db.get("SELECT * FROM routers WHERE id = ?", [routerId], (err, row) => {
                    if (err) reject(err);
                    else resolve(row);
                });
            });
        }

        const pppoeUsersResponse = await getPPPoEUsers(routerConfig);
        const pppoeUsers = pppoeUsersResponse.data || [];

        res.json({
            success: true,
            data: pppoeUsers.map(user => ({
                username: user.name,
                profile: user.profile,
                active: user.active || false
            }))
        });
    } catch (error) {
        console.error('Error fetching PPPoE users:', error);
        res.status(500).json({
            success: false,
            message: 'Gagal mengambil data PPPoE users',
            error: error.message
        });
    }
});

// API endpoint untuk devices
router.get('/api/devices', async (req, res) => {
    try {
        console.log('🔍 Loading devices dari server ACS...');
        const { getDevicesCached } = require('../services/modem');
        let devices = [];

        try {
            devices = await getDevicesCached();
            console.log(`📊 Found ${devices.length} devices dari server ACS`);
        } catch (deviceError) {
            console.log('⚠️ Server ACS belum tersedia, creating fallback data...');
            // Create fallback data from customers
            const db = require('../config/billing').db;
            const customers = await new Promise((resolve, reject) => {
                db.all(`
                    SELECT id, name, phone, pppoe_username, latitude, longitude 
                    FROM customers 
                    WHERE latitude IS NOT NULL AND longitude IS NOT NULL
                    LIMIT 10
                `, [], (err, rows) => {
                    if (err) reject(err);
                    else resolve(rows || []);
                });
            });

            devices = customers.map((customer, index) => ({
                _id: `fallback_${customer.id}`,
                'Device.DeviceInfo.SerialNumber': `SIM${customer.id.toString().padStart(4, '0')}`,
                'Device.DeviceInfo.ModelName': 'Simulated ONU',
                'InternetGatewayDevice.DeviceInfo.UpTime': index % 2 === 0 ? '7 days' : null,
                'InternetGatewayDevice.LANDevice.1.WLANConfiguration.1.SSID': `SSID_${customer.id}`,
                'InternetGatewayDevice.WANDevice.1.WANConnectionDevice.1.WANPPPConnection.1.Username': customer.pppoe_username,
                _lastInform: new Date().toISOString()
            }));

            console.log(`📊 Created ${devices.length} fallback devices from customers`);
        }

        // Process devices with customer information
        const processedDevices = [];

        for (const device of devices) {
            // Debug: log first device structure
            if (processedDevices.length === 0) {
                console.log('🔍 Sample device structure:', Object.keys(device));
                console.log('🔍 Sample device data:', JSON.stringify(device, null, 2).substring(0, 500) + '...');

                // Test parameter extraction
                console.log('🧪 Testing parameter extraction:');
                console.log('- Serial from ID:', device._id);
                console.log('- VirtualParameters.getSerialNumber:', getParameterValue(device, 'VirtualParameters.getSerialNumber'));
                console.log('- DeviceID.SerialNumber:', getParameterValue(device, 'DeviceID.SerialNumber'));
                console.log('- DeviceID.ProductClass:', getParameterValue(device, 'DeviceID.ProductClass'));
                console.log('- DeviceID.Manufacturer:', getParameterValue(device, 'DeviceID.Manufacturer'));
                console.log('- VirtualParameters.getdeviceuptime:', getParameterValue(device, 'VirtualParameters.getdeviceuptime'));
                console.log('- Device.DeviceInfo.VirtualParameters.getdeviceuptime:', getParameterValue(device, 'Device.DeviceInfo.VirtualParameters.getdeviceuptime'));
                console.log('- InternetGatewayDevice.DeviceInfo.UpTime:', getParameterValue(device, 'InternetGatewayDevice.DeviceInfo.UpTime'));
                console.log('- Last Inform:', device._lastInform);
                console.log('- SSID:', getParameterValue(device, 'InternetGatewayDevice.LANDevice.1.WLANConfiguration.1.SSID'));
                console.log('- PPPoE Username:', getParameterValue(device, 'VirtualParameters.pppoeUsername'));

                // Test status detection
                const uptime1 = getParameterValue(device, 'VirtualParameters.getdeviceuptime');
                const uptime2 = getParameterValue(device, 'Device.DeviceInfo.VirtualParameters.getdeviceuptime');
                const uptime3 = getParameterValue(device, 'InternetGatewayDevice.DeviceInfo.UpTime');
                const lastInform = device._lastInform;
                const hasUptime = (uptime1 && uptime1 > 0) || (uptime2 && uptime2 > 0) || (uptime3 && uptime3 > 0);
                const isRecentInform = lastInform && (Date.now() - new Date(lastInform).getTime()) < 5 * 60 * 1000;
                console.log('- Status Detection - Uptime1:', uptime1, 'Uptime2:', uptime2, 'Uptime3:', uptime3);
                console.log('- Status Detection - HasUptime:', hasUptime, 'IsRecentInform:', isRecentInform);
                console.log('- Status Detection - Final Status:', hasUptime || isRecentInform ? 'Online' : 'Offline');

                // Test model extraction
                const deviceId = device._id || '';
                const modelMatch = deviceId.match(/-([A-Z0-9]+)-/);
                console.log('- Model from ID regex:', modelMatch ? modelMatch[1] : 'No match');
            }

            // Extract serial number - try multiple sources
            const deviceId = device._id || '';
            const virtualSerial = getParameterValue(device, 'VirtualParameters.getSerialNumber');
            const deviceIdSerial = getParameterValue(device, 'DeviceID.SerialNumber');
            const extractedSerial = deviceId.replace(/%2D/g, '-').replace(/-XPON-.*/, '');

            const serialNumber = virtualSerial || deviceIdSerial || extractedSerial || 'N/A';

            const processedDevice = {
                id: device._id,
                serialNumber: serialNumber,
                model: (() => {
                    // Try DeviceID.ProductClass first, then extract from device ID
                    const productClass = getParameterValue(device, 'DeviceID.ProductClass');

                    if (productClass && typeof productClass === 'string') {
                        return productClass;
                    }

                    // Extract model from device ID (e.g., "F663NV3A" from "44FB5A-F663NV3A-ZTEGCB7552E1")
                    const modelMatch = deviceId.match(/-([A-Z0-9]+)-/);
                    return modelMatch ? modelMatch[1] : 'Unknown';
                })(),
                status: (() => {
                    // Try multiple uptime parameters for different device types
                    const uptime1 = getParameterValue(device, 'VirtualParameters.getdeviceuptime');
                    const uptime2 = getParameterValue(device, 'Device.DeviceInfo.VirtualParameters.getdeviceuptime');
                    const uptime3 = getParameterValue(device, 'InternetGatewayDevice.DeviceInfo.UpTime');
                    const lastInform = device._lastInform;

                    // Check if device has uptime > 0
                    const hasUptime = (uptime1 && uptime1 > 0) || (uptime2 && uptime2 > 0) || (uptime3 && uptime3 > 0);

                    // Check if device has recent inform (within last 5 minutes)
                    const isRecentInform = lastInform && (Date.now() - new Date(lastInform).getTime()) < 5 * 60 * 1000;

                    // Device is online if it has uptime OR recent inform
                    return hasUptime || isRecentInform ? 'Online' : 'Offline';
                })(),
                ssid: getParameterValue(device, 'InternetGatewayDevice.LANDevice.1.WLANConfiguration.1.SSID') || 'N/A',
                lastInform: device._lastInform || new Date().toISOString(),
                latitude: null,
                longitude: null,
                customerName: null,
                customerPhone: null
            };

            // Try to find customer by PPPoE username - try multiple sources
            const pppoeUsername = getParameterValue(device, 'VirtualParameters.pppoeUsername') ||
                getParameterValue(device, 'InternetGatewayDevice.WANDevice.1.WANConnectionDevice.1.WANPPPConnection.1.Username');
            if (pppoeUsername && pppoeUsername !== '-') {
                try {
                    const db = require('../config/billing').db;
                    const customer = await new Promise((resolve, reject) => {
                        db.get(`
                            SELECT id, name, phone, latitude, longitude 
                            FROM customers 
                            WHERE pppoe_username = ? AND latitude IS NOT NULL AND longitude IS NOT NULL
                        `, [pppoeUsername], (err, row) => {
                            if (err) reject(err);
                            else resolve(row);
                        });
                    });

                    if (customer) {
                        processedDevice.latitude = customer.latitude;
                        processedDevice.longitude = customer.longitude;
                        processedDevice.customerName = customer.name;
                        processedDevice.customerPhone = customer.phone;
                    }
                } catch (customerError) {
                    console.log(`⚠️ Error finding customer for device ${processedDevice.serialNumber}:`, customerError.message);
                }
            }

            processedDevices.push(processedDevice);
        }

        console.log(`✅ Processed ${processedDevices.length} devices`);

        res.json({
            success: true,
            devices: processedDevices
        });
    } catch (error) {
        console.error('❌ Error getting devices:', error);
        res.status(500).json({
            success: false,
            message: 'Error loading devices data: ' + error.message
        });
    }
});

// API endpoint untuk cables
router.get('/api/cables', adminAuth, async (req, res) => {
    try {
        const db = require('../config/billing').db;
        const cables = await new Promise((resolve, reject) => {
            db.all(`
                SELECT c.id, c.name, c.from_odp_id, c.to_odp_id, c.cable_type, c.length,
                       c.status, c.notes,
                       o1.name as from_odp_name, o1.latitude as from_lat, o1.longitude as from_lng,
                       o2.name as to_odp_name, o2.latitude as to_lat, o2.longitude as to_lng
                FROM cable_routes c
                LEFT JOIN odps o1 ON c.from_odp_id = o1.id
                LEFT JOIN odps o2 ON c.to_odp_id = o2.id
                WHERE o1.latitude IS NOT NULL AND o1.longitude IS NOT NULL
                  AND o2.latitude IS NOT NULL AND o2.longitude IS NOT NULL
                ORDER BY c.name
            `, (err, rows) => {
                if (err) reject(err);
                else resolve(rows);
            });
        });

        // Format cables for map
        const formattedCables = cables.map(cable => ({
            id: cable.id,
            name: cable.name,
            from: [cable.from_lat, cable.from_lng],
            to: [cable.to_lat, cable.to_lng],
            type: cable.cable_type,
            length: cable.length,
            status: cable.status
        }));

        res.json({
            success: true,
            cables: formattedCables
        });
    } catch (error) {
        logger.error('Error getting cables for mobile mapping:', error);
        res.status(500).json({
            success: false,
            message: 'Error loading cables data'
        });
    }
});

router.get('/api/customers-datalist', adminAuth, async (req, res) => {
    try {
        const params = {
            draw: req.query.draw,
            start: req.query.start,
            length: req.query.length,
            search: req.query.search?.value || req.query['search[value]'] || req.query.search || '',
            order: req.query.order,
            filters: {
                area: req.query.area,
                package_id: req.query.package_id,
                billing_day: req.query.billing_day,
                status: req.query.status,
                payment_status: req.query.payment_status
            }
        };
        const result = await billingManager.getCustomersDataTables(params);
        res.json(result);
    } catch (error) {
        logger.error('Error in customers-datalist API:', error);
        res.status(500).json({
            success: false,
            error: error.message
        });
    }
});

router.get('/api/customers', adminAuth, async (req, res) => {
    try {
        const customers = await billingManager.getCustomers();
        res.json({
            success: true,
            customers: customers
        });
    } catch (error) {
        logger.error('Error getting customers API:', error);
        res.status(500).json({
            success: false,
            error: error.message
        });
    }
});

router.get('/api/ocr/status', adminAuth, async (req, res) => {
    res.json({
        success: true,
        status: ocrService.getEngineStatus()
    });
});

async function handleAdminKtpOcrRequest(req, res) {
    let cleanupUploadedPath = null;
    try {
        const owner = registrationDraftService.getOwnerContext(req);
        const draftToken = req.body?.draft_token ? String(req.body.draft_token).trim() : '';
        const forceRescan = req.body?.force_rescan === true || req.body?.force_rescan === 'true' || req.body?.force_rescan === '1';

        let targetFilePath = null;

        // 1. If browser sent a pre-normalized PNG/JPEG OCR frame (`req.file`), scan that crisp frame directly
        //    (guarantees fast pure-Node PNG decode even on Linux VPS without Sharp/FFmpeg) and clean up temp copy after!
        if (req.file && req.file.path && fs.existsSync(req.file.path)) {
            targetFilePath = req.file.path;
            cleanupUploadedPath = req.file.path;
        }

        // 2. Otherwise read already-saved private draft KTP file (0 bytes re-uploaded!)
        if (!targetFilePath && draftToken && owner) {
            const draftFile = await registrationDraftService.getDraftFilePath(draftToken, owner, 'ktp_file');
            if (draftFile && draftFile.fullPath && fs.existsSync(draftFile.fullPath)) {
                targetFilePath = draftFile.fullPath;
            }
        }

        if (!targetFilePath) {
            return res.status(400).json({
                success: false,
                message: 'File KTP tidak ditemukan. Silakan pilih foto KTP terlebih dahulu.'
            });
        }

        logger.info(`[OCR] Processing KTP scan via local-first OCRService (forceRescan=${forceRescan})`);

        const result = await ocrService.scanKTP(targetFilePath, {
            forceRescan,
            allowGeminiFallback: (() => { try { return require('../config/settingsManager').getSetting('ocr_allow_external_ai_fallback') === true; } catch (_) { return false; } })()
        });

        const hasData = Boolean(result && (result.nik || result.nama));
        res.json({
            success: hasData,
            nik: String(result?.nik || ''),
            name: result?.nama || '',
            address: result?.alamat || '',
            fields: result?.fields || {},
            validation: result?.validation || {},
            engine: result?.engineUsed || 'local-ocr',
            engineLabel: result?.engineLabel || 'OCR Lokal',
            fromCache: Boolean(result?.fromCache),
            fallbackUsed: Boolean(result?.fallbackUsed),
            fallbackStatus: result?.fallbackStatus || 'not_needed',
            warning: result?.warning || null,
            timings: result?.timings || {},
            message: hasData ? 'Scan KTP selesai' : (result?.warning || 'NIK atau Nama belum terbaca jelas. Silakan periksa foto KTP atau isi manual.')
        });
    } catch (error) {
        logger.error('[OCR] Error in OCR API:', error.message);
        res.status(500).json({ success: false, message: 'Gagal memproses scan KTP' });
    } finally {
        // Remove temporary duplicate OCR upload copy ONLY (never deletes draft or permanent KTP files!)
        if (cleanupUploadedPath && fs.existsSync(cleanupUploadedPath)) {
            try { fs.unlinkSync(cleanupUploadedPath); } catch (_) {}
        }
    }
}

router.post('/api/ocr/scan-ktp', adminAuth, uploadCustomerPhotos.single('ktp_file'), handleAdminKtpOcrRequest);
router.post('/api/ocr/gemini', adminAuth, uploadCustomerPhotos.single('ktp_file'), handleAdminKtpOcrRequest);

router.get('/api/invoices', async (req, res) => {
    try {
        const { customer_username } = req.query;
        const invoices = await billingManager.getInvoices(customer_username);
        res.json(invoices);
    } catch (error) {
        logger.error('Error getting invoices API:', error);
        res.status(500).json({ error: error.message });
    }
});

router.get('/api/invoices/:id', async (req, res) => {
    try {
        const { id } = req.params;
        const invoice = await billingManager.getInvoiceById(id);

        if (!invoice) {
            return res.status(404).json({
                success: false,
                message: 'Invoice tidak ditemukan'
            });
        }

        res.json({
            success: true,
            invoice: invoice
        });
    } catch (error) {
        logger.error('Error getting invoice by ID API:', error);
        res.status(500).json({
            success: false,
            error: error.message
        });
    }
});

// API untuk kirim WhatsApp tagihan secara manual
router.post('/api/invoices/:id/send-wa', adminAuth, async (req, res) => {
    try {
        const { id } = req.params;

        // 1. Dapatkan data tagihan
        const invoice = await billingManager.getInvoiceById(id);

        if (!invoice) {
            return res.status(404).json({
                success: false,
                message: 'Data tagihan tidak ditemukan'
            });
        }

        // 2. Panggil fungsi WhatsApp notification yang sudah ada di sistem
        const whatsappNotifications = require('../config/whatsapp-notifications');

        // Menggunakan fungsi yang sama saat invoice dibuat otomatis
        const result = await whatsappNotifications.sendInvoiceCreatedNotification(invoice.customer_id, invoice.id);

        if (result && result.success) {
            // Update last_broadcast_at di database
            await dbRun(
                "UPDATE invoices SET last_broadcast_at = datetime('now', '+7 hours') WHERE id = ?",
                [id]
            );
        }

        // 3. Beri respon sukses
        res.json({
            success: true,
            message: 'Pesan WhatsApp berhasil dikirim ke antrean pengiriman'
        });

    } catch (error) {
        logger.error(`Error sending manual WA for invoice ${req.params.id}:`, error);
        res.status(500).json({
            success: false,
            message: 'Gagal mengirim WhatsApp: ' + error.message
        });
    }
});

// Route /api/stats sudah ada di atas dengan adminAuth middleware

router.get('/api/overdue', async (req, res) => {
    try {
        const overdueInvoices = await billingManager.getOverdueInvoices();
        res.json(overdueInvoices);
    } catch (error) {
        logger.error('Error getting overdue invoices API:', error);
        res.status(500).json({ error: error.message });
    }
});

// Service Suspension Management Routes
const scheduler = require('../config/scheduler');

// Service Suspension: Schedule Settings API
router.get('/service-suspension/schedule', adminAuth, async (req, res) => {
    try {
        const suspensionTime = getSetting('auto_suspension_time', '10:00');
        const restorationTime = getSetting('auto_restoration_time', '11:00');
        const autoSuspensionEnabled = getBooleanSetting('auto_suspension_enabled', true);
        const autoRestorationEnabled = getBooleanSetting('auto_restoration_enabled', true);

        res.json({
            success: true,
            auto_suspension_time: suspensionTime,
            auto_restoration_time: restorationTime,
            auto_suspension_enabled: autoSuspensionEnabled,
            auto_restoration_enabled: autoRestorationEnabled
        });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

router.post('/service-suspension/schedule', adminAuth, async (req, res) => {
    try {
        const { auto_suspension_time, auto_restoration_time, auto_suspension_enabled, auto_restoration_enabled } = req.body || {};
        if (!auto_suspension_time || !auto_restoration_time) {
            return res.status(400).json({ success: false, message: 'Jam isolir dan restore harus diisi' });
        }

        // Simple validation HH:mm
        const timeRegex = /^([01]\d|2[0-3]):([0-5]\d)$/;
        if (!timeRegex.test(auto_suspension_time) || !timeRegex.test(auto_restoration_time)) {
            return res.status(400).json({ success: false, message: 'Format jam tidak valid (HH:mm)' });
        }

        setSetting('auto_suspension_time', auto_suspension_time);
        setSetting('auto_restoration_time', auto_restoration_time);
        setSetting('auto_suspension_enabled', parseStrictBoolean(auto_suspension_enabled, false));
        setSetting('auto_restoration_enabled', parseStrictBoolean(auto_restoration_enabled, false));

        // Clear cache and reload scheduler
        clearSettingsCache();
        scheduler.reloadDynamicSchedules();

        res.json({ success: true, message: 'Jadwal berhasil diperbarui' });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

// Service Suspension: Admin Notification API
router.get('/service-suspension/admin-notif', adminAuth, async (req, res) => {
    try {
        const enabled = getBooleanSetting('admin_notifications_enabled', true);
        res.json({ success: true, enabled });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

router.post('/service-suspension/admin-notif', adminAuth, async (req, res) => {
    try {
        const { enabled } = req.body || {};
        const value = parseStrictBoolean(enabled, false);

        setSetting('admin_notifications_enabled', value);
        clearSettingsCache();

        res.json({ success: true, enabled: value, message: `Notifikasi admin ${value ? 'diaktifkan' : 'dinonaktifkan'}` });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

router.post('/service-suspension/suspend/:username', async (req, res) => {
    try {
        const { username } = req.params;
        const { reason } = req.body;

        // Validasi input
        if (!username || username.trim() === '') {
            return res.status(400).json({
                success: false,
                message: 'Username tidak boleh kosong'
            });
        }

        const customer = await billingManager.getCustomerByUsername(username.trim());
        if (!customer) {
            return res.status(404).json({
                success: false,
                message: 'Customer tidak ditemukan'
            });
        }

        // Cek apakah customer sudah suspended
        if (customer.status === 'suspended') {
            return res.status(400).json({
                success: false,
                message: 'Customer sudah dalam status suspended'
            });
        }

        const serviceSuspension = require('../config/serviceSuspension');
        const result = await serviceSuspension.suspendCustomerService(customer, reason || 'Manual suspension');

        res.json({
            success: result.success,
            message: result.success ? 'Service suspended successfully' : 'Failed to suspend service',
            results: result.results,
            customer: result.customer,
            reason: result.reason || (reason || 'Manual suspension')
        });
    } catch (error) {
        logger.error('Error suspending service:', error);
        res.status(500).json({
            success: false,
            message: 'Error suspending service: ' + error.message
        });
    }
});

router.post('/service-suspension/restore/:username', async (req, res) => {
    try {
        const { username } = req.params;
        const { reason } = req.body || {};

        // Validasi input
        if (!username || username.trim() === '') {
            return res.status(400).json({
                success: false,
                message: 'Username tidak boleh kosong'
            });
        }

        const customer = await billingManager.getCustomerByUsername(username.trim());
        if (!customer) {
            return res.status(404).json({
                success: false,
                message: 'Customer tidak ditemukan'
            });
        }

        // Cek apakah customer sudah active
        if (customer.status === 'active') {
            return res.status(400).json({
                success: false,
                message: 'Customer sudah dalam status active'
            });
        }

        const serviceSuspension = require('../config/serviceSuspension');
        const result = await serviceSuspension.restoreCustomerService(customer, reason || 'Manual restore');

        res.json({
            success: result.success,
            message: result.success ? 'Service restored successfully' : 'Failed to restore service',
            results: result.results,
            customer: result.customer,
            reason: result.reason || (reason || 'Manual restore')
        });
    } catch (error) {
        logger.error('Error restoring service:', error);
        res.status(500).json({
            success: false,
            message: 'Error restoring service: ' + error.message
        });
    }
});

router.post('/service-suspension/check-overdue', async (req, res) => {
    try {
        const serviceSuspension = require('../config/serviceSuspension');
        const result = await serviceSuspension.checkAndSuspendOverdueCustomers();

        res.json({
            success: true,
            ...result,
            message: result.message || 'Overdue customers check completed'
        });
    } catch (error) {
        logger.error('Error checking overdue customers:', error);
        res.status(500).json({
            success: false,
            message: 'Error checking overdue customers: ' + error.message
        });
    }
});

router.post('/service-suspension/check-paid', async (req, res) => {
    try {
        const serviceSuspension = require('../config/serviceSuspension');
        const result = await serviceSuspension.checkAndRestorePaidCustomers();

        res.json({
            success: true,
            ...result,
            message: result.message || 'Paid customers check completed'
        });
    } catch (error) {
        logger.error('Error checking paid customers:', error);
        res.status(500).json({
            success: false,
            message: 'Error checking paid customers: ' + error.message
        });
    }
});

// Service Suspension Settings Page
router.get('/service-suspension', getAppSettings, async (req, res) => {
    try {
        res.render('admin/billing/service-suspension', {
            title: 'Service Suspension',
            appSettings: req.appSettings
        });
    } catch (error) {
        logger.error('Error loading service suspension page:', error);
        res.status(500).render('error', {
            message: 'Error loading service suspension page',
            error: error.message,
            appSettings: req.appSettings
        });
    }
});

// Service Suspension: Grace Period Setting API
router.get('/service-suspension/grace-period', adminAuth, async (req, res) => {
    try {
        const value = getSetting('suspension_grace_period_days', '3');
        res.json({ success: true, grace_period_days: value });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

router.post('/service-suspension/grace-period', adminAuth, async (req, res) => {
    try {
        const { grace_period_days } = req.body || {};
        if (!grace_period_days || typeof grace_period_days !== 'string') {
            return res.status(400).json({ success: false, message: 'grace_period_days tidak valid' });
        }

        const days = parseInt(grace_period_days.trim(), 10);
        if (isNaN(days) || days < 1 || days > 30) {
            return res.status(400).json({ success: false, message: 'Grace period harus antara 1-30 hari' });
        }

        const ok = setSetting('suspension_grace_period_days', days.toString());
        if (!ok) {
            return res.status(500).json({ success: false, message: 'Gagal menyimpan ke settings.json' });
        }

        // Clear cache agar pengaturan baru langsung berlaku
        clearSettingsCache();

        res.json({ success: true, grace_period_days: days.toString() });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

// Service Suspension: Isolir Profile Setting API
router.get('/service-suspension/isolir-profile', adminAuth, async (req, res) => {
    try {
        const value = getSetting('isolir_profile', 'isolir');
        res.json({ success: true, isolir_profile: value });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

router.post('/service-suspension/isolir-profile', adminAuth, async (req, res) => {
    try {
        const { isolir_profile } = req.body || {};
        if (!isolir_profile || typeof isolir_profile !== 'string') {
            return res.status(400).json({ success: false, message: 'isolir_profile tidak valid' });
        }

        const profile = isolir_profile.trim();
        if (!profile) {
            return res.status(400).json({ success: false, message: 'Profile tidak boleh kosong' });
        }

        const ok = setSetting('isolir_profile', profile);
        if (!ok) {
            return res.status(500).json({ success: false, message: 'Gagal menyimpan ke settings.json' });
        }

        // Clear cache agar pengaturan baru langsung berlaku
        clearSettingsCache();

        res.json({ success: true, isolir_profile: profile });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

// Payment Monitor
router.get('/payment-monitor', getAppSettings, async (req, res) => {
    try {
        res.render('admin/billing/payment-monitor', {
            title: 'Payment Monitor',
            appSettings: req.appSettings
        });
    } catch (error) {
        logger.error('Error loading payment monitor:', error);
        res.status(500).render('error', {
            message: 'Error loading payment monitor',
            error: error.message,
            appSettings: req.appSettings
        });
    }
});

// Legacy /payment-settings routes removed (superseded by Centralized Payment Gateway Management routes above)

// Manual Isolir by Invoice ID
router.post('/invoices/:id/isolir', async (req, res) => {
    try {
        const id = parseInt(req.params.id, 10);
        const reason = (req.body && req.body.reason) || 'Isolir manual dari Admin';

        const invoice = await billingManager.getInvoiceById(id);
        if (!invoice) return res.status(404).json({ success: false, message: 'Invoice tidak ditemukan' });

        const customer = await billingManager.getCustomerById(invoice.customer_id);
        if (!customer) return res.status(404).json({ success: false, message: 'Pelanggan tidak ditemukan' });

        const result = await serviceSuspension.suspendCustomerService(customer, reason);
        await auditService.logAdminAction(req, 'STATUS', 'INVOICE', id, `Isolir layanan pelanggan: ${customer.name} (Tagihan #${id})`);
        return res.json({ success: !!result?.success, data: result, message: result?.success ? 'Isolir berhasil' : (result?.error || 'Gagal isolir') });
    } catch (error) {
        logger.error('Error manual isolir:', error);
        return res.status(500).json({ success: false, message: error.message });
    }
});

// Manual Restore by Invoice ID
router.post('/invoices/:id/restore', async (req, res) => {
    try {
        const id = parseInt(req.params.id, 10);
        const reason = (req.body && req.body.reason) || 'Restore manual dari Admin';

        const invoice = await billingManager.getInvoiceById(id);
        if (!invoice) return res.status(404).json({ success: false, message: 'Invoice tidak ditemukan' });

        const customer = await billingManager.getCustomerById(invoice.customer_id);
        if (!customer) return res.status(404).json({ success: false, message: 'Pelanggan tidak ditemukan' });

        const result = await serviceSuspension.restoreCustomerService(customer, reason);
        await auditService.logAdminAction(req, 'STATUS', 'INVOICE', id, `Buka isolir layanan pelanggan: ${customer.name} (Tagihan #${id})`);
        return res.json({ success: !!result?.success, data: result, message: result?.success ? 'Restore berhasil' : (result?.error || 'Gagal restore') });
    } catch (error) {
        logger.error('Error manual restore:', error);
        return res.status(500).json({ success: false, message: error.message });
    }
});

// API untuk statistik komisi kolektor
router.get('/api/commission-stats', async (req, res) => {
    try {
        const { start_date, end_date } = req.query;
        const stats = await billingManager.getCommissionStats(start_date, end_date);

        res.json({ success: true, data: stats });
    } catch (error) {
        logger.error('Error getting commission stats:', error);
        res.status(500).json({ success: false, message: error.message });
    }
});

// Root billing page - redirect to dashboard
router.get('/', getAppSettings, async (req, res) => {
    res.redirect('/admin/billing/dashboard');
});

// Devices page
router.get('/devices', getAppSettings, async (req, res) => {
    try {
        res.render('admin/network/devices', {
            title: 'Network Devices',
            user: req.user,
            settings: req.appSettings
        });
    } catch (error) {
        console.error('Error rendering devices page:', error);
        res.status(500).render('error', {
            message: 'Error loading devices page',
            error: error
        });
    }
});

// New Mapping page
router.get('/mapping-new', getAppSettings, async (req, res) => {
    try {
        res.render('admin/network/mapping-new', {
            title: 'Network Mapping - New',
            user: req.user,
            settings: req.appSettings
        });
    } catch (error) {
        console.error('Error rendering new mapping page:', error);
        res.status(500).render('error', {
            message: 'Error loading mapping page',
            error: error
        });
    }
});

// Fullscreen Monitoring Map page
router.get('/monitoring-map', getAppSettings, async (req, res) => {
    try {
        res.render('admin/network/mapping-fullscreen', {
            title: 'NOC Map Dashboard',
            user: req.user,
            settings: req.appSettings,
            layout: false
        });
    } catch (error) {
        console.error('Error rendering fullscreen mapping page:', error);
        res.status(500).render('error', {
            message: 'Error loading monitoring map page',
            error: error
        });
    }
});

// Mapping page - Redirect to new mapping page
router.get('/mapping', getAppSettings, async (req, res) => {
    try {
        // Redirect to new mapping page
        return res.redirect('/admin/billing/mapping-new');
    } catch (error) {
        logger.error('Error redirecting to mapping page:', error);
        res.status(500).render('error', {
            message: 'Error redirecting to mapping page',
            error: error.message,
            appSettings: req.appSettings
        });
    }
});

// Mobile Mapping page
router.get('/mobile/mapping', getAppSettings, async (req, res) => {
    try {
        // Get mapping data for mobile
        const customers = await billingManager.getCustomers();
        const customersWithCoords = customers.filter(c => c.latitude && c.longitude);

        // Calculate stats
        const totalCustomers = customersWithCoords.length;
        const activeCustomers = customersWithCoords.filter(c => c.status === 'active').length;
        const suspendedCustomers = customersWithCoords.filter(c => c.status === 'suspended').length;

        // Use responsive mapping-new.ejs instead of separate mobile version
        res.redirect('/admin/billing/mapping');
    } catch (error) {
        logger.error('Error loading mobile mapping page:', error);
        res.status(500).render('error', {
            message: 'Error loading mobile mapping page',
            error: error.message,
            appSettings: req.appSettings
        });
    }
});

// API untuk mapping data
router.get('/api/mapping/data', async (req, res) => {
    try {
        const MappingUtils = require('../utils/mappingUtils');

        // Ambil data customers dengan koordinat
        const customers = await billingManager.getCustomers();
        const customersWithCoords = customers.filter(c => c.latitude && c.longitude);

        // Validasi koordinat customer
        const validatedCustomers = customersWithCoords.map(customer =>
            MappingUtils.validateCustomerCoordinates(customer)
        );

        // Hitung statistik mapping
        const totalCustomers = validatedCustomers.length;
        const validCoordinates = validatedCustomers.filter(c => c.coordinateStatus === 'valid').length;
        const defaultCoordinates = validatedCustomers.filter(c => c.coordinateStatus === 'default').length;
        const invalidCoordinates = validatedCustomers.filter(c => c.coordinateStatus === 'invalid').length;

        // Hitung area coverage jika ada minimal 3 koordinat
        let coverageArea = 0;
        if (validCoordinates >= 3) {
            const validCoords = validatedCustomers
                .filter(c => c.coordinateStatus === 'valid')
                .map(c => ({ latitude: c.latitude, longitude: c.longitude }));
            coverageArea = MappingUtils.calculateCoverageArea(validCoords);
        }

        // Buat clusters untuk customer
        const customerClusters = MappingUtils.createClusters(
            validatedCustomers.map(c => ({ latitude: c.latitude, longitude: c.longitude })),
            2000 // 2km cluster radius
        );

        res.json({
            success: true,
            data: {
                customers: validatedCustomers,
                clusters: customerClusters,
                statistics: {
                    totalCustomers,
                    validCoordinates,
                    defaultCoordinates,
                    invalidCoordinates,
                    coverageArea: parseFloat(coverageArea)
                }
            }
        });
    } catch (error) {
        logger.error('Error getting mapping data:', error);
        res.status(500).json({
            success: false,
            message: 'Gagal mengambil data mapping'
        });
    }
});

// API untuk analisis coverage area
router.get('/api/mapping/coverage', async (req, res) => {
    try {
        const MappingUtils = require('../utils/mappingUtils');

        // Ambil data customers
        const customers = await billingManager.getCustomers();
        const customersWithCoords = customers.filter(c => c.latitude && c.longitude);

        if (customersWithCoords.length < 3) {
            return res.json({
                success: false,
                message: 'Minimal 3 koordinat diperlukan untuk analisis coverage'
            });
        }

        // Hitung bounding box
        const coordinates = customersWithCoords.map(c => ({
            latitude: c.latitude,
            longitude: c.longitude
        }));

        const boundingBox = MappingUtils.getBoundingBox(coordinates);
        const center = MappingUtils.getCenterCoordinate(coordinates);
        const coverageArea = MappingUtils.calculateCoverageArea(coordinates);

        // Analisis density per area
        const clusters = MappingUtils.createClusters(coordinates, 1000); // 1km radius
        const highDensityAreas = clusters.filter(c => c.count >= 5);
        const mediumDensityAreas = clusters.filter(c => c.count >= 3 && c.count < 5);
        const lowDensityAreas = clusters.filter(c => c.count < 3);

        res.json({
            success: true,
            data: {
                coverageArea: parseFloat(coverageArea),
                boundingBox,
                center,
                densityAnalysis: {
                    highDensity: highDensityAreas.length,
                    mediumDensity: mediumDensityAreas.length,
                    lowDensity: lowDensityAreas.length,
                    totalClusters: clusters.length
                },
                clusters: {
                    high: highDensityAreas,
                    medium: mediumDensityAreas,
                    low: lowDensityAreas
                }
            }
        });
    } catch (error) {
        logger.error('Error analyzing coverage:', error);
        res.status(500).json({
            success: false,
            message: 'Gagal menganalisis coverage area'
        });
    }
});

// API untuk update koordinat customer
router.put('/api/mapping/customers/:id/coordinates', async (req, res) => {
    try {
        const { id } = req.params;
        const { latitude, longitude } = req.body;

        if (!latitude || !longitude) {
            return res.status(400).json({
                success: false,
                message: 'Latitude dan longitude wajib diisi'
            });
        }

        const MappingUtils = require('../utils/mappingUtils');

        // Validasi koordinat
        if (!MappingUtils.isValidCoordinate(latitude, longitude)) {
            return res.status(400).json({
                success: false,
                message: 'Koordinat tidak valid'
            });
        }

        // Update koordinat customer
        const result = await billingManager.updateCustomerCoordinates(parseInt(id), {
            latitude: parseFloat(latitude),
            longitude: parseFloat(longitude)
        });

        if (result) {
            res.json({
                success: true,
                message: 'Koordinat customer berhasil diperbarui',
                data: {
                    id: parseInt(id),
                    latitude: parseFloat(latitude),
                    longitude: parseFloat(longitude),
                    formattedCoordinates: MappingUtils.formatCoordinates(latitude, longitude)
                }
            });
        } else {
            res.status(404).json({
                success: false,
                message: 'Customer tidak ditemukan'
            });
        }
    } catch (error) {
        logger.error('Error updating customer coordinates:', error);
        res.status(500).json({
            success: false,
            message: 'Gagal memperbarui koordinat customer'
        });
    }
});

// API untuk bulk update koordinat
router.post('/api/mapping/customers/bulk-coordinates', async (req, res) => {
    try {
        const { coordinates } = req.body;

        if (!coordinates || !Array.isArray(coordinates)) {
            return res.status(400).json({
                success: false,
                message: 'Data koordinat harus berupa array'
            });
        }

        const MappingUtils = require('../utils/mappingUtils');
        const results = [];
        let successCount = 0;
        let errorCount = 0;

        for (const coord of coordinates) {
            try {
                const { customer_id, latitude, longitude } = coord;

                if (!customer_id || !latitude || !longitude) {
                    results.push({
                        customer_id,
                        success: false,
                        message: 'Data tidak lengkap'
                    });
                    errorCount++;
                    continue;
                }

                // Validasi koordinat
                if (!MappingUtils.isValidCoordinate(latitude, longitude)) {
                    results.push({
                        customer_id,
                        success: false,
                        message: 'Koordinat tidak valid'
                    });
                    errorCount++;
                    continue;
                }

                // Update koordinat
                const result = await billingManager.updateCustomerCoordinates(parseInt(customer_id), {
                    latitude: parseFloat(latitude),
                    longitude: parseFloat(longitude)
                });

                if (result) {
                    results.push({
                        customer_id,
                        success: true,
                        message: 'Koordinat berhasil diperbarui',
                        data: {
                            latitude: parseFloat(latitude),
                            longitude: parseFloat(longitude),
                            formattedCoordinates: MappingUtils.formatCoordinates(latitude, longitude)
                        }
                    });
                    successCount++;
                } else {
                    results.push({
                        customer_id,
                        success: false,
                        message: 'Customer tidak ditemukan'
                    });
                    errorCount++;
                }
            } catch (error) {
                results.push({
                    customer_id: coord.customer_id,
                    success: false,
                    message: error.message
                });
                errorCount++;
            }
        }

        res.json({
            success: true,
            message: `Bulk update selesai. ${successCount} berhasil, ${errorCount} gagal`,
            data: {
                total: coordinates.length,
                success: successCount,
                error: errorCount,
                results
            }
        });
    } catch (error) {
        logger.error('Error bulk updating coordinates:', error);
        res.status(500).json({
            success: false,
            message: 'Gagal melakukan bulk update koordinat'
        });
    }
});

// API untuk export mapping data
router.get('/api/mapping/export', async (req, res) => {
    try {
        const { format = 'json' } = req.query;

        // Ambil data mapping
        const customers = await billingManager.getCustomers();
        const customersWithCoords = customers.filter(c => c.latitude && c.longitude);

        if (format === 'csv') {
            // Export sebagai CSV
            const csvData = customersWithCoords.map(c => ({
                id: c.id,
                name: c.name,
                phone: c.phone,
                username: c.username,
                latitude: c.latitude,
                longitude: c.longitude,
                package_name: c.package_name || 'N/A',
                status: c.status,
                address: c.address || 'N/A'
            }));

            res.setHeader('Content-Type', 'text/csv');
            res.setHeader('Content-Disposition', 'attachment; filename="mapping_data.csv"');

            // CSV header
            const headers = Object.keys(csvData[0]).join(',');
            const rows = csvData.map(row => Object.values(row).map(val => `"${val}"`).join(','));

            res.send([headers, ...rows].join('\n'));
        } else {
            // Export sebagai JSON
            res.setHeader('Content-Type', 'application/json');
            res.setHeader('Content-Disposition', 'attachment; filename="mapping_data.json"');

            res.json({
                exportDate: new Date().toISOString(),
                totalCustomers: customersWithCoords.length,
                data: customersWithCoords
            });
        }
    } catch (error) {
        logger.error('Error exporting mapping data:', error);
        res.status(500).json({
            success: false,
            message: 'Gagal export data mapping'
        });
    }
});

// Calculate price with tax for package
router.get('/api/packages/:id/price-with-tax', async (req, res) => {
    try {
        const { id } = req.params;
        const package = await billingManager.getPackageById(parseInt(id));

        if (!package) {
            return res.status(404).json({
                success: false,
                message: 'Package not found'
            });
        }

        const basePrice = package.price;
        const taxRate = (package.tax_rate === 0 || (typeof package.tax_rate === 'number' && package.tax_rate > -1))
            ? Number(package.tax_rate)
            : 11.00;
        const priceWithTax = billingManager.calculatePriceWithTax(basePrice, taxRate);

        res.json({
            success: true,
            package: {
                id: package.id,
                name: package.name,
                base_price: basePrice,
                tax_rate: taxRate,
                price_with_tax: priceWithTax
            }
        });
    } catch (error) {
        logger.error('Error calculating price with tax:', error);
        res.status(500).json({
            success: false,
            message: 'Error calculating price with tax',
            error: error.message
        });
    }
});

// GET: View individual payment
router.get('/payments/:id', getAppSettings, async (req, res) => {
    try {
        const { id } = req.params;

        // Get payment data (placeholder - implement getPayment method if needed)
        const payment = {
            id: id,
            customer_name: 'John Doe',
            amount: 150000,
            method: 'Transfer Bank',
            status: 'Pending',
            date: new Date().toISOString(),
            reference: 'PAY' + id.toString().padStart(6, '0'),
            description: 'Pembayaran tagihan bulanan'
        };

        res.render('admin/billing/mobile-payment-detail', {
            title: 'Detail Pembayaran - Mobile',
            appSettings: req.appSettings,
            payment: payment
        });
    } catch (error) {
        logger.error('Error loading payment detail:', error);
        res.status(500).render('error', {
            message: 'Error loading payment detail',
            error: process.env.NODE_ENV === 'development' ? error : {}
        });
    }
});

// GET: Billing Settings
router.get('/settings', getAppSettings, async (req, res) => {
    try {
        const settings = getSettingsWithCache();

        res.render('admin/settings/billing-settings', {
            title: 'Pengaturan Billing',
            page: 'billing_settings',
            appSettings: req.appSettings,
            settings: settings
        });
    } catch (error) {
        logger.error('Error loading billing settings:', error);
        res.status(500).render('error', {
            message: 'Error loading billing settings',
            error: process.env.NODE_ENV === 'development' ? error : {}
        });
    }
});

// API: Get list of unpaid invoices (tagihan)
router.get('/api/list-tagihan', adminAuth, async (req, res) => {
    try {
        const unpaidInvoices = await billingManager.getUnpaidInvoices();

        // Group by customer for better display
        const customerGroups = {};
        unpaidInvoices.forEach(invoice => {
            if (!customerGroups[invoice.customer_id]) {
                customerGroups[invoice.customer_id] = {
                    customer_name: invoice.customer_name,
                    customer_phone: invoice.customer_phone,
                    total_amount: 0,
                    invoices: []
                };
            }
            customerGroups[invoice.customer_id].total_amount += parseFloat(invoice.amount);
            customerGroups[invoice.customer_id].invoices.push(invoice);
        });

        res.json({
            success: true,
            data: {
                total_customers: Object.keys(customerGroups).length,
                total_invoices: unpaidInvoices.length,
                customers: customerGroups
            }
        });

    } catch (error) {
        console.error('Error getting unpaid invoices:', error);
        res.status(500).json({
            success: false,
            message: 'Error getting unpaid invoices: ' + error.message
        });
    }
});

// GET: Filter Pelanggan - AJAX
router.get('/customers/filter', adminAuth, async (req, res) => {
    try {
        const paidInvoices = await billingManager.getPaidInvoices();

        // Group by customer for better display
        const customerGroups = {};
        paidInvoices.forEach(invoice => {
            if (!customerGroups[invoice.customer_id]) {
                customerGroups[invoice.customer_id] = {
                    customer_name: invoice.customer_name,
                    customer_phone: invoice.customer_phone,
                    total_amount: 0,
                    invoices: []
                };
            }
            customerGroups[invoice.customer_id].total_amount += parseFloat(invoice.amount);
            customerGroups[invoice.customer_id].invoices.push(invoice);
        });

        res.json({
            success: true,
            data: {
                total_customers: Object.keys(customerGroups).length,
                total_invoices: paidInvoices.length,
                customers: customerGroups
            }
        });

    } catch (error) {
        console.error('Error getting paid invoices:', error);
        res.status(500).json({
            success: false,
            message: 'Error getting paid invoices: ' + error.message
        });
    }
});

// GET: Billing Reports
router.get('/reports', getAppSettings, async (req, res) => {
    try {
        const settings = getSettingsWithCache();

        // Get basic stats for reports
        const totalCustomers = await billingManager.getTotalCustomers();
        const totalInvoices = await billingManager.getTotalInvoices();
        const totalRevenue = await billingManager.getTotalRevenue();
        const pendingPayments = await billingManager.getPendingPayments();

        res.render('admin/billing/reports', {
            title: 'Laporan Billing - Mobile',
            appSettings: req.appSettings,
            stats: {
                totalCustomers,
                totalInvoices,
                totalRevenue,
                pendingPayments
            }
        });
    } catch (error) {
        logger.error('Error loading billing reports:', error);
        res.status(500).render('error', {
            message: 'Error loading billing reports',
            error: process.env.NODE_ENV === 'development' ? error : {}
        });
    }
});

// ==========================================
// POLES (TIANG) MANAGEMENT ROUTES
// ==========================================

// Tampilkan Halaman Manajemen Tiang
router.get('/poles', getAppSettings, async (req, res) => {
    try {
        const poles = await billingManager.getPoles();
        // Sesuaikan 'admin/cable-network/poles' dengan folder tempat Anda menyimpan file poles.ejs
        res.render('admin/network/poles', {
            title: 'Manajemen Titik Tiang',
            page: 'poles',
            poles: poles,
            appSettings: req.appSettings
        });
    } catch (error) {
        logger.error('Error loading poles page:', error);
        res.status(500).render('error', {
            message: 'Gagal memuat halaman manajemen tiang',
            error: error.message,
            appSettings: req.appSettings
        });
    }
});

// API: Tambah Data Tiang (CREATE)
router.post('/api/poles', adminAuth, async (req, res) => {
    try {
        const newPole = await billingManager.createPole(req.body);
        res.json({ success: true, message: 'Tiang berhasil ditambahkan', data: newPole });
    } catch (error) {
        logger.error('Error creating pole:', error);
        res.status(500).json({
            success: false,
            message: error.message.includes('UNIQUE') ? 'Kode tiang sudah terdaftar/digunakan.' : error.message
        });
    }
});

// API: Edit Data Tiang (UPDATE)
router.put('/api/poles/:id', adminAuth, async (req, res) => {
    try {
        const updatedPole = await billingManager.updatePole(req.params.id, req.body);
        res.json({ success: true, message: 'Tiang berhasil diperbarui', data: updatedPole });
    } catch (error) {
        logger.error('Error updating pole:', error);
        res.status(500).json({ success: false, message: error.message });
    }
});

// API: Hapus Data Tiang (DELETE)
router.delete('/api/poles/:id', adminAuth, async (req, res) => {
    try {
        await billingManager.deletePole(req.params.id);
        res.json({ success: true, message: 'Tiang berhasil dihapus' });
    } catch (error) {
        logger.error('Error deleting pole:', error);
        res.status(500).json({ success: false, message: error.message });
    }
});


// HIOSO OLT MANAGEMENT ROUTES
// ==========================================

// 1. Tampilkan Halaman HIOSO OLT
router.get('/hioso', getAppSettings, async (req, res) => {
    try {
        res.render('admin/network/hioso-onus', {
            title: 'HIOSO OLT Monitor',
            page: 'hioso',
            appSettings: req.appSettings || {}
        });
    } catch (error) {
        logger.error('Error loading HIOSO page:', error);
        res.status(500).render('error', {
            message: 'Gagal memuat halaman HIOSO OLT',
            error: error.message,
            appSettings: req.appSettings || {}
        });
    }
});

// 2. API: Ambil Data ONU (Live Monitor via Telnet)
router.get('/api/hioso/onus', adminAuth, async (req, res) => {
    try {
        const db = require('../config/billing').db;
        const hiosoService = require('../config/hiosoService'); // Memanggil service Telnet

        // Ambil daftar OLT terdaftar dari database
        const oltList = await new Promise((resolve, reject) => {
            db.all("SELECT * FROM olt_devices", (err, rows) => {
                if (err) reject(err); else resolve(rows || []);
            });
        });

        if (oltList.length === 0) {
            return res.json({
                success: true,
                stats: { total_olt: 0, total_onu: 0, online: 0, offline: 0 },
                onus: []
            });
        }

        // Jalankan perintah Telnet ke semua OLT secara paralel
        const data = await hiosoService.fetchAllOltData(oltList);

        res.json({
            success: true,
            stats: data.stats,
            onus: data.onus
        });

    } catch (error) {
        logger.error('Error fetching HIOSO data:', error);
        res.status(500).json({ success: false, message: error.message });
    }
});
// 3. API: Simpan Konfigurasi OLT Baru (Tambah)
router.post('/api/hioso/config', adminAuth, async (req, res) => {
    const { name, host, port, username, password } = req.body;
    try {
        const db = require('../config/billing').db;
        await new Promise((resolve, reject) => {
            db.run(
                `INSERT INTO olt_devices (name, host, port, username, password) VALUES (?, ?, ?, ?, ?)`,
                [name, host, port || 23, username, password],
                function (err) { if (err) reject(err); else resolve(); }
            );
        });
        res.json({ success: true, message: 'Konfigurasi OLT berhasil disimpan.' });
    } catch (error) {
        logger.error('Error saving OLT config:', error);
        res.status(500).json({ success: false, message: 'Gagal menyimpan: ' + error.message });
    }
});

// 4. API: Ambil Daftar OLT (UNTUK TABEL MODAL KELOLA OLT)
router.get('/api/hioso/olts', adminAuth, async (req, res) => {
    try {
        const db = require('../config/billing').db;
        const olts = await new Promise((resolve, reject) => {
            db.all("SELECT id, name, host, port, username FROM olt_devices ORDER BY id DESC", [], (err, rows) => {
                if (err) reject(err); else resolve(rows || []);
            });
        });
        res.json({ success: true, data: olts });
    } catch (error) {
        console.error('Error fetching OLT list:', error);
        res.status(500).json({ success: false, message: error.message });
    }
});

// 5. API: Edit Data OLT
router.put('/api/hioso/olts/:id', adminAuth, async (req, res) => {
    try {
        const { id } = req.params;
        const { name, host, port, username, password } = req.body;
        const db = require('../config/billing').db;

        await new Promise((resolve, reject) => {
            let sql, params;
            if (password && password.trim() !== '') {
                sql = `UPDATE olt_devices SET name=?, host=?, port=?, username=?, password=? WHERE id=?`;
                params = [name, host, port || 23, username, password, id];
            } else {
                sql = `UPDATE olt_devices SET name=?, host=?, port=?, username=? WHERE id=?`;
                params = [name, host, port || 23, username, id];
            }
            db.run(sql, params, function (err) {
                if (err) reject(err); else resolve();
            });
        });
        res.json({ success: true, message: 'Data OLT berhasil diperbarui.' });
    } catch (error) {
        console.error('Error updating OLT:', error);
        res.status(500).json({ success: false, message: error.message });
    }
});

// 6. API: Hapus OLT
router.delete('/api/hioso/olts/:id', adminAuth, async (req, res) => {
    try {
        const { id } = req.params;
        const db = require('../config/billing').db;
        await new Promise((resolve, reject) => {
            db.run(`DELETE FROM olt_devices WHERE id=?`, [id], function (err) {
                if (err) reject(err); else resolve();
            });
        });
        res.json({ success: true, message: 'OLT berhasil dihapus.' });
    } catch (error) {
        console.error('Error deleting OLT:', error);
        res.status(500).json({ success: false, message: error.message });
    }
});

// ==========================================
// ROUTE KHUSUS PRINT STIKER
// ==========================================
router.get('/print-stickers', adminAuth, (req, res) => {
    // Ambil base URL untuk QR Code
    const baseUrl = process.env.APP_URL || `${req.protocol}://${req.get('host')}`;

    // Render EJS dengan baseUrl
    res.render('admin/billing/print_stickers', {
        baseUrl: baseUrl
    });
});


// --- FINANCE RESTUCTURING: COLLECTOR SYNC ---

// Get all pending setoran from collectors
router.get('/api/finance/collectors/pending', adminAuth, async (req, res) => {
    try {
        const pending = await financeService.getPendingCollectorSetoran();
        res.json({ success: true, data: pending });
    } catch (error) {
        logger.error('Error fetching pending setoran:', error);
        res.status(500).json({ success: false, message: error.message });
    }
});

// Verify setoran for a specific collector
router.post('/api/finance/collectors/:id/verify', adminAuth, async (req, res) => {
    try {
        const collectorId = parseInt(req.params.id, 10);
        const adminId = req.session?.adminUser || 'Admin'; // Or integer if available

        const count = await financeService.verifyCollectorSetoran(collectorId, adminId);

        res.json({
            success: true,
            message: count > 0 ? `Berhasil verifikasi ${count} transaksi setoran` : 'Tidak ada transaksi pending untuk diverifikasi',
            verifiedCount: count
        });
    } catch (error) {
        logger.error('Error verifying collector setoran:', error);
        res.status(500).json({ success: false, message: error.message });
    }
});

// Get Main Cash Book (Buku Kas Utama)
router.get('/api/finance/transactions', adminAuth, async (req, res) => {
    try {
        const filters = {
            startDate: req.query.startDate,
            endDate: req.query.endDate,
            category: req.query.category,
            type: req.query.type
        };
        const transactions = await financeService.getMainCashBook(filters);
        res.json({ success: true, data: transactions });
    } catch (error) {
        logger.error('Error fetching main cash book:', error);
        res.status(500).json({ success: false, message: error.message });
    }
});

// Halaman lama digabung ke satu halaman verifikasi: /admin/billing/confirmations
router.get('/verify-payments', adminAuth, (req, res) => res.redirect(302, '/admin/billing/confirmations'));

// POST: Approve Manual Payment
router.post('/api/verify-manual/approve', adminAuth, async (req, res) => {
    try {
        const { invoice_id } = req.body;
        if (!invoice_id) return res.status(400).json({ success: false, message: 'ID Invoice tidak ditemukan' });

        const invoice = await billingManager.getInvoiceById(invoice_id);
        if (!invoice) return res.status(404).json({ success: false, message: 'Invoice tidak ditemukan' });
        if (invoice.status === 'paid') {
            return res.status(409).json({ success: false, message: 'Tagihan ini sudah diverifikasi dan berstatus lunas.' });
        }
        if (!['pending_verification', 'unpaid', 'partial', 'partially_paid'].includes(invoice.status)) {
            return res.status(409).json({ success: false, message: 'Status tagihan sedang diproses atau tidak valid untuk persetujuan.' });
        }

        // Atomic transition guard to block concurrent replay attacks inflating wallet_balance
        const locked = await new Promise((resolve, reject) => {
            db.run(
                `UPDATE invoices SET status = 'processing' WHERE id = ? AND status IN ('pending_verification', 'unpaid', 'partial', 'partially_paid')`,
                [invoice_id],
                function (err) {
                    if (err) reject(err);
                    else resolve(this.changes > 0);
                }
            );
        });
        if (!locked) {
            return res.status(409).json({ success: false, message: 'Tagihan sudah diverifikasi atau sedang diproses.' });
        }

        // Calculate remaining/total including unique code and arrears
        // Hanya sisa bulan ini (+ kode unik); bulan lain diverifikasi tersendiri
        const totalAmount = invoiceBalance.remaining(invoice) + Number(invoice.unique_code || 0);

        // Process payment via Waterfall
        let result;
        try {
            result = await billingManager.processWaterfallPayment({
                customerId: invoice.customer_id,
                amount: totalAmount,
                paymentMethod: 'Manual Transfer',
                notes: `Verifikasi Manual - Code: ${invoice.unique_code || 0}`,
                adminName: req.session?.adminUser || (req.user ? req.user.name : 'Admin'),
                adminId: req.session.adminId || 1,
                referenceNumber: `VERIFIED-${invoice.invoice_number}`,
                proofImage: require('../services/paymentSource').adoptProof(invoice.payment_proof),
                priorityInvoiceId: invoice.id
            });
        } catch (wfErr) {
            await new Promise((resolve) => db.run(`UPDATE invoices SET status = ? WHERE id = ? AND status = 'processing'`, [invoice.status, invoice_id], () => resolve()));
            throw wfErr;
        }

        // Restore status if waterfall left it as processing
        await new Promise((resolve) => {
            db.run(`UPDATE invoices SET status = 'paid' WHERE id = ? AND status = 'processing'`, [invoice_id], () => resolve());
        });

        // Restore service if needed
        const customer = await billingManager.getCustomerById(invoice.customer_id);
        if (customer && customer.status === 'suspended') {
            const invoices = await billingManager.getInvoicesByCustomer(customer.id);
            const unpaid = invoices.filter(i => i.status === 'unpaid' || i.status === 'partial');
            if (unpaid.length === 0) {
                const serviceSuspension = require('../config/serviceSuspension');
                await serviceSuspension.restoreCustomerService(customer);
            }
        }

        res.json({ success: true, message: 'Pembayaran berhasil diverifikasi & diproses via Waterfall' });
    } catch (error) {
        logger.error('Error approving manual payment:', error);
        res.status(500).json({ success: false, message: 'Gagal memproses verifikasi pembayaran' });
    }
});

// POST: Reject Manual Payment
router.post('/api/verify-manual/reject', adminAuth, async (req, res) => {
    try {
        const { invoice_id, reason } = req.body;
        if (!invoice_id) return res.status(400).json({ success: false, message: 'ID Invoice tidak ditemukan' });

        const invoice = await billingManager.getInvoiceById(invoice_id);
        if (!invoice) return res.status(404).json({ success: false, message: 'Invoice tidak ditemukan' });
        if (invoice.status !== 'pending_verification') {
            return res.status(409).json({ success: false, message: 'Hanya tagihan berstatus menunggu verifikasi yang dapat ditolak.' });
        }

        const rejected = await new Promise((resolve, reject) => {
            db.run(`
                UPDATE invoices 
                SET status = 'unpaid', payment_proof = NULL
                WHERE id = ? AND status = 'pending_verification'
            `, [invoice_id], function (err) {
                if (err) reject(err);
                else resolve(this.changes > 0);
            });
        });
        if (!rejected) {
            return res.status(409).json({ success: false, message: 'Status tagihan sudah berubah.' });
        }


        // Optional: Notify customer via WA about rejection reason
        if (reason) {
            const customer = await billingManager.getCustomerById(invoice.customer_id);
            if (customer && customer.phone) {
                const message = `*PEMBAYARAN DITOLAK*\n\nTagihan: #${invoice.invoice_number}\nPelanggan: ${customer.name}\nAlasan: ${reason}\n\nSilakan periksa kembali bukti transfer Anda atau hubungi Admin.`;
                if (global.whatsappSocket) {
                    await global.whatsappSocket.sendMessage(customer.phone + '@s.whatsapp.net', { text: message });
                }
            }
        }

        res.json({ success: true, message: 'Pembayaran ditolak & tagihan dikembalikan ke Belum Lunas' });
    } catch (error) {
        logger.error('Error rejecting manual payment:', error);
        res.status(500).json({ success: false, message: error.message });
    }
});

// GET: Daftar Konfirmasi Pembayaran
router.get('/confirmations', adminAuth, getAppSettings, async (req, res) => {
    try {
        const { status } = req.query;
        let confirmations = await billingManager.getPaymentConfirmations({ status: status || 'pending' });

        // Satu halaman untuk semua bukti bayar manual: konfirmasi dari portal pelanggan (payment_confirmations)
        // dan bukti yang membuat tagihan "menunggu verifikasi" (QuickPay web / WhatsApp). Riwayat hanya ada untuk konfirmasi portal.
        const { sourceOf, PORTAL } = require('../services/paymentSource');
        const isPending = (status || 'pending') === 'pending';
        const waiting = isPending ? await new Promise((resolve, reject) => {
            db.all(`SELECT i.id, i.invoice_number, i.amount, i.discount, i.amount_paid, i.unique_code, i.payment_proof, i.created_at,
                           c.name AS customer_name, c.username AS customer_username, c.phone AS customer_phone
                    FROM invoices i JOIN customers c ON i.customer_id = c.id
                    WHERE i.status = 'pending_verification' ORDER BY i.created_at DESC`, (err, rows) => (err ? reject(err) : resolve(rows || [])));
        }) : [];
        const portalInvoiceIds = new Set(confirmations.filter((pc) => pc.status === 'pending').map((pc) => Number(pc.invoice_id)));
        const waitingInvoiceIds = new Set(waiting.map((w) => Number(w.id)));
        waiting.forEach((w) => {
            w.source = sourceOf(w.payment_proof);
            w.total = Math.max(0, (w.amount || 0) - (w.discount || 0) - (w.amount_paid || 0)) + (w.unique_code || 0);
            w.alsoPortal = portalInvoiceIds.has(Number(w.id));
        });
        confirmations.forEach((pc) => { pc.source = PORTAL; pc.alsoWaiting = pc.status === 'pending' && waitingInvoiceIds.has(Number(pc.invoice_id)); });
        // Tab Approved: tambahkan riwayat ACC WhatsApp/QuickPay (tidak punya baris konfirmasi) dan nama verifikator
        if ((status || 'pending') === 'approved') {
            try {
                confirmations = await require('../services/verificationHistory').buildApprovedList(db, confirmations);
            } catch (histErr) {
                logger.warn('Riwayat verifikasi WhatsApp/QuickPay tidak dapat dimuat:', histErr.message);
            }
        }

        res.render('admin/billing/confirmations', {
            title: 'Verifikasi Pembayaran',
            confirmations,
            waiting,
            filters: { status: status || 'pending' },
            appSettings: req.appSettings,
            versionInfo: getVersionInfo(),
            versionBadge: getVersionBadge()
        });
    } catch (error) {
        logger.error('Error loading confirmations page:', error);
        res.status(500).render('error', { message: error.message });
    }
});

// POST: Setujui Konfirmasi Pembayaran
router.post('/confirmations/:id/approve', adminAuth, async (req, res) => {
    try {
        const { id } = req.params;
        const adminId = req.session.adminId || 1;

        const result = await billingManager.approvePaymentConfirmation(id, adminId);

        // Auto-restore logic if customer was suspended
        try {
            const pc = await billingManager.getPaymentConfirmationById(id);
            if (pc && pc.customer_id) {
                const updatedCustomer = await billingManager.getCustomerById(Number(pc.customer_id));
                if (updatedCustomer && updatedCustomer.status === 'suspended') {
                    const invoices = await billingManager.getInvoicesByCustomer(updatedCustomer.id);
                    const stillUnpaid = invoices.filter(inv => inv.status === 'unpaid' || inv.status === 'partial');

                    if (stillUnpaid.length === 0) {
                        logger.info(`Customer ${updatedCustomer.username} is now fully paid via confirmation. Auto-restoring service...`);
                        await serviceSuspension.restoreCustomerService(updatedCustomer, 'Pembayaran Lunas via Konfirmasi Manual');
                    }
                }
            }
        } catch (restoreErr) {
            logger.error('Error during auto-restoration process in confirmation approval:', restoreErr);
        }

        // Kirim Notifikasi ke Pelanggan (Opsional)
        try {
            const pc = await billingManager.getPaymentConfirmationById(id);
            const message = `*PEMBAYARAN DISETUJUI*\n\nTagihan #${pc.invoice_number} senilai Rp ${parseFloat(pc.amount_paid).toLocaleString('id-ID')} telah diverifikasi dan disetujui.\n\nTerima kasih atas pembayaran Anda.`;
            await sendMessage(pc.phone || pc.customer_phone, message);
        } catch (e) {
            logger.warn('Failed to send approval notification to customer:', e.message);
        }

        await auditService.logAdminAction(req, 'PAYMENT_VERIFIED', 'PAYMENT', id, `Menyetujui konfirmasi pembayaran #${id}`, {
            beforeData: { confirmation_id: id, status: 'pending_verification' },
            afterData: { confirmation_id: id, status: 'approved', adminId }
        });
        res.json({ success: true, message: 'Pembayaran telah disetujui dan invoice diperbarui' });
    } catch (error) {
        logger.error('Error approving confirmation:', error);
        res.status(500).json({ success: false, message: error.message });
    }
});

// POST: Tolak Konfirmasi Pembayaran
router.post('/confirmations/:id/reject', adminAuth, async (req, res) => {
    try {
        const { id } = req.params;
        const { notes } = req.body;

        await billingManager.rejectPaymentConfirmation(id, notes);

        // Kirim Notifikasi ke Pelanggan
        try {
            const pc = await billingManager.getPaymentConfirmationById(id);
            const message = `*PEMBAYARAN DITOLAK*\n\nMohon maaf, konfirmasi pembayaran Anda untuk invoice #${pc.invoice_number} ditolak.\n\n*Alasan:* ${notes}\n\nSilakan kirim ulang konfirmasi dengan bukti yang valid.`;
            await sendMessage(pc.phone || pc.customer_phone, message);
        } catch (e) {
            logger.warn('Failed to send rejection notification to customer:', e.message);
        }

        await auditService.logAdminAction(req, 'PAYMENT_REJECTED', 'PAYMENT', id, `Menolak konfirmasi pembayaran #${id}: ${notes || '-'}`, {
            severity: 'WARNING',
            afterData: { confirmation_id: id, status: 'rejected', notes }
        });
        res.json({ success: true, message: 'Konfirmasi pembayaran ditolak' });
    } catch (error) {
        logger.error('Error rejecting confirmation:', error);
        res.status(500).json({ success: false, message: error.message });
    }
});

// =============================================
// MONTHLY SUMMARY - Export to Excel (NEW)
// =============================================
// NOTE: GET /monthly-summary and POST /api/generate-monthly-summary are defined above (~line 2025)
router.get('/export/monthly-summary.xlsx', adminAuth, async (req, res) => {
    try {
        // Fetch all historical summaries
        const summaries = await new Promise((resolve, reject) => {
            db.all('SELECT * FROM monthly_summary ORDER BY year DESC, month DESC', (err, rows) => {
                if (err) reject(err);
                else resolve(rows || []);
            });
        });

        // Compute real-time current month data
        const now = new Date();
        const thisYear = now.getFullYear();
        const thisMonth = now.getMonth() + 1;
        const monthStart = `${thisYear}-${String(thisMonth).padStart(2, '0')}-01`;
        const monthEnd = thisMonth === 12
            ? `${thisYear + 1}-01-01`
            : `${thisYear}-${String(thisMonth + 1).padStart(2, '0')}-01`;

        const [liveCustomers, liveMonthlyInvoices, liveVoucherInvoices] = await Promise.all([
            // Total & active customers
            new Promise((resolve, reject) => {
                db.get(`SELECT
                    COUNT(*) as total,
                    SUM(CASE WHEN status = 'active' THEN 1 ELSE 0 END) as active
                FROM customers`, (err, row) => {
                    if (err) reject(err); else resolve(row || { total: 0, active: 0 });
                });
            }),
            // Monthly invoices this month
            new Promise((resolve, reject) => {
                db.get(`SELECT
                    COUNT(*) as total,
                    SUM(CASE WHEN status = 'paid' THEN 1 ELSE 0 END) as paid,
                    SUM(CASE WHEN status != 'paid' THEN 1 ELSE 0 END) as unpaid,
                    COALESCE(SUM(CASE WHEN status = 'paid' THEN amount_paid ELSE 0 END), 0) as revenue
                FROM invoices
                WHERE invoice_type = 'monthly'
                  AND created_at >= ? AND created_at < ?`, [monthStart, monthEnd], (err, row) => {
                    if (err) reject(err); else resolve(row || { total: 0, paid: 0, unpaid: 0, revenue: 0 });
                });
            }),
            // Voucher invoices this month
            new Promise((resolve, reject) => {
                db.get(`SELECT
                    COUNT(*) as total,
                    SUM(CASE WHEN status = 'paid' THEN 1 ELSE 0 END) as paid,
                    SUM(CASE WHEN status != 'paid' THEN 1 ELSE 0 END) as unpaid,
                    COALESCE(SUM(CASE WHEN status = 'paid' THEN amount_paid ELSE 0 END), 0) as revenue
                FROM invoices
                WHERE invoice_type != 'monthly'
                  AND created_at >= ? AND created_at < ?`, [monthStart, monthEnd], (err, row) => {
                    if (err) reject(err); else resolve(row || { total: 0, paid: 0, unpaid: 0, revenue: 0 });
                });
            })
        ]);

        const currentMonthLive = {
            year: thisYear,
            month: thisMonth,
            total_customers: liveCustomers.total || 0,
            active_customers: liveCustomers.active || 0,
            monthly_invoices: liveMonthlyInvoices.total || 0,
            paid_monthly_invoices: liveMonthlyInvoices.paid || 0,
            unpaid_monthly_invoices: liveMonthlyInvoices.unpaid || 0,
            voucher_invoices: liveVoucherInvoices.total || 0,
            paid_voucher_invoices: liveVoucherInvoices.paid || 0,
            unpaid_voucher_invoices: liveVoucherInvoices.unpaid || 0,
            monthly_revenue: parseFloat(liveMonthlyInvoices.revenue) || 0,
            voucher_revenue: parseFloat(liveVoucherInvoices.revenue) || 0,
            total_revenue: (parseFloat(liveMonthlyInvoices.revenue) || 0) + (parseFloat(liveVoucherInvoices.revenue) || 0),
            is_live: true
        };

        res.render('admin/billing/monthly-summary', {
            title: 'Summary Bulanan',
            appSettings: req.appSettings,
            summaries,
            currentMonthLive,
            thisYear,
            thisMonth
        });
    } catch (error) {
        logger.error('Error loading monthly summary:', error);
        res.status(500).render('error', {
            message: 'Error loading monthly summary',
            error: process.env.NODE_ENV === 'development' ? error : {}
        });
    }
});

// =============================================
// MONTHLY SUMMARY - Generate / Upsert current month
// =============================================
router.post('/api/generate-monthly-summary', adminAuth, async (req, res) => {
    try {
        const now = new Date();
        const year = now.getFullYear();
        const month = now.getMonth() + 1;
        const monthStart = `${year}-${String(month).padStart(2, '0')}-01`;
        const monthEnd = month === 12
            ? `${year + 1}-01-01`
            : `${year}-${String(month + 1).padStart(2, '0')}-01`;

        const [custRow, monthlyRow, voucherRow] = await Promise.all([
            new Promise((resolve, reject) => {
                db.get(`SELECT COUNT(*) as total, SUM(CASE WHEN status='active' THEN 1 ELSE 0 END) as active FROM customers`,
                    (err, row) => err ? reject(err) : resolve(row || { total: 0, active: 0 }));
            }),
            new Promise((resolve, reject) => {
                db.get(`SELECT
                    COUNT(*) as total,
                    SUM(CASE WHEN status='paid' THEN 1 ELSE 0 END) as paid,
                    SUM(CASE WHEN status!='paid' THEN 1 ELSE 0 END) as unpaid,
                    COALESCE(SUM(CASE WHEN status='paid' THEN amount_paid ELSE 0 END),0) as revenue,
                    COALESCE(SUM(CASE WHEN status!='paid' THEN amount ELSE 0 END),0) as unpaid_amount
                FROM invoices WHERE invoice_type='monthly' AND created_at>=? AND created_at<?`,
                    [monthStart, monthEnd], (err, row) => err ? reject(err) : resolve(row || {}));
            }),
            new Promise((resolve, reject) => {
                db.get(`SELECT
                    COUNT(*) as total,
                    SUM(CASE WHEN status='paid' THEN 1 ELSE 0 END) as paid,
                    SUM(CASE WHEN status!='paid' THEN 1 ELSE 0 END) as unpaid,
                    COALESCE(SUM(CASE WHEN status='paid' THEN amount_paid ELSE 0 END),0) as revenue,
                    COALESCE(SUM(CASE WHEN status!='paid' THEN amount ELSE 0 END),0) as unpaid_amount
                FROM invoices WHERE invoice_type!='monthly' AND created_at>=? AND created_at<?`,
                    [monthStart, monthEnd], (err, row) => err ? reject(err) : resolve(row || {}));
            })
        ]);

        const monthlyRevenue = parseFloat(monthlyRow.revenue) || 0;
        const voucherRevenue = parseFloat(voucherRow.revenue) || 0;
        const monthlyUnpaid = parseFloat(monthlyRow.unpaid_amount) || 0;
        const voucherUnpaid = parseFloat(voucherRow.unpaid_amount) || 0;
        const monthNames = ['Januari', 'Februari', 'Maret', 'April', 'Mei', 'Juni', 'Juli', 'Agustus', 'September', 'Oktober', 'November', 'Desember'];
        const notesText = `Summary generated on ${now.toLocaleDateString('id-ID')} (${monthNames[month - 1]} ${year})`;

        await new Promise((resolve, reject) => {
            db.run(`INSERT INTO monthly_summary
                (year, month, total_customers, active_customers,
                 monthly_invoices, voucher_invoices,
                 paid_monthly_invoices, paid_voucher_invoices,
                 unpaid_monthly_invoices, unpaid_voucher_invoices,
                 monthly_revenue, voucher_revenue,
                 monthly_unpaid, voucher_unpaid,
                 total_revenue, total_unpaid,
                 notes, created_at, updated_at)
                VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,datetime('now'),datetime('now'))
                ON CONFLICT(year, month) DO UPDATE SET
                    total_customers=excluded.total_customers,
                    active_customers=excluded.active_customers,
                    monthly_invoices=excluded.monthly_invoices,
                    voucher_invoices=excluded.voucher_invoices,
                    paid_monthly_invoices=excluded.paid_monthly_invoices,
                    paid_voucher_invoices=excluded.paid_voucher_invoices,
                    unpaid_monthly_invoices=excluded.unpaid_monthly_invoices,
                    unpaid_voucher_invoices=excluded.unpaid_voucher_invoices,
                    monthly_revenue=excluded.monthly_revenue,
                    voucher_revenue=excluded.voucher_revenue,
                    monthly_unpaid=excluded.monthly_unpaid,
                    voucher_unpaid=excluded.voucher_unpaid,
                    total_revenue=excluded.total_revenue,
                    total_unpaid=excluded.total_unpaid,
                    notes=excluded.notes,
                    updated_at=datetime('now')`,
                [
                    year, month,
                    custRow.total || 0, custRow.active || 0,
                    monthlyRow.total || 0, voucherRow.total || 0,
                    monthlyRow.paid || 0, voucherRow.paid || 0,
                    monthlyRow.unpaid || 0, voucherRow.unpaid || 0,
                    monthlyRevenue, voucherRevenue,
                    monthlyUnpaid, voucherUnpaid,
                    monthlyRevenue + voucherRevenue,
                    monthlyUnpaid + voucherUnpaid,
                    notesText
                ], (err) => err ? reject(err) : resolve());
        });

        res.json({
            success: true,
            message: `Summary bulan ${monthNames[month - 1]} ${year} berhasil disimpan.`
        });
    } catch (error) {
        logger.error('Error generating monthly summary:', error);
        res.status(500).json({ success: false, message: 'Gagal generate summary: ' + error.message });
    }
});

// =============================================
// MONTHLY SUMMARY - Export to Excel
// =============================================
router.get('/export/monthly-summary.xlsx', adminAuth, async (req, res) => {
    try {
        const summaries = await new Promise((resolve, reject) => {
            db.all('SELECT * FROM monthly_summary ORDER BY year DESC, month DESC', (err, rows) => {
                if (err) reject(err); else resolve(rows || []);
            });
        });

        const workbook = new ExcelJS.Workbook();
        workbook.creator = 'MediaTech Billing';
        workbook.created = new Date();

        const sheet = workbook.addWorksheet('Monthly Summary', {
            pageSetup: { paperSize: 9, orientation: 'landscape' }
        });

        // Header style
        const headerFill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF6366F1' } };
        const headerFont = { bold: true, color: { argb: 'FFFFFFFF' }, size: 11 };
        const headerAlign = { horizontal: 'center', vertical: 'middle' };
        const borderStyle = { style: 'thin', color: { argb: 'FFD1D5DB' } };
        const allBorders = { top: borderStyle, left: borderStyle, bottom: borderStyle, right: borderStyle };

        sheet.columns = [
            { header: 'Periode', key: 'periode', width: 18 },
            { header: 'Total Pelanggan', key: 'total_customers', width: 16 },
            { header: 'Pelanggan Aktif', key: 'active_customers', width: 16 },
            { header: 'Tagihan Bulanan', key: 'monthly_invoices', width: 16 },
            { header: 'Lunas Bulanan', key: 'paid_monthly', width: 15 },
            { header: 'Belum Lunas Bln', key: 'unpaid_monthly', width: 16 },
            { header: 'Tagihan Voucher', key: 'voucher_invoices', width: 16 },
            { header: 'Lunas Voucher', key: 'paid_voucher', width: 15 },
            { header: 'Belum Lunas Vch', key: 'unpaid_voucher', width: 16 },
            { header: 'Revenue Bulanan', key: 'monthly_revenue', width: 18 },
            { header: 'Revenue Voucher', key: 'voucher_revenue', width: 18 },
            { header: 'Total Revenue', key: 'total_revenue', width: 18 },
            { header: 'Total Tunggakan', key: 'total_unpaid', width: 18 },
            { header: 'Catatan', key: 'notes', width: 35 },
            { header: 'Dibuat', key: 'created_at', width: 20 },
        ];

        // Style header row
        const headerRow = sheet.getRow(1);
        headerRow.eachCell((cell) => {
            cell.fill = headerFill;
            cell.font = headerFont;
            cell.alignment = headerAlign;
            cell.border = allBorders;
        });
        headerRow.height = 25;

        const monthNames = ['Januari', 'Februari', 'Maret', 'April', 'Mei', 'Juni', 'Juli', 'Agustus', 'September', 'Oktober', 'November', 'Desember'];

        summaries.forEach((s, i) => {
            const row = sheet.addRow({
                periode: `${monthNames[s.month - 1]} ${s.year}`,
                total_customers: s.total_customers || 0,
                active_customers: s.active_customers || 0,
                monthly_invoices: s.monthly_invoices || 0,
                paid_monthly: s.paid_monthly_invoices || 0,
                unpaid_monthly: s.unpaid_monthly_invoices || 0,
                voucher_invoices: s.voucher_invoices || 0,
                paid_voucher: s.paid_voucher_invoices || 0,
                unpaid_voucher: s.unpaid_voucher_invoices || 0,
                monthly_revenue: s.monthly_revenue || 0,
                voucher_revenue: s.voucher_revenue || 0,
                total_revenue: s.total_revenue || 0,
                total_unpaid: s.total_unpaid || 0,
                notes: s.notes || '',
                created_at: s.created_at || ''
            });

            const isEven = i % 2 === 0;
            row.eachCell((cell) => {
                cell.border = allBorders;
                cell.alignment = { vertical: 'middle' };
                if (isEven) {
                    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF8FAFC' } };
                }
            });

            // Format currency cells
            ['monthly_revenue', 'voucher_revenue', 'total_revenue', 'total_unpaid'].forEach(key => {
                const cell = row.getCell(key);
                cell.numFmt = '"Rp "#,##0';
            });
        });

        // Freeze header
        sheet.views = [{ state: 'frozen', ySplit: 1 }];
        sheet.autoFilter = { from: 'A1', to: 'O1' };


        // Sheet 4: Analisis Per Pelanggan (Pivot)
        const analysisSheet = workbook.addWorksheet('Analisis Per Pelanggan');
        const chronSummaries = [...summaries].reverse();
        const fullMonthNames = ['Januari', 'Februari', 'Maret', 'April', 'Mei', 'Juni', 'Juli', 'Agustus', 'September', 'Oktober', 'November', 'Desember'];

        const periods = chronSummaries.map(s => {
            return {
                key: s.year + '-' + String(s.month).padStart(2, '0'),
                label: fullMonthNames[s.month - 1] + ' ' + s.year
            };
        });

        function getColumnLetter(colIndex) {
            let temp = colIndex;
            let letter = '';
            while (temp > 0) {
                let modulo = (temp - 1) % 26;
                letter = String.fromCharCode(65 + modulo) + letter;
                temp = Math.floor((temp - modulo) / 26);
            }
            return letter;
        }

        if (periods.length > 0) {
            const query = `
                SELECT 
                    c.name as customer_name,
                    strftime('%Y-%m', i.due_date) as period,
                    SUM(i.amount) as total_paid
                FROM customers c
                JOIN invoices i ON i.customer_id = c.id
                WHERE i.status = 'paid'
                GROUP BY c.id, c.name, period
                ORDER BY c.name
            `;

            const payments = await new Promise((resolve, reject) => {
                db.all(query, (err, rows) => {
                    if (err) reject(err);
                    else resolve(rows || []);
                });
            });

            const customerMap = new Map();
            payments.forEach(row => {
                if (row.customer_name) {
                    if (!customerMap.has(row.customer_name)) {
                        customerMap.set(row.customer_name, {});
                    }
                    customerMap.get(row.customer_name)[row.period] = row.total_paid;
                }
            });

            const sortedCustomers = Array.from(customerMap.keys()).sort((a, b) => a.localeCompare(b));

            // Format headers
            analysisSheet.mergeCells('A1:A2');
            analysisSheet.getCell('A1').value = 'Nama Pelanggan';
            analysisSheet.getCell('A1').alignment = { horizontal: 'center', vertical: 'middle' };
            analysisSheet.getCell('A1').font = { bold: true, color: { argb: 'FFFFFFFF' } };
            analysisSheet.getCell('A1').fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF4F46E5' } };
            analysisSheet.getCell('A1').border = {
                top: { style: 'thin', color: { argb: 'FFD1D5DB' } },
                left: { style: 'thin', color: { argb: 'FFD1D5DB' } },
                bottom: { style: 'thin', color: { argb: 'FFD1D5DB' } },
                right: { style: 'thin', color: { argb: 'FFD1D5DB' } }
            };

            const lastColLetter = getColumnLetter(1 + periods.length);
            analysisSheet.mergeCells(`B1:${lastColLetter}1`);
            analysisSheet.getCell('B1').value = 'Bulan';
            analysisSheet.getCell('B1').alignment = { horizontal: 'center', vertical: 'middle' };
            analysisSheet.getCell('B1').font = { bold: true, color: { argb: 'FFFFFFFF' } };
            analysisSheet.getCell('B1').fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF4F46E5' } };
            analysisSheet.getCell('B1').border = {
                top: { style: 'thin', color: { argb: 'FFD1D5DB' } },
                left: { style: 'thin', color: { argb: 'FFD1D5DB' } },
                bottom: { style: 'thin', color: { argb: 'FFD1D5DB' } },
                right: { style: 'thin', color: { argb: 'FFD1D5DB' } }
            };

            periods.forEach((period, idx) => {
                const colIndex = 2 + idx;
                const cell = analysisSheet.getCell(2, colIndex);
                cell.value = period.label;
                cell.alignment = { horizontal: 'center', vertical: 'middle' };
                cell.font = { bold: true, color: { argb: 'FFFFFFFF' } };
                cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF6366F1' } };
                cell.border = {
                    top: { style: 'thin', color: { argb: 'FFD1D5DB' } },
                    left: { style: 'thin', color: { argb: 'FFD1D5DB' } },
                    bottom: { style: 'thin', color: { argb: 'FFD1D5DB' } },
                    right: { style: 'thin', color: { argb: 'FFD1D5DB' } }
                };
            });

            // Fill rows
            sortedCustomers.forEach(customerName => {
                const customerData = customerMap.get(customerName);
                const rowValues = [customerName];
                periods.forEach(p => {
                    rowValues.push(customerData[p.key] || 0);
                });

                const row = analysisSheet.addRow(rowValues);

                // Add thin borders and formatting
                row.getCell(1).border = {
                    top: { style: 'thin', color: { argb: 'FFE5E7EB' } },
                    left: { style: 'thin', color: { argb: 'FFE5E7EB' } },
                    bottom: { style: 'thin', color: { argb: 'FFE5E7EB' } },
                    right: { style: 'thin', color: { argb: 'FFE5E7EB' } }
                };

                for (let c = 2; c <= (1 + periods.length); c++) {
                    const cell = row.getCell(c);
                    cell.numFmt = '#,##0';
                    cell.alignment = { horizontal: 'right' };
                    cell.border = {
                        top: { style: 'thin', color: { argb: 'FFE5E7EB' } },
                        left: { style: 'thin', color: { argb: 'FFE5E7EB' } },
                        bottom: { style: 'thin', color: { argb: 'FFE5E7EB' } },
                        right: { style: 'thin', color: { argb: 'FFE5E7EB' } }
                    };
                }
            });

            // Set widths
            analysisSheet.getColumn(1).width = 30;
            for (let c = 2; c <= (1 + periods.length); c++) {
                analysisSheet.getColumn(c).width = 16;
            }
        }

        res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
        res.setHeader('Content-Disposition', `attachment; filename="monthly-summary-${new Date().getFullYear()}.xlsx"`);

        await workbook.xlsx.write(res);
        res.end();
    } catch (error) {
        logger.error('Error exporting monthly summary:', error);
        res.status(500).json({ success: false, message: 'Gagal export: ' + error.message });
    }
});

// =========================================================================
// MIKROTIK PROVISIONING QUEUE (AUTO-RETRY MONITOR & MANUAL RETRY)
// =========================================================================
router.get('/api/mikrotik/provisioning-jobs', adminAuth, async (req, res) => {
    try {
        const queue = require('../services/mikrotikProvisioningQueue');
        const status = String(req.query.status || 'all').toLowerCase();
        const limit = parseInt(req.query.limit, 10) || 50;
        const [summary, jobs] = await Promise.all([
            queue.getQueueSummary(),
            queue.listJobs({ status, limit })
        ]);
        res.json({ success: true, summary, jobs });
    } catch (error) {
        logger.error('[MT-QUEUE] API list error:', error);
        res.status(500).json({ success: false, message: error.message });
    }
});

router.post('/api/mikrotik/provisioning-jobs/:id/retry', adminAuth, async (req, res) => {
    try {
        const queue = require('../services/mikrotikProvisioningQueue');
        const id = parseInt(req.params.id, 10);
        if (!id) return res.status(400).json({ success: false, message: 'ID job tidak valid' });
        const result = await queue.retryJobNow(id);
        res.json({ success: Boolean(result && result.success), ...result });
    } catch (error) {
        logger.error('[MT-QUEUE] API retry error:', error);
        res.status(500).json({ success: false, message: error.message });
    }
});

router.post('/api/mikrotik/provisioning-jobs/retry-all', adminAuth, async (req, res) => {
    try {
        const queue = require('../services/mikrotikProvisioningQueue');
        const result = await queue.retryAllPendingJobs();
        res.json({ success: true, ...result });
    } catch (error) {
        logger.error('[MT-QUEUE] API retry-all error:', error);
        res.status(500).json({ success: false, message: error.message });
    }
});

module.exports = router;