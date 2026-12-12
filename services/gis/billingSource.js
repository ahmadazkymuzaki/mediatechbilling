/**
 * Sumber data billing -> fitur GIS (HANYA MEMBACA billing.db, tidak pernah menulis ke billing).
 * Memakai ulang utils/mapLayers.loadLayer agar aturan koordinat/geometri sama dengan Peta Terpusat.
 * Data sensitif tidak dibawa: tidak ada telepon, alamat, PPPoE/ONU, kredensial, IP perangkat.
 */
const path = require('path');
const sqlite3 = require('sqlite3').verbose();
const { loadLayer, validPoint, isDefaultPoint } = require('../../utils/mapLayers');
const { lengthOf } = require('./geometry');

const BILLING_DB = path.join(__dirname, '../../data/billing.db');

// layer billing -> {layer GIS, source_type}
const LAYER_MAP = {
    customers: { layer: 'customers', type: 'customer' },
    odc: { layer: 'odc', type: 'odc' },
    odp: { layer: 'odp', type: 'odp' },
    poles: { layer: 'poles', type: 'pole' },
    backbone: { layer: 'backbone', type: 'backbone' },
    cables: { layer: 'cables', type: 'cable' },
    olt: { layer: 'olt', type: 'olt' },
    ap: { layer: 'ap', type: 'ap' }
};
const ALL_LAYERS = Object.keys(LAYER_MAP);

function openReadOnly(dbPath) {
    return new Promise((resolve, reject) => {
        const db = new sqlite3.Database(dbPath || BILLING_DB, sqlite3.OPEN_READONLY, (err) => (err ? reject(err) : resolve(db)));
    });
}
const q = (db, sql, params = []) => new Promise((resolve, reject) => db.all(sql, params, (e, r) => (e ? reject(e) : resolve(r || []))));

function toInput(layerKey, f) {
    const { layer, type } = LAYER_MAP[layerKey];
    const p = f.properties || {};
    const base = { source_type: type, source_id: String(p.id), layer_code: layer, geometry: f.geometry, status: p.status || null };
    switch (layerKey) {
        case 'customers':
            return { ...base, feature_code: `CUST-${p.id}`, name: p.name, properties: { billing_id: p.id, odp_id: p.odp_id || null } };
        case 'odp':
        case 'odc': {
            const cap = Number(p.capacity) || null; const used = Number(p.used_ports) || 0;
            return { ...base, feature_code: p.code || `${type.toUpperCase()}-${p.id}`, name: p.name,
                properties: { billing_id: p.id, capacity: cap, used_ports: used, available_ports: cap === null ? null : Math.max(cap - used, 0) } };
        }
        case 'poles':
            return { ...base, feature_code: p.name, name: p.name, properties: { billing_id: p.id, pole_type: p.type || null } };
        case 'olt':
        case 'ap':
            return { ...base, feature_code: `${type.toUpperCase()}-${p.id}`, name: p.name, properties: { billing_id: p.id, brand: p.brand || null } };
        case 'cables':
        case 'backbone': {
            const len = lengthOf(f.geometry);
            return { ...base, feature_code: `${type.toUpperCase()}-${p.id}`, name: p.name || `${p.from || '?'} → ${p.to || '?'}`,
                properties: { billing_id: p.id, cable_type: p.type || null, from: p.from || null, to: p.to || null, reported_length_m: p.length || null, length_m: len.meters, length_km: len.kilometers } };
        }
        default:
            return null;
    }
}

/**
 * Sinkron billing -> GIS. Tidak menghapus apa pun (objek yang hilang dari billing hanya dilaporkan).
 * Pelanggan di titik default Jakarta dilewati karena koordinatnya belum diisi benar.
 */
async function syncFromBilling(repo, { layers = ALL_LAYERS, billingDbPath = null, actor = 'system' } = {}) {
    const bdb = await openReadOnly(billingDbPath);
    const report = { layers: {}, relations: 0, started_at: new Date().toISOString() };
    try {
        for (const key of layers.filter((l) => LAYER_MAP[l])) {
            const stat = { read: 0, created: 0, updated: 0, unchanged: 0, skipped_default: 0, invalid: 0, missing_in_billing: 0 };
            const feats = await loadLayer(bdb, key);
            const inputs = [];
            for (const f of feats) {
                stat.read++;
                if (key === 'customers') {
                    const [lng, lat] = f.geometry.coordinates;
                    if (isDefaultPoint(lat, lng) || !validPoint(lat, lng)) { stat.skipped_default++; continue; }
                }
                const input = toInput(key, f);
                if (!input) { stat.invalid++; continue; }
                inputs.push(input);
            }
            const results = await repo.upsertMany(inputs, { actor, provider: 'billing' }).catch((e) => { stat.error = e.message; return []; });
            results.forEach((r) => { stat[r.action]++; });
            // yang sudah ada di GIS tapi tidak lagi dibaca dari billing: hanya dilaporkan
            const seen = new Set(inputs.map((i) => i.source_id));
            const type = LAYER_MAP[key].type;
            const have = await repo.g.all(`SELECT source_id FROM gis_features WHERE source_type = ? AND deleted_at IS NULL`, [type]);
            stat.missing_in_billing = have.filter((h) => !seen.has(h.source_id)).length;
            report.layers[key] = stat;
        }
        report.relations = await syncRelations(repo, bdb).catch(() => 0);
    } finally {
        await new Promise((r) => bdb.close(() => r()));
    }
    await repo.audit({ actor, action: 'sync.billing', provider: 'billing', details: report });
    report.finished_at = new Date().toISOString();
    return report;
}

// ODP -> pelanggan ('serves') dan ODC -> ODP ('feeds'), hanya bila kedua sisi sudah ada di GIS.
async function syncRelations(repo, bdb) {
    const uuidOf = async (type, id) => {
        const r = await repo.rawBySource(type, id);
        return r ? r.uuid : null;
    };
    let n = 0;
    const custs = await q(bdb, `SELECT id, odp_id FROM customers WHERE odp_id IS NOT NULL AND latitude IS NOT NULL`).catch(() => []);
    const odpType = new Map((await q(bdb, `SELECT id, UPPER(COALESCE(type,'ODP')) t FROM odps`).catch(() => [])).map((r) => [r.id, r.t]));
    for (const c of custs) {
        const parentType = odpType.get(c.odp_id);
        if (!parentType) continue;
        const parent = await uuidOf(parentType === 'ODC' ? 'odc' : 'odp', c.odp_id);
        const child = await uuidOf('customer', c.id);
        if (parent && child) { await repo.addRelation(parent, child, 'serves'); n++; }
    }
    const kids = await q(bdb, `SELECT id, parent_odp_id FROM odps WHERE parent_odp_id IS NOT NULL`).catch(() => []);
    for (const k of kids) {
        const pt = odpType.get(k.parent_odp_id);
        const kt = odpType.get(k.id);
        if (!pt || !kt) continue;
        const parent = await uuidOf(pt === 'ODC' ? 'odc' : 'odp', k.parent_odp_id);
        const child = await uuidOf(kt === 'ODC' ? 'odc' : 'odp', k.id);
        if (parent && child) { await repo.addRelation(parent, child, 'feeds'); n++; }
    }
    return n;
}

module.exports = { syncFromBilling, ALL_LAYERS, LAYER_MAP, BILLING_DB };
