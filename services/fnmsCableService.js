/**
 * FNMS Phase C — Centralized Fiber Cable & Segment Inventory Service.
 * Non-destructive: only creates and manages `fo_cables` and `fo_cable_segments`.
 */
const fs = require('fs');
const path = require('path');
const { stitchEndpoints, resolveLineCoords } = require('../utils/mappingGeometry');

const CABLE_CATEGORIES = ['Backbone', 'Feeder', 'Distribution', 'Dropcore'];
const CABLE_STATUSES = ['active', 'standby', 'maintenance', 'damaged', 'disconnected', 'retired'];
const CABLE_TYPES = ['Figure 8', 'ADSS', 'Duct', 'Armored', 'Dropcore', 'Patchcord'];
const NODE_TYPES = ['METRO', 'ROUTER', 'OLT', 'ODC', 'ODP', 'CLOSURE', 'POLE', 'CUSTOMER', 'POINT', 'OTHER'];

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

async function hasTable(db, name) {
    const row = await get(db, `SELECT name FROM sqlite_master WHERE type='table' AND name = ?`, [name]).catch(() => null);
    return !!row;
}

async function hasColumn(db, table, col) {
    try {
        const cols = await all(db, `PRAGMA table_info(${table})`);
        return cols.some(c => c.name === col);
    } catch (e) {
        return false;
    }
}

function haversineMeters(lat1, lon1, lat2, lon2) {
    const R = 6371e3;
    const p1 = (lat1 * Math.PI) / 180;
    const p2 = (lat2 * Math.PI) / 180;
    const dp = ((lat2 - lat1) * Math.PI) / 180;
    const dl = ((lon2 - lon1) * Math.PI) / 180;
    const a = Math.sin(dp / 2) * Math.sin(dp / 2) +
        Math.cos(p1) * Math.cos(p2) * Math.sin(dl / 2) * Math.sin(dl / 2);
    return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function polylineLengthMeters(latlngs) {
    if (!Array.isArray(latlngs) || latlngs.length < 2) return 0;
    let sum = 0;
    for (let i = 1; i < latlngs.length; i++) {
        sum += haversineMeters(latlngs[i - 1][0], latlngs[i - 1][1], latlngs[i][0], latlngs[i][1]);
    }
    return Math.round(sum * 100) / 100;
}

function backupDatabaseOnce(dbPath) {
    try {
        if (!dbPath || dbPath === ':memory:' || !fs.existsSync(dbPath)) return null;
        const backupDir = path.join(path.dirname(dbPath), '../backups');
        if (!fs.existsSync(backupDir)) fs.mkdirSync(backupDir, { recursive: true });
        const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
        const dest = path.join(backupDir, `billing-pre-fnms-c-${stamp}.db`);
        fs.copyFileSync(dbPath, dest);
        return dest;
    } catch (e) {
        return null;
    }
}

async function ensureTables(db, dbPath = null) {
    const already = await hasTable(db, 'fo_cables');
    if (!already && dbPath) {
        backupDatabaseOnce(dbPath);
    }
    await run(db, `CREATE TABLE IF NOT EXISTS fo_cables (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        cable_code TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        category TEXT NOT NULL DEFAULT 'Backbone' CHECK (category IN ('Backbone', 'Feeder', 'Distribution', 'Dropcore')),
        cable_type TEXT DEFAULT 'Figure 8',
        fiber_count INTEGER NOT NULL DEFAULT 12,
        manufacturer TEXT,
        installation_method TEXT DEFAULT 'Aerial',
        start_node_type TEXT,
        start_node_id INTEGER,
        start_label TEXT,
        end_node_type TEXT,
        end_node_id INTEGER,
        end_label TEXT,
        total_length_m REAL DEFAULT 0,
        installation_date DATE,
        ownership TEXT DEFAULT 'Milik Sendiri',
        status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'standby', 'maintenance', 'damaged', 'disconnected', 'retired')),
        legacy_connection_id INTEGER,
        documentation_url TEXT,
        notes TEXT,
        created_by TEXT,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )`);

    await run(db, `CREATE TABLE IF NOT EXISTS fo_cable_segments (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        cable_id INTEGER NOT NULL,
        segment_order INTEGER NOT NULL DEFAULT 1,
        segment_name TEXT,
        from_node_type TEXT NOT NULL DEFAULT 'POINT',
        from_node_id INTEGER,
        from_label TEXT,
        to_node_type TEXT NOT NULL DEFAULT 'POINT',
        to_node_id INTEGER,
        to_label TEXT,
        pole_ids_json TEXT DEFAULT '[]',
        coordinates_geojson TEXT,
        length_m REAL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'standby', 'maintenance', 'damaged', 'disconnected', 'retired')),
        notes TEXT,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (cable_id) REFERENCES fo_cables(id) ON DELETE CASCADE
    )`);

    await run(db, `CREATE INDEX IF NOT EXISTS idx_fo_cables_category ON fo_cables(category)`);
    await run(db, `CREATE INDEX IF NOT EXISTS idx_fo_cables_status ON fo_cables(status)`);
    await run(db, `CREATE INDEX IF NOT EXISTS idx_fo_segments_cable_order ON fo_cable_segments(cable_id, segment_order)`);
}

function normalizeCategory(v) {
    const s = String(v || '').trim().toLowerCase();
    const found = CABLE_CATEGORIES.find(c => c.toLowerCase() === s);
    return found || 'Backbone';
}

function normalizeStatus(v) {
    const s = String(v || '').trim().toLowerCase();
    return CABLE_STATUSES.includes(s) ? s : 'active';
}

function normalizeNodeType(v) {
    const s = String(v || 'POINT').trim().toUpperCase();
    return NODE_TYPES.includes(s) ? s : 'OTHER';
}

async function generateCableCode(db, category) {
    const prefixMap = { Backbone: 'FO-BB', Feeder: 'FO-FD', Distribution: 'FO-DIST', Dropcore: 'FO-DC' };
    const prefix = prefixMap[category] || 'FO-CBL';
    const row = await get(db, `SELECT COUNT(*) as c FROM fo_cables WHERE cable_code LIKE ?`, [`${prefix}-%`]);
    let seq = (row ? Number(row.c) : 0) + 1;
    while (seq < 99999) {
        const candidate = `${prefix}-${String(seq).padStart(3, '0')}`;
        const exists = await get(db, `SELECT id FROM fo_cables WHERE cable_code = ?`, [candidate]);
        if (!exists) return candidate;
        seq++;
    }
    return `${prefix}-${Date.now()}`;
}

async function recalculateCableLength(db, cableId) {
    const row = await get(db, `SELECT COALESCE(SUM(length_m), 0) as total, COUNT(*) as cnt FROM fo_cable_segments WHERE cable_id = ?`, [cableId]);
    if (row && Number(row.cnt) > 0) {
        await run(db, `UPDATE fo_cables SET total_length_m = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?`, [
            Math.round(Number(row.total) * 100) / 100,
            cableId
        ]);
    }
}

async function listCables(db, { category = '', status = '', q = '' } = {}) {
    const where = [];
    const params = [];
    if (category && CABLE_CATEGORIES.includes(category)) {
        where.push('c.category = ?');
        params.push(category);
    }
    if (status && CABLE_STATUSES.includes(status)) {
        where.push('c.status = ?');
        params.push(status);
    }
    if (q && String(q).trim()) {
        const term = `%${String(q).trim().toLowerCase()}%`;
        where.push(`(lower(c.cable_code) LIKE ? OR lower(c.name) LIKE ? OR lower(COALESCE(c.start_label,'')) LIKE ? OR lower(COALESCE(c.end_label,'')) LIKE ?)`);
        params.push(term, term, term, term);
    }
    const sql = `SELECT c.*,
            COUNT(s.id) as segment_count,
            COALESCE(SUM(s.length_m), c.total_length_m, 0) as computed_length_m
        FROM fo_cables c
        LEFT JOIN fo_cable_segments s ON s.cable_id = c.id
        ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
        GROUP BY c.id
        ORDER BY c.id DESC`;
    return all(db, sql, params);
}

async function getCableWithSegments(db, id) {
    const cable = await get(db, `SELECT * FROM fo_cables WHERE id = ?`, [id]);
    if (!cable) return null;
    const segments = await all(db, `SELECT * FROM fo_cable_segments WHERE cable_id = ? ORDER BY segment_order ASC, id ASC`, [id]);
    return { ...cable, segments };
}

async function createCable(db, data, actor = 'admin') {
    const name = String(data.name || '').trim();
    if (!name) throw new Error('Nama kabel wajib diisi');
    const category = normalizeCategory(data.category);
    const fiberCount = Math.max(1, Math.min(288, parseInt(data.fiber_count, 10) || 12));
    const manualCode = String(data.cable_code || '').trim();
    let cableCode = manualCode || await generateCableCode(db, category);
    const status = normalizeStatus(data.status);
    const lengthM = Number.isFinite(Number(data.total_length_m)) && Number(data.total_length_m) >= 0 ? Number(data.total_length_m) : 0;

    for (let attempt = 0; attempt < 3; attempt++) {
        try {
            const res = await run(db, `INSERT INTO fo_cables (
                cable_code, name, category, cable_type, fiber_count, manufacturer, installation_method,
                start_node_type, start_node_id, start_label, end_node_type, end_node_id, end_label,
                total_length_m, installation_date, ownership, status, legacy_connection_id, documentation_url, notes, created_by
            ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, [
                cableCode,
                name,
                category,
                String(data.cable_type || 'Figure 8').trim() || 'Figure 8',
                fiberCount,
                data.manufacturer ? String(data.manufacturer).trim() : null,
                String(data.installation_method || 'Aerial').trim() || 'Aerial',
                data.start_node_type ? normalizeNodeType(data.start_node_type) : null,
                data.start_node_id ? parseInt(data.start_node_id, 10) || null : null,
                data.start_label ? String(data.start_label).trim() : null,
                data.end_node_type ? normalizeNodeType(data.end_node_type) : null,
                data.end_node_id ? parseInt(data.end_node_id, 10) || null : null,
                data.end_label ? String(data.end_label).trim() : null,
                lengthM,
                data.installation_date || null,
                String(data.ownership || 'Milik Sendiri').trim() || 'Milik Sendiri',
                status,
                data.legacy_connection_id ? parseInt(data.legacy_connection_id, 10) || null : null,
                data.documentation_url ? String(data.documentation_url).trim() : null,
                data.notes ? String(data.notes).trim() : null,
                actor
            ]);
            return getCableWithSegments(db, res.lastID);
        } catch (err) {
            if (/UNIQUE constraint failed: fo_cables\.cable_code/i.test(err.message)) {
                if (!manualCode && attempt < 2) {
                    cableCode = await generateCableCode(db, category);
                    continue;
                }
                throw new Error(`Kode kabel "${cableCode}" sudah digunakan. Silakan pakai kode lain atau kosongkan agar dibuat otomatis.`);
            }
            throw err;
        }
    }
}

async function updateCable(db, id, data) {
    const existing = await get(db, `SELECT * FROM fo_cables WHERE id = ?`, [id]);
    if (!existing) return null;
    const name = data.name !== undefined ? String(data.name).trim() : existing.name;
    if (!name) throw new Error('Nama kabel wajib diisi');
    const cableCode = data.cable_code !== undefined ? String(data.cable_code).trim() : existing.cable_code;
    const category = data.category !== undefined ? normalizeCategory(data.category) : existing.category;
    const fiberCount = data.fiber_count !== undefined ? Math.max(1, Math.min(288, parseInt(data.fiber_count, 10) || existing.fiber_count)) : existing.fiber_count;
    const status = data.status !== undefined ? normalizeStatus(data.status) : existing.status;

    await run(db, `UPDATE fo_cables SET
        cable_code = ?, name = ?, category = ?, cable_type = ?, fiber_count = ?,
        manufacturer = ?, installation_method = ?,
        start_node_type = ?, start_node_id = ?, start_label = ?,
        end_node_type = ?, end_node_id = ?, end_label = ?,
        total_length_m = ?, installation_date = ?, ownership = ?, status = ?,
        documentation_url = ?, notes = ?, updated_at = CURRENT_TIMESTAMP
        WHERE id = ?`, [
        cableCode, name, category,
        data.cable_type !== undefined ? String(data.cable_type).trim() : existing.cable_type,
        fiberCount,
        data.manufacturer !== undefined ? (data.manufacturer ? String(data.manufacturer).trim() : null) : existing.manufacturer,
        data.installation_method !== undefined ? String(data.installation_method).trim() : existing.installation_method,
        data.start_node_type !== undefined ? (data.start_node_type ? normalizeNodeType(data.start_node_type) : null) : existing.start_node_type,
        data.start_node_id !== undefined ? (parseInt(data.start_node_id, 10) || null) : existing.start_node_id,
        data.start_label !== undefined ? (data.start_label ? String(data.start_label).trim() : null) : existing.start_label,
        data.end_node_type !== undefined ? (data.end_node_type ? normalizeNodeType(data.end_node_type) : null) : existing.end_node_type,
        data.end_node_id !== undefined ? (parseInt(data.end_node_id, 10) || null) : existing.end_node_id,
        data.end_label !== undefined ? (data.end_label ? String(data.end_label).trim() : null) : existing.end_label,
        data.total_length_m !== undefined ? (Number(data.total_length_m) || 0) : existing.total_length_m,
        data.installation_date !== undefined ? (data.installation_date || null) : existing.installation_date,
        data.ownership !== undefined ? String(data.ownership).trim() : existing.ownership,
        status,
        data.documentation_url !== undefined ? (data.documentation_url ? String(data.documentation_url).trim() : null) : existing.documentation_url,
        data.notes !== undefined ? (data.notes ? String(data.notes).trim() : null) : existing.notes,
        id
    ]);
    return getCableWithSegments(db, id);
}

async function deleteCable(db, id) {
    const res = await run(db, `DELETE FROM fo_cables WHERE id = ?`, [id]);
    return res.changes > 0;
}

async function resolveNodeCoord(db, nodeType, nodeId) {
    if (!nodeType || !nodeId) return null;
    const t = normalizeNodeType(nodeType);
    const id = parseInt(nodeId, 10);
    if (!id) return null;
    const tableMap = {
        METRO: 'metro_sources',
        ROUTER: 'routers',
        OLT: 'olts',
        ODC: 'odps',
        ODP: 'odps',
        POLE: 'poles',
        CLOSURE: 'fo_closures',
        CUSTOMER: 'customers'
    };
    const tbl = tableMap[t];
    if (!tbl || !(await hasTable(db, tbl)) || !(await hasColumn(db, tbl, 'latitude'))) return null;
    const row = await get(db, `SELECT latitude, longitude FROM ${tbl} WHERE id = ?`, [id]).catch(() => null);
    if (!row || row.latitude === null || row.longitude === null) return null;
    const lat = Number(row.latitude);
    const lng = Number(row.longitude);
    if (!Number.isFinite(lat) || !Number.isFinite(lng) || (lat === 0 && lng === 0)) return null;
    return [lat, lng];
}

async function buildSegmentGeometry(db, data) {
    const startPt = await resolveNodeCoord(db, data.from_node_type, data.from_node_id);
    const endPt = await resolveNodeCoord(db, data.to_node_type, data.to_node_id);
    const fb = (startPt && endPt) ? [startPt, endPt] : [];
    const latlngs = resolveLineCoords(null, data.coordinates_geojson, fb);
    let geoJsonStr = null;
    if (latlngs.length >= 2) {
        const stitched = stitchEndpoints(latlngs, fb);
        geoJsonStr = JSON.stringify({
            type: 'LineString',
            coordinates: stitched.map(([la, lo]) => [Math.round(lo * 1e6) / 1e6, Math.round(la * 1e6) / 1e6])
        });
        const computedLen = polylineLengthMeters(stitched);
        return { geoJsonStr, computedLen };
    }
    return { geoJsonStr: null, computedLen: 0 };
}

async function addSegment(db, cableId, data) {
    const cable = await get(db, `SELECT id FROM fo_cables WHERE id = ?`, [cableId]);
    if (!cable) throw new Error('Kabel FO tidak ditemukan');
    const maxOrderRow = await get(db, `SELECT COALESCE(MAX(segment_order), 0) as m FROM fo_cable_segments WHERE cable_id = ?`, [cableId]);
    const segmentOrder = parseInt(data.segment_order, 10) || (Number(maxOrderRow.m) + 1);
    const fromType = normalizeNodeType(data.from_node_type);
    const toType = normalizeNodeType(data.to_node_type);
    const poleIds = Array.isArray(data.pole_ids)
        ? data.pole_ids.map(n => parseInt(n, 10)).filter(Boolean)
        : (typeof data.pole_ids_json === 'string' ? (() => { try { return JSON.parse(data.pole_ids_json); } catch (e) { return []; } })() : []);

    const { geoJsonStr, computedLen } = await buildSegmentGeometry(db, {
        from_node_type: fromType,
        from_node_id: data.from_node_id,
        to_node_type: toType,
        to_node_id: data.to_node_id,
        coordinates_geojson: data.coordinates_geojson
    });
    const lengthM = (Number(data.length_m) > 0) ? Number(data.length_m) : computedLen;

    const res = await run(db, `INSERT INTO fo_cable_segments (
        cable_id, segment_order, segment_name,
        from_node_type, from_node_id, from_label,
        to_node_type, to_node_id, to_label,
        pole_ids_json, coordinates_geojson, length_m, status, notes
    ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, [
        cableId,
        segmentOrder,
        data.segment_name ? String(data.segment_name).trim() : null,
        fromType,
        data.from_node_id ? parseInt(data.from_node_id, 10) || null : null,
        data.from_label ? String(data.from_label).trim() : null,
        toType,
        data.to_node_id ? parseInt(data.to_node_id, 10) || null : null,
        data.to_label ? String(data.to_label).trim() : null,
        JSON.stringify(poleIds),
        geoJsonStr,
        lengthM,
        normalizeStatus(data.status),
        data.notes ? String(data.notes).trim() : null
    ]);
    await recalculateCableLength(db, cableId);
    return get(db, `SELECT * FROM fo_cable_segments WHERE id = ?`, [res.lastID]);
}

async function updateSegment(db, segId, data) {
    const existing = await get(db, `SELECT * FROM fo_cable_segments WHERE id = ?`, [segId]);
    if (!existing) return null;
    const fromType = data.from_node_type !== undefined ? normalizeNodeType(data.from_node_type) : existing.from_node_type;
    const toType = data.to_node_type !== undefined ? normalizeNodeType(data.to_node_type) : existing.to_node_type;
    const fromId = data.from_node_id !== undefined ? (parseInt(data.from_node_id, 10) || null) : existing.from_node_id;
    const toId = data.to_node_id !== undefined ? (parseInt(data.to_node_id, 10) || null) : existing.to_node_id;

    let geoJsonStr = existing.coordinates_geojson;
    let computedLen = existing.length_m;
    if (data.coordinates_geojson !== undefined || data.from_node_type !== undefined || data.to_node_type !== undefined || data.from_node_id !== undefined || data.to_node_id !== undefined) {
        const built = await buildSegmentGeometry(db, {
            from_node_type: fromType,
            from_node_id: fromId,
            to_node_type: toType,
            to_node_id: toId,
            coordinates_geojson: data.coordinates_geojson !== undefined ? data.coordinates_geojson : existing.coordinates_geojson
        });
        if (built.geoJsonStr) geoJsonStr = built.geoJsonStr;
        if (built.computedLen > 0) computedLen = built.computedLen;
    }

    const poleIdsJson = data.pole_ids !== undefined
        ? JSON.stringify((Array.isArray(data.pole_ids) ? data.pole_ids : []).map(n => parseInt(n, 10)).filter(Boolean))
        : (data.pole_ids_json !== undefined ? data.pole_ids_json : existing.pole_ids_json);

    await run(db, `UPDATE fo_cable_segments SET
        segment_order = ?, segment_name = ?,
        from_node_type = ?, from_node_id = ?, from_label = ?,
        to_node_type = ?, to_node_id = ?, to_label = ?,
        pole_ids_json = ?, coordinates_geojson = ?, length_m = ?, status = ?, notes = ?,
        updated_at = CURRENT_TIMESTAMP
        WHERE id = ?`, [
        data.segment_order !== undefined ? (parseInt(data.segment_order, 10) || existing.segment_order) : existing.segment_order,
        data.segment_name !== undefined ? (data.segment_name ? String(data.segment_name).trim() : null) : existing.segment_name,
        fromType, fromId,
        data.from_label !== undefined ? (data.from_label ? String(data.from_label).trim() : null) : existing.from_label,
        toType, toId,
        data.to_label !== undefined ? (data.to_label ? String(data.to_label).trim() : null) : existing.to_label,
        poleIdsJson,
        geoJsonStr,
        data.length_m !== undefined ? (Number(data.length_m) || 0) : computedLen,
        data.status !== undefined ? normalizeStatus(data.status) : existing.status,
        data.notes !== undefined ? (data.notes ? String(data.notes).trim() : null) : existing.notes,
        segId
    ]);
    await recalculateCableLength(db, existing.cable_id);
    return get(db, `SELECT * FROM fo_cable_segments WHERE id = ?`, [segId]);
}

async function deleteSegment(db, segId) {
    const existing = await get(db, `SELECT id, cable_id FROM fo_cable_segments WHERE id = ?`, [segId]);
    if (!existing) return false;
    await run(db, `DELETE FROM fo_cable_segments WHERE id = ?`, [segId]);
    await recalculateCableLength(db, existing.cable_id);
    return true;
}

async function importLegacyConnections(db, actor = 'admin') {
    if (!(await hasTable(db, 'odp_connections'))) return { imported: 0 };
    const [hasFromType, hasFromOlt, hasFromRouter, hasFromMetro, hasToType, hasToOlt, hasToRouter, hasToMetro] = await Promise.all([
        hasColumn(db, 'odp_connections', 'from_type'),
        hasColumn(db, 'odp_connections', 'from_olt_id'),
        hasColumn(db, 'odp_connections', 'from_router_id'),
        hasColumn(db, 'odp_connections', 'from_metro_id'),
        hasColumn(db, 'odp_connections', 'to_type'),
        hasColumn(db, 'odp_connections', 'to_olt_id'),
        hasColumn(db, 'odp_connections', 'to_router_id'),
        hasColumn(db, 'odp_connections', 'to_metro_id')
    ]);
    const conns = await all(db, `SELECT * FROM odp_connections ORDER BY id ASC`);
    let imported = 0;
    for (const c of conns) {
        const exists = await get(db, `SELECT id FROM fo_cables WHERE legacy_connection_id = ?`, [c.id]);
        if (exists) continue;
        const ft = hasFromType && c.from_type ? String(c.from_type).toUpperCase() : 'ODP';
        const tt = hasToType && c.to_type ? String(c.to_type).toUpperCase() : 'ODP';
        const fId = ft === 'METRO' && hasFromMetro ? c.from_metro_id : (ft === 'ROUTER' && hasFromRouter ? c.from_router_id : (ft === 'OLT' && hasFromOlt ? c.from_olt_id : c.from_odp_id));
        const tId = tt === 'METRO' && hasToMetro ? c.to_metro_id : (tt === 'ROUTER' && hasToRouter ? c.to_router_id : (tt === 'OLT' && hasToOlt ? c.to_olt_id : c.to_odp_id));
        const cat = (ft === 'METRO' || ft === 'ROUTER' || ft === 'OLT' || tt === 'OLT') ? 'Feeder' : 'Distribution';
        const created = await createCable(db, {
            name: `Legacy ${ft}#${fId || '?'} → ${tt}#${tId || '?'}`,
            category: cat,
            cable_type: 'Figure 8',
            fiber_count: 12,
            start_node_type: ft,
            start_node_id: fId,
            end_node_type: tt,
            end_node_id: tId,
            total_length_m: Number(c.cable_length) || 0,
            installation_date: c.installation_date || null,
            status: c.status === 'inactive' ? 'disconnected' : (c.status || 'active'),
            legacy_connection_id: c.id,
            notes: c.notes || `Diimpor dari odp_connections #${c.id}`
        }, actor);
        await addSegment(db, created.id, {
            segment_order: 1,
            segment_name: `Segmen Utama`,
            from_node_type: ft,
            from_node_id: fId,
            to_node_type: tt,
            to_node_id: tId,
            coordinates_geojson: c.polyline_geojson || null,
            length_m: Number(c.cable_length) || 0,
            status: c.status === 'inactive' ? 'disconnected' : (c.status || 'active')
        });
        imported++;
    }
    return { imported };
}

async function listEndpointCatalog(db) {
    const safeSelect = async (table, sql) => {
        if (!(await hasTable(db, table))) return [];
        return all(db, sql).catch(() => []);
    };
    const [metros, routers, olts, odps, poles, closures] = await Promise.all([
        safeSelect('metro_sources', `SELECT id, name, latitude, longitude FROM metro_sources ORDER BY name`),
        safeSelect('routers', `SELECT id, name, ${await hasColumn(db, 'routers', 'latitude') ? 'latitude, longitude' : 'NULL as latitude, NULL as longitude'} FROM routers ORDER BY name`),
        safeSelect('olts', `SELECT id, name, ${await hasColumn(db, 'olts', 'latitude') ? 'latitude, longitude' : 'NULL as latitude, NULL as longitude'} FROM olts ORDER BY name`),
        safeSelect('odps', `SELECT id, name, code, ${await hasColumn(db, 'odps', 'type') ? 'type' : "'ODP' as type"}, latitude, longitude FROM odps ORDER BY name`),
        safeSelect('poles', `SELECT id, pole_code as name, latitude, longitude FROM poles ORDER BY pole_code`),
        safeSelect('fo_closures', `SELECT id, name, code, latitude, longitude FROM fo_closures ORDER BY name`)
    ]);
    return { metros, routers, olts, odps, poles, closures };
}

module.exports = {
    CABLE_CATEGORIES,
    CABLE_STATUSES,
    CABLE_TYPES,
    NODE_TYPES,
    ensureTables,
    listCables,
    getCableWithSegments,
    createCable,
    updateCable,
    deleteCable,
    addSegment,
    updateSegment,
    deleteSegment,
    importLegacyConnections,
    listEndpointCatalog
};
