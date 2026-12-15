/**
 * Halaman voucher hanya-baca untuk kasir dan teknisi. Tidak pernah menampilkan
 * password voucher. Autentikasi dipasang oleh router pemanggil.
 */
const voucherSales = require('../services/voucherSalesService');
const logger = require('../config/logger');
const labels = require('./voucherSalesLabels');
const { getSettingsWithCache } = require('../config/settingsManager');

const VIEWS = {
    transactions: ['Transaksi', (filters) => voucherSales.listTransactions(filters)],
    buyers: ['Pembeli', (filters) => voucherSales.listCustomers(filters)],
    issued: ['Voucher Terbit', (filters) => voucherSales.listIssued(filters)]
};

module.exports = ({ heading, home, tabs, view = 'admin/voucher/staff' }) => async (req, res) => {
    try {
        const tab = tabs.includes(req.query.tab) ? req.query.tab : tabs[0];
        const q = typeof req.query.q === 'string' ? req.query.q : '';
        await voucherSales.backfill();
        const result = await VIEWS[tab][1]({ q, page: typeof req.query.page === 'string' ? req.query.page : '' });
        res.setHeader('Cache-Control', 'no-store');
        res.render(view, {
            heading,
            home,
            tab,
            q,
            result,
            labels,
            tabs: tabs.map((key) => [key, VIEWS[key][0]]),
            cashier: req.cashier || null,
            appSettings: getSettingsWithCache()
        });
    } catch (error) {
        logger.error(`[VOUCHER-SALES] ${req.originalUrl}: ${error.message}`);
        res.status(500).render('error', { message: 'Gagal memuat data voucher.', error: { status: 500 } });
    }
};
