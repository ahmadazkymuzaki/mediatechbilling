/**
 * Repository fitur GIS. Semua penulisan memakai transaksi, setiap perubahan menaikkan revision
 * dan menulis audit. Tidak pernah menyentuh database billing.
 */
const crypto = require('crypto');
const { validateGeometry, bboxOf, representativePoint } = require('./geometry');

class GisError extends Error {
    constructor(message, code = 'GIS_ERROR', status = 400, details = null) {
        super(message);
        this.code = code; this.status = status; this.details = details;
    }
}

function stable(v) {
    if (Array.isArray(v)) return `[${v.map(stable).join(',')}]`;
    if (v && typeof v === 'object') return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${stable(v[k])}`).join(',')}}`;
    return JSON.stringify(v === undefined ? null : v);
}
const sha = (s) => crypto.createHash('sha1').update(s).digest('hex');

function contentHash(f) {
    return sha(stable([f.layer_code || null, f.feature_code || null, f.name || null, f.description || null, f.status || null, f.geometry, f.properties || {}]));
}

class GisRepository {
    constructor(gdb) { this.g = gdb; }

    // ---------- audit ----------
    async audit(entry, db = this.g) {
        await db.run(
            `INSERT INTO gis_audit_logs(actor, action, feature_uuid, provider, old_value_json, new_value_json, result, details_json) VALUES (?,?,?,?,?,?,?,?)`,
            [entry.actor || null, entry.action, entry.feature_uuid || null, entry.provider || null,
                entry.old ? JSON.stringify(entry.old) : null, entry.new ? JSON.stringify(entry.new) : null,
                entry.result || 'ok', entry.details ? JSON.stringify(entry.details) : null]
        );
    }

    // ---------- baca ----------
    _row(r, geomJson) {
        const props = r.properties_json ? JSON.parse(r.properties_json) : {};
        const geometry = geomJson ? JSON.parse(geomJson) : null;
        return {
            type: 'Feature',
            id: r.uuid,
            geometry,
            properties: {
                ...props,
                uuid: r.uuid, layer: r.layer_code, code: r.feature_code, name: r.name, description: r.description,
                status: r.status, revision: r.revision, source_type: r.source_type, source_id: r.source_id,
                updated_at: r.updated_at
            }
        };
    }

    async rawByUuid(uuid, includeDeleted = false) {
        return this.g.get(`SELECT f.*, g.geometry_json FROM gis_features f LEFT JOIN gis_geometries g ON g.feature_uuid = f.uuid
            WHERE f.uuid = ? ${includeDeleted ? '' : 'AND f.deleted_at IS NULL'}`, [uuid]);
    }
    async get(uuid) {
        const r = await this.rawByUuid(uuid);
        return r ? this._row(r, r.geometry_json) : null;
    }
    async rawBySource(sourceType, sourceId) {
        return this.g.get(`SELECT f.*, g.geometry_json FROM gis_features f LEFT JOIN gis_geometries g ON g.feature_uuid = f.uuid
            WHERE f.source_type = ? AND f.source_id = ? AND f.deleted_at IS NULL`, [sourceType, String(sourceId)]);
    }
    async rawByCode(layer, code) {
        if (!code) return null;
        return this.g.get(`SELECT f.*, g.geometry_json FROM gis_features f LEFT JOIN gis_geometries g ON g.feature_uuid = f.uuid
            WHERE f.layer_code = ? AND f.feature_code = ? AND f.deleted_at IS NULL LIMIT 1`, [layer, String(code)]);
    }

    /** Daftar fitur dengan filter, bbox (RTree), updated_since, dan paginasi kursor (id). */
    async list({ layer = null, layers = null, status = null, bbox = null, updatedSince = null, limit = 200, cursor = 0 } = {}) {
        const lim = Math.min(Math.max(parseInt(limit, 10) || 200, 1), 2000);
        const where = ['f.deleted_at IS NULL', 'f.id > ?'];
        const params = [parseInt(cursor, 10) || 0];
        let join = '';
        const layerList = layers && layers.length ? layers : (layer ? [layer] : null);
        if (layerList) { where.push(`f.layer_code IN (${layerList.map(() => '?').join(',')})`); params.push(...layerList); }
        if (status) { where.push('f.status = ?'); params.push(status); }
        if (updatedSince) { where.push('f.updated_at > ?'); params.push(updatedSince); }
        if (bbox) {
            // terima {w,s,e,n} (parseBbox) maupun {west,south,east,north}
            const w = Number(bbox.west ?? bbox.w); const so = Number(bbox.south ?? bbox.s);
            const e = Number(bbox.east ?? bbox.e); const n = Number(bbox.north ?? bbox.n);
            if (![w, so, e, n].every(Number.isFinite)) throw new GisError('bbox tidak valid', 'BAD_REQUEST', 400);
            join = 'JOIN gis_feature_rtree r ON r.id = f.id';
            where.push('r.max_lng >= ? AND r.min_lng <= ? AND r.max_lat >= ? AND r.min_lat <= ?');
            params.push(w, e, so, n);
        }
        const rows = await this.g.all(
            `SELECT f.*, g.geometry_json FROM gis_features f ${join}
             LEFT JOIN gis_geometries g ON g.feature_uuid = f.uuid
             WHERE ${where.join(' AND ')} ORDER BY f.id ASC LIMIT ?`, [...params, lim + 1]);
        const more = rows.length > lim;
        const page = more ? rows.slice(0, lim) : rows;
        return {
            items: page.map((r) => this._row(r, r.geometry_json)),
            next_cursor: more ? page[page.length - 1].id : null
        };
    }

    async counts() {
        const rows = await this.g.all(`SELECT layer_code, COUNT(*) n FROM gis_features WHERE deleted_at IS NULL GROUP BY layer_code`);
        const byLayer = {}; let total = 0;
        rows.forEach((r) => { byLayer[r.layer_code || 'unknown'] = r.n; total += r.n; });
        return { total, byLayer };
    }
    layers() { return this.g.all(`SELECT * FROM gis_layers ORDER BY sort_order`); }

    // ---------- tulis ----------
    /** Normalisasi + validasi input; lempar GisError bila tidak valid. */
    _normalize(input) {
        const v = validateGeometry(input.geometry);
        if (!v.ok) throw new GisError(v.error, 'INVALID_GEOMETRY', 422);
        const name = input.name === undefined || input.name === null ? null : String(input.name).slice(0, 255);
        const props = input.properties && typeof input.properties === 'object' ? input.properties : {};
        if (JSON.stringify(props).length > 20000) throw new GisError('Properti terlalu besar', 'INVALID_PROPERTIES', 422);
        return {
            ...input,
            name,
            description: input.description === undefined || input.description === null ? null : String(input.description).slice(0, 2000),
            status: input.status === undefined || input.status === null ? null : String(input.status).slice(0, 50),
            feature_code: input.feature_code === undefined || input.feature_code === null ? null : String(input.feature_code).slice(0, 100),
            layer_code: input.layer_code || 'imported',
            geometry: v.geometry,
            properties: props
        };
    }

    async _upsertTx(db, input, ctx = {}) {
        const f = this._normalize(input);
        let existing = null;
        if (f.uuid) existing = await this.rawByUuid(f.uuid);
        if (!existing && f.source_type && f.source_id !== undefined && f.source_id !== null) existing = await this.rawBySource(f.source_type, f.source_id);
        const hash = contentHash(f);
        const rep = representativePoint(f.geometry);
        const box = bboxOf(f.geometry);

        if (existing) {
            if (ctx.expectedRevision !== undefined && ctx.expectedRevision !== null && Number(ctx.expectedRevision) !== existing.revision) {
                throw new GisError('Revisi tidak cocok: data sudah diubah', 'REVISION_CONFLICT', 409, { current_revision: existing.revision });
            }
            const oldHash = contentHash({
                layer_code: existing.layer_code, feature_code: existing.feature_code, name: existing.name, description: existing.description,
                status: existing.status, geometry: JSON.parse(existing.geometry_json), properties: existing.properties_json ? JSON.parse(existing.properties_json) : {}
            });
            if (oldHash === hash && (f.source_hash === undefined || f.source_hash === existing.source_hash)) {
                return { uuid: existing.uuid, action: 'unchanged', revision: existing.revision };
            }
            await db.run(
                `UPDATE gis_features SET layer_code=?, feature_code=?, name=?, description=?, status=?, latitude=?, longitude=?, geometry_type=?,
                 properties_json=?, source_hash=COALESCE(?, source_hash), revision=revision+1, updated_at=datetime('now') WHERE id=?`,
                [f.layer_code, f.feature_code, f.name, f.description, f.status, rep.lat, rep.lng, f.geometry.type,
                    JSON.stringify(f.properties), f.source_hash || null, existing.id]);
            await db.run(`UPDATE gis_geometries SET geometry_type=?, geometry_json=?, updated_at=datetime('now') WHERE feature_uuid=?`,
                [f.geometry.type, JSON.stringify(f.geometry), existing.uuid]);
            await db.run('DELETE FROM gis_feature_rtree WHERE id = ?', [existing.id]);
            await db.run('INSERT INTO gis_feature_rtree(id, min_lng, max_lng, min_lat, max_lat) VALUES (?,?,?,?,?)', [existing.id, box.minLng, box.maxLng, box.minLat, box.maxLat]);
            await this.audit({
                actor: ctx.actor, action: 'feature.updated', feature_uuid: existing.uuid, provider: ctx.provider || ctx.source || null,
                old: { name: existing.name, status: existing.status, revision: existing.revision },
                new: { name: f.name, status: f.status, revision: existing.revision + 1 }
            }, db);
            return { uuid: existing.uuid, action: 'updated', revision: existing.revision + 1 };
        }

        const uuid = f.uuid && /^[0-9a-f-]{36}$/i.test(f.uuid) ? f.uuid.toLowerCase() : crypto.randomUUID();
        const ins = await db.run(
            `INSERT INTO gis_features(uuid, source_type, source_id, layer_code, feature_code, name, description, status, latitude, longitude,
             geometry_type, properties_json, source_hash) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
            [uuid, f.source_type || null, f.source_id === undefined || f.source_id === null ? null : String(f.source_id), f.layer_code, f.feature_code,
                f.name, f.description, f.status, rep.lat, rep.lng, f.geometry.type, JSON.stringify(f.properties), f.source_hash || null]);
        await db.run(`INSERT INTO gis_geometries(feature_uuid, geometry_type, geometry_json) VALUES (?,?,?)`, [uuid, f.geometry.type, JSON.stringify(f.geometry)]);
        await db.run('INSERT INTO gis_feature_rtree(id, min_lng, max_lng, min_lat, max_lat) VALUES (?,?,?,?,?)', [ins.lastID, box.minLng, box.maxLng, box.minLat, box.maxLat]);
        await this.audit({ actor: ctx.actor, action: 'feature.created', feature_uuid: uuid, provider: ctx.provider || ctx.source || null, new: { name: f.name, layer: f.layer_code } }, db);
        return { uuid, action: 'created', revision: 1 };
    }

    upsert(input, ctx = {}) { return this.g.tx((db) => this._upsertTx(db, input, ctx)); }

    /** Banyak fitur dalam satu transaksi (semua berhasil atau semua dibatalkan). */
    upsertMany(inputs, ctx = {}) {
        return this.g.tx(async (db) => {
            const out = [];
            for (const i of inputs) out.push(await this._upsertTx(db, i, ctx));
            return out;
        });
    }

    /** Hapus lunak + tombstone. Pemanggil wajib memastikan sudah ada konfirmasi eksplisit. */
    softDelete(uuid, ctx = {}) {
        return this.g.tx(async (db) => {
            const row = await this.rawByUuid(uuid);
            if (!row) throw new GisError('Fitur tidak ditemukan', 'NOT_FOUND', 404);
            await db.run(`UPDATE gis_features SET deleted_at = datetime('now'), revision = revision + 1, updated_at = datetime('now') WHERE id = ?`, [row.id]);
            await db.run('DELETE FROM gis_feature_rtree WHERE id = ?', [row.id]);
            await db.run(`INSERT INTO gis_tombstones(feature_uuid, source_type, source_id, deleted_revision) VALUES (?,?,?,?)`,
                [row.uuid, row.source_type, row.source_id, row.revision + 1]);
            await this.audit({ actor: ctx.actor, action: 'feature.deleted', feature_uuid: row.uuid, old: { name: row.name, revision: row.revision } }, db);
            return { uuid: row.uuid, deleted_revision: row.revision + 1 };
        });
    }

    async addRelation(parentUuid, childUuid, type) {
        await this.g.run(`INSERT OR IGNORE INTO gis_feature_relations(parent_uuid, child_uuid, relation_type) VALUES (?,?,?)`, [parentUuid, childUuid, type]);
    }
    relationsOf(uuid) {
        return this.g.all(`SELECT * FROM gis_feature_relations WHERE parent_uuid = ? OR child_uuid = ?`, [uuid, uuid]);
    }
}

module.exports = { GisRepository, GisError, contentHash };
