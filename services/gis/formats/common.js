/** Utilitas bersama adapter format GIS. */
const LAYER_BY_FOLDER = {
    customers: 'customers', customer: 'customers', pelanggan: 'customers',
    odc: 'odc', odp: 'odp', poles: 'poles', pole: 'poles', tiang: 'poles',
    'fiber backbone': 'backbone', backbone: 'backbone',
    'fiber feeder': 'feeder', feeder: 'feeder',
    'fiber distribution': 'cables', distribution: 'cables', cables: 'cables',
    pop: 'pop', olt: 'olt', 'access point': 'ap', ap: 'ap', imported: 'imported'
};
const FOLDER_BY_LAYER = {
    customers: 'Customers', odc: 'ODC', odp: 'ODP', poles: 'Poles', backbone: 'Fiber Backbone', feeder: 'Fiber Feeder',
    cables: 'Fiber Distribution', pop: 'POP', olt: 'OLT', ap: 'Access Point', imported: 'Imported'
};
const RESERVED = ['uuid', 'mt_uuid', 'revision', 'layer', 'code', 'feature_code', 'status', 'source_type', 'source_id', 'external_id', 'name', 'description'];

function layerFromName(name) {
    return LAYER_BY_FOLDER[String(name || '').trim().toLowerCase()] || null;
}

/** Ambil kunci baku dari kumpulan atribut {key: value} dan sisakan sisanya sebagai properti. */
function splitAttributes(attrs) {
    const out = { properties: {} };
    for (const [k, v] of Object.entries(attrs || {})) {
        const key = String(k).toLowerCase();
        if (key === 'uuid' || key === 'mt_uuid') out.uuid = String(v);
        else if (key === 'revision') { const n = parseInt(v, 10); if (Number.isFinite(n)) out.revision = n; }
        else if (key === 'layer') out.layer_code = layerFromName(v) || String(v);
        else if (key === 'code' || key === 'feature_code') out.feature_code = String(v);
        else if (key === 'status') out.status = String(v);
        else if (key === 'source_type') out.source_type = String(v);
        else if (key === 'source_id') out.source_id = String(v);
        else if (key === 'external_id') out.external_id = String(v);
        else if (key === 'name' || key === 'description') out[key] = String(v);
        else if (String(v).length <= 500) out.properties[k] = v;
    }
    return out;
}

const SENSITIVE = /(password|passwd|pass|secret|token|api_?key|private|credential|pppoe|username|phone|telp|email|address|alamat|ktp|nik|ip_?address)/i;
/** Properti aman untuk ekspor (skalar, bukan kunci sensitif). */
function safeProps(props) {
    const out = {};
    for (const [k, v] of Object.entries(props || {})) {
        if (SENSITIVE.test(k)) continue;
        if (v === null || v === undefined) continue;
        if (typeof v === 'object') continue;
        out[k] = v;
    }
    return out;
}

const xmlEsc = (s) => String(s === undefined || s === null ? '' : s)
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');

module.exports = { LAYER_BY_FOLDER, FOLDER_BY_LAYER, RESERVED, layerFromName, splitAttributes, safeProps, xmlEsc };
