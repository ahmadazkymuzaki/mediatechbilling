/**
 * Helper murni untuk data garis kabel pada peta jaringan.
 * Dipisah dari route agar bisa diuji tanpa database.
 */

function isFiniteNumber(v) {
    return typeof v === 'number' && Number.isFinite(v);
}

function toLatLngPair(p) {
    if (!Array.isArray(p) || p.length < 2) return null;
    if (p[0] === null || p[1] === null || p[0] === '' || p[1] === '') return null;
    const lat = Number(p[0]);
    const lng = Number(p[1]);
    if (!isFiniteNumber(lat) || !isFiniteNumber(lng)) return null;
    if (lat < -90 || lat > 90 || lng < -180 || lng > 180) return null;
    if (lat === 0 && lng === 0) return null;
    return [lat, lng];
}

function normalizeLatLngList(list) {
    if (!Array.isArray(list)) return [];
    const out = [];
    for (const p of list) {
        const pair = toLatLngPair(p);
        if (pair) out.push(pair);
    }
    return out;
}

function parseJsonSafe(value) {
    if (value === null || value === undefined || value === '') return null;
    if (typeof value !== 'string') return value;
    try { return JSON.parse(value); } catch (e) { return null; }
}

/**
 * Menentukan titik-titik garis (format Leaflet [lat, lng]).
 * Urutan sumber: kolom `coordinates` (Leaflet [lat,lng]) ->
 * `polyline_geojson` (GeoJSON LineString [lng,lat]) -> garis lurus dari fallback.
 * @param {string|Array|null} coordinates
 * @param {string|Object|null} polylineGeojson
 * @param {Array} fallback dua titik [[lat,lng],[lat,lng]]
 * @returns {Array<[number, number]>} kosong bila tidak ada garis valid (minimal 2 titik)
 */
function resolveLineCoords(coordinates, polylineGeojson, fallback) {
    const direct = normalizeLatLngList(parseJsonSafe(coordinates));
    if (direct.length >= 2) return direct;

    const gj = parseJsonSafe(polylineGeojson);
    if (gj && Array.isArray(gj.coordinates)) {
        const fromGeo = normalizeLatLngList(gj.coordinates.map(c => (Array.isArray(c) ? [c[1], c[0]] : null)));
        if (fromGeo.length >= 2) return fromGeo;
    }

    const fb = normalizeLatLngList(fallback);
    return fb.length >= 2 ? fb : [];
}

module.exports = { resolveLineCoords, normalizeLatLngList };
