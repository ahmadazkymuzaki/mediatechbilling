/**
 * Pulihkan bukti bayar pada pembayaran lama yang di-ACC lewat "Verifikasi Bayar" sebelum perbaikan 48acad3.
 * Pembayaran itu tercatat dengan referensi VERIFIED-<nomor invoice> dan proof_image kosong, sedangkan berkas
 * buktinya masih ada di invoices.payment_proof (private_uploads/payments).
 *
 * Bawaan: SIMULASI (tidak menulis apa pun). Tambahkan --apply untuk benar-benar mengisi.
 * Hanya mengubah payments.proof_image yang masih kosong dan menyalin berkas ke private_uploads/payment-proofs.
 * Tidak menghapus atau menimpa data/berkas apa pun. Buat cadangan database sebelum --apply.
 *
 *   node scripts/backfill-payment-proofs.js            (simulasi)
 *   node scripts/backfill-payment-proofs.js --apply    (isi sungguhan)
 *   opsi: --db=<path database>  (bawaan data/billing.db)
 */
const path = require('path');
const fs = require('fs');
const sqlite3 = require('sqlite3');
const { adoptProof } = require('../services/paymentSource');

function run({ dbPath, apply = false, srcDir, destDir, log = console.log } = {}) {
    return new Promise((resolve, reject) => {
        const db = new sqlite3.Database(dbPath, apply ? sqlite3.OPEN_READWRITE : sqlite3.OPEN_READONLY, (err) => {
            if (err) return reject(err);
            db.all(
                `SELECT p.id AS payment_id, p.reference_number, i.invoice_number, i.payment_proof
                 FROM payments p JOIN invoices i ON i.id = p.invoice_id
                 WHERE (p.proof_image IS NULL OR p.proof_image = '')
                   AND p.reference_number LIKE 'VERIFIED-%'
                   AND p.reference_number = 'VERIFIED-' || i.invoice_number
                   AND i.payment_proof IS NOT NULL AND i.payment_proof <> ''
                 ORDER BY p.id`,
                async (qErr, rows) => {
                    if (qErr) { db.close(); return reject(qErr); }
                    const summary = { candidates: rows.length, filled: 0, missingFile: 0 };
                    const base = srcDir || path.join(__dirname, '../private_uploads/payments');
                    try {
                        for (const r of rows) {
                            const exists = /^[A-Za-z0-9][A-Za-z0-9._-]{0,150}$/.test(r.payment_proof) && fs.existsSync(path.join(base, r.payment_proof));
                            if (!exists) { summary.missingFile += 1; log(`  - ${r.invoice_number}: berkas ${r.payment_proof} tidak ditemukan`); continue; }
                            if (!apply) { summary.filled += 1; log(`  + ${r.invoice_number}: akan diisi dari ${r.payment_proof}`); continue; }
                            const copied = adoptProof(r.payment_proof, { srcDir: base, destDir });
                            if (!copied) { summary.missingFile += 1; log(`  - ${r.invoice_number}: gagal menyalin ${r.payment_proof}`); continue; }
                            await new Promise((res, rej) => db.run(`UPDATE payments SET proof_image = ? WHERE id = ? AND (proof_image IS NULL OR proof_image = '')`, [copied, r.payment_id], (e) => (e ? rej(e) : res())));
                            summary.filled += 1; log(`  + ${r.invoice_number}: terisi ${copied}`);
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
        console.log(`Selesai: kandidat ${s.candidates}, ${apply ? 'terisi' : 'akan terisi'} ${s.filled}, berkas hilang ${s.missingFile}.`);
        if (!apply && s.filled) console.log('Jalankan ulang dengan --apply setelah membuat cadangan database.');
    }).catch((e) => { console.error('Gagal:', e.message); process.exit(1); });
}
