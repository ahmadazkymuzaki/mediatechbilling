/**
 * Isi nama verifikator (invoices.confirmed_by) pada tagihan lama yang di-ACC lewat "Verifikasi Bayar"
 * (WhatsApp/QuickPay) sebelum perbaikan. Jalur itu belum mengisi confirmed_by sehingga kolom
 * "Konfirmasi Pembayaran" di daftar tagihan kosong. Nilainya diambil dari transaksi pemasukan invoice yang sama
 * (transactions.admin_id), yang memang sudah tercatat saat ACC.
 *
 * Bawaan: SIMULASI (tidak menulis apa pun). Tambahkan --apply untuk benar-benar mengisi.
 * Hanya mengubah invoices.confirmed_by yang masih kosong, hanya untuk tagihan lunas yang dibayar lewat ACC
 * (payments.reference_number = 'VERIFIED-<no invoice>') dan hanya bila adminnya masih ada. Tidak menghapus
 * atau menimpa data apa pun. Buat cadangan database sebelum --apply.
 *
 *   node scripts/backfill-confirmed-by.js            (simulasi)
 *   node scripts/backfill-confirmed-by.js --apply    (isi sungguhan)
 *   opsi: --db=<path database>  (bawaan data/billing.db)
 */
const path = require('path');
const sqlite3 = require('sqlite3');

const CANDIDATES_SQL = `
    SELECT i.id AS invoice_id, i.invoice_number,
           (SELECT t.admin_id FROM transactions t JOIN admins a ON a.id = t.admin_id
             WHERE t.invoice_id = i.id AND t.type = 'Income' AND t.admin_id IS NOT NULL ORDER BY t.id DESC LIMIT 1) AS admin_id
    FROM invoices i
    WHERE i.status = 'paid'
      AND (i.confirmed_by IS NULL OR i.confirmed_by = '')
      AND EXISTS (SELECT 1 FROM payments p WHERE p.invoice_id = i.id AND p.reference_number = 'VERIFIED-' || i.invoice_number)
    ORDER BY i.id`;

function run({ dbPath, apply = false, log = console.log } = {}) {
    return new Promise((resolve, reject) => {
        const db = new sqlite3.Database(dbPath, apply ? sqlite3.OPEN_READWRITE : sqlite3.OPEN_READONLY, (err) => {
            if (err) return reject(err);
            db.all(CANDIDATES_SQL, async (qErr, rows) => {
                if (qErr) { db.close(); return reject(qErr); }
                const summary = { candidates: rows.length, filled: 0, noAdmin: 0 };
                try {
                    for (const r of rows) {
                        if (!r.admin_id) { summary.noAdmin += 1; log(`  - ${r.invoice_number}: admin tidak ditemukan di transaksi`); continue; }
                        if (!apply) { summary.filled += 1; log(`  + ${r.invoice_number}: akan diisi admin id ${r.admin_id}`); continue; }
                        await new Promise((res, rej) => db.run(`UPDATE invoices SET confirmed_by = ? WHERE id = ? AND (confirmed_by IS NULL OR confirmed_by = '')`, [r.admin_id, r.invoice_id], (e) => (e ? rej(e) : res())));
                        summary.filled += 1; log(`  + ${r.invoice_number}: terisi admin id ${r.admin_id}`);
                    }
                } catch (e) { db.close(); return reject(e); }
                db.close(() => resolve(summary));
            });
        });
    });
}

module.exports = { run };

if (require.main === module) {
    const apply = process.argv.includes('--apply');
    const arg = process.argv.find((a) => a.startsWith('--db='));
    const dbPath = arg ? arg.slice(5) : path.join(__dirname, '../data/billing.db');
    console.log(`${apply ? 'MENERAPKAN' : 'SIMULASI (tanpa menulis)'} pada ${dbPath}`);
    run({ dbPath, apply }).then((s) => {
        console.log(`Selesai: kandidat ${s.candidates}, ${apply ? 'terisi' : 'akan terisi'} ${s.filled}, tanpa data admin ${s.noAdmin}.`);
        if (!apply && s.filled) console.log('Jalankan ulang dengan --apply setelah membuat cadangan database.');
    }).catch((e) => { console.error('Gagal:', e.message); process.exit(1); });
}
