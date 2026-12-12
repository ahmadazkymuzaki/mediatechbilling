/** Geometri GIS: validasi GeoJSON (WGS84, urutan [lng, lat]), panjang, bbox, titik representatif. */
const TYPES = ['Point', 'MultiPoint', 'LineString', 'MultiLineString', 'Polygon', 'MultiPolygon'];
const MAX_COORDS = 50000;
const EARTH_R = 6371008.8;

function isPos(p) {
    return Array.isArray(p) && p.length >= 2 && [p[0], p[1]].every((v) => (typeof v === 'number' || (typeof v === 'string' && v.trim() !== '')) && Number.isFinite(Number(v)));
}
function posOk(p) {
    const lng = Number(p[0]); const lat = Number(p[1]);
    return lat >= -90 && lat <= 90 && lng >= -180 && lng <= 180;
}
const samePos = (a, b) => Number(a[0]) === Number(b[0]) && Number(a[1]) === Number(b[1]);

function eachPos(geom, fn) {
    const walk = (c, depth) => { if (depth === 0) fn(c); else c.forEach((x) => walk(x, depth - 1)); };
    const depth = { Point: 0, MultiPoint: 1, LineString: 1, MultiLineString: 2, Polygon: 2, MultiPolygon: 3 }[geom.type];
    walk(geom.coordinates, depth);
}

/** Kembalikan {ok, error, geometry(normal: angka), coordCount}. */
function validateGeometry(geom) {
    if (!geom || typeof geom !== 'object' || !TYPES.includes(geom.type)) return { ok: false, error: 'Tipe geometri tidak didukung' };
    const c = geom.coordinates;
    if (!Array.isArray(c) || c.length === 0) return { ok: false, error: 'Geometri kosong' };
    let count = 0; let bad = null;
    // Periksa data ASLI (bukan salinan JSON: NaN/Infinity akan berubah menjadi null lalu terbaca 0)
    const check = (pos) => {
        count++;
        if (!isPos(pos)) { bad = bad || 'Koordinat bukan angka'; return; }
        if (!posOk(pos)) bad = bad || `Koordinat di luar rentang (lat ${pos[1]}, lng ${pos[0]})`;
    };
    try { eachPos(geom, check); } catch (e) { return { ok: false, error: 'Struktur koordinat tidak valid' }; }
    if (bad) return { ok: false, error: bad };
    if (count > MAX_COORDS) return { ok: false, error: `Terlalu banyak koordinat (${count} > ${MAX_COORDS})` };
    const norm = JSON.parse(JSON.stringify(geom));
    // jadikan angka
    const toNum = (x, depth) => (depth === 0 ? [Number(x[0]), Number(x[1])] : x.map((y) => toNum(y, depth - 1)));
    const depth = { Point: 0, MultiPoint: 1, LineString: 1, MultiLineString: 2, Polygon: 2, MultiPolygon: 3 }[norm.type];
    norm.coordinates = toNum(norm.coordinates, depth);

    const lineOk = (l) => Array.isArray(l) && l.length >= 2 && !l.every((p) => samePos(p, l[0]));
    const ringOk = (r) => Array.isArray(r) && r.length >= 4 && samePos(r[0], r[r.length - 1]);
    switch (norm.type) {
        case 'LineString': if (!lineOk(norm.coordinates)) return { ok: false, error: 'LineString minimal 2 titik berbeda' }; break;
        case 'MultiLineString': if (!norm.coordinates.every(lineOk)) return { ok: false, error: 'MultiLineString berisi garis tidak valid' }; break;
        case 'Polygon': if (!norm.coordinates.every(ringOk)) return { ok: false, error: 'Polygon: ring harus tertutup dan minimal 4 titik' }; break;
        case 'MultiPolygon': if (!norm.coordinates.every((p) => p.every(ringOk))) return { ok: false, error: 'MultiPolygon: ring tidak valid' }; break;
        case 'MultiPoint': if (norm.coordinates.length < 1) return { ok: false, error: 'MultiPoint kosong' }; break;
        default: break;
    }
    return { ok: true, geometry: norm, coordCount: count };
}

function haversine(a, b) {
    const toRad = (d) => (d * Math.PI) / 180;
    const dLat = toRad(b[1] - a[1]); const dLng = toRad(b[0] - a[0]);
    const s = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a[1])) * Math.cos(toRad(b[1])) * Math.sin(dLng / 2) ** 2;
    return 2 * EARTH_R * Math.asin(Math.min(1, Math.sqrt(s)));
}
function lineLength(coords) {
    let sum = 0;
    for (let i = 1; i < coords.length; i++) sum += haversine(coords[i - 1], coords[i]);
    return sum;
}

/** Panjang jalur dalam meter dan km (Line/MultiLine; geometri lain = 0). */
function lengthOf(geom) {
    let m = 0;
    if (geom.type === 'LineString') m = lineLength(geom.coordinates);
    else if (geom.type === 'MultiLineString') m = geom.coordinates.reduce((s, l) => s + lineLength(l), 0);
    return { meters: Math.round(m * 100) / 100, kilometers: Math.round(m / 10) / 100 };
}

function bboxOf(geom) {
    let minLng = Infinity; let minLat = Infinity; let maxLng = -Infinity; let maxLat = -Infinity;
    eachPos(geom, (p) => {
        minLng = Math.min(minLng, p[0]); maxLng = Math.max(maxLng, p[0]);
        minLat = Math.min(minLat, p[1]); maxLat = Math.max(maxLat, p[1]);
    });
    return { minLng, minLat, maxLng, maxLat };
}

/** Titik representatif [lat, lng] untuk kolom latitude/longitude. */
function representativePoint(geom) {
    if (geom.type === 'Point') return { lat: geom.coordinates[1], lng: geom.coordinates[0] };
    const pts = [];
    eachPos(geom, (p) => pts.push(p));
    if (geom.type === 'LineString' || geom.type === 'MultiLineString') {
        const mid = pts[Math.floor(pts.length / 2)];
        return { lat: mid[1], lng: mid[0] };
    }
    const lat = pts.reduce((s, p) => s + p[1], 0) / pts.length;
    const lng = pts.reduce((s, p) => s + p[0], 0) / pts.length;
    return { lat, lng };
}

module.exports = { TYPES, MAX_COORDS, validateGeometry, lengthOf, bboxOf, representativePoint, haversine };
