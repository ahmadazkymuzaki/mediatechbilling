/**
 * Riwayat "Verifikasi Pembayaran Manual" (tab Approved).
 *
 * Konfirmasi dari portal pelanggan punya baris di payment_confirmations. Bukti dari WhatsApp/QuickPay di-ACC lewat
 * /api/verify-manual/approve dan langsung menjadi pembayaran (payments.reference_number = 'VERIFIED-<no invoice>')
 * tanpa baris konfirmasi, sehingga tidak muncul di riwayat. Modul ini hanya MEMBACA: menyusun riwayat itu dari
 * pembayaran yang sudah ada (termasuk data lama) dan mencari nama verifikator.
 */
const { sourceOf } = require('./paymentSource');

const all = (db, sql, params = []) => new Promise((res, rej) => db.all(sql, params, (e, r) => (e ? rej(e) : res(r || []))));

// Verifikator: admin pada invoices.confirmed_by, atau (data lama) admin pada transaksi pemasukan invoice itu.
const VERIFIER_SQL = `COALESCE(
    (SELECT a.username FROM admins a WHERE a.id = i.confirmed_by),
    (SELECT a2.username FROM transactions t JOIN admins a2 ON a2.id = t.admin_id
      WHERE t.invoice_id = i.id AND t.type = 'Income' AND t.admin_id IS NOT NULL ORDER BY t.id DESC LIMIT 1)
)`;

async function verifiersByInvoice(db, invoiceIds) {
    const ids = [...new Set((invoiceIds || []).map(Number).filter((n) => Number.isInteger(n) && n > 0))];
    const map = new Map();
    for (let i = 0; i < ids.length; i += 400) {
        const chunk = ids.slice(i, i + 400);
        const rows = await all(db, `SELECT i.id AS invoice_id, ${VERIFIER_SQL} AS verifier FROM invoices i WHERE i.id IN (${chunk.map(() => '?').join(',')})`, chunk);
        rows.forEach((r) => { if (r.verifier) map.set(Number(r.invoice_id), r.verifier); });
    }
    return map;
}

/** Pembayaran hasil ACC WhatsApp/QuickPay yang belum punya konfirmasi portal berstatus approved. */
async function manualApprovals(db, { limit = 200 } = {}) {
    const lim = Math.min(Math.max(Number(limit) || 200, 1), 1000);
    const rows = await all(db, `
        SELECT p.id AS payment_id, p.invoice_id, p.amount, p.payment_date, p.notes, p.proof_image AS adopted_proof,
               i.invoice_number, i.payment_proof, i.non_customer_name,
               c.name AS customer_name, c.username AS customer_username,
               ${VERIFIER_SQL} AS verifier,
               (SELECT t.timestamp FROM transactions t WHERE t.payment_id = p.id AND t.invoice_id = p.invoice_id AND t.type = 'Income' ORDER BY t.id LIMIT 1) AS trx_time
        FROM payments p
        JOIN invoices i ON i.id = p.invoice_id
        LEFT JOIN customers c ON c.id = i.customer_id
        WHERE p.reference_number = 'VERIFIED-' || i.invoice_number
          AND NOT EXISTS (SELECT 1 FROM payment_confirmations pc WHERE pc.invoice_id = p.invoice_id AND pc.status = 'approved')
        ORDER BY p.id DESC
        LIMIT ?`, [lim]);
    // payments.payment_date mengikuti default kolom di database (di sebagian database berupa UTC), sedangkan
    // transactions.timestamp selalu dicatat kode dalam WIB. Pakai yang WIB bila ada.
    return rows.map((r) => ({
        id: `vm-${r.payment_id}`,
        kind: 'verify_manual',
        status: 'approved',
        invoice_id: r.invoice_id,
        invoice_number: r.invoice_number,
        customer_name: r.customer_name || r.non_customer_name || '(tanpa nama)',
        customer_username: r.customer_username || '',
        payment_method: 'transfer',
        amount_paid: Number(r.amount || 0),
        bank_name: null,
        collector_name: null,
        payment_date: r.trx_time || r.payment_date,
        created_at: r.trx_time || r.payment_date,
        notes: r.notes || '',
        // berkas asli (private_uploads/payments) tetap ada di invoices.payment_proof
        proof_image: r.payment_proof || '',
        proof_base: '/uploads/payments/',
        source: sourceOf(r.payment_proof),
        verifier: r.verifier || null,
        verified_at: r.trx_time || r.payment_date
    }));
}

const ts = (v) => { const t = new Date(String(v || '').replace(' ', 'T')).getTime(); return Number.isFinite(t) ? t : 0; };

/**
 * Gabungkan: konfirmasi portal approved (diberi verifikator & waktu) + ACC WhatsApp/QuickPay, terbaru dulu.
 * `confirmations` dimodifikasi (menambah verifier, verified_at) dan hasilnya adalah array baru.
 */
async function buildApprovedList(db, confirmations) {
    const portal = confirmations || [];
    const vmap = await verifiersByInvoice(db, portal.map((pc) => pc.invoice_id));
    portal.forEach((pc) => { pc.verifier = vmap.get(Number(pc.invoice_id)) || null; pc.verified_at = pc.updated_at || pc.created_at; });
    const extra = await manualApprovals(db);
    return [...portal, ...extra].sort((a, b) => ts(b.verified_at || b.created_at) - ts(a.verified_at || a.created_at));
}

const SAFE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,150}$/;

/**
 * Riwayat pembayaran per invoice: pembayaran hasil ACC WhatsApp/QuickPay yang lama belum punya proof_image
 * (di-ACC sebelum bukti ikut diteruskan), padahal berkas aslinya masih ada di invoices.payment_proof.
 * Beri proof_url ke berkas asli itu agar kolom Bukti tidak kosong. Hanya MEMBACA; tidak mengubah data.
 * Rujukan pembayarannya harus tepat 'VERIFIED-<no invoice>' dan nama berkas harus aman.
 */
function withFallbackProof(rows) {
    return (rows || []).map((r) => {
        const { invoice_number: invoiceNumber, invoice_proof: invoiceProof, ...rest } = r;
        if (!rest.proof_image && invoiceNumber && rest.reference_number === `VERIFIED-${invoiceNumber}`
            && typeof invoiceProof === 'string' && SAFE_NAME.test(invoiceProof) && !invoiceProof.includes('..')) {
            rest.proof_url = `/uploads/payments/${invoiceProof}`;
        }
        return rest;
    });
}

module.exports = { verifiersByInvoice, manualApprovals, buildApprovedList, withFallbackProof, VERIFIER_SQL };
