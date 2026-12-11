/**
 * Rollback migrations/voucher_buyer_separation.sql.
 *
 *   node scripts/rollback_voucher_separation.js --ya
 *
 * Mencadangkan database lebih dulu, lalu menghapus HANYA empat tabel baru.
 * voucher_purchases, invoices, dan customers tidak disentuh.
 * Hentikan aplikasi dan kembalikan kodenya sebelum menjalankan ini, karena
 * aplikasi versi baru akan membuat tabelnya lagi.
 */
const fs = require('fs');
const path = require('path');
const sqlite3 = require('sqlite3');

const DB_FILE = process.env.DB_PATH || path.join(__dirname, '../data/billing.db');
const TABLES = ['voucher_status_history', 'voucher_issued', 'voucher_transactions', 'voucher_customers'];

if (!process.argv.includes('--ya')) {
    console.log('Tidak ada yang diubah. Jalankan dengan --ya setelah aplikasi dihentikan.');
    process.exit(0);
}
if (!fs.existsSync(DB_FILE)) {
    console.error(`Database tidak ditemukan: ${DB_FILE}`);
    process.exit(1);
}

const db = new sqlite3.Database(DB_FILE);
const run = (method, sql, params) => new Promise((resolve, reject) => {
    const done = (err) => (err ? reject(err) : resolve());
    if (params) db[method](sql, params, done);
    else db[method](sql, done); // exec() tidak menerima parameter
});

(async () => {
    const dir = path.join(path.dirname(DB_FILE), 'backups');
    fs.mkdirSync(dir, { recursive: true });
    const backup = path.join(dir, `billing-sebelum-rollback-voucher-${Date.now()}.db`);
    await run('run', 'VACUUM INTO ?', [backup]);
    console.log(`Cadangan: ${backup}`);

    await run('exec', `BEGIN; ${TABLES.map((t) => `DROP TABLE IF EXISTS ${t};`).join(' ')} COMMIT;`);
    await run('run', "DELETE FROM migrations WHERE name = 'voucher_buyer_separation.sql'").catch(() => {});
    console.log(`Tabel dihapus: ${TABLES.join(', ')}`);
})().catch((error) => {
    console.error(`Rollback gagal: ${error.message}`);
    process.exitCode = 1;
}).finally(() => db.close());
