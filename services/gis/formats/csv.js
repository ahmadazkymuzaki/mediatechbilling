/** Adapter CSV (titik). Mendukung pemetaan kolom, pemisah koma/titik-koma, dan UTF-8 BOM. */
const { splitAttributes, layerFromName, safeProps } = require('./common');

const ALIASES = {
    latitude: ['latitude', 'lat', 'y', 'lintang'],
    longitude: ['longitude', 'lng', 'lon', 'long', 'x', 'bujur'],
    name: ['name', 'nama', 'title'],
    type: ['type', 'layer', 'jenis', 'tipe'],
    status: ['status'],
    feature_code: ['feature_code', 'code', 'kode'],
    external_id: ['external_id', 'externalid', 'ext_id'],
    uuid: ['uuid', 'mt_uuid'],
    description: ['description', 'deskripsi', 'keterangan'],
    revision: ['revision', 'revisi']
};

function parseRows(text) {
    const t = text.replace(/^\uFEFF/, '');
    const firstLine = t.split(/\r?\n/, 1)[0] || '';
    const delim = (firstLine.match(/;/g) || []).length > (firstLine.match(/,/g) || []).length ? ';' : ',';
    const rows = []; let row = []; let cur = ''; let q = false;
    for (let i = 0; i < t.length; i++) {
        const c = t[i];
        if (q) {
            if (c === '"') { if (t[i + 1] === '"') { cur += '"'; i++; } else q = false; } else cur += c;
        } else if (c === '"') q = true;
        else if (c === delim) { row.push(cur); cur = ''; }
        else if (c === '\n') { row.push(cur); rows.push(row); row = []; cur = ''; }
        else if (c !== '\r') cur += c;
    }
    if (cur !== '' || row.length) { row.push(cur); rows.push(row); }
    return rows.filter((r) => r.some((x) => String(x).trim() !== ''));
}

/** Deteksi kolom otomatis; mapping manual {field: namaKolom} menimpa deteksi. */
function detectMapping(headers, mapping = {}) {
    const lower = headers.map((h) => String(h).trim().toLowerCase());
    const out = {};
    for (const [field, names] of Object.entries(ALIASES)) {
        if (mapping[field]) { const idx = headers.findIndex((h) => h === mapping[field]); if (idx >= 0) out[field] = idx; continue; }
        const idx = lower.findIndex((h) => names.includes(h));
        if (idx >= 0) out[field] = idx;
    }
    return out;
}

function preview(text, mapping = {}) {
    const rows = parseRows(text);
    if (rows.length < 1) throw new Error('CSV kosong');
    const headers = rows[0].map((h) => String(h).trim());
    return { headers, detected: detectMapping(headers, mapping), sample: rows.slice(1, 4), total_rows: rows.length - 1 };
}

function parse(text, mapping = {}) {
    const rows = parseRows(text);
    if (rows.length < 2) return [];
    const headers = rows[0].map((h) => String(h).trim());
    const m = detectMapping(headers, mapping);
    if (m.latitude === undefined || m.longitude === undefined) throw new Error('Kolom latitude/longitude tidak ditemukan (gunakan pemetaan kolom)');
    return rows.slice(1).map((r, i) => {
        const attrs = {};
        headers.forEach((h, idx) => { if (!Object.values(m).includes(idx) && r[idx] !== undefined && r[idx] !== '') attrs[h] = r[idx]; });
        for (const f of ['name', 'status', 'feature_code', 'external_id', 'uuid', 'description', 'revision']) if (m[f] !== undefined && r[m[f]] !== '') attrs[f] = r[m[f]];
        const s = splitAttributes(attrs);
        if (m.type !== undefined && r[m.type]) s.layer_code = layerFromName(r[m.type]) || String(r[m.type]).toLowerCase();
        const lat = Number(String(r[m.latitude]).replace(',', '.'));
        const lng = Number(String(r[m.longitude]).replace(',', '.'));
        return { ...s, geometry: Number.isFinite(lat) && Number.isFinite(lng) ? { type: 'Point', coordinates: [lng, lat] } : null, _index: i + 1 };
    });
}

// Cegah formula injection di Excel/Sheets
const cell = (v) => {
    let s = v === undefined || v === null ? '' : String(v);
    if (/^[=+\-@\t\r]/.test(s) && !/^-?\d+(\.\d+)?$/.test(s)) s = `'${s}`;
    return /[",;\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

function build(features, { maskNames = false } = {}) {
    const { representativeFromFeature } = module.exports;
    const head = ['uuid', 'layer', 'feature_code', 'name', 'geometry_type', 'status', 'latitude', 'longitude', 'revision', 'external_id', 'length_m', 'description'];
    const lines = [head.join(',')];
    for (const f of features) {
        const p = f.properties; const rep = representativeFromFeature(f);
        const props = safeProps(p);
        lines.push([p.uuid, p.layer, p.code, maskNames && p.layer === 'customers' ? 'Pelanggan' : p.name, f.geometry.type, p.status, rep.lat, rep.lng, p.revision, '', props.length_m || '', p.description || '']
            .map(cell).join(','));
    }
    return '\uFEFF' + lines.join('\r\n') + '\r\n';
}

module.exports = {
    parse, build, preview, parseRows, detectMapping,
    representativeFromFeature: (f) => require('../geometry').representativePoint(f.geometry)
};
