const express = require('express');
const router = express.Router();
const { adminAuth } = require('./adminAuth');
const fs = require('fs');
const path = require('path');

const { getDevices } = require('../config/genieacs');
const { getActivePPPoEConnections, getInactivePPPoEUsers, getMikrotikPPPoEStats } = require('../config/mikrotik');
const settingsManager = require('../config/settingsManager');
const { getSettingsWithCache } = settingsManager;
const { getVersionInfo, getVersionBadge } = require('../config/version-utils');
const financeAnalytics = require('../services/financeAnalytics');
const dbService = require('../services/dbService');
const billingManager = require('../config/billing');
const geminiAi = require('../services/geminiAi');
const logger = require('../config/logger');

// GET: Dashboard admin
router.get('/dashboard', adminAuth, async (req, res) => {
  let settings = settingsManager.getSettingsWithCache();
  
  // Validation logic...
  const shouldRevalidate = !req.session.configValidation || 
                          !req.session.configValidation.hasValidationRun ||
                          req.session.configValidation.lastValidationTime < (Date.now() - 30000);

  if (shouldRevalidate) {
    setImmediate(async () => {
      try {
        const { validateConfiguration, getValidationSummary, checkForDefaultSettings } = require('../config/configValidator');
        const validationResults = await validateConfiguration();
        req.session.configValidation = {
          hasValidationRun: true,
          results: validationResults,
          summary: getValidationSummary(),
          defaultSettingsWarnings: checkForDefaultSettings(),
          lastValidationTime: Date.now()
        };
      } catch (error) {}
    });
  }



    try {
        logger.info('📊 [DASHBOARD] Fetching summary stats for initial render...');
        const troubleReport = require('../config/troubleReport');
        const [allCustomers, revToday, arrears, revMonth, expMonth, customerStatusStats, collectionStats, newCustomersStats] = await Promise.all([
            billingManager.getCustomers(),
            dbService.dbGet("SELECT SUM(amount - COALESCE(discount, 0)) as total FROM invoices WHERE date(payment_date) = date('now', '+7 hours') AND LOWER(status) = 'paid'"),
            dbService.dbGet("SELECT SUM(amount - COALESCE(amount_paid, 0) - COALESCE(discount, 0)) as total FROM invoices WHERE LOWER(status) NOT IN ('paid', 'void')"),
            dbService.dbGet("SELECT SUM(amount - COALESCE(discount, 0)) as total FROM invoices WHERE LOWER(status) = 'paid' AND strftime('%Y-%m', payment_date) = strftime('%Y-%m', 'now', '+7 hours')"),
            dbService.dbGet("SELECT SUM(amount) as total FROM expenses WHERE strftime('%Y-%m', expense_date) = strftime('%Y-%m', 'now', '+7 hours')"),
            dbService.dbGet("SELECT SUM(CASE WHEN status = 'active' THEN 1 ELSE 0 END) as active, SUM(CASE WHEN status = 'suspended' THEN 1 ELSE 0 END) as suspended, SUM(CASE WHEN status = 'inactive' THEN 1 ELSE 0 END) as inactive FROM customers"),
            dbService.dbGet("SELECT SUM(amount - COALESCE(discount, 0)) as billed, SUM(amount_paid + CASE WHEN LOWER(status) = 'paid' THEN (amount - COALESCE(amount_paid, 0) - COALESCE(discount, 0)) ELSE 0 END) as paid FROM invoices WHERE strftime('%Y-%m', due_date) = strftime('%Y-%m', 'now', '+7 hours') AND LOWER(status) != 'void'"),
            dbService.dbGet("SELECT COUNT(*) as total FROM customers WHERE strftime('%Y-%m', join_date) = strftime('%Y-%m', 'now', '+7 hours')")
        ]);

        const activeTicketsCount = troubleReport.getAllTroubleReports().filter(r => r.status === 'open' || r.status === 'in_progress').length;

        logger.info(`📊 [DASHBOARD] Stats: Customers=${allCustomers.length}, RevToday=${revToday ? revToday.total : 0}, Arrears=${arrears ? arrears.total : 0}`);

        res.render('admin/dashboard/adminDashboard', {
            user: req.session.adminUser,
            title: 'Dashboard Admin',
            page: 'dashboard',
            genieacsTotal: 0, genieacsOnline: 0, genieacsOffline: 0,
            mikrotikTotal: 0, mikrotikAktif: 0, mikrotikOffline: 0,
            totalCustomers: allCustomers.length || 0,
            activeCustomers: customerStatusStats ? (customerStatusStats.active || 0) : 0,
            suspendedCustomers: customerStatusStats ? (customerStatusStats.suspended || 0) : 0,
            inactiveCustomers: customerStatusStats ? (customerStatusStats.inactive || 0) : 0,
            revenueToday: revToday ? (revToday.total || 0) : 0,
            revenueMonth: revMonth ? (revMonth.total || 0) : 0,
            expenseMonth: expMonth ? (expMonth.total || 0) : 0,
            netIncomeMonth: (revMonth ? (revMonth.total || 0) : 0) - (expMonth ? (expMonth.total || 0) : 0),
            collectionRate: collectionStats && collectionStats.billed > 0 ? Math.round((collectionStats.paid / collectionStats.billed) * 100) : 0,
            newCustomersMonth: newCustomersStats ? (newCustomersStats.total || 0) : 0,
            activeTickets: activeTicketsCount || 0,
            totalArrears: arrears ? (arrears.total || 0) : 0,
            frequentDisconnections: [],
            settings,
            versionInfo: getVersionInfo(),
            versionBadge: getVersionBadge(),
            configValidation: req.session.configValidation || null
        });
    } catch (error) {
        logger.error('📊 [DASHBOARD] Render Error:', error);
        res.render('admin/dashboard/adminDashboard', {
            user: req.session.adminUser,
            title: 'Dashboard Admin',
            page: 'dashboard',
            genieacsTotal: 0, genieacsOnline: 0, genieacsOffline: 0,
            mikrotikTotal: 0, mikrotikAktif: 0, mikrotikOffline: 0,
            totalCustomers: 0, activeCustomers: 0, suspendedCustomers: 0, inactiveCustomers: 0,
            revenueToday: 0, revenueMonth: 0, expenseMonth: 0, netIncomeMonth: 0,
            collectionRate: 0, newCustomersMonth: 0, activeTickets: 0, totalArrears: 0,
            frequentDisconnections: [],
            settings,
            versionInfo: getVersionInfo(),
            versionBadge: getVersionBadge(),
            configValidation: req.session.configValidation || null
        });
    }
});

// API: GET /admin/api/analytics - For interactive charts
router.get('/api/analytics', adminAuth, async (req, res) => {
    try {
        const data = await financeAnalytics.getDashboardAnalytics();
        res.json({ success: true, data });
    } catch (error) {
        console.error('Analytics API Error:', error);
        res.status(500).json({ success: false, message: error.message });
    }
});

// API: GET /admin/api/dashboard/summary-stats
router.get('/api/dashboard/summary-stats', adminAuth, async (req, res) => {
    try {
        logger.info('📊 [DASHBOARD-API] Fetching summary stats...');
        const troubleReport = require('../config/troubleReport');
        const [allCustomers, revToday, arrears, revMonth, expMonth, customerStatusStats, collectionStats, newCustomersStats] = await Promise.all([
            billingManager.getCustomers(),
            dbService.dbGet("SELECT SUM(amount - COALESCE(discount, 0)) as total FROM invoices WHERE date(payment_date) = date('now', '+7 hours') AND LOWER(status) = 'paid'"),
            dbService.dbGet("SELECT SUM(amount - COALESCE(amount_paid, 0) - COALESCE(discount, 0)) as total FROM invoices WHERE LOWER(status) NOT IN ('paid', 'void')"),
            dbService.dbGet("SELECT SUM(amount - COALESCE(discount, 0)) as total FROM invoices WHERE LOWER(status) = 'paid' AND strftime('%Y-%m', payment_date) = strftime('%Y-%m', 'now', '+7 hours')"),
            dbService.dbGet("SELECT SUM(amount) as total FROM expenses WHERE strftime('%Y-%m', expense_date) = strftime('%Y-%m', 'now', '+7 hours')"),
            dbService.dbGet("SELECT SUM(CASE WHEN status = 'active' THEN 1 ELSE 0 END) as active, SUM(CASE WHEN status = 'suspended' THEN 1 ELSE 0 END) as suspended, SUM(CASE WHEN status = 'inactive' THEN 1 ELSE 0 END) as inactive FROM customers"),
            dbService.dbGet("SELECT SUM(amount - COALESCE(discount, 0)) as billed, SUM(amount_paid + CASE WHEN LOWER(status) = 'paid' THEN (amount - COALESCE(amount_paid, 0) - COALESCE(discount, 0)) ELSE 0 END) as paid FROM invoices WHERE strftime('%Y-%m', due_date) = strftime('%Y-%m', 'now', '+7 hours') AND LOWER(status) != 'void'"),
            dbService.dbGet("SELECT COUNT(*) as total FROM customers WHERE strftime('%Y-%m', join_date) = strftime('%Y-%m', 'now', '+7 hours')")
        ]);

        const activeTicketsCount = troubleReport.getAllTroubleReports().filter(r => r.status === 'open' || r.status === 'in_progress').length;

        logger.info(`📊 [DASHBOARD-API] Results: Customers=${allCustomers.length}, RevToday=${revToday ? revToday.total : 0}, Arrears=${arrears ? arrears.total : 0}`);

        res.json({
            success: true,
            totalCustomers: allCustomers.length || 0,
            activeCustomers: customerStatusStats ? (customerStatusStats.active || 0) : 0,
            suspendedCustomers: customerStatusStats ? (customerStatusStats.suspended || 0) : 0,
            inactiveCustomers: customerStatusStats ? (customerStatusStats.inactive || 0) : 0,
            revenueToday: revToday ? (revToday.total || 0) : 0,
            revenueMonth: revMonth ? (revMonth.total || 0) : 0,
            expenseMonth: expMonth ? (expMonth.total || 0) : 0,
            netIncomeMonth: (revMonth ? (revMonth.total || 0) : 0) - (expMonth ? (expMonth.total || 0) : 0),
            collectionRate: collectionStats && collectionStats.billed > 0 ? Math.round((collectionStats.paid / collectionStats.billed) * 100) : 0,
            newCustomersMonth: newCustomersStats ? (newCustomersStats.total || 0) : 0,
            activeTickets: activeTicketsCount || 0,
            totalArrears: arrears ? (arrears.total || 0) : 0
        });

    } catch (error) {
        logger.error('📊 [DASHBOARD-API] Error:', error);
        res.status(500).json({ success: false, message: error.message });
    }
});

// API: GET /admin/api/dashboard/hardware-stats
router.get('/api/dashboard/hardware-stats', adminAuth, async (req, res) => {
    try {
        logger.info('📊 [HARDWARE-STATS] Fetching stats...');
        let genieacsTotal = 0, genieacsOnline = 0, genieacsOffline = 0;
        let mikrotikTotal = 0, mikrotikAktif = 0, mikrotikOffline = 0;

        // GenieACS
        try {
            const { getDevices } = require('../config/genieacs');
            const devices = await Promise.race([
                getDevices(),
                new Promise((_, reject) => setTimeout(() => reject(new Error('GenieACS timeout')), 5000))
            ]);
            genieacsTotal = devices.length;
            const now = Date.now();
            genieacsOnline = devices.filter(dev => dev._lastInform && (now - new Date(dev._lastInform).getTime()) < 3600*1000).length;
            genieacsOffline = genieacsTotal - genieacsOnline;
            logger.info(`📊 [HARDWARE-STATS] GenieACS: Total=${genieacsTotal}, Online=${genieacsOnline}`);
        } catch (e) {
            logger.error('📊 [HARDWARE-STATS] GenieACS Error:', e.message);
        }

        // MikroTik
        try {
            const { getAllMikrotikPPPoEStats } = require('../config/mikrotik');
            const stats = await Promise.race([
                getAllMikrotikPPPoEStats(),
                new Promise((_, reject) => setTimeout(() => reject(new Error('MikroTik timeout')), 10000))
            ]);
            if (stats && stats.success) {
                mikrotikAktif = stats.active;
                mikrotikOffline = stats.offline;
                mikrotikTotal = stats.total;
            }
            logger.info(`📊 [HARDWARE-STATS] MikroTik: Total=${mikrotikTotal}, Active=${mikrotikAktif}`);
        } catch (e) {
            logger.error('📊 [HARDWARE-STATS] MikroTik Error:', e.message);
        }

        res.json({
            success: true,
            genieacs: { total: genieacsTotal, online: genieacsOnline, offline: genieacsOffline },
            mikrotik: { total: mikrotikTotal, active: mikrotikAktif, offline: mikrotikOffline }
        });
    } catch (error) {
        console.error('📊 [HARDWARE-STATS] General Error:', error);
        res.status(500).json({ success: false, message: error.message });
    }
});

// API: GET /admin/api/dashboard/disconnections
router.get('/api/dashboard/disconnections', adminAuth, async (req, res) => {
    try {
        const frequentDisconnections = await billingManager.getFrequentlyDisconnectedCustomers(5);
        res.json({ success: true, data: frequentDisconnections });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

// API: GET /admin/api/generate-insights
router.get('/api/generate-insights', adminAuth, async (req, res) => {
    try {
        const businessData = await financeAnalytics.getBusinessMetrics();
        const insights = await geminiAi.generateCeoInsights(businessData);
        res.json({ 
            success: true, 
            data: {
                report: insights,
                metrics: businessData
            }
        });
    } catch (error) {
        console.error('AI Insights API Error:', error);
        res.status(500).json({ success: false, message: error.message });
    }
});

// API: GET /admin/api/dashboard/export-monthly-report - Export Multi-sheet Excel
router.get('/api/dashboard/export-monthly-report', adminAuth, async (req, res) => {
    try {
        const ExcelJS = require('exceljs');
        const troubleReport = require('../config/troubleReport');
        const settings = settingsManager.getSettingsWithCache();
        const companyName = settings.companyName || 'My ISP';
        const nowJakarta = new Date(new Date().toLocaleString('en-US', { timeZone: 'Asia/Jakarta' }));
        const currentMonthStr = nowJakarta.toISOString().slice(0, 7); // YYYY-MM
        
        let filterRangeText = "Semua Periode (Seluruh Histori)";
        let invoiceWhere = "";
        let invoiceParams = [];
        let expenseWhere = "";
        let expenseParams = [];
        let newCustWhere = "";
        let newCustParams = [];
        let reportsFilterFn = () => true;

        // Executive summary query components
        let sumBilledQuery = "SELECT SUM(amount - COALESCE(discount, 0)) as billed, SUM(amount_paid + CASE WHEN LOWER(status) = 'paid' THEN (amount - COALESCE(amount_paid, 0) - COALESCE(discount, 0)) ELSE 0 END) as paid FROM invoices WHERE LOWER(status) != 'void'";
        let sumRevQuery = "SELECT SUM(amount - COALESCE(discount, 0)) as total FROM invoices WHERE LOWER(status) = 'paid'";
        let sumExpQuery = "SELECT SUM(amount) as total FROM expenses";
        let sumNewCustQuery = "SELECT COUNT(*) as total FROM customers";
        
        let sumBilledParams = [];
        let sumRevParams = [];
        let sumExpParams = [];
        let sumNewCustParams = [];

        if (req.query.period) {
            const targetMonthStr = req.query.period;
            const [yearStr, monthStr] = targetMonthStr.split('-');
            const targetDateObj = new Date(parseInt(yearStr), parseInt(monthStr) - 1, 1);
            filterRangeText = targetDateObj.toLocaleString('id-ID', { month: 'long', year: 'numeric' });
            
            invoiceWhere = "WHERE strftime('%Y-%m', i.due_date) = ? AND LOWER(i.status) != 'void'";
            invoiceParams = [targetMonthStr];
            
            expenseWhere = "WHERE strftime('%Y-%m', expense_date) = ?";
            expenseParams = [targetMonthStr];
            
            newCustWhere = "WHERE strftime('%Y-%m', join_date) = ?";
            newCustParams = [targetMonthStr];
            
            reportsFilterFn = (r) => r.createdAt && r.createdAt.startsWith(targetMonthStr);

            sumBilledQuery += " AND strftime('%Y-%m', due_date) = ?";
            sumBilledParams.push(targetMonthStr);

            sumRevQuery += " AND strftime('%Y-%m', payment_date) = ?";
            sumRevParams.push(targetMonthStr);

            sumExpQuery += " WHERE strftime('%Y-%m', expense_date) = ?";
            sumExpParams.push(targetMonthStr);

            sumNewCustQuery += " WHERE strftime('%Y-%m', join_date) = ?";
            sumNewCustParams.push(targetMonthStr);
        } else if (req.query.start_date && req.query.end_date) {
            const sd = req.query.start_date;
            const ed = req.query.end_date;
            filterRangeText = `Periode: ${sd} s/d ${ed}`;
            
            invoiceWhere = "WHERE date(i.due_date) BETWEEN date(?) AND date(?) AND LOWER(i.status) != 'void'";
            invoiceParams = [sd, ed];
            
            expenseWhere = "WHERE date(expense_date) BETWEEN date(?) AND date(?)";
            expenseParams = [sd, ed];
            
            newCustWhere = "WHERE date(join_date) BETWEEN date(?) AND date(?)";
            newCustParams = [sd, ed];
            
            reportsFilterFn = (r) => {
                const d = r.createdAt ? r.createdAt.slice(0, 10) : '';
                return d >= sd && d <= ed;
            };

            sumBilledQuery += " AND date(due_date) BETWEEN date(?) AND date(?)";
            sumBilledParams.push(sd, ed);

            sumRevQuery += " AND date(payment_date) BETWEEN date(?) AND date(?)";
            sumRevParams.push(sd, ed);

            sumExpQuery += " WHERE date(expense_date) BETWEEN date(?) AND date(?)";
            sumExpParams.push(sd, ed);

            sumNewCustQuery += " WHERE date(join_date) BETWEEN date(?) AND date(?)";
            sumNewCustParams.push(sd, ed);
        } else {
            // All Time - default
            invoiceWhere = "WHERE LOWER(i.status) != 'void'";
            invoiceParams = [];
            expenseWhere = "";
            expenseParams = [];
            newCustWhere = "";
            newCustParams = [];
            reportsFilterFn = () => true;
        }

        logger.info(`📊 [DASHBOARD-EXPORT] Compiling Excel monthly report for: ${filterRangeText}...`);

        // 1. Fetch data
        const [allCustomers, revToday, arrears, revMonth, expMonth, customerStatusStats, collectionStats, newCustomersStats] = await Promise.all([
            billingManager.getCustomers(),
            dbService.dbGet("SELECT SUM(amount - COALESCE(discount, 0)) as total FROM invoices WHERE date(payment_date) = date('now', '+7 hours') AND LOWER(status) = 'paid'"),
            dbService.dbGet("SELECT SUM(amount - COALESCE(amount_paid, 0) - COALESCE(discount, 0)) as total FROM invoices WHERE LOWER(status) NOT IN ('paid', 'void')"),
            dbService.dbGet(sumRevQuery, sumRevParams),
            dbService.dbGet(sumExpQuery, sumExpParams),
            dbService.dbGet("SELECT SUM(CASE WHEN status = 'active' THEN 1 ELSE 0 END) as active, SUM(CASE WHEN status = 'suspended' THEN 1 ELSE 0 END) as suspended, SUM(CASE WHEN status = 'inactive' THEN 1 ELSE 0 END) as inactive FROM customers"),
            dbService.dbGet(sumBilledQuery, sumBilledParams),
            dbService.dbGet(sumNewCustQuery, sumNewCustParams)
        ]);

        const activeTicketsCount = troubleReport.getAllTroubleReports().filter(r => r.status === 'open' || r.status === 'in_progress').length;

        // Details for sheets
        const [invoicesList, expensesList, newCustomersList, masterCustomersList] = await Promise.all([
            dbService.dbAll(`
                SELECT i.invoice_number, c.name as customer_name, c.username as customer_username, 
                       p.name as package_name, i.amount, i.due_date, i.status, i.payment_date, i.payment_method, i.discount
                FROM invoices i
                LEFT JOIN customers c ON i.customer_id = c.id
                LEFT JOIN packages p ON i.package_id = p.id
                ${invoiceWhere}
                ORDER BY i.due_date ASC
            `, invoiceParams),
            dbService.dbAll(`
                SELECT description, category, amount, expense_date, payment_method, notes
                FROM expenses
                ${expenseWhere}
                ORDER BY expense_date DESC
            `, expenseParams),
            dbService.dbAll(`
                SELECT name, username, phone, address, date(join_date) as join_date, status
                FROM customers
                ${newCustWhere}
                ORDER BY join_date DESC
            `, newCustParams),
            dbService.dbAll(`
                SELECT c.id, c.name, c.username, c.phone, c.email, c.address, 
                       c.latitude, c.longitude, c.status, date(c.join_date) as join_date, c.billing_day,
                       c.registration_source, r.name as router_name, 
                       p.name as package_name, p.price as package_price, p.speed as package_speed,
                       ca.name as coverage_area_name
                FROM customers c
                LEFT JOIN routers r ON c.router_id = r.id
                LEFT JOIN packages p ON c.package_id = p.id
                LEFT JOIN coverage_areas ca ON c.coverage_area_id = ca.id
                ORDER BY c.join_date DESC
            `)
        ]);

        const reportsThisMonth = troubleReport.getAllTroubleReports().filter(reportsFilterFn);

        // 2. Build Workbook
        const workbook = new ExcelJS.Workbook();
        workbook.creator = companyName;
        workbook.lastModifiedBy = companyName;
        workbook.created = new Date();

        // ── SHEET 1: RINGKASAN EKSEKUTIF ──
        const summarySheet = workbook.addWorksheet('Ringkasan Eksekutif');
        summarySheet.columns = [
            { header: 'Indikator Utama', key: 'metric', width: 35 },
            { header: 'Nilai', key: 'value', width: 25 },
            { header: 'Satuan / Keterangan', key: 'unit', width: 30 }
        ];

        // Style header
        summarySheet.getRow(3).font = { bold: true, color: { argb: 'FFFFFFFF' } };
        summarySheet.getRow(3).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF3B82F6' } }; // Blue header
        
        // Add Title block
        summarySheet.insertRow(1, [`LAPORAN RINGKASAN ${companyName.toUpperCase()}`, '', '']);
        summarySheet.insertRow(2, [`Periode: ${filterRangeText}`, '', '']);
        summarySheet.getRow(1).font = { bold: true, size: 14 };
        summarySheet.getRow(2).font = { italic: true, size: 10 };
        summarySheet.addRow([]);

        // Add summary rows
        const billingAmount = collectionStats ? (collectionStats.billed || 0) : 0;
        const paidAmount = collectionStats ? (collectionStats.paid || 0) : 0;
        const rate = billingAmount > 0 ? Math.round((paidAmount / billingAmount) * 100) : 0;
        const revValue = revMonth ? (revMonth.total || 0) : 0;
        const expValue = expMonth ? (expMonth.total || 0) : 0;
        const netProfit = revValue - expValue;

        summarySheet.addRow({ metric: '--- STATUS PELANGGAN ---', value: '', unit: '' }).font = { bold: true };
        summarySheet.addRow({ metric: 'Total Pelanggan Terdaftar', value: allCustomers.length, unit: 'Pelanggan' });
        summarySheet.addRow({ metric: 'Pelanggan Aktif', value: customerStatusStats ? (customerStatusStats.active || 0) : 0, unit: 'Pelanggan' });
        summarySheet.addRow({ metric: 'Pelanggan Isolir (Suspended)', value: customerStatusStats ? (customerStatusStats.suspended || 0) : 0, unit: 'Pelanggan' });
        summarySheet.addRow({ metric: 'Pelanggan Nonaktif (Inactive)', value: customerStatusStats ? (customerStatusStats.inactive || 0) : 0, unit: 'Pelanggan' });
        
        summarySheet.addRow([]);
        summarySheet.addRow({ metric: '--- STATUS KEUANGAN ---', value: '', unit: '' }).font = { bold: true };
        summarySheet.addRow({ metric: 'Total Tagihan Terbit', value: billingAmount, unit: 'Rupiah' });
        summarySheet.addRow({ metric: 'Total Uang Masuk / Pendapatan', value: revValue, unit: 'Rupiah' });
        summarySheet.addRow({ metric: 'Total Pengeluaran', value: expValue, unit: 'Rupiah' });
        summarySheet.addRow({ metric: 'Laba / Profit Bersih', value: netProfit, unit: 'Rupiah' });
        summarySheet.addRow({ metric: 'Rasio Penagihan (Collection Rate)', value: `${rate}%`, unit: 'Persentase' });
        summarySheet.addRow({ metric: 'Total Tunggakan Kumulatif', value: arrears ? (arrears.total || 0) : 0, unit: 'Rupiah' });

        summarySheet.addRow([]);
        summarySheet.addRow({ metric: '--- STATUS GANGGUAN & TIKET ---', value: '', unit: '' }).font = { bold: true };
        summarySheet.addRow({ metric: 'Total Tiket Masuk', value: reportsThisMonth.length, unit: 'Tiket' });
        summarySheet.addRow({ metric: 'Tiket Pending (Open / Proses)', value: activeTicketsCount, unit: 'Tiket' });
        summarySheet.addRow({ metric: 'Pelanggan Baru Terpasang', value: newCustomersStats ? (newCustomersStats.total || 0) : 0, unit: 'Pelanggan' });

        // Formatting currency rows
        summarySheet.eachRow((row) => {
            const unitVal = row.getCell('unit').value;
            if (unitVal === 'Rupiah' && typeof row.getCell('value').value === 'number') {
                row.getCell('value').numberFormat = 'Rp#,##0';
            }
        });

        // ── SHEET 2: DATA KEUANGAN ──
        const financeSheet = workbook.addWorksheet('Detail Tagihan');
        financeSheet.columns = [
            { header: 'No Invoice', key: 'invoice_number', width: 20 },
            { header: 'Nama Pelanggan', key: 'customer_name', width: 25 },
            { header: 'Username', key: 'customer_username', width: 20 },
            { header: 'Paket', key: 'package_name', width: 15 },
            { header: 'Jumlah Tagihan', key: 'amount', width: 18 },
            { header: 'Diskon/Potongan', key: 'discount', width: 18 },
            { header: 'Jatuh Tempo', key: 'due_date', width: 15 },
            { header: 'Status', key: 'status', width: 12 },
            { header: 'Tanggal Bayar', key: 'payment_date', width: 20 },
            { header: 'Metode', key: 'payment_method', width: 15 }
        ];
        financeSheet.getRow(1).font = { bold: true, color: { argb: 'FFFFFFFF' } };
        financeSheet.getRow(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF10B981' } }; // Green header
        
        invoicesList.forEach(inv => {
            financeSheet.addRow(inv);
        });
        financeSheet.eachRow((row, rowIdx) => {
            if (rowIdx > 1) {
                row.getCell('amount').numberFormat = 'Rp#,##0';
                row.getCell('discount').numberFormat = 'Rp#,##0';
            }
        });

        // ── SHEET 3: DATA PENGELUARAN ──
        const expenseSheet = workbook.addWorksheet('Detail Pengeluaran');
        expenseSheet.columns = [
            { header: 'Deskripsi', key: 'description', width: 30 },
            { header: 'Kategori', key: 'category', width: 20 },
            { header: 'Jumlah Pengeluaran', key: 'amount', width: 18 },
            { header: 'Tanggal', key: 'expense_date', width: 15 },
            { header: 'Metode Pembayaran', key: 'payment_method', width: 18 },
            { header: 'Catatan', key: 'notes', width: 30 }
        ];
        expenseSheet.getRow(1).font = { bold: true, color: { argb: 'FFFFFFFF' } };
        expenseSheet.getRow(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFEF4444' } }; // Red header

        expensesList.forEach(exp => {
            expenseSheet.addRow(exp);
        });
        expenseSheet.eachRow((row, rowIdx) => {
            if (rowIdx > 1) {
                row.getCell('amount').numberFormat = 'Rp#,##0';
            }
        });

        // ── SHEET 4: PELANGGAN BARU ──
        const newCustSheet = workbook.addWorksheet('Pelanggan Baru');
        newCustSheet.columns = [
            { header: 'Nama', key: 'name', width: 25 },
            { header: 'Username', key: 'username', width: 20 },
            { header: 'No HP', key: 'phone', width: 15 },
            { header: 'Alamat', key: 'address', width: 35 },
            { header: 'Tanggal Gabung', key: 'join_date', width: 20 },
            { header: 'Status', key: 'status', width: 12 }
        ];
        newCustSheet.getRow(1).font = { bold: true, color: { argb: 'FFFFFFFF' } };
        newCustSheet.getRow(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF8B5CF6' } }; // Purple header

        newCustomersList.forEach(cust => {
            newCustSheet.addRow(cust);
        });

        // ── SHEET 5: LAPORAN GANGGUAN ──
        const ticketSheet = workbook.addWorksheet('Detail Gangguan');
        ticketSheet.columns = [
            { header: 'ID Tiket', key: 'id', width: 15 },
            { header: 'Pelanggan', key: 'name', width: 25 },
            { header: 'No HP', key: 'phone', width: 15 },
            { header: 'Kategori', key: 'category', width: 20 },
            { header: 'Masalah', key: 'description', width: 35 },
            { header: 'Prioritas', key: 'priority', width: 12 },
            { header: 'Status', key: 'status', width: 12 },
            { header: 'Teknisi', key: 'technician_name', width: 20 },
            { header: 'Dibuat Pada', key: 'createdAt', width: 20 }
        ];
        ticketSheet.getRow(1).font = { bold: true, color: { argb: 'FFFFFFFF' } };
        ticketSheet.getRow(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF59E0B' } }; // Amber header

        reportsThisMonth.forEach(rep => {
            ticketSheet.addRow({
                id: rep.id,
                name: rep.name,
                phone: rep.phone,
                category: rep.category,
                description: rep.description,
                priority: rep.priority,
                status: rep.status,
                technician_name: rep.technician_name,
                createdAt: rep.createdAt
            });
        });

        // ── SHEET 6: DATA PELANGGAN (MASTER) ──
        const masterCustSheet = workbook.addWorksheet('Data Pelanggan (Master)');
        masterCustSheet.columns = [
            { header: 'ID', key: 'id', width: 8 },
            { header: 'Nama Pelanggan', key: 'name', width: 25 },
            { header: 'Username PPPoE', key: 'username', width: 20 },
            { header: 'No HP', key: 'phone', width: 15 },
            { header: 'Email', key: 'email', width: 20 },
            { header: 'Alamat', key: 'address', width: 35 },
            { header: 'Wilayah / Coverage', key: 'coverage_area_name', width: 20 },
            { header: 'Latitude', key: 'latitude', width: 15 },
            { header: 'Longitude', key: 'longitude', width: 15 },
            { header: 'Status', key: 'status', width: 12 },
            { header: 'Tanggal Gabung', key: 'join_date', width: 20 },
            { header: 'Hari Penagihan', key: 'billing_day', width: 15 },
            { header: 'Sumber Registrasi', key: 'registration_source', width: 18 },
            { header: 'Router', key: 'router_name', width: 15 },
            { header: 'Paket Layanan', key: 'package_name', width: 15 },
            { header: 'Harga Paket', key: 'package_price', width: 15 },
            { header: 'Kecepatan Paket', key: 'package_speed', width: 15 }
        ];
        masterCustSheet.getRow(1).font = { bold: true, color: { argb: 'FFFFFFFF' } };
        masterCustSheet.getRow(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF4B5563' } }; // Dark Gray header

        masterCustomersList.forEach(cust => {
            masterCustSheet.addRow(cust);
        });
        masterCustSheet.eachRow((row, rowIdx) => {
            if (rowIdx > 1) {
                row.getCell('package_price').numberFormat = 'Rp#,##0';
            }
        });

        // Setup headers & response
        res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
        const sanitizedRange = filterRangeText.replace(/[^a-zA-Z0-9]/g, '_').replace(/_+/g, '_');
        res.setHeader('Content-Disposition', `attachment; filename=Laporan_Billing_${sanitizedRange}.xlsx`);

        await workbook.xlsx.write(res);
        res.end();
    } catch (error) {
        logger.error('[DASHBOARD-EXPORT] Failed to export report:', error);
        res.status(500).send('Error generating export: ' + error.message);
    }
});

module.exports = router;

