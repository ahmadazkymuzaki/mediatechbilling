/** Adapter GeoJSON: parse -> fitur ternormalisasi, build -> FeatureCollection. */
const { splitAttributes, safeProps, layerFromName } = require('./common');

const GEOM_TYPES = ['Point', 'MultiPoint', 'LineString', 'MultiLineString', 'Polygon', 'MultiPolygon'];

function parse(text) {
    let doc;
    try { doc = JSON.parse(text); } catch (e) { throw new Error('GeoJSON tidak valid: ' + e.message); }
    let list = [];
    if (doc && doc.type === 'FeatureCollection' && Array.isArray(doc.features)) list = doc.features;
    else if (doc && doc.type === 'Feature') list = [doc];
    else if (doc && GEOM_TYPES.includes(doc.type)) list = [{ type: 'Feature', geometry: doc, properties: {} }];
    else throw new Error('Bukan FeatureCollection/Feature/Geometry GeoJSON');
    return list.map((f, i) => {
        const attrs = f.properties && typeof f.properties === 'object' ? { ...f.properties } : {};
        if (f.id && !attrs.uuid) attrs.uuid = String(f.id);
        const s = splitAttributes(attrs);
        if (s.layer_code) s.layer_code = layerFromName(s.layer_code) || s.layer_code;
        return { ...s, geometry: f.geometry || null, _index: i + 1 };
    });
}

/** features: keluaran repository (Feature dengan properties lengkap). */
function build(features, { maskNames = false } = {}) {
    return {
        type: 'FeatureCollection',
        features: features.map((f) => {
            const p = f.properties || {};
            const extra = safeProps(p);
            ['uuid', 'layer', 'code', 'name', 'description', 'status', 'revision', 'source_type', 'source_id', 'updated_at'].forEach((k) => delete extra[k]);
            return {
                type: 'Feature',
                id: p.uuid,
                geometry: f.geometry,
                properties: {
                    uuid: p.uuid, layer: p.layer, code: p.code,
                    name: maskNames && p.layer === 'customers' ? 'Pelanggan' : p.name,
                    status: p.status, revision: p.revision, source_type: p.source_type, source_id: p.source_id,
                    ...extra
                }
            };
        })
    };
}

module.exports = { parse, build };
