/**
 * Fresh Install Utility Script
 * Purpose: Completely wipe the database and re-initialize from schema/seed.
 * Usage: node scripts/clean-install.js
 */

const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');

const DB_FILE = path.join(__dirname, '../data/billing.db');
const BACKUP_FILE = path.join(__dirname, `../data/billing_backup_${Date.now()}.db`);

const colors = {
    reset: "\x1b[0m",
    bright: "\x1b[1m",
    red: "\x1b[31m",
    yellow: "\x1b[33m",
    green: "\x1b[32m",
    cyan: "\x1b[36m"
};

console.log(`${colors.bright}${colors.red}!!! WARNING: FRESH INSTALLATION MODE !!!${colors.reset}`);
console.log(`${colors.yellow}Proses ini akan menghapus semua data di database aktif dan mengembalikannya ke kondisi dummy.${colors.reset}\n`);

try {
    // 1. Backup if exists
    if (fs.existsSync(DB_FILE)) {
        console.log(`${colors.cyan}⏳ Mem-backup database saat ini ke: ${path.basename(BACKUP_FILE)}...${colors.reset}`);
        fs.copyFileSync(DB_FILE, BACKUP_FILE);
        console.log(`${colors.green}✅ Backup berhasil.${colors.reset}`);

        console.log(`${colors.red}⏳ Menghapus database aktif...${colors.reset}`);
        fs.unlinkSync(DB_FILE);
        console.log(`${colors.green}✅ Database terhapus.${colors.reset}`);
    } else {
        console.log(`${colors.cyan}ℹ️ Database aktif tidak ditemukan, melewati tahap penghapusan.${colors.reset}`);
    }

    // 2. Run migration
    console.log(`${colors.cyan}⏳ Menjalankan migrasi database baru...${colors.reset}`);
    const output = execSync('npm run migrate', { encoding: 'utf8' });
    console.log(output);

    console.log(`${colors.bright}${colors.green}✨ FRESH INSTALLATION BERHASIL!${colors.reset}`);
    console.log(`Database baru telah dibuat dengan data dummy.`);

} catch (error) {
    console.error(`\n${colors.red}❌ TERJADI KESALAHAN:${colors.reset}`);
    console.error(error.message);
    process.exit(1);
}
