/**
 * FNMS Phase H — Fiber Outage, Impact Analysis & NOC Integration Service.
 * Non-destructive: manages `fo_outages` and `fo_outage_impacts`,
 * correlates with `olt_onu_state` and creates `noc_incidents` when available.
 */
const fnmsSplitter = require('./fnmsSplitterService');
const fiberTrace = require('./fiberTraceService');

const OUTAGE_TYPES = [
    'Fiber Cut', 'Power Down', 'OLT Down', 'PON Down',
    'ONU LOS', 'Splitter Problem', 'Dropcore Problem', 'Unknown Outage'
];
const SEVERITIES = ['critical', 'high', 'medium', 'low'];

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
    const r = await get(db, `SELECT name FROM sqlite_master WHERE type='table' AND name = ?`, [name]).catch(() => null);
    return !!r;
}

async function ensureTables(db, dbPath = null) {
    await fnmsSplitter.ensureTables(db, dbPath);

    await run(db, `CREATE TABLE IF NOT EXISTS fo_outages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        outage_code TEXT NOT NULL UNIQUE,
        title TEXT NOT NULL,
        outage_type TEXT NOT NULL DEFAULT 'Fiber Cut',
        severity TEXT NOT NULL DEFAULT 'high' CHECK (severity IN ('critical', 'high', 'medium', 'low')),
        status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'investigating', 'repairing', 'resolved')),
        cable_id INTEGER,
        segment_id INTEGER,
        affected_core_ids_json TEXT DEFAULT '[]',
        latitude REAL,
        longitude REAL,
        location_notes TEXT,
        affected_customers_count INTEGER NOT NULL DEFAULT 0,
        affected_devices_count INTEGER NOT NULL DEFAULT 0,
        noc_incident_id INTEGER,
        photo_path TEXT,
        repair_notes TEXT,
        reported_by TEXT,
        reported_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        resolved_by TEXT,
        resolved_at DATETIME,
        FOREIGN KEY (cable_id) REFERENCES fo_cables(id) ON DELETE SET NULL,
        FOREIGN KEY (segment_id) REFERENCES fo_cable_segments(id) ON DELETE SET NULL
    )`);

    await run(db, `CREATE TABLE IF NOT EXISTS fo_outage_impacts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        outage_id INTEGER NOT NULL,
        entity_type TEXT NOT NULL,
        entity_id INTEGER,
        entity_label TEXT,
        onu_status TEXT,
        down_reason TEXT,
        FOREIGN KEY (outage_id) REFERENCES fo_outages(id) ON DELETE CASCADE
    )`);

    await run(db, `CREATE INDEX IF NOT EXISTS idx_fo_outages_status ON fo_outages(status)`);
    await run(db, `CREATE INDEX IF NOT EXISTS idx_fo_outage_impacts_outage ON fo_outage_impacts(outage_id)`);
}

async function generateOutageCode(db) {
    const row = await get(db, `SELECT COUNT(*) as c FROM fo_outages`);
    let seq = (row ? Number(row.c) : 0) + 1;
    while (seq < 999999) {
        const code = `OUT-${String(seq).padStart(4, '0')}`;
        const exists = await get(db, `SELECT id FROM fo_outages WHERE outage_code = ?`, [code]);
        if (!exists) return code;
        seq++;
    }
    return `OUT-${Date.now()}`;
}

/**
 * Hitung dampak aktual berdasarkan core terdampak (bukan menandai seluruh ODP mati).
 */
async function analyzeImpact(db, { cable_id = null, core_ids = [] } = {}) {
    let targetCoreIds = Array.isArray(core_ids) ? core_ids.map(n => parseInt(n, 10)).filter(Boolean) : [];
    if (!targetCoreIds.length && cable_id) {
        const usedCores = await all(db, `SELECT id FROM fo_cores WHERE cable_id = ? AND status IN ('In Use', 'Reserved')`, [cable_id]);
        targetCoreIds = usedCores.map(r => r.id);
    }

    const custMap = new Map();
    const deviceMap = new Map();

    for (const cid of targetCoreIds) {
        const trace = await fiberTrace.traceCoreForward(db, cid);
        for (const n of trace.nodes) {
            if (n.type !== 'CUSTOMER' && n.type !== 'CORE') {
                deviceMap.set(n.key, n);
            }
        }
        for (const c of trace.affected_customers) {
            custMap.set(Number(c.customer_id), c);
        }
    }

    // Korelasi dengan status OLT/ONU aktual jika tabel tersedia
    const hasOltOnus = await hasTable(db, 'olt_onus');
    const hasOltState = await hasTable(db, 'olt_onu_state');
    const affectedCustomers = [];
    for (const c of custMap.values()) {
        let onuStatus = null;
        let downReason = null;
        if (hasOltOnus) {
            const onu = await get(db, `SELECT olt_id, onu_index, status FROM olt_onus WHERE customer_id = ? LIMIT 1`, [c.customer_id]).catch(() => null);
            if (onu) {
                onuStatus = onu.status || null;
                if (hasOltState) {
                    const st = await get(db, `SELECT status, down_reason FROM olt_onu_state WHERE olt_id = ? AND onu_index = ?`, [onu.olt_id, onu.onu_index]).catch(() => null);
                    if (st) {
                        onuStatus = st.status || onuStatus;
                        downReason = st.down_reason || null;
                    }
                }
            }
        }
        affectedCustomers.push({ ...c, onu_status: onuStatus, down_reason: downReason });
    }

    return {
        core_ids: targetCoreIds,
        affected_customers: affectedCustomers,
        affected_devices: Array.from(deviceMap.values())
    };
}

async function createOutage(db, data, actor = 'admin') {
    const title = String(data.title || '').trim();
    if (!title) throw new Error('Judul gangguan wajib diisi');
    const outageType = OUTAGE_TYPES.includes(data.outage_type) ? data.outage_type : 'Fiber Cut';
    const severity = SEVERITIES.includes(data.severity) ? data.severity : 'high';
    const cableId = data.cable_id ? parseInt(data.cable_id, 10) || null : null;
    const segmentId = data.segment_id ? parseInt(data.segment_id, 10) || null : null;
    const coreIds = Array.isArray(data.core_ids)
        ? data.core_ids.map(n => parseInt(n, 10)).filter(Boolean)
        : (typeof data.affected_core_ids_json === 'string' ? (() => { try { return JSON.parse(data.affected_core_ids_json); } catch (e) { return []; } })() : []);

    const impact = await analyzeImpact(db, { cable_id: cableId, core_ids: coreIds });
    const outageCode = await generateOutageCode(db);

    let lat = (data.latitude !== undefined && data.latitude !== '' && data.latitude !== null) ? Number(data.latitude) : null;
    let lng = (data.longitude !== undefined && data.longitude !== '' && data.longitude !== null) ? Number(data.longitude) : null;
    if ((!Number.isFinite(lat) || !Number.isFinite(lng)) && segmentId) {
        const seg = await get(db, `SELECT coordinates_geojson FROM fo_cable_segments WHERE id = ?`, [segmentId]).catch(() => null);
        if (seg && seg.coordinates_geojson) {
            try {
                const g = JSON.parse(seg.coordinates_geojson);
                if (g.coordinates && g.coordinates.length) {
                    const mid = g.coordinates[Math.floor(g.coordinates.length / 2)];
                    lng = Number(mid[0]);
                    lat = Number(mid[1]);
                }
            } catch (e) { /* ignore */ }
        }
    }

    // Opsional integrasi dengan noc_incidents existing
    let nocIncidentId = null;
    if (data.create_noc_incident !== false && await hasTable(db, 'noc_incidents')) {
        const incNum = `INC-${outageCode}-${Date.now().toString().slice(-4)}`;
        const incRes = await run(db, `INSERT INTO noc_incidents (
            incident_number, title, category, priority, status, location,
            affected_customers_count, is_mass_outage, created_by, chronology
        ) VALUES (?,?,?,?,?,?,?,?,?,?)`, [
            incNum, title, 'Backbone', severity, 'open',
            data.location_notes || null,
            impact.affected_customers.length,
            impact.affected_customers.length > 1 ? 1 : 0,
            actor,
            `Auto-created from FNMS (${outageCode} - ${outageType})`
        ]).catch(() => null);
        if (incRes && incRes.lastID) {
            nocIncidentId = incRes.lastID;
            if (await hasTable(db, 'noc_incident_customers')) {
                for (const c of impact.affected_customers) {
                    await run(db, `INSERT OR IGNORE INTO noc_incident_customers (incident_id, customer_id) VALUES (?, ?)`, [
                        nocIncidentId, c.customer_id
                    ]).catch(() => {});
                }
            }
        }
    }

    const res = await run(db, `INSERT INTO fo_outages (
        outage_code, title, outage_type, severity, status,
        cable_id, segment_id, affected_core_ids_json,
        latitude, longitude, location_notes,
        affected_customers_count, affected_devices_count, noc_incident_id,
        photo_path, reported_by
    ) VALUES (?,?,?,?, 'open', ?,?,?,?,?,?,?,?,?,?,?)`, [
        outageCode, title, outageType, severity,
        cableId, segmentId, JSON.stringify(impact.core_ids),
        Number.isFinite(lat) ? lat : null,
        Number.isFinite(lng) ? lng : null,
        data.location_notes ? String(data.location_notes).trim() : null,
        impact.affected_customers.length,
        impact.affected_devices.length,
        nocIncidentId,
        data.photo_path || null,
        actor
    ]);

    const outageId = res.lastID;
    for (const c of impact.affected_customers) {
        await run(db, `INSERT INTO fo_outage_impacts (outage_id, entity_type, entity_id, entity_label, onu_status, down_reason)
            VALUES (?,?,?,?,?,?)`, [outageId, 'CUSTOMER', c.customer_id, c.name, c.onu_status, c.down_reason]);
    }
    for (const d of impact.affected_devices) {
        await run(db, `INSERT INTO fo_outage_impacts (outage_id, entity_type, entity_id, entity_label)
            VALUES (?,?,?,?)`, [outageId, d.type, d.id || null, d.label]);
    }

    if (outageType === 'Fiber Cut') {
        if (segmentId) {
            await run(db, `UPDATE fo_cable_segments SET status = 'damaged', updated_at = CURRENT_TIMESTAMP WHERE id = ?`, [segmentId]);
        }
        for (const cid of impact.core_ids) {
            await run(db, `UPDATE fo_cores SET status = 'Damaged', updated_by = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?`, [actor, cid]);
        }
    }

    return getOutageDetail(db, outageId);
}

async function listOutages(db) {
    return all(db, `SELECT o.*, c.cable_code, c.name as cable_name, s.segment_name
        FROM fo_outages o
        LEFT JOIN fo_cables c ON o.cable_id = c.id
        LEFT JOIN fo_cable_segments s ON o.segment_id = s.id
        ORDER BY CASE WHEN o.status = 'resolved' THEN 1 ELSE 0 END ASC, o.id DESC`);
}

async function getOutageDetail(db, id) {
    const outage = await get(db, `SELECT o.*, c.cable_code, c.name as cable_name, s.segment_name
        FROM fo_outages o
        LEFT JOIN fo_cables c ON o.cable_id = c.id
        LEFT JOIN fo_cable_segments s ON o.segment_id = s.id
        WHERE o.id = ?`, [id]);
    if (!outage) return null;
    const impacts = await all(db, `SELECT * FROM fo_outage_impacts WHERE outage_id = ? ORDER BY id ASC`, [id]);
    return { ...outage, impacts };
}

async function resolveOutage(db, id, repairNotes = '', actor = 'admin') {
    const o = await get(db, `SELECT * FROM fo_outages WHERE id = ?`, [id]);
    if (!o) return null;
    await run(db, `UPDATE fo_outages SET status = 'resolved', repair_notes = ?, resolved_by = ?, resolved_at = CURRENT_TIMESTAMP WHERE id = ?`, [
        repairNotes || 'Perbaikan selesai', actor, id
    ]);

    if (o.segment_id) {
        await run(db, `UPDATE fo_cable_segments SET status = 'active', updated_at = CURRENT_TIMESTAMP WHERE id = ? AND status = 'damaged'`, [o.segment_id]);
    }
    const coreIds = (() => { try { return JSON.parse(o.affected_core_ids_json || '[]'); } catch (e) { return []; } })();
    for (const cid of coreIds) {
        await run(db, `UPDATE fo_cores SET status = CASE WHEN connection_ref IS NOT NULL OR assignment_label IS NOT NULL THEN 'In Use' ELSE 'Available' END,
            updated_by = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND status = 'Damaged'`, [actor, cid]);
    }
    if (o.noc_incident_id && await hasTable(db, 'noc_incidents')) {
        await run(db, `UPDATE noc_incidents SET status = 'resolved', resolved_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP WHERE id = ?`, [
            o.noc_incident_id
        ]).catch(() => {});
    }
    return getOutageDetail(db, id);
}

module.exports = {
    OUTAGE_TYPES,
    SEVERITIES,
    ensureTables,
    analyzeImpact,
    createOutage,
    listOutages,
    getOutageDetail,
    resolveOutage
};
