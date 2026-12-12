/** KML untuk Google Earth: dokumen NetworkLink (induk) dan data per layer (anak, mengikuti BBOX tampilan). */
const { xmlEsc, FOLDER_BY_LAYER } = require('./formats/common');
const kml = require('./formats/kml');

const MAX_FEATURES = 5000;
const DEFAULT_REFRESH_SECONDS = 300;

/** Dokumen induk: satu NetworkLink per layer agar bisa dinyalakan/dimatikan di Earth. */
function buildNetworkLinkKml({ baseUrl, token, layers, layerRows = [], refreshSeconds = DEFAULT_REFRESH_SECONDS, name = 'MediaTech GIS' }) {
    const meta = Object.fromEntries(layerRows.map((l) => [l.layer_code, l]));
    const links = layers.map((layer) => {
        const href = `${baseUrl}/api/gis/google-earth/data/${token}.kml?layer=${encodeURIComponent(layer)}`;
        const label = (meta[layer] && meta[layer].layer_name) || FOLDER_BY_LAYER[layer] || layer;
        return `<NetworkLink><name>${xmlEsc(label)}</name><visibility>1</visibility><open>0</open><refreshVisibility>0</refreshVisibility>`
            + `<Link><href>${xmlEsc(href)}</href><refreshMode>onInterval</refreshMode><refreshInterval>${refreshSeconds}</refreshInterval>`
            + `<viewRefreshMode>onStop</viewRefreshMode><viewRefreshTime>2</viewRefreshTime>`
            + `<viewFormat>BBOX=[bboxWest],[bboxSouth],[bboxEast],[bboxNorth]</viewFormat></Link></NetworkLink>`;
    }).join('');
    return `<?xml version="1.0" encoding="UTF-8"?>\n<kml xmlns="http://www.opengis.net/kml/2.2"><Document><name>${xmlEsc(name)}</name>`
        + `<description>Data hanya-baca. Diperbarui otomatis oleh MediaTech Billing.</description>${links}</Document></kml>`;
}

/** Data satu layer. Nama pelanggan selalu disamarkan karena tautan ini dapat bocor. */
/** ID internal billing tidak boleh keluar lewat tautan publik (mencegah enumerasi). */
const INTERNAL_KEYS = ['source_type', 'source_id', 'billing_id', 'odp_id'];
function stripInternal(f) {
    const p = { ...f.properties };
    INTERNAL_KEYS.forEach((k) => delete p[k]);
    return { ...f, properties: p };
}

function buildDataKml(features, layerRows, { truncated = false, name = 'MediaTech GIS' } = {}) {
    const doc = kml.build(features.map(stripInternal), { layers: layerRows, documentName: name, maskNames: true });
    return truncated ? doc.replace('</name>', `</name><description>${xmlEsc(`Dibatasi ${MAX_FEATURES} objek. Zoom lebih dekat untuk melihat sisanya.`)}</description>`) : doc;
}

module.exports = { buildNetworkLinkKml, buildDataKml, MAX_FEATURES };
