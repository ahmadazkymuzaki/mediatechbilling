/**
 * Impor file GIS: analisis (preview/dry-run) lalu apply. Aturan keselamatan:
 *  - Tidak pernah menghapus fitur karena tidak ada di file.
 *  - Fitur yang sudah ada diubah hanya bila revision di file == revision di database.
 *    Selain itu dicatat sebagai KONFLIK dan tidak ditimpa.
 *  - Impor hanya menulis ke database GIS, tidak pernah ke billing.
 */
const crypto = require('crypto');
const { validateGeometry } = require('./geometry');
const { contentHash } = require('./repository');
const formats = require('./formats');

const MAX_FILE_BYTES = 20 * 1024 * 1024;
const MAX_FEATURES = 50000;
const SAMPLE = 20;

function featureHash(f) {
    return contentHash({ layer_code: f.layer_code, feature_code: f.feature_code, name: f.name, description: f.description, status: f.status, geometry: f.geometry, properties: f.properties || {} });
}

/** Analisis tanpa menulis ke tabel fitur. Mengembalikan rencana (plan) + ringkasan. */
async function analyze(repo, { filename, buffer, mapping = {} }) {
    if (!Buffer.isBuffer(buffer) || buffer.length === 0) throw Object.assign(new Error('File kosong'), { status: 400 });
    if (buffer.length > MAX_FILE_BYTES) throw Object.assign(new Error('File terlalu besar (maks 20 MB)'), { status: 413 });
    const format = formats.detectFormat(filename, buffer);
    const parsed = await formats.parseBuffer(format, buffer, { mapping });
    if (parsed.length > MAX_FEATURES) throw Object.assign(new Error(`Terlalu banyak fitur (${parsed.length} > ${MAX_FEATURES})`), { status: 413 });

    const summary = { total: parsed.length, new: 0, update: 0, unchanged: 0, conflict: 0, duplicate: 0, invalid: 0 };
    const items = []; const invalid = []; const seen = new Map();

    for (const p of parsed) {
        const idx = p._index;
        const v = p.geometry && p.geometry.type !== '__mixed__' ? validateGeometry(p.geometry) : { ok: false, error: p.geometry ? 'Geometri campuran tidak didukung' : 'Tidak ada geometri' };
        if (!v.ok) { summary.invalid++; invalid.push({ index: idx, name: p.name || null, error: v.error }); continue; }
        const feature = {
            uuid: p.uuid || null, layer_code: p.layer_code || 'imported', feature_code: p.feature_code || null, name: p.name || null,
            description: p.description || null, status: p.status || null, geometry: v.geometry, properties: p.properties || {},
            source_type: p.source_type || null, source_id: p.source_id || null
        };
        const key = feature.uuid || (feature.feature_code ? `${feature.layer_code}|${feature.feature_code}` : `${feature.layer_code}|${JSON.stringify(feature.geometry)}`);
        if (seen.has(key)) { summary.duplicate++; items.push({ index: idx, action: 'duplicate', name: feature.name, duplicate_of: seen.get(key) }); continue; }
        seen.set(key, idx);

        let existing = null;
        if (feature.uuid) existing = await repo.rawByUuid(feature.uuid);
        if (!existing && feature.source_type && feature.source_id) existing = await repo.rawBySource(feature.source_type, feature.source_id);
        if (!existing && feature.feature_code) existing = await repo.rawByCode(feature.layer_code, feature.feature_code);

        if (!existing) { summary.new++; items.push({ index: idx, action: 'new', name: feature.name, layer: feature.layer_code, feature }); continue; }

        const existingHash = featureHash({
            layer_code: existing.layer_code, feature_code: existing.feature_code, name: existing.name, description: existing.description,
            status: existing.status, geometry: JSON.parse(existing.geometry_json), properties: existing.properties_json ? JSON.parse(existing.properties_json) : {}
        });
        // Properti hasil impor selalu bersifat tambahan; bandingkan hanya field yang dibawa file
        const incomingHash = featureHash({ ...feature, layer_code: feature.layer_code, properties: { ...(existing.properties_json ? JSON.parse(existing.properties_json) : {}), ...feature.properties } });
        if (existingHash === incomingHash) { summary.unchanged++; items.push({ index: idx, action: 'unchanged', name: existing.name, uuid: existing.uuid }); continue; }

        const fileRev = p.revision;
        if (fileRev !== undefined && fileRev === existing.revision) {
            summary.update++;
            items.push({ index: idx, action: 'update', name: existing.name, uuid: existing.uuid, revision: existing.revision, changes: diffFields(existing, feature), feature: { ...feature, uuid: existing.uuid } });
        } else {
            summary.conflict++;
            items.push({
                index: idx, action: 'conflict', name: existing.name, uuid: existing.uuid, local_revision: existing.revision, file_revision: fileRev === undefined ? null : fileRev,
                reason: fileRev === undefined ? 'File tidak membawa nomor revisi' : 'Revisi di file berbeda dari database (data sudah diubah di tempat lain)',
                changes: diffFields(existing, feature), feature: { ...feature, uuid: existing.uuid }
            });
        }
    }
    return { format, summary, items, invalid };
}

function diffFields(existing, f) {
    const out = [];
    for (const k of ['name', 'description', 'status', 'feature_code']) {
        const a = existing[k] === undefined ? null : existing[k]; const b = f[k] === undefined ? null : f[k];
        if (b !== null && String(a) !== String(b)) out.push({ field: k, from: a, to: b });
    }
    if (existing.layer_code !== f.layer_code && f.layer_code !== 'imported') out.push({ field: 'layer', from: existing.layer_code, to: f.layer_code });
    if (JSON.stringify(JSON.parse(existing.geometry_json)) !== JSON.stringify(f.geometry)) out.push({ field: 'geometry', from: existing.geometry_type, to: f.geometry.type });
    return out;
}

/** Simpan batch status 'preview' (dry-run). Tidak ada fitur yang ditulis. */
async function createPreview(repo, { filename, buffer, mapping = {}, actor = null }) {
    const a = await analyze(repo, { filename, buffer, mapping });
    const batchUuid = crypto.randomUUID();
    // plan_json hanya menyimpan item yang akan ditindaklanjuti (new/update/conflict)
    const plan = a.items.filter((i) => ['new', 'update', 'conflict'].includes(i.action));
    await repo.g.run(
        `INSERT INTO gis_import_batches(batch_uuid, filename, format, total_features, new_features, updated_features, duplicate_features, invalid_features, status, imported_by, plan_json, options_json)
         VALUES (?,?,?,?,?,?,?,?, 'preview', ?, ?, ?)`,
        [batchUuid, String(filename).slice(0, 200), a.format, a.summary.total, a.summary.new, a.summary.update, a.summary.duplicate, a.summary.invalid, actor, JSON.stringify(plan), JSON.stringify({ mapping })]);
    await repo.audit({ actor, action: 'import.preview', details: { batch_uuid: batchUuid, filename, summary: a.summary } });
    return {
        batch_uuid: batchUuid, format: a.format, summary: a.summary,
        sample: { new: a.items.filter((i) => i.action === 'new').slice(0, SAMPLE).map(slim), update: a.items.filter((i) => i.action === 'update').slice(0, SAMPLE).map(slim),
            conflict: a.items.filter((i) => i.action === 'conflict').slice(0, SAMPLE).map(slim) },
        invalid: a.invalid.slice(0, 50)
    };
}
const slim = ({ index, action, name, uuid, layer, changes, reason, local_revision, file_revision }) => ({ index, action, name, uuid, layer, changes, reason, local_revision, file_revision });

/**
 * Terapkan batch hasil preview. Hanya 'new' dan 'update' yang ditulis; 'conflict' dicatat ke
 * gis_sync_conflicts dan menunggu keputusan manusia. Semua dalam satu transaksi.
 */
async function applyBatch(repo, batchUuid, { actor = null } = {}) {
    const batch = await repo.g.get('SELECT * FROM gis_import_batches WHERE batch_uuid = ?', [batchUuid]);
    if (!batch) throw Object.assign(new Error('Batch tidak ditemukan'), { status: 404 });
    if (batch.status !== 'preview') throw Object.assign(new Error(`Batch berstatus '${batch.status}', hanya batch preview yang bisa diterapkan`), { status: 409 });
    const plan = JSON.parse(batch.plan_json || '[]');
    const result = { created: 0, updated: 0, unchanged: 0, conflicts: 0, failed: 0, errors: [] };

    await repo.g.tx(async (db) => {
        // klaim batch secara atomik agar tidak diterapkan dua kali
        const claim = await db.run(`UPDATE gis_import_batches SET status='applying' WHERE batch_uuid=? AND status='preview'`, [batchUuid]);
        if (claim.changes !== 1) throw Object.assign(new Error('Batch sudah diproses'), { status: 409 });
        for (const item of plan) {
            if (item.action === 'conflict') {
                const ex = await repo.rawByUuid(item.uuid);
                await db.run(
                    `INSERT INTO gis_sync_conflicts(feature_uuid, provider, local_revision, external_revision, local_data_json, external_data_json, conflict_fields_json, batch_uuid)
                     VALUES (?,?,?,?,?,?,?,?)`,
                    [item.uuid, `import:${batch.format}`, item.local_revision, item.file_revision,
                        JSON.stringify(ex ? { name: ex.name, status: ex.status, feature_code: ex.feature_code, geometry: JSON.parse(ex.geometry_json) } : null),
                        JSON.stringify(item.feature), JSON.stringify((item.changes || []).map((c) => c.field)), batchUuid]);
                result.conflicts++;
                continue;
            }
            try {
                const r = await repo._upsertTx(db, { ...item.feature, source_type: item.feature.source_type, source_id: item.feature.source_id },
                    { actor, provider: `import:${batch.format}`, expectedRevision: item.action === 'update' ? item.revision : undefined });
                if (r.action === 'created') result.created++; else if (r.action === 'updated') result.updated++; else result.unchanged++;
            } catch (e) {
                if (e.code === 'REVISION_CONFLICT') { result.conflicts++; } else { result.failed++; result.errors.push({ index: item.index, error: e.message }); }
            }
        }
        await db.run(`UPDATE gis_import_batches SET status='completed', completed_at=datetime('now') WHERE batch_uuid=?`, [batchUuid]);
        await repo.audit({ actor, action: 'import.applied', details: { batch_uuid: batchUuid, filename: batch.filename, result } }, db);
    });
    return { batch_uuid: batchUuid, ...result };
}

async function cancelBatch(repo, batchUuid, actor) {
    const r = await repo.g.run(`UPDATE gis_import_batches SET status='cancelled', completed_at=datetime('now') WHERE batch_uuid=? AND status='preview'`, [batchUuid]);
    if (r.changes !== 1) throw Object.assign(new Error('Batch tidak ditemukan atau sudah diproses'), { status: 404 });
    await repo.audit({ actor, action: 'import.cancelled', details: { batch_uuid: batchUuid } });
    return { batch_uuid: batchUuid, status: 'cancelled' };
}

module.exports = { analyze, createPreview, applyBatch, cancelBatch, MAX_FILE_BYTES, MAX_FEATURES };
