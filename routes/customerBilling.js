const express = require('express');
const router = express.Router();
const billingManager = require('../config/billing');
const logger = require('../config/logger');
const { getSetting } = require('../config/settingsManager');
const path = require('path');
const fs = require('fs');
const multer = require('multer');

// Configure multer for payment proof uploads
const proofStorage = multer.diskStorage({
    destination: function (req, file, cb) {
        const uploadPath = path.join(__dirname, '../private_uploads/proofs');
        if (!fs.existsSync(uploadPath)) {
            fs.mkdirSync(uploadPath, { recursive: true });
        }
        cb(null, uploadPath);
    },
    filename: function (req, file, cb) {
        const uniqueSuffix = Date.now() + '-' + Math.round(Math.random() * 1E9);
        const ext = path.extname(file.originalname).toLowerCase();
        cb(null, 'proof-' + uniqueSuffix + ext);
    }
});

const uploadProof = multer({
    storage: proofStorage,
    fileFilter: (req, file, cb) => {
        if (file.mimetype.startsWith('image/')) {
            cb(null, true);
        } else {
            cb(new Error('Hanya file gambar yang diperbolehkan'), false);
        }
    },
    limits: { fileSize: 5 * 1024 * 1024 } // 5MB limit
});

// Middleware untuk memastikan session consistency
const ensureCustomerSession = async (req, res, next) => {
    try {
        // Prioritas 1: cek customer_username
        let username = req.session?.customer_username;
        const phone = req.session?.phone || req.session?.customer_phone;

        console.log(`🔍 [SESSION_CHECK] URL: ${req.url}, Username: ${username}, Phone: ${phone}`);

        // Jika tidak ada customer_username tapi ada phone, ambil dari billing
        if (!username && phone) {
            console.log(`🔄 [SESSION_FIX] No customer_username but phone exists: ${phone}, fetching from billing`);
            try {
                const customer = await billingManager.getCustomerByPhone(phone);
                if (customer) {
                    req.session.customer_username = customer.username;
                    req.session.customer_phone = phone;
                    username = customer.username;
                    console.log(`✅ [SESSION_FIX] Set customer_username: ${username} for phone: ${phone}`);

                    // IMPORTANT: Save session explicitly before continuing
                    await new Promise((resolve, reject) => {
                        req.session.save((err) => {
                            if (err) {
                                console.error(`❌ [SESSION_FIX] Failed to save session:`, err);
                                reject(err);
                            } else {
                                console.log(`💾 [SESSION_FIX] Session saved successfully`);
                                resolve();
                            }
                        });
                    });
                } else {
                    // Customer tidak ada di billing, buat temporary username
                    req.session.customer_username = `temp_${phone}`;
                    req.session.customer_phone = phone;
                    username = `temp_${phone}`;
                    console.log(`⚠️ [SESSION_FIX] Customer not in billing, created temp username: ${username} for phone: ${phone}`);

                    // Save session for temp user too
                    await new Promise((resolve) => {
                        req.session.save((err) => {
                            if (err) console.error(`❌ [SESSION_FIX] Failed to save temp session:`, err);
                            resolve();
                        });
                    });
                }
            } catch (error) {
                console.error(`❌ [SESSION_FIX] Error getting customer from billing:`, error);
                // Fallback ke temporary username
                req.session.customer_username = `temp_${phone}`;
                req.session.customer_phone = phone;
                username = `temp_${phone}`;

                // Save fallback session
                await new Promise((resolve) => {
                    req.session.save((err) => {
                        if (err) console.error(`❌ [SESSION_FIX] Failed to save fallback session:`, err);
                        resolve();
                    });
                });
            }
        }

        // Jika session username masih temp_ tetapi ada phone, coba sinkronkan ulang ke username asli
        if (username && typeof username === 'string' && username.startsWith('temp_') && phone) {
            try {
                const customerFix = await billingManager.getCustomerByPhone(phone);
                if (customerFix && customerFix.username) {
                    req.session.customer_username = customerFix.username;
                    req.session.customer_phone = phone;
                    username = customerFix.username;
                    console.log(`✅ [SESSION_FIX] Replaced temp username with real username: ${username} for phone: ${phone}`);

                    // Save updated session
                    await new Promise((resolve) => {
                        req.session.save((err) => {
                            if (err) console.error(`❌ [SESSION_FIX] Failed to save updated session:`, err);
                            resolve();
                        });
                    });
                }
            } catch (e) {
                console.warn(`⚠️ [SESSION_FIX] Retry getCustomerByPhone failed: ${e.message}`);
            }
        }

        // Jika masih tidak ada customer_username atau phone, redirect ke login
        if (!username && !phone) {
            console.log(`❌ [SESSION_FIX] No session found, redirecting to login`);
            return res.redirect('/customer/login');
        }

        console.log(`✅ [SESSION_CHECK] Session OK - proceeding with username: ${username}`);
        next();
    } catch (error) {
        console.error('❌ [SESSION_ERROR] Error in ensureCustomerSession middleware:', error);
        return res.redirect('/customer/login');
    }
};

// Middleware untuk mendapatkan pengaturan aplikasi
const getAppSettings = (req, res, next) => {
    req.appSettings = {
        companyHeader: getSetting('company_header', 'ISP Monitor'),
        company_slogan: getSetting('company_slogan', ''),
        company_website: getSetting('company_website', ''),
        invoice_notes: getSetting('invoice_notes', ''),
        footerInfo: getSetting('footer_info', ''),
        logoFilename: getSetting('logo_filename', 'logo.png'),
        payment_bank_name: getSetting('payment_bank_name', 'BCA'),
        payment_account_number: getSetting('payment_account_number', '1234567890'),
        payment_account_holder: getSetting('payment_account_holder', 'MediaTech Digital'),
        payment_cash_address: getSetting('payment_cash_address', 'Jl. Contoh No. 123'),
        payment_cash_hours: getSetting('payment_cash_hours', '08:00 - 17:00'),
        contact_whatsapp: getSetting('contact_whatsapp', '081947215703'),
        contact_phone: getSetting('contact_phone', '0812-3456-7890'),
        contact_email: getSetting('contact_email', ''),
        contact_address: getSetting('contact_address', '')
    };
    next();
};

// Dashboard Billing Customer
router.get('/dashboard', ensureCustomerSession, getAppSettings, async (req, res) => {
    try {
        const username = req.session.customer_username;
        const phone = req.session.customer_phone || req.session.phone;

        if (!username) {
            return res.redirect('/customer/login');
        }

        // Handle temporary customer (belum ada di billing)
        if (username.startsWith('temp_')) {
            console.log(`📋 [BILLING_DASHBOARD] Temporary customer detected: ${username}, phone: ${phone}`);

            // Render dashboard dengan data kosong untuk customer tanpa billing
            return res.render('customer/billing/dashboard', {
                title: 'Dashboard Billing',
                customer: null,
                invoices: [],
                payments: [],
                stats: {
                    totalInvoices: 0,
                    paidInvoices: 0,
                    unpaidInvoices: 0,
                    overdueInvoices: 0,
                    totalPaid: 0,
                    totalUnpaid: 0
                },
                appSettings: req.appSettings,
                phone: phone
            });
        }

        const customer = await billingManager.getCustomerByUsername(username);
        if (!customer) {
            // Jika tidak ditemukan berdasarkan username, coba cari berdasarkan phone
            if (phone) {
                const customerByPhone = await billingManager.getCustomerByPhone(phone);
                if (!customerByPhone) {
                    console.log(`⚠️ [BILLING_DASHBOARD] Customer not found for username: ${username} or phone: ${phone}, treating as no billing data`);

                    // Render dashboard dengan data kosong
                    return res.render('customer/billing/dashboard', {
                        title: 'Dashboard Billing',
                        customer: null,
                        invoices: [],
                        payments: [],
                        stats: {
                            totalInvoices: 0,
                            paidInvoices: 0,
                            unpaidInvoices: 0,
                            overdueInvoices: 0,
                            totalPaid: 0,
                            totalUnpaid: 0
                        },
                        appSettings: req.appSettings,
                        phone: phone
                    });
                }
            }

            return res.status(404).render('error', {
                message: 'Pelanggan tidak ditemukan',
                error: 'Terjadi kesalahan. Silakan coba lagi.',
                appSettings: req.appSettings,
                req: req
            });
        }

        const invoices = await billingManager.getInvoices(username);
        const payments = await billingManager.getPayments();

        // Filter payments untuk customer ini
        const customerPayments = payments.filter(payment => {
            return invoices.some(invoice => invoice.id === payment.invoice_id);
        });

        // Ambil riwayat laporan gangguan berdasarkan nomor telepon customer
        let troubleReports = [];
        try {
            const { getTroubleReportsByPhone } = require('../config/troubleReport');
            troubleReports = getTroubleReportsByPhone(customer.phone) || [];
        } catch (e) {
            logger.warn('Unable to load trouble reports for customer dashboard:', e.message);
        }

        // Hitung statistik customer
        const totalInvoices = invoices.length;
        const paidInvoices = invoices.filter(inv => inv.status === 'paid').length;
        const unpaidInvoices = invoices.filter(inv => inv.status === 'unpaid').length;
        const overdueInvoices = invoices.filter(inv =>
            inv.status === 'unpaid' && new Date(inv.due_date) < new Date()
        ).length;
        const totalPaid = invoices
            .filter(inv => inv.status === 'paid')
            .reduce((sum, inv) => sum + parseFloat(inv.amount), 0);
        const totalUnpaid = invoices
            .filter(inv => inv.status === 'unpaid')
            .reduce((sum, inv) => sum + parseFloat(inv.amount), 0);

        res.render('customer/billing/dashboard', {
            title: 'Dashboard Billing',
            customer,
            invoices: invoices.slice(0, 5), // 5 tagihan terbaru
            payments: customerPayments.slice(0, 5), // 5 pembayaran terbaru
            troubleReports: troubleReports.slice(-5), // 5 laporan terbaru
            stats: {
                totalInvoices,
                paidInvoices,
                unpaidInvoices,
                overdueInvoices,
                totalPaid,
                totalUnpaid
            },
            appSettings: req.appSettings
        });
    } catch (error) {
        logger.error('Error loading customer billing dashboard:', error);
        res.status(500).render('error', {
            message: 'Error loading billing dashboard',
            error: error.message,
            appSettings: req.appSettings
        });
    }
});

// Halaman Tagihan Customer
router.get('/invoices', ensureCustomerSession, getAppSettings, async (req, res) => {
    try {
        const username = req.session.customer_username;
        const phone = req.session.customer_phone || req.session.phone;
        if (!username) {
            return res.redirect('/customer/login');
        }

        let customer = null;
        let invoices = [];

        // Handle temporary customer (belum ada di billing)
        if (username.startsWith('temp_') && phone) {
            console.log(`📋 [INVOICES] Temporary customer detected: ${username}, phone: ${phone}`);

            // For temporary customers, try to find customer by phone
            try {
                customer = await billingManager.getCustomerByPhone(phone);
                if (customer) {
                    console.log(`✅ [INVOICES] Found customer by phone for temp customer: ${username}`);
                    // Get invoices for this customer
                    invoices = await billingManager.getInvoicesByCustomer(customer.id);
                } else {
                    console.log(`⚠️ [INVOICES] No customer found by phone for temp customer: ${username}`);
                    // Render invoices page with empty data for temporary customer
                    return res.render('customer/billing/invoices', {
                        title: 'Tagihan Saya',
                        customer: {
                            id: null,
                            username: username,
                            name: 'Pelanggan Sementara',
                            phone: phone,
                            address: 'Alamat belum diatur',
                            email: null,
                            package_id: null
                        },
                        invoices: [],
                        appSettings: req.appSettings
                    });
                }
            } catch (customerError) {
                console.error(`❌ [INVOICES] Error getting customer by phone:`, customerError);
            }
        } else {
            // For non-temporary customers, get by username
            customer = await billingManager.getCustomerByUsername(username);
            if (customer) {
                invoices = await billingManager.getInvoices(username);
            }
        }

        if (!customer) {
            return res.status(404).render('error', {
                message: 'Pelanggan tidak ditemukan',
                error: 'Terjadi kesalahan. Silakan coba lagi.',
                appSettings: req.appSettings,
                req: req
            });
        }

        res.render('customer/billing/invoices', {
            title: 'Tagihan Saya',
            customer,
            invoices,
            appSettings: req.appSettings
        });
    } catch (error) {
        logger.error('Error loading customer invoices:', error);
        res.status(500).render('error', {
            message: 'Error loading invoices',
            error: error.message,
            appSettings: req.appSettings
        });
    }
});

// Detail Tagihan Customer
router.get('/invoices/:id', ensureCustomerSession, getAppSettings, async (req, res) => {
    try {
        const username = req.session.customer_username;
        const phone = req.session.customer_phone || req.session.phone;
        if (!username) {
            return res.redirect('/customer/login');
        }

        const { id } = req.params;
        const invoice = await billingManager.getInvoiceById(id);

        if (!invoice) {
            return res.status(404).render('error', {
                message: 'Tagihan tidak ditemukan',
                error: 'Terjadi kesalahan. Silakan coba lagi.',
                appSettings: req.appSettings,
                req: req
            });
        }

        // Handle temporary customer (belum ada di billing)
        if (username.startsWith('temp_') && phone) {
            console.log(`📋 [INVOICE_DETAIL] Temporary customer detected: ${username}, phone: ${phone}`);

            // For temporary customers, try to find customer by phone and check if invoice belongs to them
            try {
                const billingManager = require('../config/billing');
                const customerByPhone = await billingManager.getCustomerByPhone(phone);

                if (customerByPhone && invoice.customer_id === customerByPhone.id) {
                    console.log(`✅ [INVOICE_DETAIL] Invoice matches customer by phone for temp customer: ${username}`);

                    const payments = await billingManager.getPayments(id);

                    return res.render('customer/billing/invoice-detail', {
                        title: `Tagihan ${invoice.invoice_number}`,
                        invoice,
                        payments,
                        appSettings: req.appSettings
                    });
                } else {
                    console.log(`❌ [INVOICE_DETAIL] Invoice doesn't match customer by phone for temp customer: ${username}`);
                }
            } catch (customerError) {
                console.error(`❌ [INVOICE_DETAIL] Error checking customer by phone:`, customerError);
            }

            // If we reach here, access is denied
            return res.status(403).render('error', {
                message: 'Akses ditolak',
                error: `Session username: "${username}" (temporary) tidak cocok dengan invoice customer`,
                appSettings: req.appSettings,
                req: req
            });
        }

        // Pastikan tagihan milik customer yang login (for non-temporary customers)
        if (invoice.customer_username !== username) {
            return res.status(403).render('error', {
                message: 'Akses ditolak',
                error: `Session username: "${username}" tidak cocok dengan invoice customer_username: "${invoice.customer_username}"`,
                appSettings: req.appSettings,
                req: req
            });
        }

        const payments = await billingManager.getPayments(id);

        res.render('customer/billing/invoice-detail', {
            title: `Tagihan ${invoice.invoice_number}`,
            invoice,
            payments,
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

// Halaman Riwayat Pembayaran Customer
router.get('/payments', ensureCustomerSession, getAppSettings, async (req, res) => {
    try {
        const username = req.session.customer_username;
        if (!username) {
            return res.redirect('/customer/login');
        }

        const customer = await billingManager.getCustomerByUsername(username);
        if (!customer) {
            return res.status(404).render('error', {
                message: 'Pelanggan tidak ditemukan',
                error: 'Terjadi kesalahan. Silakan coba lagi.',
                appSettings: req.appSettings,
                req: req
            });
        }

        const invoices = await billingManager.getInvoices(username);
        const allPayments = await billingManager.getPayments();

        // Filter payments untuk customer ini
        const customerPayments = allPayments.filter(payment => {
            return invoices.some(invoice => invoice.id === payment.invoice_id);
        });

        res.render('customer/billing/payments', {
            title: 'Riwayat Pembayaran',
            customer,
            payments: customerPayments,
            appSettings: req.appSettings
        });
    } catch (error) {
        logger.error('Error loading customer payments:', error);
        res.status(500).render('error', {
            message: 'Error loading payments',
            error: error.message,
            appSettings: req.appSettings
        });
    }
});

// Halaman Profil Customer
router.get('/profile', ensureCustomerSession, getAppSettings, async (req, res) => {
    try {
        const username = req.session.customer_username;
        const phone = req.session.customer_phone || req.session.phone;
        if (!username) {
            return res.redirect('/customer/login');
        }

        let customer = null;

        // Handle temporary customer (belum ada di billing)
        if (username.startsWith('temp_') && phone) {
            console.log(`📋 [PROFILE] Temporary customer detected: ${username}, phone: ${phone}`);

            // For temporary customers, try to find customer by phone
            try {
                customer = await billingManager.getCustomerByPhone(phone);
                if (customer) {
                    console.log(`✅ [PROFILE] Found customer by phone for temp customer: ${username}`);
                } else {
                    console.log(`⚠️ [PROFILE] No customer found by phone for temp customer: ${username}`);
                    // Render profile with minimal data for temporary customer
                    const packages = await billingManager.getPackages();

                    return res.render('customer/profile/profile', {
                        title: 'Profil Saya',
                        customer: {
                            id: null,
                            username: username,
                            name: 'Pelanggan Sementara',
                            phone: phone,
                            address: 'Alamat belum diatur',
                            email: null,
                            package_id: null
                        },
                        packages,
                        appSettings: req.appSettings
                    });
                }
            } catch (customerError) {
                console.error(`❌ [PROFILE] Error getting customer by phone:`, customerError);
            }
        } else {
            // For non-temporary customers, get by username
            customer = await billingManager.getCustomerByUsername(username);
        }

        if (!customer) {
            return res.status(404).render('error', {
                message: 'Pelanggan tidak ditemukan',
                error: 'Terjadi kesalahan. Silakan coba lagi.',
                appSettings: req.appSettings,
                req: req
            });
        }

        const packages = await billingManager.getPackages();

        res.render('customer/profile/profile', {
            title: 'Profil Saya',
            customer,
            packages,
            appSettings: req.appSettings
        });
    } catch (error) {
        logger.error('Error loading customer profile:', error);
        res.status(500).render('error', {
            message: 'Error loading profile',
            error: error.message,
            appSettings: req.appSettings
        });
    }
});

// POST: Update Customer Contact Profile (Phone E.164 & Address)
router.post('/api/profile/update', ensureCustomerSession, async (req, res) => {
    try {
        const { validatePhone, generatePhoneVariants } = require('../utils/phone');
        const sessionPhone = req.session.customer_phone || req.session.phone;
        const username = req.session.customer_username;
        let customer = username ? await billingManager.getCustomerByUsername(username) : null;
        if (!customer && sessionPhone) {
            customer = await billingManager.getCustomerByPhone(sessionPhone);
        }
        if (!customer || customer.isTemporary) {
            return res.status(404).json({ success: false, message: 'Data pelanggan tidak ditemukan.' });
        }

        const phoneCheck = validatePhone(req.body.phone, req.body.phone_country_code || customer.phone_country_code || 'ID');
        if (!phoneCheck.valid) {
            return res.status(400).json({ success: false, message: phoneCheck.message });
        }

        const variants = generatePhoneVariants(phoneCheck.e164, phoneCheck.country);
        const dup = await new Promise((resolve, reject) => {
            billingManager.db.get(
                `SELECT id FROM customers WHERE phone IN (${variants.map(() => '?').join(',')}) AND id != ? LIMIT 1`,
                [...variants, customer.id],
                (e, r) => (e ? reject(e) : resolve(r))
            );
        });
        if (dup) {
            return res.status(400).json({ success: false, message: 'Nomor telepon tersebut sudah digunakan pelanggan lain.' });
        }

        const newAddress = req.body.address !== undefined ? String(req.body.address).trim() : customer.address;
        await billingManager.updateCustomerById(customer.id, {
            phone: phoneCheck.e164,
            phone_country_code: phoneCheck.country,
            address: newAddress
        });

        req.session.phone = phoneCheck.e164;
        req.session.customer_phone = phoneCheck.e164;
        if (req.session.customer) req.session.customer.phone = phoneCheck.e164;
        res.json({ success: true, phone: phoneCheck.e164, country: phoneCheck.country });
    } catch (error) {
        logger.error('Error updating customer profile:', error);
        res.status(500).json({ success: false, message: 'Gagal memperbarui profil pelanggan.' });
    }
});

// API Routes untuk AJAX
router.get('/api/invoices', async (req, res) => {
    try {
        const username = req.session.customer_username;
        if (!username) {
            return res.status(401).json({ error: 'Unauthorized' });
        }

        const invoices = await billingManager.getInvoices(username);
        res.json(invoices);
    } catch (error) {
        logger.error('Error getting customer invoices API:', error);
        res.status(500).json({ error: error.message });
    }
});

router.get('/api/payments', async (req, res) => {
    try {
        const username = req.session.customer_username;
        if (!username) {
            return res.status(401).json({ error: 'Unauthorized' });
        }

        const invoices = await billingManager.getInvoices(username);
        const allPayments = await billingManager.getPayments();

        // Filter payments untuk customer ini
        const customerPayments = allPayments.filter(payment => {
            return invoices.some(invoice => invoice.id === payment.invoice_id);
        });

        res.json(customerPayments);
    } catch (error) {
        logger.error('Error getting customer payments API:', error);
        res.status(500).json({ error: error.message });
    }
});

router.get('/api/profile', async (req, res) => {
    try {
        const username = req.session.customer_username;
        if (!username) {
            return res.status(401).json({ error: 'Unauthorized' });
        }

        const customer = await billingManager.getCustomerByUsername(username);
        if (!customer) {
            return res.status(404).json({ error: 'Customer not found' });
        }

        const safeCustomer = { ...customer };
        delete safeCustomer.password;
        delete safeCustomer.otp_code;
        delete safeCustomer.otp_expires_at;
        delete safeCustomer.wa_otp_code;
        delete safeCustomer.wa_otp_expires;

        res.json(safeCustomer);
    } catch (error) {
        logger.error('Error getting customer profile API:', error);
        res.status(500).json({ error: 'Failed to load profile' });
    }
});

// Download Invoice PDF (placeholder)
router.get('/invoices/:id/download', getAppSettings, async (req, res) => {
    try {
        const username = req.session.customer_username;
        const phone = req.session.customer_phone || req.session.phone;
        if (!username) {
            return res.redirect('/customer/login');
        }

        const { id } = req.params;
        const invoice = await billingManager.getInvoiceById(id);

        let isOwner = Boolean(invoice && invoice.customer_username === username);
        if (invoice && !isOwner && username.startsWith('temp_') && phone) {
            const cust = await billingManager.getCustomerByPhone(phone);
            if (cust && Number(cust.id) === Number(invoice.customer_id)) {
                isOwner = true;
            }
        }

        if (!invoice || !isOwner) {
            return res.status(404).render('error', {
                message: 'Tagihan tidak ditemukan',
                error: 'Terjadi kesalahan. Silakan coba lagi.',
                appSettings: req.appSettings,
                req: req
            });
        }

        // TODO: Implement PDF generation
        res.json({
            success: true,
            message: 'Fitur download PDF akan segera tersedia',
            invoice_number: invoice.invoice_number
        });
    } catch (error) {
        logger.error('Error downloading invoice:', error);
        res.status(500).json({ error: error.message });
    }
});

// Print Invoice
router.get('/invoices/:id/print', ensureCustomerSession, getAppSettings, async (req, res) => {
    try {
        const username = req.session.customer_username;
        const phone = req.session.customer_phone || req.session.phone;
        console.log(`📄 [PRINT] Print request - username: ${username}, phone: ${phone}, invoice_id: ${req.params.id}`);

        if (!username) {
            console.log(`❌ [PRINT] No customer_username in session`);
            return res.redirect('/customer/login');
        }

        const { id } = req.params;
        const invoice = await billingManager.getInvoiceById(id);

        console.log(`📄 [PRINT] Invoice found:`, invoice ? {
            id: invoice.id,
            customer_username: invoice.customer_username,
            invoice_number: invoice.invoice_number,
            status: invoice.status
        } : 'null');

        if (!invoice) {
            console.log(`❌ [PRINT] Invoice not found`);
            return res.status(404).render('error', {
                message: 'Tagihan tidak ditemukan',
                error: 'Terjadi kesalahan. Silakan coba lagi.',
                appSettings: req.appSettings,
                req: req
            });
        }

        // Handle temporary customer (belum ada di billing)
        if (username.startsWith('temp_') && phone) {
            console.log(`📋 [PRINT] Temporary customer detected: ${username}, phone: ${phone}`);

            // For temporary customers, try to find customer by phone and check if invoice belongs to them
            try {
                const billingManager = require('../config/billing');
                const customerByPhone = await billingManager.getCustomerByPhone(phone);

                if (customerByPhone && invoice.customer_id === customerByPhone.id) {
                    console.log(`✅ [PRINT] Invoice matches customer by phone for temp customer: ${username}`);

                    const payments = await billingManager.getPayments(id);

                    if (await require('../services/invoicePdfService').send(req, res, [invoice])) return;
                    return res.render('customer/billing/invoice-print', {
                        title: `Print Tagihan ${invoice.invoice_number}`,
                        invoice,
                        payments,
                        appSettings: req.appSettings
                    });
                } else {
                    console.log(`❌ [PRINT] Invoice doesn't match customer by phone for temp customer: ${username}`);
                }
            } catch (customerError) {
                console.error(`❌ [PRINT] Error checking customer by phone:`, customerError);
            }

            // If we reach here, access is denied
            console.log(`❌ [PRINT] Access denied for temp customer - invoice.customer_username: ${invoice?.customer_username}, session username: ${username}`);
            return res.status(404).render('error', {
                message: 'Tagihan tidak ditemukan',
                error: 'Terjadi kesalahan. Silakan coba lagi.',
                appSettings: req.appSettings,
                req: req
            });
        }

        if (invoice.customer_username !== username) {
            console.log(`❌ [PRINT] Access denied - invoice.customer_username: ${invoice?.customer_username}, session username: ${username}`);
            return res.status(404).render('error', {
                message: 'Tagihan tidak ditemukan',
                error: 'Terjadi kesalahan. Silakan coba lagi.',
                appSettings: req.appSettings,
                req: req
            });
        }

        const payments = await billingManager.getPayments(id);

        if (await require('../services/invoicePdfService').send(req, res, [invoice])) return;
        res.render('customer/billing/invoice-print', {
            title: `Print Tagihan ${invoice.invoice_number}`,
            invoice,
            payments,
            appSettings: req.appSettings
        });
    } catch (error) {
        logger.error('Error printing invoice:', error);
        res.status(500).render('error', {
            message: 'Error printing invoice',
            error: error.message,
            appSettings: req.appSettings
        });
    }
});

// Get available payment methods for customer
router.get('/api/payment-methods', async (req, res) => {
    try {
        const username = req.session.customer_username;
        if (!username) {
            return res.status(401).json({
                success: false,
                message: 'Unauthorized'
            });
        }

        const PaymentGatewayManager = require('../config/paymentGateway');
        const paymentGateway = new PaymentGatewayManager();

        const methods = await paymentGateway.getAvailablePaymentMethods();

        res.json({
            success: true,
            methods: methods
        });
    } catch (error) {
        logger.error('Error getting payment methods:', error);
        res.status(500).json({
            success: false,
            message: 'Error getting payment methods',
            error: error.message
        });
    }
});

// Create online payment for customer
router.post('/create-payment', async (req, res) => {
    try {
        const username = req.session.customer_username;
        if (!username) {
            return res.status(401).json({
                success: false,
                message: 'Unauthorized'
            });
        }

        const { invoice_id, gateway, method } = req.body;

        // Process customer payment request

        if (!invoice_id) {
            return res.status(400).json({
                success: false,
                message: 'Invoice ID is required'
            });
        }

        // Get invoice and verify ownership
        const invoice = await billingManager.getInvoiceById(invoice_id);
        if (!invoice) {
            return res.status(404).json({
                success: false,
                message: 'Invoice not found'
            });
        }

        // Handle temporary customer (belum ada di billing)
        if (username.startsWith('temp_')) {
            const phone = req.session.customer_phone || req.session.phone;
            if (phone) {
                try {
                    const billingManager = require('../config/billing');
                    const customerByPhone = await billingManager.getCustomerByPhone(phone);

                    if (customerByPhone && invoice.customer_id === customerByPhone.id) {
                        console.log(`✅ [PAYMENT] Invoice matches customer by phone for temp customer: ${username}`);
                        // Allow the payment to proceed
                    } else {
                        return res.status(403).json({
                            success: false,
                            message: 'Access denied - invoice does not match your account'
                        });
                    }
                } catch (customerError) {
                    console.error(`❌ [PAYMENT] Error checking customer by phone:`, customerError);
                    return res.status(403).json({
                        success: false,
                        message: 'Access denied'
                    });
                }
            } else {
                return res.status(403).json({
                    success: false,
                    message: 'Access denied - no phone number in session'
                });
            }
        } else {
            // For non-temporary customers, check username match
            if (invoice.customer_username !== username) {
                return res.status(403).json({
                    success: false,
                    message: 'Access denied'
                });
            }
        }

        if (invoice.status === 'paid') {
            return res.status(400).json({
                success: false,
                message: 'Invoice sudah dibayar'
            });
        }

        // Note: Tripay minimum amount validation removed for production
        // In production mode, Tripay doesn't have minimum amount restriction

        // Create online payment with specific method for Tripay
        const result = await billingManager.createOnlinePaymentWithMethod(invoice_id, gateway, method);

        logger.info(`Customer ${username} created payment for invoice ${invoice_id} using ${gateway}${method && method !== 'all' ? ' - ' + method : ''}`);

        // Untuk Tripay yang memiliki QRIS / VA / Kode Bayar, arahkan ke halaman checkout internal portal customer (tanpa redirect ke tripay.co.id)
        const pd = result && result.payment_data ? result.payment_data : null;
        const canRenderOnSite = Boolean(
            String(gateway || '').toLowerCase() === 'tripay'
            && pd
            && (pd.qr_url || pd.qr_string || pd.qr_data || pd.pay_code)
            && (result.token || result.order_id)
        );
        const responseData = {
            ...result,
            local_checkout_url: canRenderOnSite
                ? `/customer/billing/checkout/${encodeURIComponent(result.token || result.order_id)}`
                : null
        };

        res.json({
            success: true,
            message: 'Payment created successfully',
            data: responseData
        });
    } catch (error) {
        console.error(`[CUSTOMER_PAYMENT] Error:`, error);
        logger.error('Error creating customer payment:', error);
        res.status(500).json({
            success: false,
            message: error.message || 'Failed to create payment'
        });
    }
});

// GET: Halaman Checkout Tripay On-Site di dalam Portal Customer (tanpa redirect ke tripay.co.id)
router.get('/checkout/:ref', ensureCustomerSession, getAppSettings, async (req, res) => {
    try {
        const ref = String(req.params.ref || '').trim();
        const username = req.session.customer_username;
        const phone = req.session.customer_phone || req.session.phone;

        if (!ref) {
            return res.redirect('/customer/billing/invoices');
        }

        const tx = await new Promise((resolve, reject) => {
            billingManager.db.get(
                `SELECT * FROM payment_gateway_transactions
                 WHERE token = ? OR order_id = ?
                 ORDER BY id DESC LIMIT 1`,
                [ref, ref],
                (err, row) => (err ? reject(err) : resolve(row || null))
            );
        });

        if (!tx) {
            return res.status(404).render('error', {
                message: 'Transaksi Tidak Ditemukan',
                error: 'Data pembayaran tidak ditemukan atau sudah kedaluwarsa.',
                appSettings: req.appSettings
            });
        }

        const invoice = await billingManager.getInvoiceById(tx.invoice_id);
        let isOwner = Boolean(invoice && username && invoice.customer_username === username);
        if (invoice && !isOwner && phone) {
            const customerByPhone = await billingManager.getCustomerByPhone(phone);
            if (customerByPhone && Number(customerByPhone.id) === Number(invoice.customer_id)) {
                isOwner = true;
            }
        }

        if (!invoice || !isOwner) {
            return res.status(403).render('error', {
                message: 'Akses Ditolak',
                error: 'Tagihan ini bukan milik akun Anda.',
                appSettings: req.appSettings
            });
        }

        if (String(invoice.status || '').toLowerCase() === 'paid') {
            return res.redirect(`/customer/billing/invoices/${invoice.id}?paid=1`);
        }

        let paymentData = null;
        if (tx.payment_data) {
            try {
                paymentData = typeof tx.payment_data === 'string' ? JSON.parse(tx.payment_data) : tx.payment_data;
            } catch (_) {
                paymentData = null;
            }
        }

        if (!paymentData || !(paymentData.qr_url || paymentData.qr_string || paymentData.qr_data || paymentData.pay_code)) {
            if (tx.payment_url) return res.redirect(tx.payment_url);
            return res.redirect(`/customer/billing/invoices/${invoice.id}`);
        }

        return res.render('public/tripay-checkout', {
            invoice,
            transaction: tx,
            paymentData,
            appSettings: req.appSettings,
            backUrl: `/customer/billing/invoices/${invoice.id}`,
            backLabel: 'Kembali ke Detail Tagihan',
            checkStatusUrl: `/customer/billing/api/payment-status/${invoice.id}`,
            successRedirectUrl: `/customer/billing/invoices/${invoice.id}?paid=1`
        });
    } catch (error) {
        logger.error('Error loading customer on-site Tripay checkout:', error);
        return res.status(500).render('error', {
            message: 'Gagal Memuat Halaman Pembayaran',
            error: 'Terjadi kesalahan saat memuat rincian pembayaran.',
            appSettings: req.appSettings
        });
    }
});

// API: Cek Status Pembayaran Tagihan (untuk auto-polling di halaman checkout on-site)
router.get('/api/payment-status/:invoice_id', ensureCustomerSession, async (req, res) => {
    try {
        const { invoice_id } = req.params;
        const username = req.session.customer_username;
        const phone = req.session.customer_phone || req.session.phone;

        const invoice = await billingManager.getInvoiceById(invoice_id);
        let isOwner = Boolean(invoice && username && invoice.customer_username === username);
        if (invoice && !isOwner && phone) {
            const customerByPhone = await billingManager.getCustomerByPhone(phone);
            if (customerByPhone && Number(customerByPhone.id) === Number(invoice.customer_id)) {
                isOwner = true;
            }
        }
        if (!invoice || !isOwner) {
            return res.status(403).json({ success: false, message: 'Akses ditolak' });
        }

        const status = String(invoice.status || '').toLowerCase();
        return res.json({
            success: true,
            paid: status === 'paid',
            status
        });
    } catch (error) {
        logger.error('Error checking customer payment status:', error);
        return res.status(500).json({ success: false, message: 'Gagal memeriksa status pembayaran' });
    }
});

// GET: Form Konfirmasi Pembayaran
router.get('/confirm-payment/:invoice_id', ensureCustomerSession, getAppSettings, async (req, res) => {
    try {
        const username = req.session.customer_username;
        const phone = req.session.customer_phone || req.session.phone;
        const { invoice_id } = req.params;
        
        const invoice = await billingManager.getInvoiceById(invoice_id);
        let isOwner = Boolean(invoice && username && invoice.customer_username === username);
        if (invoice && !isOwner && phone) {
            const customerByPhone = await billingManager.getCustomerByPhone(phone);
            if (customerByPhone && Number(customerByPhone.id) === Number(invoice.customer_id)) {
                isOwner = true;
            }
        }

        if (!invoice || !isOwner) {
            return res.status(403).render('error', {
                message: 'Akses ditolak',
                error: 'Tagihan tidak ditemukan atau bukan milik Anda.',
                appSettings: req.appSettings
            });
        }

        if (invoice.status === 'paid') {
            return res.redirect(`/customer/billing/invoices/${invoice_id}`);
        }

        const collectors = await new Promise((resolve, reject) => {
            const sqlite3 = require('sqlite3').verbose();
            const db = new sqlite3.Database(path.join(__dirname, '../data/billing.db'));
            db.all('SELECT id, name FROM collectors WHERE status = "active" ORDER BY name', (err, rows) => {
                db.close();
                if (err) reject(err);
                else resolve(rows || []);
            });
        });

        res.render('customer/billing/confirm-payment', {
            title: 'Konfirmasi Pembayaran',
            invoice,
            collectors,
            appSettings: req.appSettings
        });
    } catch (error) {
        logger.error('Error loading confirm payment page:', error);
        res.status(500).render('error', {
            message: 'Error loading page',
            error: 'Terjadi kesalahan saat memuat halaman konfirmasi.',
            appSettings: req.appSettings
        });
    }
});

// POST: Submit Konfirmasi Pembayaran
router.post('/confirm-payment', ensureCustomerSession, getAppSettings, uploadProof.single('proof_image'), async (req, res) => {
    try {
        const username = req.session.customer_username;
        const phone = req.session.customer_phone || req.session.phone;
        const { invoice_id, payment_method, collector_id, amount_paid, payment_date, bank_name, notes } = req.body;
        
        let customer = await billingManager.getCustomerByUsername(username);
        
        // Handle temp customer
        if (!customer && username && username.startsWith('temp_') && phone) {
            customer = await billingManager.getCustomerByPhone(phone);
        }

        const invoice = await billingManager.getInvoiceById(invoice_id);

        if (!invoice) {
            if (req.file?.path) require('fs').unlink(req.file.path, () => {});
            return res.status(404).render('error', {
                message: 'Tagihan tidak ditemukan',
                error: 'Data tagihan tidak valid.',
                appSettings: req.appSettings
            });
        }
        if (!customer || Number(invoice.customer_id) !== Number(customer.id)) {
            if (req.file?.path) require('fs').unlink(req.file.path, () => {});
            return res.status(403).render('error', {
                message: 'Akses ditolak',
                error: 'Tagihan bukan milik akun Anda.',
                appSettings: req.appSettings
            });
        }
        const paidNum = parseFloat(amount_paid);
        if (isNaN(paidNum) || paidNum <= 0) {
            if (req.file?.path) require('fs').unlink(req.file.path, () => {});
            return res.status(400).render('error', {
                message: 'Nominal tidak valid',
                error: 'Jumlah pembayaran harus lebih besar dari 0.',
                appSettings: req.appSettings
            });
        }

        const confirmationData = {
            invoice_id,
            customer_id: customer.id,
            payment_method,
            collector_id: payment_method === 'collector' ? collector_id : null,
            amount_paid: paidNum,
            payment_date,
            bank_name: payment_method === 'transfer' ? bank_name : null,
            proof_image: req.file ? req.file.filename : null,
            notes
        };

        await billingManager.createPaymentConfirmation(confirmationData);

        // Notifikasi Admin
        try {
            const adminNotificationService = require('../services/adminNotificationService');
            await adminNotificationService.addNotification(
                'payment_confirmation',
                'Konfirmasi Pembayaran Baru',
                `Pelanggan ${customer.name} mengirim konfirmasi pembayaran untuk invoice ${invoice.invoice_number} sebesar Rp ${paidNum.toLocaleString('id-ID')}`
            );
        } catch (e) {
            logger.warn('Failed to send admin notification for payment confirmation:', e.message);
        }

        res.render('customer/billing/confirm-success', {
            title: 'Konfirmasi Terkirim',
            appSettings: req.appSettings
        });
    } catch (error) {
        logger.error('Error submitting payment confirmation:', error);
        res.status(500).render('error', {
            message: 'Gagal mengirim konfirmasi',
            error: 'Terjadi kesalahan saat mengirim konfirmasi pembayaran.',
            appSettings: req.appSettings
        });
    }
});

module.exports = router; 