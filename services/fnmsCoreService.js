/**
 * FNMS Phase D — Fiber Core Management Service.
 * Non-destructive: manages `fo_cores` linked to `fo_cables(id)`.
 */
const fnmsCable = require('./fnmsCableService');

const CORE_STATUSES = ['Available', 'In Use', 'Reserved', 'Spare', 'Damaged', 'Dark Fiber'];

// Standar warna TIA-598 (12 warna per tube)
const TIA598_COLORS = [
    { name: 'Biru', hex: '#2563eb' },
    { name: 'Oranye', hex: '#f97316' },
    { name: 'Hijau', hex: '#16a34a' },
    { name: 'Cokelat', hex: '#92400e' },
    { name: 'Abu-abu', hex: '#64748b' },
    { name: 'Putih', hex: '#f8fafc' },
    { name: 'Merah', hex: '#dc2626' },
    { name: 'Hitam', hex: '#0f172a' },
    { name: 'Kuning', hex: '#eab308' },
    { name: 'Ungu', hex: '#9333ea' },
    { name: 'Pink', hex: '#ec4899' },
    { name: 'Toska', hex: '#06b6d4' }
];

const run = (db, sql, params = []) => new Promise((resolve, reject) => {
    db.run(sql, params, function (err) {
        if (err) return reject(err);
        resolve({ lastID: this.lastID, changes: this.changes });
    });
});

const get = (db, sql, params = []) => new Promise((resolve, reject) => {
    db.get(sql, params, (err, row) => (err ? reject(err) : resolve(row || null)));
});

const all = (db, sql, params = []) => new Promise((resolve, reject) => {
    db.all(sql, params, (err, rows) => (err ? reject(err) : resolve(rows || [])));
});

function colorForIndex(oneBasedIdx) {
    const idx0 = Math.max(0, Number(oneBasedIdx) - 1);
    const tubeNumber = Math.floor(idx0 / 12) + 1;
    const tubeColor = TIA598_COLORS[(tubeNumber - 1) % 12];
    const coreColor = TIA598_COLORS[idx0 % 12];
    return {
        tube_number: tubeNumber,
        tube_color: tubeColor.name,
        core_color: coreColor.name,
        core_hex: coreColor.hex
    };
}

function normalizeCoreStatus(v) {
    const s = String(v || '').trim().toLowerCase();
    const found = CORE_STATUSES.find(x => x.toLowerCase() === s);
    return found || 'Available';
}

async function ensureTables(db, dbPath = null) {
    await fnmsCable.ensureTables(db, dbPath);
    await run(db, `CREATE TABLE IF NOT EXISTS fo_cores (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        cable_id INTEGER NOT NULL,
        core_number INTEGER NOT NULL,
        tube_number INTEGER NOT NULL DEFAULT 1,
        tube_color TEXT NOT NULL,
        core_color TEXT NOT NULL,
        core_hex TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'Available' CHECK (status IN ('Available', 'In Use', 'Reserved', 'Spare', 'Damaged', 'Dark Fiber')),
        assignment_type TEXT,
        assignment_id INTEGER,
        assignment_label TEXT,
        source_label TEXT,
        dest_label TEXT,
        connection_ref TEXT,
        notes TEXT,
        updated_by TEXT,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (cable_id) REFERENCES fo_cables(id) ON DELETE CASCADE,
        UNIQUE (cable_id, core_number)
    )`);
    await run(db, `CREATE INDEX IF NOT EXISTS idx_fo_cores_cable ON fo_cores(cable_id, core_number)`);
    await run(db, `CREATE INDEX IF NOT EXISTS idx_fo_cores_status ON fo_cores(status)`);
}

async function ensureCoresForCable(db, cableId) {
    const cable = await get(db, `SELECT id, fiber_count FROM fo_cables WHERE id = ?`, [cableId]);
    if (!cable) return [];
    const total = Math.max(1, Math.min(288, Number(cable.fiber_count) || 12));
    const existing = await all(db, `SELECT core_number FROM fo_cores WHERE cable_id = ?`, [cableId]);
    const have = new Set(existing.map(r => Number(r.core_number)));
    for (let n = 1; n <= total; n++) {
        if (have.has(n)) continue;
        const c = colorForIndex(n);
        await run(db, `INSERT OR IGNORE INTO fo_cores (
            cable_id, core_number, tube_number, tube_color, core_color, core_hex, status
        ) VALUES (?,?,?,?,?,?, 'Available')`, [
            cableId, n, c.tube_number, c.tube_color, c.core_color, c.core_hex
        ]);
    }
    return listCoresByCable(db, cableId);
}

async function syncAllCableCores(db) {
    const cables = await all(db, `SELECT id FROM fo_cables`);
    for (const c of cables) {
        await ensureCoresForCable(db, c.id);
    }
}

async function listCoresByCable(db, cableId) {
    return all(db, `SELECT * FROM fo_cores WHERE cable_id = ? ORDER BY core_number ASC`, [cableId]);
}

async function getCoreStatsByCable(db, cableId) {
    const rows = await all(db, `SELECT status, COUNT(*) as cnt FROM fo_cores WHERE cable_id = ? GROUP BY status`, [cableId]);
    const stats = { total: 0, Available: 0, 'In Use': 0, Reserved: 0, Spare: 0, Damaged: 0, 'Dark Fiber': 0 };
    for (const r of rows) {
        stats[r.status] = Number(r.cnt);
        stats.total += Number(r.cnt);
    }
    return stats;
}

async function allocateCore(db, coreId, data, actor = 'admin') {
    const core = await get(db, `SELECT * FROM fo_cores WHERE id = ?`, [coreId]);
    if (!core) throw new Error('Core tidak ditemukan');

    const nextStatus = normalizeCoreStatus(data.status || 'In Use');
    const force = Boolean(data.force);

    // Validasi anti-tabrakan: core yang sudah In Use tidak boleh dialokasikan ke assignment lain sebelum dilepas
    if (!force && core.status === 'In Use' && nextStatus === 'In Use') {
        const sameAssignment =
            String(core.assignment_label || '') === String(data.assignment_label || '') &&
            String(core.connection_ref || '') === String(data.connection_ref || '');
        if (!sameAssignment) {
            throw new Error(`Core #${core.core_number} (${core.core_color}) sedang digunakan (${core.assignment_label || core.connection_ref || 'In Use'}). Lepaskan core terlebih dahulu sebelum mengalokasikan ulang.`);
        }
    }

    await run(db, `UPDATE fo_cores SET
        status = ?,
        assignment_type = ?,
        assignment_id = ?,
        assignment_label = ?,
        source_label = ?,
        dest_label = ?,
        connection_ref = ?,
        notes = ?,
        updated_by = ?,
        updated_at = CURRENT_TIMESTAMP
        WHERE id = ?`, [
        nextStatus,
        data.assignment_type ? String(data.assignment_type).trim() : null,
        data.assignment_id ? parseInt(data.assignment_id, 10) || null : null,
        data.assignment_label ? String(data.assignment_label).trim() : null,
        data.source_label ? String(data.source_label).trim() : null,
        data.dest_label ? String(data.dest_label).trim() : null,
        data.connection_ref ? String(data.connection_ref).trim() : null,
        data.notes ? String(data.notes).trim() : null,
        actor,
        coreId
    ]);
    return get(db, `SELECT * FROM fo_cores WHERE id = ?`, [coreId]);
}

async function releaseCore(db, coreId, actor = 'admin') {
    const core = await get(db, `SELECT * FROM fo_cores WHERE id = ?`, [coreId]);
    if (!core) throw new Error('Core tidak ditemukan');
    await run(db, `UPDATE fo_cores SET
        status = 'Available',
        assignment_type = NULL,
        assignment_id = NULL,
        assignment_label = NULL,
        source_label = NULL,
        dest_label = NULL,
        connection_ref = NULL,
        notes = NULL,
        updated_by = ?,
        updated_at = CURRENT_TIMESTAMP
        WHERE id = ?`, [actor, coreId]);
    return get(db, `SELECT * FROM fo_cores WHERE id = ?`, [coreId]);
}

module.exports = {
    CORE_STATUSES,
    TIA598_COLORS,
    colorForIndex,
    ensureTables,
    ensureCoresForCable,
    syncAllCableCores,
    listCoresByCable,
    getCoreStatsByCable,
    allocateCore,
    releaseCore
};
