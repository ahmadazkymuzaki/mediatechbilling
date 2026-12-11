// Hitungan sisa tagihan. Tiap invoice berdiri untuk bulannya sendiri; arrears_amount hanya
// catatan saat invoice dibuat, sehingga tunggakan yang ditagih selalu dihitung ulang dari
// invoice lama yang masih terbuka.
const { getSetting } = require('../config/settingsManager');

const OPEN_STATUSES = ['unpaid', 'partial', 'partially_paid', 'overdue'];

/** Setting "Catatan tunggakan" (default aktif). */
const arrearsNoteEnabled = () => String(getSetting('show_arrears_note', 'true')) !== 'false';

const remaining = (invoice) => Math.max(0,
    Number(invoice.amount || 0) - Number(invoice.discount || 0) - Number(invoice.amount_paid || 0));

/** Hilangkan catatan tunggakan dari baris invoice bila dinonaktifkan. */
const hideArrears = (row) => (row && !arrearsNoteEnabled() ? { ...row, arrears_amount: 0 } : row);

const all = (db, sql, params) => new Promise((resolve, reject) =>
    db.all(sql, params, (err, rows) => (err ? reject(err) : resolve(rows || []))));

/** Invoice yang sedang dititipkan ke kolektor (menunggu verifikasi) tidak ditagih lagi. */
async function heldByCollector(db, customerId) {
    const rows = await all(db, "SELECT invoice_ids FROM collector_payment_requests WHERE customer_id = ? AND status = 'pending'",
        [customerId]).catch(() => []);
    const ids = new Set();
    for (const row of rows) {
        try { [].concat(JSON.parse(row.invoice_ids || '[]')).forEach((id) => ids.add(String(id))); } catch { /* data lama */ }
    }
    return ids;
}

/** Invoice terbuka milik pelanggan, tertua dulu. */
async function openInvoices(db, customerId) {
    const marks = OPEN_STATUSES.map(() => '?').join(',');
    const rows = await all(db,
        `SELECT * FROM invoices WHERE customer_id = ? AND status IN (${marks}) ORDER BY due_date ASC, id ASC`,
        [customerId, ...OPEN_STATUSES]);
    const held = await heldByCollector(db, customerId);
    return rows.filter((row) => !held.has(String(row.id)));
}

/**
 * Nominal yang ditagih untuk sebuah invoice.
 * 'single' = bulan itu saja, 'all' = semua yang terbuka,
 * tanpa scope = bulan itu ditambah tunggakan lama yang masih terbuka (bila invoice memuat catatannya).
 */
async function payable(db, invoice, scope) {
    if (scope === 'single') return remaining(invoice);
    const open = await openInvoices(db, invoice.customer_id);
    if (scope === 'all') return open.reduce((sum, row) => sum + remaining(row), 0);
    if (!arrearsNoteEnabled() || !(Number(invoice.arrears_amount) > 0)) return remaining(invoice);
    const older = open.filter((row) => row.id !== invoice.id && String(row.due_date) < String(invoice.due_date));
    return older.reduce((sum, row) => sum + remaining(row), remaining(invoice));
}

module.exports = { OPEN_STATUSES, arrearsNoteEnabled, remaining, hideArrears, openInvoices, payable };
