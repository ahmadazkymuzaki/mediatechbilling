// QRIS yang langsung tampil di halaman isolir. Memakai transaksi Tripay yang sama dengan Quick Pay.
const logger = require('../config/logger');

const inFlight = new Map();

const latestPending = (db, invoiceId) => new Promise((resolve, reject) => {
    db.get("SELECT * FROM payment_gateway_transactions WHERE invoice_id = ? AND gateway = 'tripay' AND status = 'pending' ORDER BY id DESC LIMIT 1",
        [invoiceId], (error, row) => (error ? reject(error) : resolve(row)));
});

const parse = (text) => {
    try { return JSON.parse(text) || {}; } catch { return {}; }
};

async function build(invoice, billing, payable) {
    const expected = await payable(billing.db, invoice);
    const old = await latestPending(billing.db, invoice.id);
    let data = parse(old?.payment_data);
    const stillValid = old && Number(old.amount) === expected && data.qr_url && Number(data.expired_time) * 1000 > Date.now() + 5 * 60000;
    if (!stillValid) {
        const ref = `INV-${invoice.invoice_number}-T${Math.floor(Date.now() / 1000)}`;
        const result = await billing.createOnlinePaymentWithMethod(invoice.id, 'tripay', 'QRIS', 'invoice', null, ref);
        data = result?.gateway === 'tripay' ? (result.payment_data || {}) : {};
    }
    if (!data.qr_url) return null;
    return { url: data.qr_url, amount: Number(data.amount) || expected, expiresAt: Number(data.expired_time) * 1000 || null, invoiceNumber: invoice.invoice_number };
}

/** null bila Tripay belum aktif, gagal, atau lambat; halaman tetap tampil dengan tombol biasa. */
async function qrisFor(invoice, deps = {}) {
    const billing = deps.billing || require('../config/billing');
    const payable = deps.payable || require('./invoiceBalance').payable;
    if (!inFlight.has(invoice.id)) {
        inFlight.set(invoice.id, build(invoice, billing, payable)
            .catch((error) => { logger.warn(`[ISOLIR] QRIS tidak bisa dibuat: ${error.message}`); return null; })
            .finally(() => inFlight.delete(invoice.id)));
    }
    let timer;
    const timeout = new Promise((resolve) => { timer = setTimeout(() => resolve(null), deps.timeoutMs || 8000); });
    return Promise.race([inFlight.get(invoice.id), timeout]).finally(() => clearTimeout(timer));
}

module.exports = { qrisFor };
