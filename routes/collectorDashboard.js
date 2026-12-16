/**
 * Collector Dashboard Routes
 * Routes untuk dashboard dan pembayaran tukang tagih
 */

const express = require('express');
const router = express.Router();
const sqlite3 = require('sqlite3').verbose();
const path = require('path');
const fs = require('fs');
const multer = require('multer');
const bcrypt = require('bcrypt');
const { getSetting } = require('../config/settingsManager');
const { collectorAuth } = require('./collectorAuth');
const adminNotificationService = require('../services/adminNotificationService');
const billingManager = require('../config/billing');
const serviceSuspension = require('../config/serviceSuspension');
const whatsappNotifications = require('../config/whatsapp-notifications');
const userNotificationService = require('../services/userNotificationService');
const { normalizePhone, validatePhone, toE164 } = require('../utils/phone');
const auditService = require('../services/auditService');

// Configure Multer for Proof Images
const storage = multer.diskStorage({
    destination: function (req, file, cb) {
        const uploadDir = path.join(__dirname, '../private_uploads/proofs');
        if (!fs.existsSync(uploadDir)) {
            fs.mkdirSync(uploadDir, { recursive: true });
        }
        cb(null, uploadDir);
    },
    filename: function (req, file, cb) {
        const uniqueSuffix = Date.now() + '-' + Math.round(Math.random() * 1E9);
        cb(null, 'proof-' + uniqueSuffix + path.extname(file.originalname));
    }
});

const upload = multer({ 
    storage: storage,
    limits: { fileSize: 5 * 1024 * 1024 }, // 5MB limit
    fileFilter: (req, file, cb) => {
        if (file.mimetype.startsWith('image/')) {
            cb(null, true);
        } else {
            cb(new Error('Hanya file gambar yang diperbolehkan!'));
        }
    }
});

// Middleware to disable caching for collector routes
const noCache = (req, res, next) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');
    res.setHeader('Surrogate-Control', 'no-store');
    next();
};

router.use(noCache);

// Dashboard
router.get('/dashboard', collectorAuth, async (req, res) => {
    try {
        const collectorId = req.collector.id;
        const dbPath = path.join(__dirname, '../data/billing.db');
        const db = new sqlite3.Database(dbPath);

        // Get collector info
        const collector = await new Promise((resolve, reject) => {
            db.get('SELECT * FROM collectors WHERE id = ?', [collectorId], (err, row) => {
                if (err) reject(err);
                else resolve(row);
            });
        });

        if (!collector) {
            db.close();
            return res.status(404).render('error', {
                message: 'Collector not found',
                error: {}
            });
        }

        // Validasi dan format data collector
        const validCollector = {
            ...collector,
            commission_rate: Math.max(0, Math.min(100, parseFloat((collector.commission_rate !== null && collector.commission_rate !== undefined) ? collector.commission_rate : 5))),
            name: collector.name || 'Unknown Collector',
            phone: collector.phone || '',
            status: collector.status || 'active'
        };

        // Get statistics untuk HARI INI
        const today = new Date();
        const startOfDay = new Date(today.getFullYear(), today.getMonth(), today.getDate()).toISOString();
        const endOfDay = new Date(today.getFullYear(), today.getMonth(), today.getDate() + 1).toISOString();

        const todayStats = await new Promise((resolve, reject) => {
            db.get(`
                SELECT 
                    COUNT(id) as count,
                    COALESCE(SUM(payment_amount), 0) as total
                FROM collector_payments 
                WHERE collector_id = ? AND status = 'completed'
                AND collected_at >= ? AND collected_at < ?
            `, [collectorId, startOfDay, endOfDay], (err, row) => {
                if (err) reject(err);
                else resolve(row || { count: 0, total: 0 });
            });
        });

        // Get statistics untuk BULAN INI
        const startOfMonth = new Date(today.getFullYear(), today.getMonth(), 1).toISOString();
        const endOfMonth = new Date(today.getFullYear(), today.getMonth() + 1, 0, 23, 59, 59).toISOString();

        const monthStats = await new Promise((resolve, reject) => {
            db.get(`
                SELECT 
                    COALESCE(SUM(payment_amount), 0) as total_payment,
                    COALESCE(SUM(commission_amount), 0) as total_commission
                FROM collector_payments 
                WHERE collector_id = ? AND status = 'completed'
                AND collected_at >= ? AND collected_at <= ?
            `, [collectorId, startOfMonth, endOfMonth], (err, row) => {
                if (err) reject(err);
                else resolve(row || { total_payment: 0, total_commission: 0 });
            });
        });

        // Get statistics untuk KESELURUHAN (Semua Waktu) & HITUNG WAJIB SETOR
        const allTimeStats = await new Promise((resolve, reject) => {
            db.get(`
                SELECT 
                    COUNT(id) as total_transaksi,
                    COALESCE(SUM(payment_amount), 0) as total_tagihan,
                    COALESCE(SUM(commission_amount), 0) as total_komisi
                FROM collector_payments 
                WHERE collector_id = ? AND status = 'completed'
            `, [collectorId], (err, row) => {
                if (err) reject(err);
                else resolve(row || { total_transaksi: 0, total_tagihan: 0, total_komisi: 0 });
            });
        });

        // Get total yang SUDAH DISETOR ke Admin & Potongan Fee Transfer Langsung (Semua Waktu + Bulan Ini)
        const remittedStats = await new Promise((resolve, reject) => {
            db.get(`
                SELECT
                    COALESCE(SUM(amount), 0) as total_remitted,
                    COALESCE(SUM(CASE WHEN LOWER(COALESCE(payment_method, '')) = 'fee_deduction' AND COALESCE(status, 'verified') = 'verified' THEN amount ELSE 0 END), 0) as fee_deduction_all,
                    COALESCE(SUM(CASE WHEN LOWER(COALESCE(payment_method, '')) != 'fee_deduction' THEN amount ELSE 0 END), 0) as cash_transfer_remitted,
                    COALESCE(SUM(CASE WHEN LOWER(COALESCE(payment_method, '')) = 'fee_deduction' AND COALESCE(status, 'verified') = 'verified' AND received_at >= ? AND received_at <= ? THEN amount ELSE 0 END), 0) as fee_deduction_month
                FROM collector_remittances
                WHERE collector_id = ?
            `, [startOfMonth, endOfMonth, collectorId], (err, row) => {
                // Jangan error jika tabel belum ada, anggap saja 0
                if (err) resolve({ total_remitted: 0, fee_deduction_all: 0, cash_transfer_remitted: 0, fee_deduction_month: 0 });
                else resolve(row || { total_remitted: 0, fee_deduction_all: 0, cash_transfer_remitted: 0, fee_deduction_month: 0 });
            });
        });

        // Rekap Fee / Komisi per Bulan (gabungan komisi penagihan + potongan fee transfer langsung)
        const monthlyPaymentRows = await new Promise((resolve) => {
            db.all(`
                SELECT
                    substr(collected_at, 1, 7) as ym,
                    COUNT(id) as trx_count,
                    COALESCE(SUM(payment_amount), 0) as total_payment,
                    COALESCE(SUM(commission_amount), 0) as total_commission
                FROM collector_payments
                WHERE collector_id = ? AND status = 'completed' AND collected_at IS NOT NULL
                GROUP BY substr(collected_at, 1, 7)
            `, [collectorId], (err, rows) => resolve(err ? [] : (rows || [])));
        });

        const monthlyFeeRows = await new Promise((resolve) => {
            db.all(`
                SELECT
                    substr(received_at, 1, 7) as ym,
                    COALESCE(SUM(amount), 0) as fee_deduction
                FROM collector_remittances
                WHERE collector_id = ?
                  AND LOWER(COALESCE(payment_method, '')) = 'fee_deduction'
                  AND COALESCE(status, 'verified') = 'verified'
                  AND received_at IS NOT NULL
                GROUP BY substr(received_at, 1, 7)
            `, [collectorId], (err, rows) => resolve(err ? [] : (rows || [])));
        });

        // Get recent payments
        const recentPayments = await new Promise((resolve, reject) => {
            db.all(`
                SELECT cp.*, c.name as customer_name 
                FROM collector_payments cp
                LEFT JOIN customers c ON cp.customer_id = c.id
                WHERE cp.collector_id = ? AND cp.status = 'completed'
                ORDER BY cp.collected_at DESC LIMIT 5
            `, [collectorId], (err, rows) => {
                if (err) reject(err);
                else resolve(rows || []);
            });
        });

        db.close();

        const appSettings = await getAppSettings();

        // Hitung Setoran All Time:
        // fee_deduction sudah termasuk dalam remittedStats.total_remitted, sehingga tidak dipotong dua kali.
        // Di sisi tampilan, fee_deduction digabungkan ke Hak Komisi / Fee Kolektor, sedangkan totalRemitted menampilkan setoran tunai/transfer.
        const feeDeductionMonth = Number(remittedStats.fee_deduction_month || 0);
        const feeDeductionAllTime = Number(remittedStats.fee_deduction_all || 0);
        const totalCommissionMonth = Number(monthStats.total_commission || 0) + feeDeductionMonth;
        const totalCommissionAllTime = Number(allTimeStats.total_komisi || 0) + feeDeductionAllTime;
        const cashTransferRemitted = Number(remittedStats.cash_transfer_remitted || 0);
        const wajibSetorTotal = Math.max(0, allTimeStats.total_tagihan - allTimeStats.total_komisi - remittedStats.total_remitted);

        const currentMonthKey = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}`;
        const monthMap = new Map();
        const ensureMonthEntry = (ym) => {
            if (!/^\d{4}-\d{2}$/.test(String(ym || ''))) return null;
            if (!monthMap.has(ym)) {
                const [y, m] = ym.split('-').map(Number);
                const dObj = new Date(y, m - 1, 1);
                const label = dObj.toLocaleDateString('id-ID', { month: 'long', year: 'numeric' });
                monthMap.set(ym, { ym, label, trxCount: 0, paymentTotal: 0, collectionCommission: 0, feeDeduction: 0, totalFee: 0 });
            }
            return monthMap.get(ym);
        };
        ensureMonthEntry(currentMonthKey);
        for (const r of monthlyPaymentRows) {
            const entry = ensureMonthEntry(r.ym);
            if (!entry) continue;
            entry.trxCount = Number(r.trx_count || 0);
            entry.paymentTotal = Number(r.total_payment || 0);
            entry.collectionCommission = Number(r.total_commission || 0);
        }
        for (const r of monthlyFeeRows) {
            const entry = ensureMonthEntry(r.ym);
            if (!entry) continue;
            entry.feeDeduction = Number(r.fee_deduction || 0);
        }
        const monthlyFeeHistory = Array.from(monthMap.values())
            .map((e) => ({ ...e, totalFee: e.collectionCommission + e.feeDeduction }))
            .sort((a, b) => b.ym.localeCompare(a.ym));

        res.render('collector/dashboard', {
            title: 'Dashboard Tukang Tagih',
            appSettings: appSettings,
            collector: validCollector,
            monthlyFeeHistory: monthlyFeeHistory,
            currentMonthKey: currentMonthKey,
            statistics: {
                // Stats Hari ini
                todayPayments: todayStats.total,
                todayCount: todayStats.count || 0,
                
                // Stats Bulan Ini
                totalAmount: monthStats.total_payment,
                totalCommission: totalCommissionMonth,
                feeDeductionMonth: feeDeductionMonth,
                
                // Stats All Time (Baru)
                allTimePaymentAmount: allTimeStats.total_tagihan,
                allTimeCommission: totalCommissionAllTime,
                feeDeductionAllTime: feeDeductionAllTime,
                allTimeTransaksi: allTimeStats.total_transaksi,
                totalRemitted: cashTransferRemitted,
                totalSetoran: wajibSetorTotal, // Kirim nilai wajib setor yg udah fix ke EJS
                
                // Jumlah transaksi
                totalPayments: allTimeStats.total_transaksi
            },
            recentPayments: recentPayments,
            unreadNotifCount: await userNotificationService.countUnread(collectorId, 'Collector'),
            recentNotifications: await userNotificationService.getNotifications(collectorId, 'Collector', 5)
        });

    } catch (error) {
        console.error('Error loading collector dashboard:', error);
        res.status(500).render('error', {
            message: 'Error loading dashboard',
            error: process.env.NODE_ENV === 'development' ? error : {}
        });
    }
});

// Payment form
router.get('/payment', collectorAuth, async (req, res) => {
    try {
        const dbPath = path.join(__dirname, '../data/billing.db');
        const db = new sqlite3.Database(dbPath);

        // Get active customers filtered by collector's assigned coverage areas
        const collectorId = req.collector.id;
        const preCustomerId = req.query.customer_id;

        let customers = await new Promise((resolve, reject) => {
            const sql = `
                SELECT c.*, p.name as package_name, p.price as package_price, ca.name as coverage_area_name
                FROM customers c 
                LEFT JOIN packages p ON c.package_id = p.id
                LEFT JOIN coverage_areas ca ON c.coverage_area_id = ca.id
                WHERE (c.status = "active" OR c.status = "suspended") 
                AND EXISTS (
                    SELECT 1 FROM collector_coverage_areas cca
                    WHERE cca.collector_id = ? AND cca.coverage_area_id = c.coverage_area_id
                )
                ORDER BY c.name
            `;
            db.all(sql, [collectorId], (err, rows) => {
                if (err) reject(err);
                else resolve(rows || []);
            });
        });

        console.log(`[DEBUG] /payment route - preCustomerId: ${preCustomerId}, total customers: ${customers.length}`);

        const appSettings = await getAppSettings();
        const collector = req.collector;

        db.close();

        res.render('collector/payment', {
            title: 'Input Pembayaran',
            appSettings: appSettings,
            collector: collector,
            customers: customers
        });

    } catch (error) {
        console.error('Error loading payment form:', error);
        res.status(500).render('error', {
            message: 'Error loading payment form',
            error: process.env.NODE_ENV === 'development' ? error : {}
        });
    }
});

// Helper: verify collector has access to customer via assigned coverage areas
async function verifyCollectorCustomerScope(db, collectorId, customerId) {
    return await new Promise((resolve, reject) => {
        db.get(
            `SELECT c.id FROM customers c
             JOIN collector_coverage_areas cca ON cca.coverage_area_id = c.coverage_area_id
             WHERE c.id = ? AND cca.collector_id = ? LIMIT 1`,
            [customerId, collectorId],
            (err, row) => err ? reject(err) : resolve(Boolean(row))
        );
    });
}

// Get customer invoices
router.get('/api/customer-invoices/:customerId', collectorAuth, async (req, res) => {
    try {
        const collectorId = req.collector.id;
        const { customerId } = req.params;
        const dbPath = path.join(__dirname, '../data/billing.db');
        const db = new sqlite3.Database(dbPath);

        const inScope = await verifyCollectorCustomerScope(db, collectorId, customerId);
        if (!inScope) {
            db.close();
            return res.status(403).json({
                success: false,
                message: 'Akses ditolak: pelanggan berada di luar wilayah tugas Anda'
            });
        }

        // 1. Get all unpaid and partial invoices
        const invoices = await new Promise((resolve, reject) => {
            db.all(`
                SELECT i.*, p.name as package_name
                FROM invoices i
                LEFT JOIN packages p ON i.package_id = p.id
                WHERE i.customer_id = ? AND i.status IN ('unpaid', 'partial', 'partially_paid')
                ORDER BY i.created_at DESC
            `, [customerId], (err, rows) => {
                if (err) reject(err);
                else resolve(rows || []);
            });
        });

        // 2. Get pending requests to filter out already submitted invoices
        const pendingRequests = await new Promise((resolve, reject) => {
            db.all(`
                SELECT invoice_ids FROM collector_payment_requests 
                WHERE customer_id = ? AND status = 'pending'
            `, [customerId], (err, rows) => {
                if (err) reject(err);
                else resolve(rows || []);
            });
        });

        // 3. Collect all pending invoice IDs
        const pendingInvoiceIds = new Set();
        pendingRequests.forEach(req => {
            try {
                const ids = typeof req.invoice_ids === 'string' ? JSON.parse(req.invoice_ids || '[]') : req.invoice_ids;
                if (Array.isArray(ids)) {
                    ids.forEach(id => pendingInvoiceIds.add(String(id)));
                }
            } catch (e) {
                console.error('Error parsing invoice_ids in pending requests:', e);
            }
        });

        // 4. Filter out invoices that are already pending & format partial/shortage amounts
        const filteredInvoices = invoices
            .filter(inv => !pendingInvoiceIds.has(String(inv.id)))
            .map(inv => {
                const totalAmount = Number(inv.amount) || 0;
                const paidAmount = Number(inv.amount_paid) || 0;
                const remainingAmount = Math.max(0, totalAmount - paidAmount);
                const isPartial = paidAmount > 0 || inv.status === 'partial' || inv.status === 'partially_paid';

                return {
                    ...inv,
                    amount: totalAmount,
                    amount_paid: paidAmount,
                    remaining_amount: remainingAmount,
                    status: isPartial ? 'partial' : 'unpaid'
                };
            });

        db.close();

        res.json({
            success: true,
            data: filteredInvoices
        });

    } catch (error) {
        console.error('Error getting customer invoices:', error);
        res.status(500).json({
            success: false,
            message: 'Error getting customer invoices: ' + error.message
        });
    }
});

// Payments list
router.get('/payments', collectorAuth, async (req, res) => {
    try {
        const collectorId = req.collector.id;

        // Get collector info menggunakan BillingManager
        const collector = await billingManager.getCollectorById(collectorId);

        if (!collector) {
            return res.status(404).render('error', {
                message: 'Collector not found',
                error: {}
            });
        }

        // Get all payments menggunakan BillingManager
        const payments = await billingManager.getCollectorAllPayments(collectorId);

        const appSettings = await getAppSettings();

        res.render('collector/payments', {
            title: 'Riwayat Pembayaran',
            appSettings: appSettings,
            collector: collector,
            payments: payments
        });

    } catch (error) {
        console.error('Error loading payments:', error);
        res.status(500).render('error', {
            message: 'Error loading payments',
            error: process.env.NODE_ENV === 'development' ? error : {}
        });
    }
});

// Customers list
// API: Get Customers (Server-Side Pagination)
router.get('/api/customers', collectorAuth, async (req, res) => {
    try {
        const collectorId = req.collector.id;
        const page = Math.max(1, parseInt(req.query.page, 10) || 1);
        const rawLimit = parseInt(req.query.limit, 10) || 20;
        const limit = Math.min(200, Math.max(1, rawLimit));
        const search = (req.query.search || '').toString().trim().toLowerCase();
        const statusFilter = (req.query.status || '').toString().trim().toLowerCase();
        const sortFilter = (req.query.sort || '').toString().trim().toLowerCase();
        
        const dbPath = path.join(__dirname, '../data/billing.db');
        const db = new sqlite3.Database(dbPath);

        // Get customers filtered by assigned coverage area
        const filteredCustomerIds = await new Promise((resolve, reject) => {
            const sql = `
                SELECT c.id 
                FROM customers c
                JOIN collector_coverage_areas cca ON c.coverage_area_id = cca.coverage_area_id
                WHERE cca.collector_id = ?
            `;
            db.all(sql, [collectorId], (err, rows) => {
                if (err) reject(err);
                else resolve(new Set((rows || []).map(r => r.id)));
            });
        });
        db.close();

        const allCustomers = await billingManager.getCustomers();
        const validFilters = new Set(['paid', 'unpaid', 'overdue', 'no_invoice', 'partial', 'partially_paid', 'inactive', 'suspended']);
        
        // Base filter: active/suspended/non-active AND inside coverage area
        const scopedCustomers = (allCustomers || []).filter(c => 
            (['active', 'suspended', 'non-active', 'inactive'].includes(c.status)) && filteredCustomerIds.has(c.id)
        );

        // Summary counts within collector's scope (unaffected by status tab, respects search if any)
        const matchesSearch = (c) => {
            if (!search) return true;
            const idStr = c.id != null ? String(c.id) : '';
            const cleanIdSearch = search.replace(/^#|^cust-?/i, '');
            const searchDigits = search.replace(/\D/g, '');
            const phoneLower = (c.phone || '').toLowerCase();
            const phoneDigits = phoneLower.replace(/\D/g, '');
            const normalizedSearchDigits = searchDigits.startsWith('0')
                ? '62' + searchDigits.slice(1)
                : (searchDigits.startsWith('62') ? searchDigits : '');
            const normalizedPhoneDigits = phoneDigits.startsWith('0')
                ? '62' + phoneDigits.slice(1)
                : phoneDigits;

            return (
                (c.name && c.name.toLowerCase().includes(search)) ||
                (phoneLower && phoneLower.includes(search)) ||
                (searchDigits.length >= 3 && (
                    phoneDigits.includes(searchDigits) ||
                    (normalizedSearchDigits && normalizedPhoneDigits.includes(normalizedSearchDigits))
                )) ||
                (c.pppoe_username && c.pppoe_username.toLowerCase().includes(search)) ||
                (c.username && c.username.toLowerCase().includes(search)) ||
                (c.address && c.address.toLowerCase().includes(search)) ||
                (c.coverage_area_name && c.coverage_area_name.toLowerCase().includes(search)) ||
                (idStr && (idStr === cleanIdSearch || (`#${idStr}`) === search))
            );
        };

        const searchMatched = scopedCustomers.filter(matchesSearch);

        const summary = {
            totalAll: searchMatched.length,
            paid: searchMatched.filter(c => c.payment_status === 'paid').length,
            unpaid: searchMatched.filter(c => ['unpaid', 'partial', 'partially_paid'].includes(c.payment_status)).length,
            overdue: searchMatched.filter(c => c.payment_status === 'overdue').length,
            inactive: searchMatched.filter(c => c.status === 'non-active' || c.status === 'inactive' || c.status === 'suspended').length
        };

        let customers = searchMatched;

        // Apply Status Filter
        if (validFilters.has(statusFilter)) {
            if (statusFilter === 'unpaid') {
                customers = customers.filter(c => ['unpaid', 'partial', 'partially_paid'].includes(c.payment_status));
            } else if (statusFilter === 'inactive') {
                customers = customers.filter(c => c.status === 'non-active' || c.status === 'inactive');
            } else if (statusFilter === 'suspended') {
                customers = customers.filter(c => c.status === 'suspended');
            } else {
                customers = customers.filter(c => (c.payment_status || '') === statusFilter);
            }
        }

        // Apply Sort
        if (sortFilter === 'terbaru') {
            customers.sort((a, b) => new Date(b.join_date || 0) - new Date(a.join_date || 0) || (b.id - a.id));
        } else if (sortFilter === 'terlama') {
            customers.sort((a, b) => new Date(a.join_date || 0) - new Date(b.join_date || 0) || (a.id - b.id));
        } else {
            // Default sort A-Z by name
            customers.sort((a, b) => (a.name || '').localeCompare(b.name || '', 'id', { sensitivity: 'base' }));
        }

        // Apply Pagination
        const totalCustomers = customers.length;
        const totalPages = Math.max(1, Math.ceil(totalCustomers / limit));
        const safePage = Math.min(page, totalPages);
        const startIndex = (safePage - 1) * limit;
        const endIndex = startIndex + limit;
        const paginatedCustomers = customers.slice(startIndex, endIndex);

        res.json({
            success: true,
            data: paginatedCustomers,
            summary,
            pagination: {
                total: totalCustomers,
                page: safePage,
                limit: limit,
                totalPages: totalCustomers === 0 ? 0 : totalPages
            }
        });

    } catch (error) {
        console.error('Error fetching API customers:', error);
        res.status(500).json({ success: false, message: 'Server error' });
    }
});

// Customers list (Shell view)
router.get('/customers', collectorAuth, async (req, res) => {
    try {
        const statusFilter = (req.query.status || '').toString().trim().toLowerCase();
        const sortFilter = (req.query.sort || '').toString().trim().toLowerCase();
        const searchQuery = (req.query.search || '').toString().trim();
        const initialPage = Math.max(1, parseInt(req.query.page, 10) || 1);
        const validFilters = new Set(['paid', 'unpaid', 'overdue', 'no_invoice', 'partial', 'inactive', 'suspended']);
        
        const appSettings = await getAppSettings();
        
        res.render('collector/customers', {
            title: 'Daftar Pelanggan',
            appSettings: appSettings,
            collector: req.collector,
            currentStatusFilter: validFilters.has(statusFilter) ? statusFilter : '',
            currentSortFilter: sortFilter,
            currentSearchQuery: searchQuery,
            currentPageNumber: initialPage
        });
    } catch (error) {
        console.error('Error loading customers page:', error);
        res.status(500).render('error', { message: 'Error loading page', error: {} });
    }
});

// Customer Gallery (Shell view)
router.get('/customer-gallery', collectorAuth, async (req, res) => {
    try {
        const statusFilter = (req.query.status || '').toString().toLowerCase();
        const sortFilter = (req.query.sort || '').toString().toLowerCase();
        const validFilters = new Set(['paid', 'unpaid', 'overdue', 'no_invoice']);
        
        const appSettings = await getAppSettings();

        res.render('collector/customer-gallery', {
            title: 'Galeri Rumah Pelanggan',
            appSettings: appSettings,
            collector: req.collector,
            currentStatusFilter: validFilters.has(statusFilter) ? statusFilter : '',
            currentSortFilter: sortFilter
        });
    } catch (error) {
        console.error('Error loading gallery page:', error);
        res.status(500).render('error', { message: 'Error loading page', error: {} });
    }
});

// Profile page
router.get('/profile', collectorAuth, async (req, res) => {
    try {
        const collectorId = req.collector.id;
        const dbPath = path.join(__dirname, '../data/billing.db');
        const db = new sqlite3.Database(dbPath);

        // Get collector info
        const collector = await new Promise((resolve, reject) => {
            db.get('SELECT * FROM collectors WHERE id = ?', [collectorId], (err, row) => {
                if (err) reject(err);
                else resolve(row);
            });
        });

        // Get statistics
        const [totalPayments, totalCommission, customersServed] = await Promise.all([
            // Total payments this month
            new Promise((resolve, reject) => {
                db.get(`
                    SELECT COALESCE(SUM(payment_amount), 0) as total
                    FROM collector_payments 
                    WHERE collector_id = ? 
                    AND strftime('%Y-%m', collected_at) = strftime('%Y-%m', 'now', '+7 hours')
                    AND status = 'completed'
                `, [collectorId], (err, row) => {
                    if (err) reject(err);
                    else resolve(Math.round(parseFloat(row ? row.total : 0)));
                });
            }),
            // Total commission this month
            new Promise((resolve, reject) => {
                db.get(`
                    SELECT COALESCE(SUM(commission_amount), 0) as total
                    FROM collector_payments 
                    WHERE collector_id = ? 
                    AND strftime('%Y-%m', collected_at) = strftime('%Y-%m', 'now', '+7 hours')
                    AND status = 'completed'
                `, [collectorId], (err, row) => {
                    if (err) reject(err);
                    else resolve(Math.round(parseFloat(row ? row.total : 0)));
                });
            }),
            // Count unique customers served this month
            new Promise((resolve, reject) => {
                db.get(`
                    SELECT COUNT(DISTINCT customer_id) as count
                    FROM collector_payments 
                    WHERE collector_id = ? 
                    AND strftime('%Y-%m', collected_at) = strftime('%Y-%m', 'now', '+7 hours')
                    AND status = 'completed'
                `, [collectorId], (err, row) => {
                    if (err) reject(err);
                    else resolve(parseInt(row ? row.count : 0));
                });
            })
        ]);

        const appSettings = await getAppSettings();

        db.close();

        res.render('collector/profile', {
            title: 'Profil Saya',
            appSettings: appSettings,
            collector: collector,
            statistics: {
                totalPayments: totalPayments,
                totalCommission: totalCommission,
                customersServed: customersServed
            }
        });

    } catch (error) {
        console.error('Error loading profile:', error);
        res.status(500).render('error', {
            message: 'Error loading profile',
            error: process.env.NODE_ENV === 'development' ? error : {}
        });
    }
});

// Edit profile page
router.get('/profile/edit', collectorAuth, async (req, res) => {
    try {
        const collectorId = req.collector.id;
        const dbPath = path.join(__dirname, '../data/billing.db');
        const db = new sqlite3.Database(dbPath);

        // Get collector info
        const collector = await new Promise((resolve, reject) => {
            db.get('SELECT * FROM collectors WHERE id = ?', [collectorId], (err, row) => {
                if (err) reject(err);
                else resolve(row);
            });
        });

        const appSettings = await getAppSettings();

        db.close();

        res.render('collector/profile-edit', {
            title: 'Edit Profil',
            appSettings: appSettings,
            collector: collector
        });

    } catch (error) {
        console.error('Error loading edit profile:', error);
        res.status(500).render('error', {
            message: 'Error loading edit profile',
            error: process.env.NODE_ENV === 'development' ? error : {}
        });
    }
});

// Update profile
router.post('/api/profile/update', collectorAuth, async (req, res) => {
    try {
        const collectorId = req.collector.id;
        const { name, phone, email } = req.body;

        if (!name || name.trim() === '') {
            return res.status(400).json({
                success: false,
                message: 'Nama tidak boleh kosong'
            });
        }

        const dbPath = path.join(__dirname, '../data/billing.db');
        const db = new sqlite3.Database(dbPath);

        let finalPhone = null;
        if (phone && String(phone).trim()) {
            const pCheck = validatePhone(phone, req.body.phone_country_code || 'ID');
            if (!pCheck.valid) {
                db.close();
                return res.status(400).json({ success: false, message: pCheck.message });
            }
            finalPhone = pCheck.e164;
        }

        // Update collector info
        await new Promise((resolve, reject) => {
            db.run(`
                UPDATE collectors 
                SET name = ?, phone = ?, email = ?, updated_at = (datetime('now', '+7 hours'))
                WHERE id = ?
            `, [name.trim(), finalPhone, email?.trim() || null, collectorId], (err) => {
                if (err) reject(err);
                else resolve();
            });
        });

        db.close();

        res.json({
            success: true,
            message: 'Profil berhasil diperbarui'
        });

    } catch (error) {
        console.error('Error updating profile:', error);
        res.status(500).json({
            success: false,
            message: 'Error updating profile: ' + error.message
        });
    }
});

// Update password
router.post('/api/profile/update-password', collectorAuth, async (req, res) => {
    try {
        const collectorId = req.collector.id;
        const { currentPassword, newPassword } = req.body;

        if (!currentPassword || !newPassword) {
            return res.status(400).json({
                success: false,
                message: 'Password lama dan password baru harus diisi'
            });
        }

        if (newPassword.length < 6) {
            return res.status(400).json({
                success: false,
                message: 'Password baru minimal 6 karakter'
            });
        }

        const dbPath = path.join(__dirname, '../data/billing.db');
        const db = new sqlite3.Database(dbPath);

        // Get current collector data
        const collector = await new Promise((resolve, reject) => {
            db.get('SELECT * FROM collectors WHERE id = ?', [collectorId], (err, row) => {
                if (err) reject(err);
                else resolve(row);
            });
        });

        if (!collector) {
            db.close();
            return res.status(404).json({
                success: false,
                message: 'Tukang tagih tidak ditemukan'
            });
        }

        // Verify current password using bcrypt
        const validPassword = collector.password ? bcrypt.compareSync(currentPassword, collector.password) : false;

        if (!validPassword) {
            db.close();
            return res.status(400).json({
                success: false,
                message: 'Password lama tidak benar'
            });
        }

        // Hash new password
        const hashedNewPassword = bcrypt.hashSync(newPassword, 10);

        // Update password
        await new Promise((resolve, reject) => {
            db.run(`
                UPDATE collectors 
                SET password = ?, updated_at = (datetime('now', '+7 hours'))
                WHERE id = ?
            `, [hashedNewPassword, collectorId], (err) => {
                if (err) reject(err);
                else resolve();
            });
        });

        db.close();

        res.json({
            success: true,
            message: 'Password berhasil diperbarui'
        });

    } catch (error) {
        console.error('Error updating password:', error);
        res.status(500).json({
            success: false,
            message: 'Error updating password: ' + error.message
        });
    }
});

// Submit payment (Updated to save as PENDING REQUEST)
router.post('/api/payment', collectorAuth, upload.single('proof_image'), async (req, res) => {
    try {
        const collectorId = req.collector.id;
        const { customer_id, payment_amount, payment_method, notes, invoice_ids, compensation } = req.body;
        const proofFile = req.file;

        // Validation
        if (!customer_id || !payment_amount || !payment_method) {
            return res.status(400).json({
                success: false,
                message: 'Customer, jumlah, dan metode pembayaran wajib diisi'
            });
        }

        // if (!proofFile) {
        //     return res.status(400).json({
        //         success: false,
        //         message: 'Bukti nota/foto wajib diupload'
        //     });
        // }

        const paymentAmountNum = Number(payment_amount);
        if (isNaN(paymentAmountNum) || paymentAmountNum <= 0) {
            return res.status(400).json({
                success: false,
                message: 'Jumlah pembayaran tidak valid'
            });
        }

        const compensationNum = Number(compensation) || 0;
        if (isNaN(compensationNum) || compensationNum < 0) {
            return res.status(400).json({
                success: false,
                message: 'Jumlah kompensasi tidak valid'
            });
        }

        // Parse invoice IDs
        let parsedInvoiceIds = [];
        if (invoice_ids) {
            try {
                parsedInvoiceIds = typeof invoice_ids === 'string' ? JSON.parse(invoice_ids) : invoice_ids;
            } catch (e) {
                console.error('Error parsing invoice_ids:', e);
            }
        }

        const dbPath = path.join(__dirname, '../data/billing.db');
        const db = new sqlite3.Database(dbPath);

        const inScope = await verifyCollectorCustomerScope(db, collectorId, customer_id);
        if (!inScope) {
            db.close();
            return res.status(403).json({
                success: false,
                message: 'Akses ditolak: pelanggan berada di luar wilayah tugas Anda'
            });
        }

        const newInvoiceIdsList = Array.isArray(parsedInvoiceIds) ? parsedInvoiceIds.map(String) : [];
        if (newInvoiceIdsList.length > 0) {
            const ph = newInvoiceIdsList.map(() => '?').join(',');
            const ownedCount = await new Promise((resolve, reject) => {
                db.get(
                    `SELECT COUNT(*) AS cnt FROM invoices WHERE id IN (${ph}) AND customer_id = ?`,
                    [...newInvoiceIdsList, customer_id],
                    (err, row) => err ? reject(err) : resolve(row?.cnt || 0)
                );
            });
            if (ownedCount !== newInvoiceIdsList.length) {
                db.close();
                return res.status(403).json({
                    success: false,
                    message: 'Akses ditolak: terdapat ID invoice yang bukan milik pelanggan ini'
                });
            }
        }

        // Check for existing pending payments for this customer to prevent duplicates
        const pendingPayments = await new Promise((resolve, reject) => {
            db.all(`
                SELECT invoice_ids FROM collector_payment_requests 
                WHERE customer_id = ? AND status = 'pending'
            `, [customer_id], (err, rows) => {
                if (err) reject(err);
                else resolve(rows || []);
            });
        });
        let isDuplicate = false;
        
        if (newInvoiceIdsList.length > 0) {
            for (const pending of pendingPayments) {
                try {
                    const existingIds = JSON.parse(pending.invoice_ids || '[]').map(String);
                    if (newInvoiceIdsList.some(id => existingIds.includes(id))) {
                        isDuplicate = true;
                        break;
                    }
                } catch (e) {
                    console.error('Error parsing existing invoice_ids:', e);
                }
            }
        }

        if (isDuplicate) {
            db.close();
            return res.status(400).json({ 
                success: false, 
                message: 'Gagal: Pembayaran untuk tagihan ini sudah diinput dan sedang menunggu verifikasi admin.' 
            });
        }

        // Save to collector_payment_requests instead of processing immediately
        const proofImagePath = proofFile ? `/uploads/proofs/${proofFile.filename}` : null;
        
        const result = await new Promise((resolve, reject) => {
            db.run(`
                INSERT INTO collector_payment_requests (
                    collector_id, customer_id, amount, payment_method, 
                    proof_image, notes, invoice_ids, status, compensation, created_at, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, (datetime('now', '+7 hours')), (datetime('now', '+7 hours')))
            `, [
                collectorId, 
                customer_id, 
                paymentAmountNum, 
                payment_method, 
                proofImagePath, 
                notes || '', 
                JSON.stringify(parsedInvoiceIds),
                compensationNum
            ], function(err) {
                if (err) reject(err);
                else resolve({ id: this.lastID });
            });
        });

        db.close();

        // Notifikasi ke Admin bahwa ada setoran baru menunggu verifikasi
        try {
            const collector = await billingManager.getCollectorById(collectorId);
            const customer = await billingManager.getCustomerById(Number(customer_id));
            
            await whatsappNotifications.sendCollectorPaymentNotificationToAdmins({
                collector_name: collector?.name || 'Unknown',
                customer_name: customer?.name || 'Unknown',
                amount: paymentAmountNum.toLocaleString('id-ID'),
                payment_method: payment_method
            });
        } catch (notifErr) {
            console.error('Error sending admin verification notification:', notifErr);
        }

        // Trigger local admin notification
        try {
            const collector = await billingManager.getCollectorById(collectorId);
            const customer = await billingManager.getCustomerById(Number(customer_id));
            await adminNotificationService.addNotification(
                'collector_request',
                'Setoran Menunggu Verifikasi',
                `Kolektor ${collector?.name || 'Unknown'} mengirim setoran Rp ${paymentAmountNum.toLocaleString('id-ID')} dari ${customer?.name || 'Unknown'}.`
            );
        } catch (notifErr) {
            console.error('[NOTIF] Error triggering collector request notification:', notifErr);
        }

        await auditService.logActivity({
            req,
            action: 'COLLECTOR_PAYMENT_SUBMIT',
            module: 'PAYMENT',
            resourceType: 'COLLECTOR_PAYMENT_REQUEST',
            resourceId: String(result.id),
            description: `Kolektor ${req.collector.name} mencatat setoran Rp ${paymentAmountNum.toLocaleString('id-ID')} (${payment_method}) untuk pelanggan #${customer_id}`,
            afterData: { request_id: result.id, customer_id, amount: paymentAmountNum, payment_method, invoice_ids: parsedInvoiceIds }
        }).catch(() => {});

        res.json({
            success: true,
            message: 'Pembayaran telah dikirim dan menunggu verifikasi admin',
            request_id: result.id,
            is_pending: true,
            invoice_ids: parsedInvoiceIds
        });

    } catch (error) {
        console.error('Error saving payment request:', error);
        res.status(500).json({
            success: false,
            message: 'Gagal mengirim pembayaran: ' + error.message
        });
    }
});

// Thermal print route for collector
router.get('/invoices/print/thermal/:id', collectorAuth, async (req, res) => {
    try {
        const collectorId = req.collector.id;
        const invoice = await billingManager.getInvoiceById(req.params.id);
        if (!invoice) {
            const appSettings = await getAppSettings();
            return res.status(404).render('error', { 
                message: 'Invoice tidak ditemukan', 
                error: '',
                appSettings 
            });
        }

        const dbPath = path.join(__dirname, '../data/billing.db');
        const db = new sqlite3.Database(dbPath);
        const inScope = await verifyCollectorCustomerScope(db, collectorId, invoice.customer_id);
        const collectedBySelf = inScope || await new Promise((resolve, reject) => {
            db.get(
                `SELECT 1 FROM payments WHERE invoice_id = ? AND collector_id = ? LIMIT 1`,
                [invoice.id, collectorId],
                (err, row) => err ? reject(err) : resolve(Boolean(row))
            );
        });
        db.close();

        if (!collectedBySelf) {
            const appSettings = await getAppSettings();
            return res.status(403).render('error', {
                message: 'Akses ditolak',
                error: 'Invoice berada di luar wilayah tugas Anda',
                appSettings
            });
        }

        // Parse items if they are JSON string
        if (invoice.items && typeof invoice.items === 'string') {
            try {
                invoice.items = JSON.parse(invoice.items);
            } catch (e) {
                invoice.items = [];
            }
        }

        const appSettings = await getAppSettings();

        res.render('admin/billing/print-thermal', {
            title: 'Cetak Thermal',
            invoice,
            appSettings: appSettings,
            user: req.collector // Provide collector user info
        });
    } catch (error) {
        console.error('Error printing thermal invoice:', error);
        res.status(500).render('error', { message: 'Gagal mencetak invoice', error: error.message });
    }
});

// GET: All notifications for collector
router.get('/notifications', collectorAuth, async (req, res) => {
    try {
        const collectorId = req.collector.id;
        const appSettings = await getAppSettings();
        const notifications = await userNotificationService.getNotifications(collectorId, 'Collector', 50);
        
        res.render('collector/notifications', {
            title: 'Pusat Notifikasi',
            appSettings,
            notifications,
            collector: req.collector
        });
    } catch (error) {
        console.error('Error loading notifications:', error);
        res.redirect('/collector/dashboard');
    }
});

// POST: Mark notification as read
router.post('/notifications/mark-read/:id', collectorAuth, async (req, res) => {
    try {
        const collectorId = req.collector.id;
        await userNotificationService.markAsRead(req.params.id, collectorId, 'Collector');
        res.json({ success: true });
    } catch (error) {
        console.error('Error marking notification as read:', error);
        res.status(500).json({ success: false, message: 'Internal Server Error' });
    }
});

// POST: Mark all notifications as read
router.post('/notifications/mark-all-read', collectorAuth, async (req, res) => {
    try {
        const collectorId = req.collector.id;
        await userNotificationService.markAllAsRead(collectorId, 'Collector');
        res.json({ success: true });
    } catch (error) {
        console.error('Error marking all notifications as read:', error);
        res.status(500).json({ success: false, message: 'Internal Server Error' });
    }
});

// Helper function to get app settings
async function getAppSettings() {
    try {
        return {
            companyHeader: getSetting('company_header', 'Sistem Billing'),
            companyName: getSetting('company_name', 'Sistem Billing'),
            footerInfo: getSetting('footer_info', ''),
            logoFilename: getSetting('logo_filename', 'logo.png'),
            company_slogan: getSetting('company_slogan', ''),
            company_website: getSetting('company_website', ''),
            invoice_notes: getSetting('invoice_notes', ''),
            contact_phone: getSetting('contact_phone', ''),
            contact_email: getSetting('contact_email', ''),
            contact_address: getSetting('contact_address', ''),
            contact_whatsapp: getSetting('contact_whatsapp', '')
        };
    } catch (error) {
        console.error('Error getting app settings:', error);
        return {
            companyHeader: 'Sistem Billing',
            companyName: 'Sistem Billing'
        };
    }
}

// Remittance Form (Setor ke Admin)
router.get('/remittance', collectorAuth, async (req, res) => {
    try {
        const collectorId = req.collector.id;
        const dbPath = path.join(__dirname, '../data/billing.db');
        const db = new sqlite3.Database(dbPath);

        // Get statistics untuk hitung wajib setor
        const stats = await new Promise((resolve, reject) => {
            db.get(`
                SELECT 
                    COALESCE(SUM(payment_amount), 0) as total_tagihan,
                    COALESCE(SUM(commission_amount), 0) as total_komisi
                FROM collector_payments 
                WHERE collector_id = ? AND status = 'completed'
            `, [collectorId], (err, row) => {
                if (err) reject(err);
                else resolve(row || { total_tagihan: 0, total_komisi: 0 });
            });
        });

        // Get total setoran berdasarkan status (pisahkan tunai/transfer vs potongan fee agar selaras dengan dashboard)
        const remittedStats = await new Promise((resolve, reject) => {
            db.get(`
                SELECT 
                    COALESCE(SUM(CASE WHEN COALESCE(status, 'verified') = 'verified' THEN amount ELSE 0 END), 0) as total_verified,
                    COALESCE(SUM(CASE WHEN COALESCE(status, 'verified') = 'verified' AND LOWER(COALESCE(payment_method, '')) != 'fee_deduction' THEN amount ELSE 0 END), 0) as verified_cash_transfer,
                    COALESCE(SUM(CASE WHEN COALESCE(status, 'verified') = 'verified' AND LOWER(COALESCE(payment_method, '')) = 'fee_deduction' THEN amount ELSE 0 END), 0) as verified_fee_deduction,
                    COALESCE(SUM(CASE WHEN status = 'pending' THEN amount ELSE 0 END), 0) as total_pending,
                    COALESCE(SUM(amount), 0) as total_all
                FROM collector_remittances
                WHERE collector_id = ?
            `, [collectorId], (err, row) => {
                if (err) resolve({ total_verified: 0, verified_cash_transfer: 0, verified_fee_deduction: 0, total_pending: 0, total_all: 0 });
                else resolve(row || { total_verified: 0, verified_cash_transfer: 0, verified_fee_deduction: 0, total_pending: 0, total_all: 0 });
            });
        });

        // Get riwayat setoran kolektor ini lengkap
        const history = await new Promise((resolve, reject) => {
            db.all(`
                SELECT * FROM collector_remittances 
                WHERE collector_id = ? 
                ORDER BY received_at DESC
            `, [collectorId], (err, rows) => {
                if (err) resolve([]);
                else resolve(rows || []);
            });
        });

        db.close();

        const feeDeductionVerified = Number(remittedStats.verified_fee_deduction || 0);
        const cashTransferVerified = Number(remittedStats.verified_cash_transfer || 0);
        const wajibSetor = Math.max(0, stats.total_tagihan - stats.total_komisi - remittedStats.total_verified);
        const appSettings = await getAppSettings();

        const remittanceStats = {
            totalVerified: cashTransferVerified,
            totalFeeDeduction: feeDeductionVerified,
            totalPending: remittedStats.total_pending,
            totalAll: remittedStats.total_all,
            totalCollectedNet: Math.max(0, stats.total_tagihan - stats.total_komisi - feeDeductionVerified),
            wajibSetor: wajibSetor
        };

        res.render('collector/remittance', {
            title: 'Setor Ke Admin',
            appSettings: appSettings,
            collector: req.collector,
            wajibSetor: wajibSetor,
            remittanceStats: remittanceStats,
            history: history
        });

    } catch (error) {
        console.error('Error loading remittance form:', error);
        res.status(500).render('error', {
            message: 'Error loading remittance form',
            error: process.env.NODE_ENV === 'development' ? error : {}
        });
    }
});

// Submit Remittance Request
router.post('/api/remittance', collectorAuth, upload.single('proof_image'), async (req, res) => {
    try {
        const collectorId = req.collector.id;
        const { amount, payment_method, notes } = req.body;
        const proofFile = req.file;

        if (!amount || !payment_method) {
            return res.status(400).json({ success: false, message: 'Nominal dan metode wajib diisi' });
        }

        const amountNum = Number(amount);
        if (!Number.isFinite(amountNum) || amountNum <= 0 || amountNum > 999999999) {
            return res.status(400).json({ success: false, message: 'Nominal setoran tidak valid' });
        }

        const dbPath = path.join(__dirname, '../data/billing.db');
        const db = new sqlite3.Database(dbPath);

        const proofImagePath = proofFile ? `/uploads/proofs/${proofFile.filename}` : null;

        await new Promise((resolve, reject) => {
            db.run(`
                INSERT INTO collector_remittances (
                    collector_id, amount, payment_method, notes, proof_image, status, received_at
                ) VALUES (?, ?, ?, ?, ?, 'pending', (datetime('now', '+7 hours')))
            `, [collectorId, amountNum, payment_method, notes || '', proofImagePath], function(err) {
                if (err) reject(err);
                else resolve();
            });
        });

        db.close();

        // Notifikasi ke Admin
        try {
            await adminNotificationService.addNotification(
                'collector_remittance',
                'Setoran Baru Dari Kolektor',
                `Kolektor ${req.collector.name} telah mengirim setoran sebesar Rp ${Number(amount).toLocaleString('id-ID')}. Mohon segera verifikasi.`,
                collectorId
            );
        } catch (e) {
            console.error('Error sending admin notification for remittance:', e);
        }

        await auditService.logActivity({
            req,
            action: 'REMITTANCE_SUBMIT',
            module: 'PAYMENT',
            resourceType: 'REMITTANCE',
            resourceId: String(collectorId),
            description: `Kolektor ${req.collector.name} mengajukan setoran tunai/transfer Rp ${amountNum.toLocaleString('id-ID')} (${payment_method})`,
            afterData: { collector_id: collectorId, amount: amountNum, payment_method }
        }).catch(() => {});

        res.json({ success: true, message: 'Setoran berhasil dikirim. Menunggu verifikasi admin.' });

    } catch (error) {
        console.error('Error submitting remittance:', error);
        res.status(500).json({ success: false, message: 'Gagal mengirim setoran: ' + error.message });
    }
});

module.exports = router;
