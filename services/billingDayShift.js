// Pelanggan yang sudah diisolir lalu melunasi tunggakan: tanggal tagihan pindah ke tanggal bayar.
// Mati secara bawaan (pengaturan shift_billing_day_after_isolir).
const logger = require('../config/logger');
const { dbGet, dbRun, dbAll } = require('./dbService');
const { getSetting } = require('../config/settingsManager');

const pad = (n) => String(n).padStart(2, '0');
const localDate = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const enabled = () => String(getSetting('shift_billing_day_after_isolir', 'false')) === 'true';

/**
 * Dipanggil sebelum status pelanggan diubah menjadi aktif. Tidak pernah melempar.
 * Mengembalikan {from, to, invoices} bila tanggal digeser, selain itu null.
 */
async function afterRestore(customerId, now = new Date()) {
    try {
        if (!customerId || !enabled()) return null;
        const customer = await dbGet('SELECT status, billing_day FROM customers WHERE id = ?', [customerId]);
        if (customer?.status !== 'suspended') return null;

        const today = localDate(now);
        const overdue = await dbGet(`SELECT 1 x FROM invoices WHERE customer_id = ? AND status IN ('unpaid','partial') AND date(due_date) < ?`, [customerId, today]);
        if (overdue) return null;
        // Harus karena pembayaran (bukan sekadar diaktifkan admin): ada tunggakan yang baru dilunasi.
        const paid = await dbGet(`SELECT 1 x FROM invoices WHERE customer_id = ? AND status = 'paid'
            AND date(payment_date) >= date(?, '-1 day') AND date(due_date) < date(payment_date)`, [customerId, today]);
        if (!paid) return null;

        // Dibatasi 28 seperti isian tanggal tagihan lainnya.
        const day = Math.min(now.getDate(), 28);
        if (day === Number(customer.billing_day)) return null;
        await dbRun('UPDATE customers SET billing_day = ? WHERE id = ?', [day, customerId]);

        // Tagihan yang sudah terbit tapi belum jatuh tempo ikut mundur; tidak pernah dimajukan.
        const rows = await dbAll(`SELECT id, due_date FROM invoices WHERE customer_id = ? AND status = 'unpaid' AND date(due_date) >= ?`, [customerId, today]);
        let moved = 0;
        for (const row of rows) {
            const due = String(row.due_date).slice(0, 10);
            const next = `${due.slice(0, 8)}${pad(day)}`;
            if (next > due) {
                await dbRun('UPDATE invoices SET due_date = ? WHERE id = ?', [next, row.id]);
                moved++;
            }
        }
        logger.info(`[TANGGAL TAGIHAN] pelanggan ${customerId}: tgl ${customer.billing_day} menjadi ${day}, ${moved} tagihan digeser`);
        return { from: customer.billing_day, to: day, invoices: moved };
    } catch (e) {
        logger.error(`[TANGGAL TAGIHAN] gagal untuk pelanggan ${customerId}: ${e.message}`);
        return null;
    }
}

module.exports = { afterRestore };
