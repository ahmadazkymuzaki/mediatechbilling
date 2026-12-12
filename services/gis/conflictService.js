/**
 * Resolver konflik. Keputusan SELALU dari manusia; tidak ada penyelesaian otomatis.
 *  keep_local      : pertahankan data GIS saat ini, konflik ditutup
 *  accept_external : terapkan data dari file/penyedia luar (revisi naik, tercatat di audit)
 *  ignore          : tutup tanpa perubahan
 * Hanya mengubah database GIS. Billing tidak disentuh.
 */
const { GisError } = require('./repository');

const DECISIONS = ['keep_local', 'accept_external', 'ignore'];
const parse = (s) => { try { return s ? JSON.parse(s) : null; } catch (e) { return null; } };

async function listConflicts(repo, { status = 'open', limit = 200 } = {}) {
    const rows = await repo.g.all(`SELECT id, feature_uuid, provider, local_revision, external_revision, conflict_fields_json, resolution_status, resolved_by, resolved_at, batch_uuid, created_at
        FROM gis_sync_conflicts WHERE resolution_status = ? ORDER BY id DESC LIMIT ?`, [status === 'open' ? 'open' : status, Math.min(Math.max(parseInt(limit, 10) || 200, 1), 500)]);
    return rows.map((r) => ({ ...r, conflict_fields: parse(r.conflict_fields_json) || [], conflict_fields_json: undefined }));
}

async function getConflict(repo, id) {
    const r = await repo.g.get('SELECT * FROM gis_sync_conflicts WHERE id = ?', [parseInt(id, 10) || 0]);
    if (!r) throw new GisError('Konflik tidak ditemukan', 'NOT_FOUND', 404);
    const current = await repo.get(r.feature_uuid);
    return {
        id: r.id, feature_uuid: r.feature_uuid, provider: r.provider, status: r.resolution_status, batch_uuid: r.batch_uuid, created_at: r.created_at,
        local_revision_at_conflict: r.local_revision, external_revision: r.external_revision, current_revision: current ? current.properties.revision : null,
        stale: !!current && current.properties.revision !== r.local_revision,
        fields: parse(r.conflict_fields_json) || [], local: parse(r.local_data_json), external: parse(r.external_data_json), feature_exists: !!current
    };
}

async function resolveConflict(repo, id, decision, actor) {
    if (!DECISIONS.includes(decision)) throw new GisError('Keputusan tidak valid', 'BAD_REQUEST', 400);
    return repo.g.tx(async (db) => {
        const c = await db.get('SELECT * FROM gis_sync_conflicts WHERE id = ?', [parseInt(id, 10) || 0]);
        if (!c) throw new GisError('Konflik tidak ditemukan', 'NOT_FOUND', 404);
        if (c.resolution_status !== 'open') throw new GisError('Konflik sudah diselesaikan', 'ALREADY_RESOLVED', 409);
        let outcome = { decision };
        if (decision === 'accept_external') {
            const ext = parse(c.external_data_json);
            if (!ext || !ext.geometry) throw new GisError('Data eksternal tidak tersedia', 'BAD_REQUEST', 422);
            const existing = await repo.rawByUuid(c.feature_uuid);
            if (!existing) throw new GisError('Fitur sudah tidak ada', 'NOT_FOUND', 404);
            const r = await repo._upsertTx(db, { ...ext, uuid: c.feature_uuid }, { actor, provider: `conflict:${c.id}` });
            outcome = { decision, result: r.action, revision: r.revision };
        }
        await db.run(`UPDATE gis_sync_conflicts SET resolution_status = ?, resolved_by = ?, resolved_at = datetime('now') WHERE id = ?`,
            [decision === 'accept_external' ? 'accepted_external' : decision === 'keep_local' ? 'kept_local' : 'ignored', actor || null, c.id]);
        await repo.audit({ actor, action: 'conflict.resolved', feature_uuid: c.feature_uuid, details: { conflict_id: c.id, ...outcome } }, db);
        return { id: c.id, ...outcome };
    });
}

module.exports = { listConflicts, getConflict, resolveConflict, DECISIONS };
