/** Ekspor fitur GIS ke GeoJSON/KML/KMZ/CSV. Data sensitif tidak pernah disertakan (lihat formats/common.safeProps). */
const crypto = require('crypto');
const formats = require('./formats');

async function collect(repo, { layers = null, status = null, bbox = null, updatedSince = null, max = 50000 } = {}) {
    const items = []; let cursor = 0;
    while (items.length < max) {
        const page = await repo.list({ layers, status, bbox, updatedSince, limit: 2000, cursor });
        items.push(...page.items);
        if (!page.next_cursor) break;
        cursor = page.next_cursor;
    }
    return items.slice(0, max);
}

async function exportFeatures(repo, { format = 'geojson', layers = null, status = null, bbox = null, updatedSince = null, maskNames = false, actor = null } = {}) {
    if (!['geojson', 'kml', 'kmz', 'csv'].includes(format)) throw Object.assign(new Error('Format ekspor tidak didukung'), { status: 400 });
    const features = await collect(repo, { layers, status, bbox, updatedSince });
    const layerRows = await repo.layers();
    let body;
    if (format === 'geojson') body = Buffer.from(JSON.stringify(formats.geojson.build(features, { maskNames })));
    else if (format === 'kml') body = Buffer.from(formats.kml.build(features, { layers: layerRows, maskNames }));
    else if (format === 'kmz') body = await formats.kmz.build(features, { layers: layerRows, maskNames });
    else body = Buffer.from(formats.csv.build(features, { maskNames }));
    const batch = crypto.randomUUID();
    await repo.g.run(`INSERT INTO gis_export_batches(batch_uuid, format, layer_filter_json, total_features, status, exported_by, completed_at) VALUES (?,?,?,?, 'completed', ?, datetime('now'))`,
        [batch, format, JSON.stringify({ layers, status, bbox: !!bbox, updatedSince }), features.length, actor]);
    await repo.audit({ actor, action: 'export', details: { batch_uuid: batch, format, count: features.length, layers } });
    return { body, format, count: features.length, contentType: formats.CONTENT_TYPE[format], filename: `mediatech-gis-${new Date().toISOString().slice(0, 10)}.${formats.EXTENSION_OF[format]}` };
}

module.exports = { exportFeatures, collect };
