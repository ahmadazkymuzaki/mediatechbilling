/**
 * Safe & Reversible International Phone Migration Utility
 *
 * Modes:
 *   node scripts/migrate-phones-e164.js --columns-only   (Default safe schema + country_code backfill; NEVER alters legacy phone values)
 *   node scripts/migrate-phones-e164.js --dry-run        (Preview E.164 conversion without writing to DB)
 *   node scripts/migrate-phones-e164.js --apply          (Atomically convert valid phones to E.164 + save rollback snapshot JSON)
 *   node scripts/migrate-phones-e164.js --rollback <snapshot.json>  (Atomically restore exact original phone values)
 */
const fs = require('fs');
const path = require('path');
const sqlite3 = require('sqlite3').verbose();
const { parsePhone } = require('../utils/phone');

const DB_PATH = process.env.DB_PATH || path.join(__dirname, '../data/billing.db');
const BACKUP_DIR = path.join(__dirname, '../backups');

const TARGET_TABLES = [
    { table: 'customers', idCol: 'id', phoneCol: 'phone' },
    { table: 'admins', idCol: 'id', phoneCol: 'phone_number' },
    { table: 'users', idCol: 'id', phoneCol: 'phone_number' },
    { table: 'technicians', idCol: 'id', phoneCol: 'phone' },
    { table: 'collectors', idCol: 'id', phoneCol: 'phone' },
    { table: 'cashiers', idCol: 'id', phoneCol: 'phone' },
    { table: 'agents', idCol: 'id', phoneCol: 'phone' },
    { table: 'installation_jobs', idCol: 'id', phoneCol: 'customer_phone' },
    { table: 'voucher_purchases', idCol: 'id', phoneCol: 'customer_phone' },
    { table: 'agent_voucher_sales', idCol: 'id', phoneCol: 'customer_phone' }
];

function dbAll(db, sql, params = []) {
    return new Promise((resolve, reject) => db.all(sql, params, (e, rows) => (e ? reject(e) : resolve(rows || []))));
}

function dbRun(db, sql, params = []) {
    return new Promise((resolve, reject) => db.run(sql, params, function (e) { e ? reject(e) : resolve(this); }));
}

async function ensurePhoneCountryColumns(db) {
    let added = 0;
    for (const t of TARGET_TABLES) {
        const cols = await dbAll(db, `PRAGMA table_info("${t.table}")`).catch(() => []);
        if (cols.length === 0) continue;
        if (!cols.some((c) => c.name === 'phone_country_code')) {
            await dbRun(db, `ALTER TABLE "${t.table}" ADD COLUMN phone_country_code TEXT DEFAULT 'ID'`);
            added++;
        }
    }
    return added;
}

async function runMigrationCli() {
    const args = process.argv.slice(2);
    const mode = args.includes('--rollback')
        ? 'rollback'
        : args.includes('--apply')
            ? 'apply'
            : args.includes('--dry-run')
                ? 'dry-run'
                : 'columns-only';

    const db = new sqlite3.Database(DB_PATH);

    try {
        await ensurePhoneCountryColumns(db);

        if (mode === 'rollback') {
            const idx = args.indexOf('--rollback');
            const snapPath = args[idx + 1];
            if (!snapPath || !fs.existsSync(snapPath)) {
                throw new Error('Path file snapshot rollback wajib diberikan dan valid.');
            }
            const snap = JSON.parse(fs.readFileSync(snapPath, 'utf8'));
            await dbRun(db, 'BEGIN IMMEDIATE TRANSACTION');
            try {
                let restored = 0;
                for (const entry of snap.changes || []) {
                    await dbRun(
                        db,
                        `UPDATE "${entry.table}" SET "${entry.phoneCol}" = ?, phone_country_code = ? WHERE "${entry.idCol}" = ?`,
                        [entry.oldPhone, entry.oldCountryCode || 'ID', entry.id]
                    );
                    restored++;
                }
                await dbRun(db, 'COMMIT');
                console.log(`✅ Rollback berhasil: ${restored} baris dipulihkan dari ${snapPath}`);
                return;
            } catch (err) {
                await dbRun(db, 'ROLLBACK').catch(() => {});
                throw err;
            }
        }

        const changes = [];
        const skipped = [];
        let countryBackfilled = 0;

        for (const t of TARGET_TABLES) {
            const cols = await dbAll(db, `PRAGMA table_info("${t.table}")`).catch(() => []);
            if (cols.length === 0) continue;

            const rows = await dbAll(
                db,
                `SELECT "${t.idCol}" AS id, "${t.phoneCol}" AS phone, phone_country_code FROM "${t.table}" WHERE "${t.phoneCol}" IS NOT NULL AND "${t.phoneCol}" != ''`
            );

            for (const row of rows) {
                if (row.phone === '0000000000') continue; // Special system voucher placeholder
                const parsed = parsePhone(row.phone, row.phone_country_code || 'ID');
                if (!parsed.valid) {
                    skipped.push({ table: t.table, id: row.id, phone: row.phone, reason: parsed.error });
                    continue;
                }

                if (mode === 'columns-only') {
                    if (row.phone_country_code !== parsed.country) {
                        await dbRun(
                            db,
                            `UPDATE "${t.table}" SET phone_country_code = ? WHERE "${t.idCol}" = ?`,
                            [parsed.country, row.id]
                        );
                        countryBackfilled++;
                    }
                } else if (row.phone !== parsed.e164 || row.phone_country_code !== parsed.country) {
                    changes.push({
                        table: t.table,
                        idCol: t.idCol,
                        phoneCol: t.phoneCol,
                        id: row.id,
                        oldPhone: row.phone,
                        newPhone: parsed.e164,
                        oldCountryCode: row.phone_country_code || 'ID',
                        newCountryCode: parsed.country
                    });
                }
            }
        }

        if (mode === 'columns-only') {
            console.log(`✅ Safe additive schema & country_code sync selesai: ${countryBackfilled} baris diperbarui kode negaranya, ${skipped.length} nomor non-standar dilewati aman (0 nomor lama diubah).`);
            return;
        }

        if (mode === 'dry-run') {
            console.log(`🔍 [DRY-RUN] Akan mengonversi ${changes.length} nomor ke E.164 (dilewati aman: ${skipped.length}). Tidak ada perubahan ditulis ke DB.`);
            if (changes.length > 0) {
                console.log('   Contoh perubahan:', changes.slice(0, 5));
            }
            return;
        }

        if (mode === 'apply') {
            if (!fs.existsSync(BACKUP_DIR)) fs.mkdirSync(BACKUP_DIR, { recursive: true });
            const snapFile = path.join(BACKUP_DIR, `phone-migration-snapshot-${Date.now()}.json`);
            fs.writeFileSync(snapFile, JSON.stringify({
                createdAt: new Date().toISOString(),
                dbPath: DB_PATH,
                totalChanges: changes.length,
                changes
            }, null, 2));

            await dbRun(db, 'BEGIN IMMEDIATE TRANSACTION');
            try {
                for (const c of changes) {
                    await dbRun(
                        db,
                        `UPDATE "${c.table}" SET "${c.phoneCol}" = ?, phone_country_code = ? WHERE "${c.idCol}" = ?`,
                        [c.newPhone, c.newCountryCode, c.id]
                    );
                }
                await dbRun(db, 'COMMIT');
                console.log(`✅ Migrasi E.164 selesai: ${changes.length} nomor dikonversi | Snapshot rollback tersimpan di: ${snapFile}`);
            } catch (err) {
                await dbRun(db, 'ROLLBACK').catch(() => {});
                throw err;
            }
        }
    } finally {
        db.close();
    }
}

if (require.main === module) {
    runMigrationCli().catch((err) => {
        console.error('❌ Migrasi gagal:', err.message);
        process.exit(1);
    });
}

module.exports = { ensurePhoneCountryColumns, runMigrationCli };
