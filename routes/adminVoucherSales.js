/**
 * Halaman admin penjualan voucher hotspot publik (dipasang di /admin/voucher).
 * Otorisasi (blockTechnicianAccess + adminAuth) dipasang di app.js.
 */
const { localDate } = require('../utils/billingPeriod');
const express = require('express');
const router = express.Router();
const voucherSales = require('../services/voucherSalesService');
const logger = require('../config/logger');
const labels = require('../utils/voucherSalesLabels');
const { getVersionInfo, getVersionBadge } = require('../config/version-utils');

const SYNC_WAIT_MS = 5000;

const noStore = (req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    next();
};

const handle = (fn) => async (req, res) => {
    try {
        await voucherSales.backfill();
        await fn(req, res);
    } catch (error) {
        logger.error(`[VOUCHER-SALES] ${req.method} ${req.originalUrl}: ${error.message}`);
        res.status(500).render('error', { message: 'Gagal memuat data voucher.', error: { status: 500 } });
    }
};

function view(res, name, data) {
    res.render(`admin/voucher/${name}`, {
        ...data,
        labels,
        versionInfo: getVersionInfo(),
        versionBadge: getVersionBadge()
    });
}

/** Query string tanpa `page`, untuk tautan paginasi dan export. */
function queryString(query) {
    const params = new URLSearchParams();
    for (const key of ['q', 'status', 'from', 'to']) {
        if (typeof query[key] === 'string' && query[key]) params.set(key, query[key]);
    }
    return params.toString();
}

function filtersFrom(query) {
    const text = (value) => (typeof value === 'string' ? value : '');
    return { q: text(query.q), status: text(query.status), from: text(query.from), to: text(query.to), page: text(query.page) };
}

/** Sinkron MikroTik yang tidak membuat halaman menunggu lebih dari beberapa detik. */
function syncWithin(options) {
    const timeout = new Promise((resolve) => {
        setTimeout(() => resolve({ success: false, message: 'MikroTik belum menjawab. Data terakhir yang ditampilkan.' }), SYNC_WAIT_MS).unref();
    });
    const task = voucherSales.syncUsage(options).catch((error) => {
        logger.warn(`[VOUCHER-SALES] Sinkron pemakaian gagal: ${error.message}`);
        return { success: false, message: 'Gagal membaca data dari MikroTik.' };
    });
    return Promise.race([task, timeout]);
}

async function sendExcel(res, filename, columns, rows) {
    const ExcelJS = require('exceljs');
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet('Data');
    sheet.columns = columns;
    sheet.addRows(rows);
    sheet.getRow(1).font = { bold: true };
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}-${localDate(new Date())}.xlsx"`);
    await workbook.xlsx.write(res);
    res.end();
}

router.use(noStore);

router.get('/', handle(async (req, res) => {
    const sync = await syncWithin({ maxAgeMs: 5 * 60 * 1000 });
    const [stats, recent] = await Promise.all([voucherSales.dashboardStats(), voucherSales.listTransactions({ page: 1 })]);
    view(res, 'dashboard', { page: 'voucher_dashboard', stats, recent: recent.rows.slice(0, 8), sync });
}));

router.get('/customers', handle(async (req, res) => {
    const filters = filtersFrom(req.query);
    const result = await voucherSales.listCustomers(filters);
    view(res, 'customers', { page: 'voucher_customers', filters, result, query: queryString(req.query) });
}));

router.get('/customers/export', handle(async (req, res) => {
    const { rows } = await voucherSales.listCustomers(filtersFrom(req.query), { paged: false });
    await sendExcel(res, 'pembeli-voucher', [
        { header: 'ID Pembeli', key: 'id', width: 12 },
        { header: 'Nama', key: 'name', width: 28 },
        { header: 'Nomor WhatsApp', key: 'whatsapp', width: 18 },
        { header: 'Total Transaksi', key: 'total_transactions', width: 16 },
        { header: 'Total Pembelian (Rp)', key: 'total_purchase', width: 20 },
        { header: 'Voucher Terakhir', key: 'last_voucher', width: 24 },
        { header: 'Tanggal Terakhir', key: 'last_purchase', width: 20 },
        { header: 'Status', key: 'status', width: 18 }
    ], rows.map((row) => ({ ...row, status: labels.buyer(row.buyer_status).text })));
}));

router.get('/customers/:id', handle(async (req, res) => {
    const detail = await voucherSales.getCustomer(Number(req.params.id));
    if (!detail) return res.status(404).render('error', { message: 'Pembeli tidak ditemukan.', error: { status: 404 } });
    view(res, 'customer-detail', { page: 'voucher_customers', ...detail });
}));

router.get('/transactions', handle(async (req, res) => {
    const filters = filtersFrom(req.query);
    const result = await voucherSales.listTransactions(filters);
    view(res, 'transactions', { page: 'voucher_transactions', filters, result, query: queryString(req.query) });
}));

router.get('/transactions/export', handle(async (req, res) => {
    const { rows } = await voucherSales.listTransactions(filtersFrom(req.query), { paged: false });
    await sendExcel(res, 'transaksi-voucher', [
        { header: 'ID Transaksi', key: 'transaction_code', width: 30 },
        { header: 'Nama Pembeli', key: 'buyer_name', width: 28 },
        { header: 'Nomor WhatsApp', key: 'buyer_phone', width: 18 },
        { header: 'Paket', key: 'package_name', width: 24 },
        { header: 'Jumlah', key: 'quantity', width: 9 },
        { header: 'Harga Paket (Rp)', key: 'amount', width: 18 },
        { header: 'Biaya Admin (Rp)', key: 'admin_fee', width: 18 },
        { header: 'Total Bayar (Rp)', key: 'total', width: 18 },
        { header: 'Metode', key: 'payment_method', width: 22 },
        { header: 'Status Pembayaran', key: 'payment', width: 20 },
        { header: 'Tanggal', key: 'created_local', width: 20 },
        { header: 'Penerbitan Voucher', key: 'issue', width: 20 }
    ], rows.map((row) => ({
        ...row,
        total: row.total_amount ?? row.amount,
        payment: labels.payment(row.payment_status).text,
        issue: labels.issue(row.issue_status).text
    })));
}));

router.get('/transactions/:id', handle(async (req, res) => {
    const detail = await voucherSales.getTransaction(Number(req.params.id));
    if (!detail) return res.status(404).render('error', { message: 'Transaksi tidak ditemukan.', error: { status: 404 } });
    view(res, 'transaction-detail', { page: 'voucher_transactions', ...detail });
}));

router.get('/issued', handle(async (req, res) => {
    const filters = filtersFrom(req.query);
    const sync = await syncWithin({ maxAgeMs: 5 * 60 * 1000 });
    const result = await voucherSales.listIssued(filters);
    const page = ({ active: 'voucher_active', expired: 'voucher_expired' })[filters.status] || 'voucher_issued';
    const synced = typeof req.query.synced === 'string' ? req.query.synced.slice(0, 200) : '';
    view(res, 'issued', { page, filters, result, sync, synced, query: queryString(req.query) });
}));

router.post('/issued/sync', handle(async (req, res) => {
    const sync = await syncWithin({});
    const message = sync.success
        ? `Selesai: ${sync.updated || 0} voucher diperbarui, ${sync.missing || 0} tidak ditemukan di router.`
        : sync.message;
    res.redirect(303, `/admin/voucher/issued?synced=${encodeURIComponent(message)}`);
}));

router.get('/packages', handle(async (req, res) => {
    const packages = await new Promise((resolve) => {
        require('../config/billing').db.all('SELECT * FROM voucher_online_settings ORDER BY price', [], (err, rows) => resolve(rows || []));
    });
    view(res, 'packages', { page: 'voucher_packages', packages });
}));

router.get('/report', handle(async (req, res) => {
    const data = await voucherSales.report({ period: req.query.period, from: req.query.from, to: req.query.to });
    view(res, 'report', { page: 'voucher_report', report: data });
}));

module.exports = router;
