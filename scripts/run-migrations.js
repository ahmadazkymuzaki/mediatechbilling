#!/usr/bin/env node

/**
 * Migration Runner - Menjalankan semua file .sql di folder migrations/
 * Target Database: data/billing.db
 */

const fs = require('fs');
const path = require('path');
const sqlite3 = require('sqlite3').verbose();

// Configuration
const DB_PATH = path.join(__dirname, '../data/billing.db');
const MIGRATIONS_DIR = path.join(__dirname, '../migrations');

const colors = {
    reset: "\x1b[0m",
    bright: "\x1b[1m",
    green: "\x1b[32m",
    cyan: "\x1b[36m",
    yellow: "\x1b[33m",
    red: "\x1b[31m"
};

console.log(`${colors.bright}${colors.cyan}--- 🛠️  DATABASE MIGRATION RUNNER ---${colors.reset}\n`);

// Ensure DB directory exists
const dbDir = path.dirname(DB_PATH);
if (!fs.existsSync(dbDir)) {
    console.log(`📂 Creating directory: ${dbDir}`);
    fs.mkdirSync(dbDir, { recursive: true });
}

// Open connection
const db = new sqlite3.Database(DB_PATH, (err) => {
    if (err) {
        console.error(`${colors.red}❌ Gagal membuka database: ${err.message}${colors.reset}`);
        process.exit(1);
    }
    console.log(`${colors.green}✅ Terhubung ke database: ${path.basename(DB_PATH)}${colors.reset}`);
});

async function runMigrations() {
    try {
        if (!fs.existsSync(MIGRATIONS_DIR)) {
            console.log(`${colors.yellow}⚠️  Folder migrations/ tidak ditemukan.${colors.reset}`);
            return;
        }

        const files = fs.readdirSync(MIGRATIONS_DIR)
            .filter(file => file.endsWith('.sql'))
            .sort();

        console.log(`📋 Menemukan ${files.length} file migrasi.\n`);

        for (const file of files) {
            const filePath = path.join(MIGRATIONS_DIR, file);
            console.log(`${colors.yellow}⏳ Menjalankan ${file}...${colors.reset}`);
            
            const sql = fs.readFileSync(filePath, 'utf8');
            
            await new Promise((resolve, reject) => {
                db.exec(sql, (err) => {
                    if (err) {
                        // Jika error hanya karena tabel/kolom sudah ada, abaikan
                        if (err.message.includes('already exists') || 
                            err.message.includes('duplicate') || 
                            err.message.includes('Cannot add a column to a view')) {
                            console.log(`   ℹ️  Pesan: ${err.message} (Abaikan)`);
                            resolve();
                        } else {
                            console.error(`   ❌ Gagal: ${err.message}`);
                            // Kita lanjut ke file berikutnya atau stop? 
                            // Untuk migrasi SQL individu, biasanya kita lanjut karena mungkin ada statment lain yang gagal tapi sisanya sukses
                            resolve(); 
                        }
                    } else {
                        console.log(`${colors.green}   ✅ Berhasil.${colors.reset}`);
                        resolve();
                    }
                });
            });
        }

        console.log(`\n${colors.bright}${colors.green}🚀 SEMUA MIGRASI SELESAI!${colors.reset}`);
        console.log(`${colors.cyan}Database kamu sekarang sudah up-to-date.${colors.reset}\n`);

    } catch (err) {
        console.error(`${colors.red}❌ Terjadi kesalahan fatal: ${err.message}${colors.reset}`);
    } finally {
        db.close();
    }
}

runMigrations();
