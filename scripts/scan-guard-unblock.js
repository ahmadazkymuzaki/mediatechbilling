#!/usr/bin/env node
/**
 * Buka blokir otomatis Scan Guard dari server (jalur darurat bila admin sendiri ikut terblokir).
 *
 *   node scripts/scan-guard-unblock.js --list
 *   node scripts/scan-guard-unblock.js 203.0.113.7
 *   node scripts/scan-guard-unblock.js --all
 *
 * Hanya menyentuh blokir buatan SCAN_GUARD (blokir manual admin tidak diubah) dan hanya
 * menandai is_active = 0 (tidak menghapus data). Berlaku setelah aplikasi di-restart
 * (pm2 restart), karena daftar blokir aktif dimuat ke memori saat aplikasi mulai.
 * Cara lain tanpa restart: buka Admin > Security dari jaringan lain (mis. data seluler) lalu klik Buka Blokir.
 */
const path = require('path');
const sqlite3 = require('sqlite3').verbose();

const dbPath = process.env.DATABASE_PATH || path.join(process.cwd(), 'data', 'billing.db');
const arg = process.argv[2];

if (!arg) {
    console.log('Pemakaian: node scripts/scan-guard-unblock.js --list | <ip> | --all');
    process.exit(1);
}

const db = new sqlite3.Database(dbPath);
const all = (sql, p = []) => new Promise((res, rej) => db.all(sql, p, (e, r) => (e ? rej(e) : res(r))));
const run = (sql, p = []) => new Promise((res, rej) => db.run(sql, p, function (e) { return e ? rej(e) : res(this.changes); }));

(async () => {
    const rows = await all(`SELECT id, target_value, locked_at, expires_at, reason FROM security_lockouts WHERE created_by = 'SCAN_GUARD' AND is_active = 1 ORDER BY id DESC`);
    if (arg === '--list') {
        if (!rows.length) console.log('Tidak ada blokir Scan Guard yang aktif.');
        rows.forEach((r) => console.log(`${r.target_value}\tsejak ${r.locked_at}\tsampai ${r.expires_at || 'manual'}\t${r.reason}`));
        return;
    }
    const stamp = new Date().toISOString().replace('T', ' ').slice(0, 19);
    let n;
    if (arg === '--all') {
        n = await run(`UPDATE security_lockouts SET is_active = 0, unlocked_by = 'CLI', unlocked_at = ? WHERE created_by = 'SCAN_GUARD' AND is_active = 1`, [stamp]);
    } else {
        n = await run(`UPDATE security_lockouts SET is_active = 0, unlocked_by = 'CLI', unlocked_at = ? WHERE created_by = 'SCAN_GUARD' AND is_active = 1 AND target_value = ?`, [stamp, arg.trim()]);
    }
    console.log(`${n} blokir dibuka. Restart aplikasi agar berlaku (pm2 restart <nama-app>).`);
})().catch((e) => { console.error('Gagal:', e.message); process.exitCode = 1; }).finally(() => db.close());
