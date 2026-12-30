const { localDate } = require('../utils/billingPeriod');
const invoiceBalance = require('../services/invoiceBalance');
const express = require('express');
const router = express.Router();
const logger = require('../config/logger');
const { adminAuth } = require('./adminAuth');
const { getSettingsWithCache } = require('../config/settingsManager');

// Wrapper for settings
const getAppSettings = async (req, res, next) => {
    try {
        req.appSettings = await getSettingsWithCache();
        next();
    } catch (err) {
        req.appSettings = {};
        next();
    }
};

router.use(adminAuth);
router.use(getAppSettings);

const billingManager = require('../config/billing');
const financeService = require('../services/financeService');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const whatsappNotificationManager = require('../config/whatsapp-notifications');

// Configure multer for payment receipts
const receiptStorage = multer.diskStorage({
    destination: function (req, file, cb) {
        const uploadPath = path.join(__dirname, '../private_uploads/receipts');
        if (!fs.existsSync(uploadPath)) {
            fs.mkdirSync(uploadPath, { recursive: true });
        }
        cb(null, uploadPath);
    },
    filename: function (req, file, cb) {
        const uniqueSuffix = Date.now() + '-' + Math.round(Math.random() * 1E9);
        const ext = path.extname(file.originalname).toLowerCase();
        cb(null, 'receipt-' + uniqueSuffix + ext);
    }
});

const uploadReceipt = multer({
    storage: receiptStorage,
    limits: { fileSize: 5 * 1024 * 1024 }, // 5MB limit
    fileFilter: (req, file, cb) => {
        if (file.mimetype.startsWith('image/')) {
            cb(null, true);
        } else {
            cb(new Error('Hanya file gambar yang diperbolehkan!'), false);
        }
    }
});

// Configure multer for expense proofs
const expenseStorage = multer.diskStorage({
    destination: function (req, file, cb) {
        const uploadPath = path.join(__dirname, '../private_uploads/expenses');
        if (!fs.existsSync(uploadPath)) {
            fs.mkdirSync(uploadPath, { recursive: true });
        }
        cb(null, uploadPath);
    },
    filename: function (req, file, cb) {
        const uniqueSuffix = Date.now() + '-' + Math.round(Math.random() * 1E9);
        const ext = path.extname(file.originalname).toLowerCase();
        cb(null, 'expense-' + uniqueSuffix + ext);
    }
});

const uploadExpenseProof = multer({
    storage: expenseStorage,
    limits: { fileSize: 5 * 1024 * 1024 }, // 5MB limit
    fileFilter: (req, file, cb) => {
        if (file.mimetype.startsWith('image/')) {
            cb(null, true);
        } else {
            cb(new Error('Hanya file gambar yang diperbolehkan!'), false);
        }
    }
});

// 1. Dashboard Finance
router.get('/', async (req, res) => {
    try {
        const stats = {
            totalIncome: await billingManager.getTotalRevenue(),
            totalExpense: (await billingManager.getExpenses(null, null)).reduce((sum, e) => sum + e.amount, 0),
            totalOutstanding: (await billingManager.getAllInvoices()).filter(i => i.status.toLowerCase() === 'unpaid').reduce((sum, i) => sum + i.amount, 0)
        };
        stats.netProfit = stats.totalIncome - stats.totalExpense;

        // Fetch chart data
        const chartData = await financeService.getFinancialChartData(6);

        res.render('admin/finance/dashboard', { 
            title: 'Dashboard Finance', 
            stats, 
            chartData,
            appSettings: req.appSettings 
        });
    } catch (err) {
        res.render('admin/finance/dashboard', { 
            title: 'Dashboard Finance', 
            stats: { totalIncome:0, totalExpense:0, totalOutstanding:0, netProfit:0 }, 
            chartData: { main: [], categories: [] },
            appSettings: req.appSettings 
        });
    }
});

// 2. Manajemen Invoice (Full View)
router.get('/invoices', async (req, res) => {
    try {
        // Fetch all data for client-side rendering
        const invoices = await financeService.getAllInvoicesExtended();
        const packages = await billingManager.getPackages();
        const collectors = await billingManager.getCollectors();
        const coverageAreas = await billingManager.getCoverageAreas();
        const dbService = require('../services/dbService');
        const admins = await dbService.dbAll("SELECT id, username as name FROM admins ORDER BY username ASC");
        
        res.render('admin/finance/invoices', { 
            title: 'Manajemen Invoice', 
            invoices: invoices,
            packages: packages,
            collectors: collectors,
            coverageAreas: coverageAreas,
            admins: admins,
            appSettings: req.appSettings 
        });
    } catch (err) {
        logger.error('[FINANCE] Error loading invoices page:', err);
        res.render('admin/finance/invoices', { 
            title: 'Manajemen Invoice', 
            invoices: [], 
            packages: [], 
            collectors: [],
            coverageAreas: [],
            admins: [],
            appSettings: req.appSettings 
        });
    }
});

// 3. Laporan Kolektor
router.get('/collector-reports', async (req, res) => {
    const dbService = require('../services/dbService');
    try {
        const collectors = await dbService.dbAll('SELECT id, name FROM collectors ORDER BY name ASC');
        res.render('admin/finance/collector-reports', {
            title: 'Laporan Kolektor',
            appSettings: req.appSettings,
            collectors: collectors
        });
    } catch(err) {
        res.render('admin/finance/collector-reports', {
            title: 'Laporan Kolektor',
            appSettings: req.appSettings,
            collectors: []
        });
    }
});

// 4. Buku Kas Utama
router.get('/cash-book', (req, res) => {
    res.render('admin/finance/cash-book', {
        title: 'Buku Kas Utama',
        appSettings: req.appSettings
    });
});

// 5.// Semua Transaksi
router.get('/transactions', adminAuth, async (req, res) => {
    res.render('admin/finance/transactions', {
        title: 'Semua Transaksi',
        page: 'finance_transactions'
    });
});

const dbService = require('../services/dbService');

// 6. Manajemen Pengeluaran (Expense)
router.get('/expenses', async (req, res) => {
    try {
        const now = new Date();
        const firstDay = new Date(now.getFullYear(), now.getMonth(), 1);
        
        // Helper to format Date to YYYY-MM-DD local time
        const formatDate = (d) => {
            const year = d.getFullYear();
            const month = String(d.getMonth() + 1).padStart(2, '0');
            const day = String(d.getDate()).padStart(2, '0');
            return `${year}-${month}-${day}`;
        };
        
        const defaultStartDate = formatDate(firstDay);
        const defaultEndDate = formatDate(now);

        const filters = {
            start_date: req.query.start_date || '',
            end_date: req.query.end_date || '',
            category: req.query.category || '',
            purchase_source: req.query.purchase_source || '',
            payment_method: req.query.payment_method || '',
            has_proof: req.query.has_proof || '',
            collector_commission: req.query.collector_commission || '',
            q: req.query.q || ''
        };
        
        const [expenses, collectors] = await Promise.all([
            financeService.getExpenses(filters),
            dbService.dbAll('SELECT id, name FROM collectors ORDER BY name ASC').catch(() => [])
        ]);

        res.render('admin/finance/expenses', { 
            title: 'Manajemen Pengeluaran', 
            expenses, 
            collectors: collectors || [],
            filters,
            appSettings: req.appSettings 
        });
    } catch (err) {
        res.render('admin/finance/expenses', { 
            title: 'Manajemen Pengeluaran', 
            expenses: [], 
            collectors: [],
            filters: {},
            appSettings: req.appSettings 
        });
    }
});

// --- API ENDPOINTS ---
router.get('/api/expenses', async (req, res) => {
    try {
        const expenses = await financeService.getExpenses(req.query);
        res.json({ success: true, data: expenses });
    } catch (err) {
        res.json({ success: false, message: err.message });
    }
});

router.get('/api/expenses-datalist', async (req, res) => {
    try {
        const params = {
            draw: parseInt(req.query.draw) || 1,
            start: parseInt(req.query.start) || 0,
            length: parseInt(req.query.length) || 10,
            search: req.query.search?.value || req.query['search[value]'] || req.query.search || '',
            order: req.query.order,
            filters: {
                start_date: req.query.start_date,
                end_date: req.query.end_date,
                category: req.query.category,
                purchase_source: req.query.purchase_source,
                payment_method: req.query.payment_method,
                has_proof: req.query.has_proof,
                collector_commission: req.query.collector_commission
            }
        };
        // Also map flat order parameters if present
        if (req.query['order[0][column]'] !== undefined) {
            params['order[0][column]'] = req.query['order[0][column]'];
            params['order[0][dir]'] = req.query['order[0][dir]'];
        }
        const result = await financeService.getExpensesPaginated(params);
        res.json(result);
    } catch (err) {
        logger.error('[FINANCE API] Error in expenses-datalist:', err);
        res.status(500).json({ error: err.message });
    }
});

router.post('/api/expenses', uploadExpenseProof.single('proof'), async (req, res) => {
    try {
        const adminId = req.session.adminId || null;
        const expenseData = {
            ...req.body,
            proof_of_purchase: req.file ? req.file.filename : null,
            purchase_source: req.body.purchase_source || 'Manual / Offline'
        };
        const result = await financeService.addExpense(expenseData, adminId);
        res.json({ success: true, message: 'Pengeluaran berhasil ditambahkan', data: result });
    } catch (err) {
        res.json({ success: false, message: err.message });
    }
});

router.put('/api/expenses/:id', uploadExpenseProof.single('proof'), async (req, res) => {
    try {
        const adminId = req.session.adminId || null;
        const expenseData = {
            ...req.body,
            proof_of_purchase: req.file ? req.file.filename : undefined, // Use undefined if no new file
            purchase_source: req.body.purchase_source || 'Manual / Offline'
        };
        const result = await financeService.updateExpense(req.params.id, expenseData, adminId);
        res.json({ success: true, message: 'Pengeluaran berhasil diperbarui', data: result });
    } catch (err) {
        res.json({ success: false, message: err.message });
    }
});

router.delete('/api/expenses/bulk', async (req, res) => {
    try {
        const { ids } = req.body;
        if (!ids || !Array.isArray(ids)) {
            return res.status(400).json({ success: false, message: 'ID tidak valid' });
        }
        const adminId = req.session.adminId || null;
        const deletedCount = await financeService.bulkDeleteExpenses(ids, adminId);
        res.json({ success: true, message: `${deletedCount} pengeluaran berhasil dihapus` });
    } catch (err) {
        res.json({ success: false, message: err.message });
    }
});

router.delete('/api/expenses/:id', async (req, res) => {
    try {
        const adminId = req.session.adminId || null;
        await financeService.deleteExpense(req.params.id, adminId);
        res.json({ success: true, message: 'Pengeluaran berhasil dihapus' });
    } catch (err) {
        res.json({ success: false, message: err.message });
    }
});

// --- OTHER INCOME ROUTES ---
router.get('/other-incomes', async (req, res) => {
    try {
        const now = new Date();
        const firstDay = new Date(now.getFullYear(), now.getMonth(), 1);
        
        // Helper to format Date to YYYY-MM-DD local time
        const formatDate = (d) => {
            const year = d.getFullYear();
            const month = String(d.getMonth() + 1).padStart(2, '0');
            const day = String(d.getDate()).padStart(2, '0');
            return `${year}-${month}-${day}`;
        };
        
        const defaultStartDate = formatDate(firstDay);
        const defaultEndDate = formatDate(now);

        const filters = {
            start_date: typeof req.query.start_date !== 'undefined' ? req.query.start_date : defaultStartDate,
            end_date: typeof req.query.end_date !== 'undefined' ? req.query.end_date : defaultEndDate,
            category: req.query.category,
            q: req.query.q
        };
        const incomes = await financeService.getOtherIncomes(filters);
        res.render('admin/finance/other-incomes', { 
            title: 'Pemasukan Lain', 
            incomes, 
            filters,
            appSettings: req.appSettings 
        });
    } catch (err) {
        res.render('admin/finance/other-incomes', { 
            title: 'Pemasukan Lain', 
            incomes: [], 
            filters: {},
            appSettings: req.appSettings 
        });
    }
});

router.get('/api/other-incomes', async (req, res) => {
    try {
        const incomes = await financeService.getOtherIncomes(req.query);
        res.json({ success: true, data: incomes });
    } catch (err) {
        res.json({ success: false, message: err.message });
    }
});

router.post('/api/other-incomes', async (req, res) => {
    try {
        const adminId = req.session.adminId || null;
        const result = await financeService.addOtherIncome(req.body, adminId);
        res.json({ success: true, message: 'Pemasukan berhasil ditambahkan', data: result });
    } catch (err) {
        res.json({ success: false, message: err.message });
    }
});

router.put('/api/other-incomes/:id', async (req, res) => {
    try {
        const adminId = req.session.adminId || null;
        const result = await financeService.updateOtherIncome(req.params.id, req.body, adminId);
        res.json({ success: true, message: 'Pemasukan berhasil diperbarui', data: result });
    } catch (err) {
        res.json({ success: false, message: err.message });
    }
});

router.delete('/api/other-incomes/:id', async (req, res) => {
    try {
        const adminId = req.session.adminId || null;
        await financeService.deleteOtherIncome(req.params.id, adminId);
        res.json({ success: true, message: 'Pemasukan berhasil dihapus' });
    } catch (err) {
        res.json({ success: false, message: err.message });
    }
});

router.get('/api/collectors/pending', async (req, res) => {
    try {
        const data = await financeService.getPendingCollectorSetoran();
        res.json({ success: true, data });
    } catch (err) {
        res.json({ success: false, message: err.message, data: [] });
    }
});

router.get('/api/collectors/invoices', async (req, res) => {
    try {
        const params = {
            draw: parseInt(req.query.draw) || 1,
            start: parseInt(req.query.start) || 0,
            length: parseInt(req.query.length) || 10,
            search: req.query.search?.value || req.query['search[value]'] || req.query.search || '',
            order: req.query.order,
            filters: {
                collectorId: req.query.collectorId,
                startDate: req.query.startDate,
                endDate: req.query.endDate,
                status: req.query.status
            }
        };
        const result = await financeService.getCollectorReportsPaginated(params);
        res.json(result);
    } catch (err) {
        logger.error('[FINANCE API] Error in collectors-invoices:', err);
        res.json({ success: false, message: err.message, data: [], recordsTotal: 0, recordsFiltered: 0 });
    }
});

router.put('/api/collectors/invoices/:id', async (req, res) => {
    try {
        const adminId = req.session.adminId || null;
        const trxId = req.params.id;
        const updateData = {
            amount: req.body.amount,
            commission_amount: req.body.commission_amount,
            date: req.body.date
        };
        const result = await financeService.updateCollectorTransaction(trxId, updateData, adminId);
        res.json({ success: true, message: 'Transaksi berhasil diubah', data: result });
    } catch (err) {
        res.json({ success: false, message: err.message });
    }
});

router.delete('/api/collectors/invoices/:id', async (req, res) => {
    try {
        const adminId = req.session.adminId || null;
        await financeService.deleteCollectorTransaction(req.params.id, adminId);
        res.json({ success: true, message: 'Transaksi berhasil dihapus' });
    } catch (err) {
        res.json({ success: false, message: err.message });
    }
});

router.post('/api/collectors/:id/verify', async (req, res) => {
    try {
        const adminId = req.session.adminId || null;
        await financeService.verifyCollectorSetoran(req.params.id, adminId);
        res.json({ success: true, message: 'Setoran berhasil diverifikasi dan masuk ke Kas Utama.' });
    } catch (err) {
        res.json({ success: false, message: err.message });
    }
});

router.get('/api/transactions', async (req, res) => {
    try {
        const filters = {
            startDate: req.query.startDate || req.query.start_date,
            endDate: req.query.endDate || req.query.end_date,
            category: req.query.category,
            type: req.query.type
        };
        const data = await financeService.getMainCashBook(filters);
        res.json({ success: true, data });
    } catch (err) {
        res.json({ success: false, message: err.message, data: [] });
    }
});

router.get('/api/transactions/:id', async (req, res) => {
    try {
        const data = await financeService.getTransactionById(req.params.id);
        if (!data) return res.status(404).json({ success: false, message: 'Transaksi tidak ditemukan' });
        res.json({ success: true, data });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

// --- OPTIMIZED INVOICE API FOR DATATABLES ---
router.get('/api/invoices-datalist', async (req, res) => {
    try {
        logger.info('[FINANCE API] Datalist query:', req.query);
        // Format parameters from DataTables
        const params = {
            draw: parseInt(req.query.draw) || 1,
            start: parseInt(req.query.start) || 0,
            length: parseInt(req.query.length) || 10,
            search: req.query.search?.value || req.query['search[value]'] || req.query.search || '',
            order: req.query.order,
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
                adminId: req.query.adminId,
                customerStatus: req.query.customerStatus,
                hasArrears: req.query.hasArrears
            }
        };
        console.log(`[FINANCE API] Datalist request for search: "${params.search}"`);
        const result = await financeService.getInvoicesPaginated(params);
        res.json(result);
    } catch (err) {
        logger.error('[FINANCE API] Error in invoices-datalist:', err);
        res.status(500).json({ error: err.message });
    }
});

router.get('/api/invoices/export-excel', async (req, res) => {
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
                adminId: req.query.adminId,
                customerStatus: req.query.customerStatus,
                hasArrears: req.query.hasArrears
            }
        };

        const buffer = await financeService.generateInvoicesExcelReport(params);
        
        res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
        res.setHeader('Content-Disposition', `attachment; filename=Report_Invoices_${localDate(new Date())}.xlsx`);
        res.send(buffer);
    } catch (err) {
        logger.error('[FINANCE API] Error in invoices-export:', err);
        res.status(500).send('Error generating export: ' + err.message);
    }
});

router.get('/api/invoices/export-zip', async (req, res) => {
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
                adminId: req.query.adminId,
                customerStatus: req.query.customerStatus,
                hasArrears: req.query.hasArrears
            }
        };

        // Streaming zip directly to response
        await financeService.generateInvoicesZipExport(params, res);
    } catch (err) {
        logger.error('[FINANCE API] Error in invoices-export-zip:', err);
        if (!res.headersSent) {
            res.status(500).send('Error generating ZIP export: ' + err.message);
        }
    }
});

router.get('/api/invoices-stats-summary', async (req, res) => {
    try {
        const filters = {
            status: req.query.status || '',
            month: req.query.month || '',
            year: req.query.year || '',
            area: req.query.area || req.query['area[]'] || '',
            startDate: req.query.startDate || '',
            endDate: req.query.endDate || '',
            confirmStartDate: req.query.confirmStartDate || '',
            confirmEndDate: req.query.confirmEndDate || '',
            search: req.query.search || '',
            collectorId: req.query.collectorId || '',
            customerStatus: req.query.customerStatus || '',
            hasArrears: req.query.hasArrears || ''
        };
        const stats = await billingManager.getInvoiceSummaryStats(filters);
        res.json({ success: true, data: stats });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

// API for customer select list (optimized for autocomplete if needed later)
router.get('/api/customers-list', async (req, res) => {
    try {
        const customers = await billingManager.getCustomers();
        res.json({ success: true, data: customers });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

router.post('/api/all-transactions', async (req, res) => {
    try {
        const adminId = req.session.adminId || null;
        const { type, category, amount, payment_method, notes, timestamp } = req.body;
        
        let result;
        if (type === 'Income') {
            result = await financeService.addOtherIncome({
                description: notes || category,
                amount,
                category,
                income_date: (timestamp || new Date().toISOString()).split('T')[0],
                payment_method,
                notes
            }, adminId);
        } else {
            result = await financeService.addExpense({
                description: notes || category,
                amount,
                category,
                expense_date: (timestamp || new Date().toISOString()).split('T')[0],
                payment_method,
                notes
            }, adminId);
        }
        
        res.json({ success: true, message: 'Transaksi berhasil ditambahkan', data: result });
    } catch (err) {
        res.json({ success: false, message: err.message });
    }
});

router.put('/api/transactions/:id', async (req, res) => {
    try {
        const adminId = req.session.adminId || null;
        const result = await financeService.updateGeneralTransaction(req.params.id, req.body, adminId);
        res.json({ success: true, message: 'Transaksi berhasil diperbarui', data: result });
    } catch (err) {
        res.json({ success: false, message: err.message });
    }
});

router.delete('/api/transactions/:id', async (req, res) => {
    try {
        const adminId = req.session.adminId || null;
        await financeService.deleteGeneralTransaction(req.params.id, adminId);
        res.json({ success: true, message: 'Transaksi berhasil dihapus' });
    } catch (err) {
        res.json({ success: false, message: err.message });
    }
});

router.get('/api/all-transactions', async (req, res) => {
    try {
        const filters = {
            startDate: req.query.startDate,
            endDate: req.query.endDate,
            category: req.query.category,
            status: req.query.status
        };
        const data = await financeService.getAllTransactionsDetailed(filters);
        res.json({ success: true, data });
    } catch (err) {
        res.json({ success: false, message: err.message, data: [] });
    }
});

// --- INVOICE CRUD API ---
router.get('/api/invoices/:id', async (req, res) => {
    try {
        const id = req.params.id;
        const result = await financeService.getInvoiceById(id);
        if (!result) {
            return res.status(404).json({ success: false, message: 'Invoice tidak ditemukan' });
        }
        res.json({ success: true, data: result });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

router.post('/api/invoices', async (req, res) => {
    try {
        const adminId = req.session.adminId || null;
        const result = await financeService.createInvoice(req.body, adminId);
        res.json({ success: true, message: 'Invoice berhasil dibuat', data: result });
    } catch (err) {
        res.json({ success: false, message: err.message });
    }
});

router.put('/api/invoices/:id', async (req, res) => {
    try {
        const adminId = req.session.adminId || null;
        const result = await financeService.updateInvoice(req.params.id, req.body, adminId);
        res.json({ success: true, message: 'Invoice berhasil diperbarui', data: result });
    } catch (err) {
        res.json({ success: false, message: err.message });
    }
});

router.post('/api/invoices/:id/void', async (req, res) => {
    try {
        const adminId = req.session.adminId || null;
        const result = await financeService.updateInvoiceStatus(req.params.id, 'void', adminId);
        res.json({ success: true, message: 'Invoice berhasil dibatalkan (Void)', data: result });
    } catch (err) {
        res.json({ success: false, message: err.message });
    }
});

router.post('/api/invoices/:id/resend-whatsapp', async (req, res) => {
    try {
        const id = req.params.id;
        const invoice = await financeService.getInvoiceById(id);
        if (!invoice) {
            return res.status(404).json({ success: false, message: 'Invoice tidak ditemukan' });
        }

        const result = await whatsappNotificationManager.sendInvoiceCreatedNotification(invoice.customer_id, id);
        
        if (result && result.success) {
            res.json({ success: true, message: 'Notifikasi WhatsApp berhasil dikirim ulang' });
        } else {
            res.json({ success: false, message: result?.error || 'Gagal mengirim WhatsApp. Pastikan bot terhubung.' });
        }
    } catch (err) {
        logger.error('[FINANCE] Error resending WhatsApp notification:', err);
        res.status(500).json({ success: false, message: err.message });
    }
});

router.delete('/api/invoices/:id', async (req, res) => {
    try {
        const adminId = req.session.adminId || null;
        await financeService.deleteInvoice(req.params.id, adminId);
        res.json({ success: true, message: 'Invoice berhasil dihapus secara permanen' });
    } catch (err) {
        res.json({ success: false, message: err.message });
    }
});

router.post('/api/invoices/bulk-delete', async (req, res) => {
    try {
        const adminId = req.session.adminId || null;
        const { ids } = req.body;
        if (!ids || !Array.isArray(ids)) {
            return res.status(400).json({ success: false, message: 'ID tidak valid' });
        }
        const count = await financeService.bulkDeleteInvoices(ids, adminId);
        res.json({ success: true, message: `${count} invoice berhasil dihapus` });
    } catch (err) {
        res.json({ success: false, message: err.message });
    }
});

const financeAnalytics = require('../services/financeAnalytics');

// ... (existing routes up to line 366)

// 7. Monitoring Habit Pembayaran
router.get('/payment-habits', async (req, res) => {
    try {
        const habits = await financeAnalytics.getCustomerHabits();
        // Sort by arrears as default for monitoring
        const sortedHabits = habits.sort((a, b) => b.total_arrears - a.total_arrears);

        res.render('admin/finance/payment-habits', {
            title: 'Audit & Credit Scoring',
            habits: sortedHabits,
            page: 'payment-habits',
            appSettings: req.appSettings
        });
    } catch (err) {
        res.render('admin/finance/payment-habits', {
            title: 'Audit & Credit Scoring',
            habits: [],
            appSettings: req.appSettings
        });
    }
});

// 8. Export Habit - Excel
router.get('/payment-habits/export/excel', async (req, res) => {
    try {
        const data = await financeAnalytics.getCustomerHabits();
        const workbook = await financeAnalytics.generateExcel(data);
        
        res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
        res.setHeader('Content-Disposition', 'attachment; filename=Laporan_Audit_Pembayaran.xlsx');
        
        await workbook.xlsx.write(res);
        res.end();
    } catch (err) {
        res.status(500).send('Gagal meng-export Excel: ' + err.message);
    }
});

// 9. Export Habit - PDF
router.get('/payment-habits/export/pdf', async (req, res) => {
    try {
        const data = await financeAnalytics.getCustomerHabits();
        
        res.setHeader('Content-Type', 'application/pdf');
        res.setHeader('Content-Disposition', 'attachment; filename=Laporan_Audit_Pembayaran.pdf');
        
        await financeAnalytics.generatePDF(data, res);
    } catch (err) {
        res.status(500).send('Gagal meng-export PDF: ' + err.message);
    }
});

// 10. Riwayat Kompensasi
router.get('/compensations', async (req, res) => {
    try {
        const compensations = await financeService.getCompensations();
        
        // Calculate monthly stats based on invoice created_at
        const now = new Date();
        const startOfMonth = new Date(now.getFullYear(), now.getMonth(), 1);
        
        const monthlyCompensations = compensations.filter(c => new Date(c.created_at) >= startOfMonth);
        const totalDiscount = monthlyCompensations.reduce((sum, c) => sum + (Number(c.discount) || 0), 0);
        const affectedCustomers = new Set(monthlyCompensations.map(c => c.customer_id)).size;

        res.render('admin/finance/compensations', {
            title: 'Riwayat Kompensasi',
            compensations,
            page: 'finance_compensations',
            stats: {
                totalDiscount,
                affectedCustomers
            },
            appSettings: req.appSettings
        });
    } catch (err) {
        res.render('admin/finance/compensations', {
            title: 'Riwayat Kompensasi',
            compensations: [],
            page: 'finance_compensations',
            stats: { totalDiscount: 0, affectedCustomers: 0 },
            appSettings: req.appSettings
        });
    }
});

// API Apply Discount
router.post('/api/invoices/:id/apply-discount', async (req, res) => {
    try {
        const adminId = req.session.adminId || null;
        const { discount_amount, discount_note } = req.body;
        const result = await financeService.applyDiscount(req.params.id, discount_amount, discount_note, adminId);
        res.json({ success: true, message: 'Kompensasi berhasil diterapkan', data: result });
    } catch (err) {
        res.json({ success: false, message: err.message });
    }
});

// API Manual Payment Confirmation with Receipt
router.post('/api/invoices/:id/pay-manual', uploadReceipt.single('receipt'), async (req, res) => {
    const dbService = require('../services/dbService');
    const serviceSuspension = require('../config/serviceSuspension');
    
    try {
        const id = req.params.id;
        const adminId = req.session.adminId || null;
        const filename = req.file ? req.file.filename : null;

        // 1. Fetch invoice and customer data
        const invoice = await dbService.dbGet('SELECT * FROM invoices WHERE id = ?', [id]);
        if (!invoice) return res.status(404).json({ success: false, message: 'Invoice tidak ditemukan' });

        if (invoice.status.toLowerCase() === 'paid') {
            return res.status(400).json({ success: false, message: 'Invoice sudah lunas' });
        }

        const collectorId = req.body.collector_id || null;
        const totalDue = Number(invoice.amount) - Number(invoice.discount || 0);
        const currentPaid = Number(invoice.amount_paid || 0);
        const balanceRemaining = totalDue - currentPaid;
        
        // Use amount from body (partial payment) or default to remaining balance
        const amountPaid = Number(req.body.amount || balanceRemaining);
        let paymentId = null;

        if (collectorId) {
            // Logic for payment via collector confirmed by admin
            const collector = await dbService.dbGet('SELECT * FROM collectors WHERE id = ?', [collectorId]);
            if (!collector) return res.status(404).json({ success: false, message: 'Kolektor tidak ditemukan' });

            const commissionRate = (collector.commission_rate !== null && collector.commission_rate !== undefined) ? collector.commission_rate : 5;
            const commissionAmount = (amountPaid * commissionRate) / 100;

            const result = await billingManager.recordCollectorPayment({
                invoice_id: id,
                amount: amountPaid,
                payment_method: 'cash', 
                reference_number: `Admin-Confirmed-for-Collector-${collector.name}`,
                notes: `Dikonfirmasi manual oleh Admin pada ${new Date().toLocaleString('id-ID')}`,
                collector_id: collectorId,
                commission_amount: commissionAmount,
                admin_id: adminId,
                proof_of_payment: filename
            });
            paymentId = result?.id;
        } else {
            // Standard manual payment logic
            const newTotalPaid = currentPaid + amountPaid;
            const newStatus = newTotalPaid >= totalDue ? 'paid' : 'partially_paid';
            
            const now = new Date().toISOString();
            await dbService.dbRun(
                `UPDATE invoices SET status = ?, amount_paid = ?, payment_date = ?, payment_method = 'Transfer Manual', proof_of_payment = ?, confirmed_by = ? WHERE id = ?`,
                [newStatus, newTotalPaid, now, filename, adminId, id]
            );

            // Create payment record for standard manual payment
            const paymentResult = await dbService.dbRun(
                `INSERT INTO payments (invoice_id, amount, payment_date, payment_method, notes, payment_type, proof_image) 
                 VALUES (?, ?, (datetime('now', '+7 hours')), ?, ?, 'manual', ?)`,
                [id, amountPaid, 'Transfer Manual', `Dikonfirmasi manual oleh Admin pada ${new Date().toLocaleString('id-ID')}`, filename]
            );
            paymentId = paymentResult.lastID;

            // Auto-settle previous invoices if this one is now paid and has arrears
            if (newStatus === 'paid') {
                try {
                    await billingManager.settlePreviousInvoices(id);
                } catch (settleErr) {
                    console.error(`[SETTLE-ERR] Failed to auto-settle for invoice ${id}:`, settleErr);
                }
            }
        }

        // 3. Record in transactions table (Revenue) - ONLY if not handled by collector logic
        const customer = await billingManager.getCustomerById(invoice.customer_id);
        
        if (!collectorId) {
            await financeService.recordTransaction({
                invoice_id: id,
                type: 'Income',
                category: 'Layanan Internet',
                amount: amountPaid,
                payment_method: 'Transfer Manual',
                admin_id: adminId,
                status: 'Verified',
                payment_id: paymentId,
                notes: `Dikonfirmasi manual oleh Admin pada ${new Date().toLocaleString('id-ID')}`
            });
        }

        // === KIRIM RESPONSE DULU — DB sudah update, admin tidak perlu menunggu WA/Mikrotik ===
        res.json({ success: true, message: 'Pembayaran berhasil dikonfirmasi secara manual', filename: filename });

        // === BACKGROUND: Mikrotik Restore + WhatsApp Notification ===
        setImmediate(async () => {
            // 4. Mikrotik Sync: Auto-restore service if suspended
            if (customer && customer.status === 'suspended') {
                try {
                    const invoicesCheck = await billingManager.getInvoicesByCustomer(customer.id);
                    const unpaidInvoices = invoicesCheck.filter(inv => invoiceBalance.OPEN_STATUSES.includes(inv.status));
                    if (unpaidInvoices.length === 0) {
                        logger.info(`[FINANCE][BG] Auto-restoring customer ${customer.username} after manual payment of ${invoice.invoice_number}`);
                        await serviceSuspension.restoreCustomerService(customer, `Pelunasan Invoice ${invoice.invoice_number}`);
                    }
                } catch (restoreErr) {
                    logger.error(`[FINANCE][BG] Error restoring service for customer ${customer.username}:`, restoreErr);
                }
            }

            // 5. Send WhatsApp Notification
            if (paymentId) {
                try {
                    await whatsappNotificationManager.sendPaymentReceivedNotification(paymentId);
                } catch (waErr) {
                    logger.error(`[FINANCE][BG] Error sending WA notification for payment ${paymentId}: ${waErr.message}`);
                }
            }
        });
    } catch (err) {

        logger.error(`[FINANCE] Error manual payment: ${err.message}`);
        res.status(500).json({ success: false, message: err.message });
    }
});
// --- ROUTES: VERIFIKASI PEMBAYARAN KOLEKTOR VIA BOT WA ---

// Tampilkan halaman daftar Setoran Pending (dengan Bukti Foto)
router.get('/collector-verifications', async (req, res) => {
    try {
        const dbService = require('../services/dbService');
        const { collectorId, startDate, endDate, status, search } = req.query;

        // Base where clause
        let where = ["1=1"];
        let params = [];

        if (collectorId) {
            where.push("pr.collector_id = ?");
            params.push(collectorId);
        }
        if (startDate) {
            where.push("date(pr.created_at) >= ?");
            params.push(startDate);
        }
        if (endDate) {
            where.push("date(pr.created_at) <= ?");
            params.push(endDate);
        }
        if (status) {
            where.push("pr.status = ?");
            params.push(status);
        }
        if (search) {
            where.push("(cust.name LIKE ? OR pr.notes LIKE ?)");
            params.push(`%${search}%`, `%${search}%`);
        }

        // Pagination settings
        const page = parseInt(req.query.page) || 1;
        const limit = parseInt(req.query.limit) || 20;
        const offset = (page - 1) * limit;

        // Fetch collectors for dropdown
        const collectors = await dbService.dbAll('SELECT id, name FROM collectors ORDER BY name ASC');

        // Fetch Pendings (Always show all or a reasonable limit, usually not filtered by page)
        let pendings = [];
        if (!status || status === 'pending') {
            let pendingWhere = [...where];
            let pendingParams = [...params];
            if (!status) pendingWhere.push("pr.status = 'pending'");
            
            pendings = await dbService.dbAll(`
                SELECT 
                    pr.id as request_id, 
                    pr.amount as payment_amount, 
                    pr.created_at, 
                    pr.notes,
                    pr.admin_notes,
                    pr.proof_image,
                    c.name as collector_name,
                    cust.name as customer_name,
                    pr.invoice_ids,
                    pr.compensation
                FROM collector_payment_requests pr
                JOIN collectors c ON pr.collector_id = c.id
                JOIN customers cust ON pr.customer_id = cust.id
                WHERE ${pendingWhere.join(" AND ")}
                ORDER BY pr.created_at DESC
            `, pendingParams);
        }

        // Fetch History with Pagination
        let history = [];
        let totalHistory = 0;
        let totalPages = 0;

        if (!status || status !== 'pending') {
            let historyWhere = [...where];
            let historyParams = [...params];
            if (!status) historyWhere.push("pr.status != 'pending'");

            // Count total for pagination
            const countResult = await dbService.dbGet(`
                SELECT COUNT(*) as total
                FROM collector_payment_requests pr
                JOIN customers cust ON pr.customer_id = cust.id
                WHERE ${historyWhere.join(" AND ")}
            `, historyParams);
            totalHistory = countResult ? countResult.total : 0;
            totalPages = Math.ceil(totalHistory / limit);
            
            history = await dbService.dbAll(`
                SELECT 
                    pr.id as request_id, 
                    pr.amount as payment_amount, 
                    pr.created_at, 
                    pr.updated_at as processed_at,
                    pr.notes,
                    pr.admin_notes,
                    pr.proof_image,
                    pr.status,
                    c.name as collector_name,
                    cust.name as customer_name,
                    a.username as admin_name,
                    pr.compensation
                FROM collector_payment_requests pr
                JOIN collectors c ON pr.collector_id = c.id
                JOIN customers cust ON pr.customer_id = cust.id
                LEFT JOIN admins a ON pr.admin_id = a.id
                WHERE ${historyWhere.join(" AND ")}
                ORDER BY pr.updated_at DESC
                LIMIT ? OFFSET ?
            `, [...historyParams, limit, offset]);
        }

        // Fetch Invoice Details to get Periods
        const allInvoiceIds = new Set();
        [...pendings, ...history].forEach(r => {
            try {
                const ids = typeof r.invoice_ids === 'string' ? JSON.parse(r.invoice_ids || '[]') : r.invoice_ids;
                if (Array.isArray(ids)) ids.forEach(id => allInvoiceIds.add(id));
            } catch (e) {}
        });

        let invoicePeriods = {};
        if (allInvoiceIds.size > 0) {
            try {
                const idsArray = Array.from(allInvoiceIds).filter(id => id && !isNaN(id));
                if (idsArray.length > 0) {
                    const invoices = await dbService.dbAll(`SELECT id, due_date FROM invoices WHERE id IN (${idsArray.join(',')})`);
                    const monthNames = ["Januari", "Februari", "Maret", "April", "Mei", "Juni", "Juli", "Agustus", "September", "Oktober", "November", "Desember"];
                    invoices.forEach(inv => {
                        try {
                            const d = new Date(inv.due_date);
                            invoicePeriods[inv.id] = `${monthNames[d.getMonth()]} ${d.getFullYear()}`;
                        } catch (e) {
                            invoicePeriods[inv.id] = inv.due_date;
                        }
                    });
                }
            } catch (err) {
                logger.error('[FINANCE] Error fetching invoice periods:', err);
            }
        }

        // Attach periods to objects
        const attachPeriods = (list) => {
            return list.map(item => {
                let periods = [];
                try {
                    const ids = typeof item.invoice_ids === 'string' ? JSON.parse(item.invoice_ids || '[]') : item.invoice_ids;
                    if (Array.isArray(ids)) {
                        ids.forEach(id => {
                            if (invoicePeriods[id]) periods.push(invoicePeriods[id]);
                        });
                    }
                } catch (e) {}
                return { ...item, periods: [...new Set(periods)] }; // Unique periods
            });
        };

        const enrichedPendings = attachPeriods(pendings);
        const enrichedHistory = attachPeriods(history);

        if (req.query.ajax) {
            return res.json({
                success: true,
                pendings: enrichedPendings,
                history: enrichedHistory,
                pagination: {
                    currentPage: page,
                    totalPages: totalPages,
                    totalItems: totalHistory,
                    limit: limit
                }
            });
        }

        res.render('admin/finance/collector-verifications', { 
            title: 'Verifikasi Setoran Kolektor', 
            pendings: enrichedPendings,
            history: enrichedHistory,
            collectors: collectors || [],
            filters: { collectorId, startDate, endDate, status, search },
            pagination: {
                currentPage: page,
                totalPages: totalPages,
                totalItems: totalHistory,
                limit: limit
            },
            appSettings: req.appSettings 
        });
    } catch (err) {
        logger.error(`[FINANCE] Error loading collector verifications: ${err.message}`);
        res.render('admin/finance/collector-verifications', { 
            title: 'Verifikasi Setoran Kolektor', 
            pendings: [],
            history: [],
            collectors: [],
            filters: {},
            pagination: { currentPage: 1, totalPages: 0, totalItems: 0, limit: 20 },
            error: 'Gagal memuat data verifikasi.',
            appSettings: req.appSettings 
        });
    }
});

// API endpoint untuk SETUJUI (Approve)
router.post('/api/collector-verifications/:id/approve', async (req, res) => {
    const dbService = require('../services/dbService');
    const serviceSuspension = require('../config/serviceSuspension');
    const billingManager = require('../config/billing');
    
    try {
        const requestId = req.params.id;
        const adminId = req.session.adminId || null;
        
        // 1. Get request details
        const request = await dbService.dbGet(`SELECT * FROM collector_payment_requests WHERE id = ? AND status = 'pending'`, [requestId]);
        
        if (!request) {
            return res.status(404).json({ success: false, message: 'Data request tidak ditemukan atau sudah diverifikasi.' });
        }

        const collector = await dbService.dbGet('SELECT * FROM collectors WHERE id = ?', [request.collector_id]);
        const commissionRate = collector ? ((collector.commission_rate !== null && collector.commission_rate !== undefined) ? collector.commission_rate : 5) : 5;

        // 2. Parse invoice IDs
        let invoiceIds = [];
        try {
            invoiceIds = JSON.parse(request.invoice_ids || '[]');
        } catch (e) {
            logger.error('[FINANCE] Error parsing invoice IDs:', e);
        }

        let remainingAmount = Number(request.amount);
        let remainingCompensation = Number(request.compensation || 0);

        // 3. Get customer info early for WA notification
        const customer = await billingManager.getCustomerById(request.customer_id);

        // 4. Process each invoice
        // Collect WA notification data without sending yet (avoid blocking in loop)
        const waNotifQueue = [];

        for (const invoiceId of invoiceIds) {
            if (remainingAmount <= 0 && remainingCompensation <= 0) break;

            const invoice = await dbService.dbGet('SELECT * FROM invoices WHERE id = ?', [invoiceId]);
            if (!invoice) continue;

            const currentPaid = Number(invoice.amount_paid || 0);
            const currentDiscount = Number(invoice.discount || 0);

            // Apply compensation to this invoice's discount
            let balanceNeededForDiscount = Number(invoice.amount) - currentDiscount - currentPaid;
            const compensationToApply = Math.min(remainingCompensation, balanceNeededForDiscount);
            const newDiscount = currentDiscount + compensationToApply;

            // Recalculate totalDue and balanceNeeded
            const totalDue = Number(invoice.amount) - newDiscount;
            const balanceNeeded = totalDue - currentPaid;

            if (balanceNeeded <= 0 && compensationToApply <= 0) continue;

            const amountToApply = Math.min(remainingAmount, balanceNeeded);
            const newTotalPaid = currentPaid + amountToApply;
            const newStatus = newTotalPaid >= totalDue ? 'paid' : 'partially_paid';
            
            await dbService.dbRun(
                `UPDATE invoices SET status = ?, amount_paid = ?, discount = ?, payment_date = (datetime('now', '+7 hours')), payment_method = 'Kolektor', proof_of_payment = ?, collector_id = ?, confirmed_by = ? WHERE id = ?`,
                [newStatus, newTotalPaid, newDiscount, request.proof_image, request.collector_id, adminId, invoiceId]
            );

            // Calculate commission for this portion
            const commissionAmount = (amountToApply * commissionRate) / 100;

            // Record collector payment
            await dbService.dbRun(`
                INSERT INTO collector_payments (
                    collector_id, customer_id, invoice_id, payment_amount, commission_amount, 
                    payment_method, notes, status, collected_at, admin_id, created_at, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, 'completed', ?, ?, (datetime('now', '+7 hours')), (datetime('now', '+7 hours')))
            `, [
                request.collector_id, request.customer_id, invoiceId, amountToApply, commissionAmount,
                request.payment_method, request.notes, request.created_at, adminId
            ]);

            // Automatically record commission as an expense entry if > 0
            if (commissionAmount > 0) {
                const collectorName = collector ? collector.name : 'Kolektor';
                const expenseDate = request.created_at ? request.created_at.split(' ')[0] : localDate(new Date());
                await dbService.dbRun(`
                    INSERT INTO expenses (
                        description, amount, category, expense_date, 
                        payment_method, notes, purchase_source, proof_of_purchase
                    ) VALUES (?, ?, 'Operasional', ?, ?, ?, 'Collector Verification', ?)
                `, [
                    `Komisi Kolektor - ${collectorName}`,
                    commissionAmount,
                    expenseDate,
                    request.payment_method || 'Transfer Bank',
                    `Komisi dari invoice ${invoiceId} via ${collectorName}`,
                    request.proof_image || null
                ]);
            }

            // Queue WA notification data (will be sent in background)
            if (req.body.send_wa !== false) {
                waNotifQueue.push({ invoiceId, amountToApply, compensationToApply });
            }

            remainingAmount -= amountToApply;
            remainingCompensation -= compensationToApply;
        }
        // 5. Update request status
        await dbService.dbRun(`UPDATE collector_payment_requests SET status = 'approved', admin_id = ? WHERE id = ?`, [adminId, requestId]);

        // === KIRIM RESPONSE DULU — semua DB sudah update ===
        res.json({ success: true, message: 'Pembayaran kolektor berhasil disetujui dan diverifikasi.' });

        // === BACKGROUND: WA Notifications + Mikrotik Restore ===
        setImmediate(async () => {
            // Send WA notifications (queued from loop above)
            if (waNotifQueue.length > 0) {
                const waNotification = require('../config/whatsapp-notifications');
                for (const notif of waNotifQueue) {
                    try {
                        await waNotification.sendCollectorPaymentApprovedNotification(
                            request.customer_id,
                            notif.invoiceId,
                            notif.amountToApply,
                            notif.compensationToApply,
                            collector ? collector.name : 'Kolektor'
                        );
                    } catch (waErr) {
                        logger.error('[FINANCE][BG] Error sending WA confirmation:', waErr);
                    }
                }
            }

            // 6. Auto-restore service if suspended
            if (customer && customer.status === 'suspended') {
                try {
                    const invoicesCheck = await billingManager.getInvoicesByCustomer(customer.id);
                    const unpaidInvoices = invoicesCheck.filter(inv => invoiceBalance.OPEN_STATUSES.includes(inv.status));
                    if (unpaidInvoices.length === 0) {
                        await serviceSuspension.restoreCustomerService(customer, `Pelunasan via Kolektor (Approve Request)`);
                    }
                } catch (restoreErr) {
                    logger.error('[FINANCE][BG] Error restoring service after collector approve:', restoreErr);
                }
            }
        });
    } catch (err) {
        logger.error(`[FINANCE] Error approve collector request: ${err.message}`);
        res.status(500).json({ success: false, message: err.message });
    }
});

// API endpoint untuk TOLAK (Reject)
router.post('/api/collector-verifications/:id/reject', async (req, res) => {
    const dbService = require('../services/dbService');
    
    try {
        const requestId = req.params.id;
        const { admin_notes } = req.body;
        
        const request = await dbService.dbGet(`SELECT * FROM collector_payment_requests WHERE id = ? AND status = 'pending'`, [requestId]);
        if (!request) {
            return res.status(404).json({ success: false, message: 'Data request tidak ditemukan.' });
        }

        const adminId = req.session.adminId || null;
        // Update status to rejected and save rejection reason
        await dbService.dbRun(`UPDATE collector_payment_requests SET status = 'rejected', admin_notes = ?, admin_id = ? WHERE id = ?`, [admin_notes || null, adminId, requestId]);

        res.json({ success: true, message: 'Setoran berhasil ditolak.' });
    } catch (err) {
        logger.error(`[FINANCE] Error reject collector request: ${err.message}`);
        res.status(500).json({ success: false, message: err.message });
    }
});

// Check duplicate invoices
router.get('/invoices/check-duplicates', async (req, res) => {
    try {
        const duplicates = await financeService.getDuplicateInvoices();
        res.json({ success: true, duplicates });
    } catch (err) {
        logger.error(`[FINANCE] Error checking duplicates: ${err.message}`);
        res.status(500).json({ success: false, message: err.message });
    }
});

// Bulk delete invoices
router.post('/invoices/bulk-delete', async (req, res) => {
    try {
        const { ids } = req.body;
        const adminId = req.session.adminId || null;
        
        if (!ids || !Array.isArray(ids) || ids.length === 0) {
            return res.status(400).json({ success: false, message: 'ID invoice tidak valid.' });
        }

        const deletedCount = await financeService.bulkDeleteInvoices(ids, adminId);
        res.json({ success: true, message: `${deletedCount} invoice berhasil dihapus.`, count: deletedCount });
    } catch (err) {
        logger.error(`[FINANCE] Error bulk deleting invoices: ${err.message}`);
        res.status(500).json({ success: false, message: err.message });
    }
});


/**
 * --- REAL CASHFLOW & WALLET ROUTES ---
 */

// Main Dashboard Cashflow
router.get('/cashflow', async (req, res) => {
    try {
        const accounts = await financeService.getAccounts();
        const timeline = await financeService.getCashflowTimeline(14); // Last 2 weeks
        const goldSummary = await financeService.getGoldAssetsSummary();
        
        let totalAssets = accounts
            .filter(a => a.category !== 'liability')
            .reduce((sum, a) => sum + (parseFloat(a.current_balance) || 0), 0);
            
        let totalLiabilities = accounts
            .filter(a => a.category === 'liability')
            .reduce((sum, a) => sum + (parseFloat(a.current_balance) || 0), 0);
            
        let totalLiquidity = (totalAssets + goldSummary.total_current_value) - totalLiabilities;

        res.render('admin/finance/cashflow', {
            title: 'Real Cashflow Tracking',
            page: 'finance_cashflow',
            accounts,
            totalAssets,
            totalLiabilities,
            totalLiquidity,
            timeline,
            goldSummary,
            appSettings: req.appSettings
        });
    } catch (err) {
        logger.error(`[CASHFLOW] Error rendering dashboard: ${err.message}`);
        res.status(500).send('Internal Server Error');
    }
});

// API: Tambah Akun Baru
router.post('/api/accounts', async (req, res) => {
    try {
        const result = await financeService.addAccount(req.body);
        res.json({ success: true, message: 'Akun berhasil ditambahkan.', account: result });
    } catch (err) {
        logger.error(`[CASHFLOW] Error adding account: ${err.message}`);
        res.status(500).json({ success: false, message: err.message });
    }
});

// API: Update Akun
router.put('/api/accounts/:id', async (req, res) => {
    try {
        await financeService.updateAccount(req.params.id, req.body);
        res.json({ success: true, message: 'Akun berhasil diperbarui.' });
    } catch (err) {
        logger.error(`[CASHFLOW] Error updating account ${req.params.id}: ${err.message}`);
        res.status(500).json({ success: false, message: err.message });
    }
});

// API: Hapus Akun (Soft Delete)
router.delete('/api/accounts/:id', async (req, res) => {
    try {
        await financeService.deleteAccount(req.params.id);
        res.json({ success: true, message: 'Akun berhasil dihapus.' });
    } catch (err) {
        logger.error(`[CASHFLOW] Error deleting account ${req.params.id}: ${err.message}`);
        res.status(500).json({ success: false, message: err.message });
    }
});

// API: Update Saldo (Snapshot)
router.post('/api/accounts/:id/update-balance', async (req, res) => {
    try {
        const { balance, notes } = req.body;
        const adminId = req.session.adminId || null;
        
        if (balance === undefined) {
            return res.status(400).json({ success: false, message: 'Saldo wajib diisi.' });
        }

        const result = await financeService.updateAccountBalance(req.params.id, balance, notes, adminId);
        res.json({ success: true, message: 'Saldo berhasil diperbarui.', ...result });
    } catch (err) {
        logger.error(`[CASHFLOW] Error updating balance for ID ${req.params.id}: ${err.message}`);
        res.status(500).json({ success: false, message: err.message });
    }
});

// API: Transfer Saldo / Pindah Buku / Bayar Hutang
router.post('/api/accounts/transfer', async (req, res) => {
    try {
        const { from_id, to_id, amount, notes } = req.body;
        const adminId = req.session.adminId || null;

        if (!from_id || !to_id || !amount) {
            return res.status(400).json({ success: false, message: 'Data transfer tidak lengkap.' });
        }

        const result = await financeService.transferFunds(from_id, to_id, amount, notes, adminId);
        res.json(result);
    } catch (err) {
        logger.error(`[CASHFLOW] Error transferring funds: ${err.message}`);
        res.status(500).json({ success: false, message: err.message });
    }
});

// API: Get Sejarah Akun
router.get('/api/accounts/:id/history', async (req, res) => {
    try {
        const history = await financeService.getAccountSnapshots(req.params.id);
        res.json({ success: true, history });
    } catch (err) {
        logger.error(`[CASHFLOW] Error fetching history for ID ${req.params.id}: ${err.message}`);
        res.status(500).json({ success: false, message: err.message });
    }
});

// --- GOLD & BRANKAS MEDIATECH MULTER ---
const goldStorage = multer.diskStorage({
    destination: function (req, file, cb) {
        const uploadPath = path.join(__dirname, '../private_uploads/gold_assets');
        if (!fs.existsSync(uploadPath)) {
            fs.mkdirSync(uploadPath, { recursive: true });
        }
        cb(null, uploadPath);
    },
    filename: function (req, file, cb) {
        const uniqueSuffix = Date.now() + '-' + Math.round(Math.random() * 1E9);
        const ext = path.extname(file.originalname).toLowerCase();
        cb(null, 'gold-' + uniqueSuffix + ext);
    }
});
const uploadGold = multer({ 
    storage: goldStorage,
    limits: { fileSize: 5 * 1024 * 1024 }, // 5MB Limit
    fileFilter: (req, file, cb) => {
        if (file.mimetype.startsWith('image/') || file.mimetype === 'application/pdf') {
            cb(null, true);
        } else {
            cb(new Error('Hanya file gambar/PDF yang diperbolehkan!'), false);
        }
    }
});

// --- GOLD & BRANKAS MEDIATECH ROUTES ---
router.get('/gold', async (req, res) => {
    try {
        const summary = await financeService.getGoldAssetsSummary();
        const assets = await financeService.getGoldAssets();
        const accounts = await financeService.getAccounts(); // To select which account to deduct from
        
        res.render('admin/finance/gold', {
            title: 'Brankas MediaTech (Gold Assets)',
            page: 'finance_gold',
            summary,
            assets,
            accounts,
            goldValuePerGram: (asset) => financeService.goldValuePerGram(asset, summary.prices.current_buyback_price),
            appSettings: req.appSettings
        });
    } catch (err) {
        logger.error(`[GOLD] Error rendering gold dashboard: ${err.message}`);
        res.status(500).send('Internal Server Error');
    }
});

// Sync Specific Brand Gold Price API
router.get('/api/gold/sync-brand', async (req, res) => {
    try {
        const { brand } = req.query;
        if (!brand) return res.status(400).json({ success: false, message: 'Brand is required' });
        
        const result = await financeService.fetchGoldPriceByBrand(brand);
        res.json(result);
    } catch (err) {
        logger.error(`[GOLD] Error syncing brand price (${req.query.brand}): ${err.message}`);
        res.status(500).json({ success: false, message: err.message });
    }
});

// Sync Global Gold Price API
router.get('/api/gold/sync-global', async (req, res) => {
    try {
        const result = await financeService.fetchGlobalGoldPrice();
        if(result.success) {
            res.json(result);
        } else {
            res.status(500).json(result);
        }
    } catch (err) {
        logger.error(`[GOLD] Error syncing global price: ${err.message}`);
        res.status(500).json({ success: false, message: err.message });
    }
});

// Gold Analytics API
router.get('/api/gold/analytics', async (req, res) => {
    try {
        const data = await financeService.getGoldAnalyticsData();
        res.json({ success: true, data });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

// Export Excel
router.get('/gold/export/excel', async (req, res) => {
    try {
        const buffer = await financeService.generateGoldExcelReport();
        res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
        res.setHeader('Content-Disposition', 'attachment; filename=Laporan_Emas_MediaTech.xlsx');
        res.send(buffer);
    } catch (err) {
        res.status(500).send(err.message);
    }
});

// Export PDF
router.get('/gold/export/pdf', async (req, res) => {
    try {
        res.setHeader('Content-Type', 'application/pdf');
        res.setHeader('Content-Disposition', 'attachment; filename=Laporan_Emas_MediaTech.pdf');
        await financeService.generateGoldPdfReport(res);
    } catch (err) {
        if (!res.headersSent) res.status(500).send(err.message);
    }
});
router.post('/api/gold/price', async (req, res) => {
    try {
        const { current_spot_price, current_buyback_price } = req.body;
        const result = await financeService.updateGoldPrices(current_spot_price, current_buyback_price);
        res.json(result);
    } catch (err) {
        logger.error(`[GOLD] Error updating price: ${err.message}`);
        res.status(500).json({ success: false, message: err.message });
    }
});

// Create new Gold Asset (handles both historic and new purchases depending on whether account_id is present)
router.post('/api/gold', uploadGold.fields([{name: 'photo', maxCount:1}, {name: 'cert', maxCount:1}]), async (req, res) => {
    try {
        const data = req.body;
        if (req.files && req.files['photo']) data.photo_path = '/uploads/gold_assets/' + req.files['photo'][0].filename;
        if (req.files && req.files['cert']) data.cert_path = '/uploads/gold_assets/' + req.files['cert'][0].filename;

        const adminId = req.session.adminId || null;
        
        // Let service handle logic cleanly
        const result = await financeService.addGoldAsset(data, adminId);
        res.json(result);
    } catch (err) {
        logger.error(`[GOLD] Error adding asset: ${err.message}`);
        res.status(500).json({ success: false, message: err.message });
    }
});

router.post('/api/gold/:id/sell', async (req, res) => {
    try {
        const { selling_price_per_gram, target_account_id } = req.body;
        const adminId = req.session.adminId || null;
        const result = await financeService.sellGoldAsset(req.params.id, selling_price_per_gram, target_account_id, adminId);
        res.json(result);
    } catch (err) {
        logger.error(`[GOLD] Error selling asset: ${err.message}`);
        res.status(500).json({ success: false, message: err.message });
    }
});

router.delete('/api/gold/:id', async (req, res) => {
    try {
        const adminId = req.session.adminId || null;
        const result = await financeService.deleteGoldAsset(req.params.id, adminId);
        res.json(result);
    } catch (err) {
        logger.error(`[GOLD] Error deleting asset: ${err.message}`);
        res.status(500).json({ success: false, message: err.message });
    }
});

module.exports = router;
