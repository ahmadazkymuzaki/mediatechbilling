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
function approxDistMeters(a, b) {
    const R = 6371000;
    const rad = Math.PI / 180;
    const dLat = (b[0] - a[0]) * rad;
    const dLng = (b[1] - a[1]) * rad;
    const s = Math.sin(dLat / 2) ** 2 + Math.cos(a[0] * rad) * Math.cos(b[0] * rad) * Math.sin(dLng / 2) ** 2;
    return 2 * R * Math.atan2(Math.sqrt(s), Math.sqrt(1 - s));
}

/**
 * Jika rute dari OSRM berhenti di ujung jalan (jalan mentok / tidak terpetakan di OSM),
 * sambungkan garis lurus ke koordinat asli titik Sumber dan Tujuan agar kabel tidak putus.
 */
function stitchEndpoints(line, fallback) {
    if (!Array.isArray(line) || line.length < 2 || !Array.isArray(fallback) || fallback.length < 2) return line;
    const out = line.slice();
    const start = toLatLngPair(fallback[0]);
    const end = toLatLngPair(fallback[1]);
    if (start) {
        const dStart = approxDistMeters(start, out[0]);
        if (dStart > 8 && dStart < 5000) out.unshift(start);
    }
    if (end) {
        const dEnd = approxDistMeters(end, out[out.length - 1]);
        if (dEnd > 8 && dEnd < 5000) out.push(end);
    }
    return out;
}

function resolveLineCoords(coordinates, polylineGeojson, fallback) {
    const direct = normalizeLatLngList(parseJsonSafe(coordinates));
    if (direct.length >= 2) return stitchEndpoints(direct, fallback);

    const gj = parseJsonSafe(polylineGeojson);
    if (gj && Array.isArray(gj.coordinates)) {
        const fromGeo = normalizeLatLngList(gj.coordinates.map(c => (Array.isArray(c) ? [c[1], c[0]] : null)));
        if (fromGeo.length >= 2) return stitchEndpoints(fromGeo, fallback);
    }

    const fb = normalizeLatLngList(fallback);
    return fb.length >= 2 ? fb : [];
}

module.exports = { resolveLineCoords, normalizeLatLngList, stitchEndpoints };
