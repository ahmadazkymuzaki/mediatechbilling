/**
 * FNMS Phase E — Joint Closure & Hybrid Splicing Management Service.
 * Non-destructive: manages `fo_closures` and `fo_splices`.
 * Enforces strict rule: 1 input core cannot have 2 fusion outputs (optical splitting must use Splitter termination).
 */
const fnmsCore = require('./fnmsCoreService');

const SPLICE_TYPES = ['STRAIGHT', 'BRANCH', 'TERMINATION'];
const TERMINATION_TARGETS = ['ODF', 'PATCH_PANEL', 'OLT', 'ODC', 'ODP', 'SPLITTER'];
const CLOSURE_TYPES = ['Inline', 'Dome', 'Box'];
const CLOSURE_STATUSES = ['active', 'maintenance', 'damaged', 'inactive'];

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

async function ensureTables(db, dbPath = null) {
    await fnmsCore.ensureTables(db, dbPath);

    await run(db, `CREATE TABLE IF NOT EXISTS fo_closures (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        code TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        closure_type TEXT DEFAULT 'Inline' CHECK (closure_type IN ('Inline', 'Dome', 'Box')),
        capacity_trays INTEGER DEFAULT 4,
        pole_id INTEGER,
        latitude REAL,
        longitude REAL,
        address TEXT,
        status TEXT DEFAULT 'active' CHECK (status IN ('active', 'maintenance', 'damaged', 'inactive')),
        notes TEXT,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )`);

    await run(db, `CREATE TABLE IF NOT EXISTS fo_splices (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        splice_code TEXT NOT NULL UNIQUE,
        closure_id INTEGER,
        splice_type TEXT NOT NULL CHECK (splice_type IN ('STRAIGHT', 'BRANCH', 'TERMINATION')),
        in_cable_id INTEGER NOT NULL,
        in_core_id INTEGER NOT NULL,
        out_cable_id INTEGER,
        out_core_id INTEGER,
        termination_target_type TEXT,
        termination_target_id INTEGER,
        termination_target_label TEXT,
        termination_port TEXT,
        splice_loss_db REAL,
        technician_id INTEGER,
        technician_name TEXT,
        photo_path TEXT,
        notes TEXT,
        spliced_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (closure_id) REFERENCES fo_closures(id) ON DELETE SET NULL,
        FOREIGN KEY (in_cable_id) REFERENCES fo_cables(id) ON DELETE CASCADE,
        FOREIGN KEY (in_core_id) REFERENCES fo_cores(id) ON DELETE CASCADE,
        FOREIGN KEY (out_cable_id) REFERENCES fo_cables(id) ON DELETE CASCADE,
        FOREIGN KEY (out_core_id) REFERENCES fo_cores(id) ON DELETE CASCADE
    )`);

    await run(db, `CREATE INDEX IF NOT EXISTS idx_fo_closures_status ON fo_closures(status)`);
    await run(db, `CREATE INDEX IF NOT EXISTS idx_fo_splices_closure ON fo_splices(closure_id)`);
    await run(db, `CREATE INDEX IF NOT EXISTS idx_fo_splices_in_core ON fo_splices(in_core_id)`);
    await run(db, `CREATE INDEX IF NOT EXISTS idx_fo_splices_out_core ON fo_splices(out_core_id)`);
}

async function generateClosureCode(db) {
    const row = await get(db, `SELECT COUNT(*) as c FROM fo_closures`);
    let seq = (row ? Number(row.c) : 0) + 1;
    while (seq < 99999) {
        const code = `JC-${String(seq).padStart(3, '0')}`;
        const exists = await get(db, `SELECT id FROM fo_closures WHERE code = ?`, [code]);
        if (!exists) return code;
        seq++;
    }
    return `JC-${Date.now()}`;
}

async function generateSpliceCode(db) {
    const row = await get(db, `SELECT COUNT(*) as c FROM fo_splices`);
    let seq = (row ? Number(row.c) : 0) + 1;
    while (seq < 999999) {
        const code = `SPL-${String(seq).padStart(4, '0')}`;
        const exists = await get(db, `SELECT id FROM fo_splices WHERE splice_code = ?`, [code]);
        if (!exists) return code;
        seq++;
    }
    return `SPL-${Date.now()}`;
}

async function listClosures(db) {
    return all(db, `SELECT cl.*, COUNT(sp.id) as splice_count
        FROM fo_closures cl
        LEFT JOIN fo_splices sp ON sp.closure_id = cl.id
        GROUP BY cl.id
        ORDER BY cl.id DESC`);
}

async function createClosure(db, data) {
    const name = String(data.name || '').trim();
    if (!name) throw new Error('Nama Joint Closure wajib diisi');
    const code = String(data.code || '').trim() || await generateClosureCode(db);
    const closureType = CLOSURE_TYPES.includes(data.closure_type) ? data.closure_type : 'Inline';
    const status = CLOSURE_STATUSES.includes(data.status) ? data.status : 'active';
    const lat = (data.latitude !== undefined && data.latitude !== '' && data.latitude !== null) ? Number(data.latitude) : null;
    const lng = (data.longitude !== undefined && data.longitude !== '' && data.longitude !== null) ? Number(data.longitude) : null;

    const res = await run(db, `INSERT INTO fo_closures (
        code, name, closure_type, capacity_trays, pole_id, latitude, longitude, address, status, notes
    ) VALUES (?,?,?,?,?,?,?,?,?,?)`, [
        code,
        name,
        closureType,
        Math.max(1, parseInt(data.capacity_trays, 10) || 4),
        data.pole_id ? parseInt(data.pole_id, 10) || null : null,
        Number.isFinite(lat) ? lat : null,
        Number.isFinite(lng) ? lng : null,
        data.address ? String(data.address).trim() : null,
        status,
        data.notes ? String(data.notes).trim() : null
    ]);
    return get(db, `SELECT * FROM fo_closures WHERE id = ?`, [res.lastID]);
}

async function updateClosure(db, id, data) {
    const existing = await get(db, `SELECT * FROM fo_closures WHERE id = ?`, [id]);
    if (!existing) return null;
    const name = data.name !== undefined ? String(data.name).trim() : existing.name;
    if (!name) throw new Error('Nama Joint Closure wajib diisi');
    const lat = data.latitude !== undefined ? (data.latitude === '' || data.latitude === null ? null : Number(data.latitude)) : existing.latitude;
    const lng = data.longitude !== undefined ? (data.longitude === '' || data.longitude === null ? null : Number(data.longitude)) : existing.longitude;
    await run(db, `UPDATE fo_closures SET
        code = ?, name = ?, closure_type = ?, capacity_trays = ?, pole_id = ?,
        latitude = ?, longitude = ?, address = ?, status = ?, notes = ?, updated_at = CURRENT_TIMESTAMP
        WHERE id = ?`, [
        data.code !== undefined ? String(data.code).trim() : existing.code,
        name,
        CLOSURE_TYPES.includes(data.closure_type) ? data.closure_type : existing.closure_type,
        data.capacity_trays !== undefined ? Math.max(1, parseInt(data.capacity_trays, 10) || 4) : existing.capacity_trays,
        data.pole_id !== undefined ? (parseInt(data.pole_id, 10) || null) : existing.pole_id,
        Number.isFinite(lat) ? lat : null,
        Number.isFinite(lng) ? lng : null,
        data.address !== undefined ? (data.address ? String(data.address).trim() : null) : existing.address,
        CLOSURE_STATUSES.includes(data.status) ? data.status : existing.status,
        data.notes !== undefined ? (data.notes ? String(data.notes).trim() : null) : existing.notes,
        id
    ]);
    return get(db, `SELECT * FROM fo_closures WHERE id = ?`, [id]);
}

async function deleteClosure(db, id) {
    const res = await run(db, `DELETE FROM fo_closures WHERE id = ?`, [id]);
    return res.changes > 0;
}

async function listSplices(db, { closureId = null, cableId = null } = {}) {
    const where = [];
    const params = [];
    if (closureId) {
        where.push('sp.closure_id = ?');
        params.push(closureId);
    }
    if (cableId) {
        where.push('(sp.in_cable_id = ? OR sp.out_cable_id = ?)');
        params.push(cableId, cableId);
    }
    return all(db, `SELECT sp.*,
            cl.code as closure_code, cl.name as closure_name,
            ic.cable_code as in_cable_code, ic.name as in_cable_name,
            ico.core_number as in_core_number, ico.core_color as in_core_color, ico.core_hex as in_core_hex,
            oc.cable_code as out_cable_code, oc.name as out_cable_name,
            oco.core_number as out_core_number, oco.core_color as out_core_color, oco.core_hex as out_core_hex
        FROM fo_splices sp
        LEFT JOIN fo_closures cl ON sp.closure_id = cl.id
        JOIN fo_cables ic ON sp.in_cable_id = ic.id
        JOIN fo_cores ico ON sp.in_core_id = ico.id
        LEFT JOIN fo_cables oc ON sp.out_cable_id = oc.id
        LEFT JOIN fo_cores oco ON sp.out_core_id = oco.id
        ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
        ORDER BY sp.id DESC`, params);
}

async function createSplice(db, data, actor = 'admin') {
    const spliceType = String(data.splice_type || 'STRAIGHT').toUpperCase();
    if (!SPLICE_TYPES.includes(spliceType)) {
        throw new Error('Jenis sambungan tidak valid (STRAIGHT, BRANCH, atau TERMINATION)');
    }
    const inCableId = parseInt(data.in_cable_id, 10);
    const inCoreId = parseInt(data.in_core_id, 10);
    if (!inCableId || !inCoreId) throw new Error('Kabel dan Core input wajib dipilih');

    const inCore = await get(db, `SELECT * FROM fo_cores WHERE id = ? AND cable_id = ?`, [inCoreId, inCableId]);
    if (!inCore) throw new Error('Core input tidak sesuai dengan kabel input');

    // Aturan ketat: 1 core tidak boleh memiliki dua sambungan output fusion / terminasi ganda
    const existingFromIn = await get(db, `SELECT splice_code, splice_type FROM fo_splices WHERE in_core_id = ?`, [inCoreId]);
    if (existingFromIn) {
        throw new Error(`Core input #${inCore.core_number} (${inCore.core_color}) sudah memiliki sambungan (${existingFromIn.splice_code} - ${existingFromIn.splice_type}). Untuk membagi sinyal optik ke banyak cabang, terminasikan ke Splitter.`);
    }

    const closureId = data.closure_id ? parseInt(data.closure_id, 10) || null : null;
    let outCableId = null;
    let outCoreId = null;
    let termType = null;
    let termId = null;
    let termLabel = null;
    let termPort = null;

    if (spliceType === 'STRAIGHT' || spliceType === 'BRANCH') {
        outCableId = parseInt(data.out_cable_id, 10);
        outCoreId = parseInt(data.out_core_id, 10);
        if (!outCableId || !outCoreId) throw new Error('Kabel dan Core output wajib dipilih untuk Straight/Branch Splice');
        if (inCoreId === outCoreId) throw new Error('Core input dan output tidak boleh sama');

        const outCore = await get(db, `SELECT * FROM fo_cores WHERE id = ? AND cable_id = ?`, [outCoreId, outCableId]);
        if (!outCore) throw new Error('Core output tidak sesuai dengan kabel output');

        const existingToOut = await get(db, `SELECT splice_code FROM fo_splices WHERE out_core_id = ?`, [outCoreId]);
        if (existingToOut) {
            throw new Error(`Core output #${outCore.core_number} (${outCore.core_color}) sudah menerima sambungan (${existingToOut.splice_code}).`);
        }
    } else {
        termType = String(data.termination_target_type || '').toUpperCase();
        if (!TERMINATION_TARGETS.includes(termType)) {
            throw new Error('Target terminasi wajib dipilih (ODF, PATCH_PANEL, OLT, ODC, ODP, atau SPLITTER)');
        }
        termId = data.termination_target_id ? parseInt(data.termination_target_id, 10) || null : null;
        termLabel = data.termination_target_label ? String(data.termination_target_label).trim() : termType;
        termPort = data.termination_port ? String(data.termination_port).trim() : null;
    }

    const spliceCode = String(data.splice_code || '').trim() || await generateSpliceCode(db);
    const lossDb = (data.splice_loss_db !== undefined && data.splice_loss_db !== '' && data.splice_loss_db !== null)
        ? Number(data.splice_loss_db)
        : null;

    const res = await run(db, `INSERT INTO fo_splices (
        splice_code, closure_id, splice_type,
        in_cable_id, in_core_id, out_cable_id, out_core_id,
        termination_target_type, termination_target_id, termination_target_label, termination_port,
        splice_loss_db, technician_id, technician_name, photo_path, notes
    ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, [
        spliceCode, closureId, spliceType,
        inCableId, inCoreId, outCableId, outCoreId,
        termType, termId, termLabel, termPort,
        Number.isFinite(lossDb) ? lossDb : null,
        data.technician_id ? parseInt(data.technician_id, 10) || null : null,
        data.technician_name ? String(data.technician_name).trim() : actor,
        data.photo_path ? String(data.photo_path).trim() : null,
        data.notes ? String(data.notes).trim() : null
    ]);

    // Tandai core input & output menjadi In Use
    const destLabel = spliceType === 'TERMINATION'
        ? `${termType}${termLabel ? ' ' + termLabel : ''}${termPort ? ' Port ' + termPort : ''}`
        : `Cable#${outCableId} Core#${outCoreId}`;
    await run(db, `UPDATE fo_cores SET status = 'In Use', connection_ref = ?, dest_label = COALESCE(dest_label, ?), updated_by = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?`, [
        spliceCode, destLabel, actor, inCoreId
    ]);
    if (outCoreId) {
        await run(db, `UPDATE fo_cores SET status = 'In Use', connection_ref = ?, source_label = COALESCE(source_label, ?), updated_by = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?`, [
            spliceCode, `Cable#${inCableId} Core#${inCoreId}`, actor, outCoreId
        ]);
    }

    const rows = await listSplices(db);
    return rows.find(r => Number(r.id) === Number(res.lastID)) || null;
}

async function deleteSplice(db, spliceId, actor = 'admin') {
    const sp = await get(db, `SELECT * FROM fo_splices WHERE id = ?`, [spliceId]);
    if (!sp) return false;
    await run(db, `DELETE FROM fo_splices WHERE id = ?`, [spliceId]);

    // Kembalikan core ke Available jika connection_ref-nya adalah splice ini
    await run(db, `UPDATE fo_cores SET status = 'Available', connection_ref = NULL, updated_by = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND connection_ref = ?`, [
        actor, sp.in_core_id, sp.splice_code
    ]);
    if (sp.out_core_id) {
        await run(db, `UPDATE fo_cores SET status = 'Available', connection_ref = NULL, updated_by = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND connection_ref = ?`, [
            actor, sp.out_core_id, sp.splice_code
        ]);
    }
    return true;
}

module.exports = {
    SPLICE_TYPES,
    TERMINATION_TARGETS,
    CLOSURE_TYPES,
    CLOSURE_STATUSES,
    ensureTables,
    listClosures,
    createClosure,
    updateClosure,
    deleteClosure,
    listSplices,
    createSplice,
    deleteSplice
};
