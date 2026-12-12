/**
 * Pembangun layer GeoJSON ringkas untuk peta terpusat (hanya membaca data).
 * `db` cukup punya metode all(sql, params, cb) seperti sqlite3.
 */
const { resolveLineCoords } = require('./mappingGeometry');

const LAYERS = ['customers', 'odp', 'odc', 'poles', 'ap', 'olt', 'cables', 'backbone'];
// Tabel perangkat yang boleh diberi koordinat dari peta (daftar putih)
const DEVICE_TABLES = { ap: 'access_points', olt: 'olts' };
const MAX_FEATURES = 5000;
// Titik default aplikasi (Jakarta): tanda koordinat belum diisi benar
const DEFAULT_POINT = [-6.2088, 106.8456];

const all = (db, sql, params = []) => new Promise((resolve, reject) => {
    db.all(sql, params, (err, rows) => (err ? reject(err) : resolve(rows || [])));
});

const hasColumn = async (db, table, col) => {
    try {
        const cols = await all(db, `PRAGMA table_info(${table})`);
        return cols.some(c => c.name === col);
    } catch (e) { return false; }
};

const round6 = (n) => Math.round(Number(n) * 1e6) / 1e6;

function validPoint(lat, lng) {
    if (lat === null || lng === null || lat === undefined || lng === undefined || lat === '' || lng === '') return false;
    const a = Number(lat), b = Number(lng);
    return Number.isFinite(a) && Number.isFinite(b) && a >= -90 && a <= 90 && b >= -180 && b <= 180 && !(a === 0 && b === 0);
}

function isDefaultPoint(lat, lng) {
    return Math.abs(lat - DEFAULT_POINT[0]) < 1e-4 && Math.abs(lng - DEFAULT_POINT[1]) < 1e-4;
}

/** "w,s,e,n" -> {w,s,e,n} atau null bila tidak valid */
function parseBbox(str) {
    if (typeof str !== 'string') return null;
    const p = str.split(',').map(Number);
    if (p.length !== 4 || p.some(v => !Number.isFinite(v))) return null;
    const [w, s, e, n] = p;
    if (s < -90 || n > 90 || w < -180 || e > 180 || s > n || w > e) return null;
    return { w, s, e, n };
}

function pointIn(b, lat, lng) {
    return lng >= b.w && lng <= b.e && lat >= b.s && lat <= b.n;
}

function lineIntersects(b, latlngs) {
    let minLa = 90, maxLa = -90, minLo = 180, maxLo = -180;
    for (const [la, lo] of latlngs) {
        if (la < minLa) minLa = la; if (la > maxLa) maxLa = la;
        if (lo < minLo) minLo = lo; if (lo > maxLo) maxLo = lo;
    }
    return !(maxLo < b.w || minLo > b.e || maxLa < b.s || minLa > b.n);
}

/** Douglas-Peucker; tol dalam derajat. */
function simplifyLine(pts, tol) {
    if (!tol || pts.length <= 2) return pts;
    const keep = new Array(pts.length).fill(false);
    keep[0] = keep[pts.length - 1] = true;
    const stack = [[0, pts.length - 1]];
    const dist = (p, a, b) => {
        const dx = b[1] - a[1], dy = b[0] - a[0];
        if (dx === 0 && dy === 0) return Math.hypot(p[1] - a[1], p[0] - a[0]);
        const t = Math.max(0, Math.min(1, ((p[1] - a[1]) * dx + (p[0] - a[0]) * dy) / (dx * dx + dy * dy)));
        return Math.hypot(p[1] - (a[1] + t * dx), p[0] - (a[0] + t * dy));
    };
    while (stack.length) {
        const [i, j] = stack.pop();
        let max = 0, idx = -1;
        for (let k = i + 1; k < j; k++) {
            const d = dist(pts[k], pts[i], pts[j]);
            if (d > max) { max = d; idx = k; }
        }
        if (idx !== -1 && max > tol) { keep[idx] = true; stack.push([i, idx], [idx, j]); }
    }
    return pts.filter((_, i) => keep[i]);
}

/** Toleransi (derajat) menurut zoom Leaflet; zoom tinggi = detail penuh. */
function toleranceForZoom(z) {
    const zoom = Number(z);
    if (!Number.isFinite(zoom) || zoom >= 17) return 0;
    return 360 / Math.pow(2, zoom + 8); // ~ 1 piksel peta
}

const pointFeature = (lat, lng, props) => ({
    type: 'Feature',
    geometry: { type: 'Point', coordinates: [round6(lng), round6(lat)] }, // GeoJSON: [lng, lat]
    properties: props
});

const lineFeature = (latlngs, props) => ({
    type: 'Feature',
    geometry: { type: 'LineString', coordinates: latlngs.map(([la, lo]) => [round6(lo), round6(la)]) },
    properties: props
});

/** Ambil semua fitur satu layer (tanpa filter viewport); tiap fitur membawa _lat/_lng atau _line untuk filter. */
async function loadLayer(db, layer) {
    const feats = [];
    if (layer === 'customers') {
        const rows = await all(db, `SELECT id, name, status, odp_id, latitude, longitude FROM customers
            WHERE latitude IS NOT NULL AND longitude IS NOT NULL`);
        for (const r of rows) {
            if (!validPoint(r.latitude, r.longitude)) continue;
            const f = pointFeature(Number(r.latitude), Number(r.longitude), {
                id: r.id, name: r.name, status: r.status, odp_id: r.odp_id || null,
                suspect: isDefaultPoint(Number(r.latitude), Number(r.longitude)) ? 1 : 0
            });
            f._pt = [Number(r.latitude), Number(r.longitude)];
            feats.push(f);
        }
    } else if (layer === 'odp' || layer === 'odc') {
        const hasType = await hasColumn(db, 'odps', 'type');
        const rows = await all(db, `SELECT id, name, code, status, capacity, used_ports, latitude, longitude,
            ${hasType ? 'type' : "'ODP' as type"} FROM odps WHERE latitude IS NOT NULL AND longitude IS NOT NULL`);
        for (const r of rows) {
            if (!validPoint(r.latitude, r.longitude)) continue;
            const isOdc = String(r.type || '').toUpperCase() === 'ODC';
            if ((layer === 'odc') !== isOdc) continue;
            const f = pointFeature(Number(r.latitude), Number(r.longitude), {
                id: r.id, name: r.name, code: r.code, status: r.status, capacity: r.capacity, used_ports: r.used_ports
            });
            f._pt = [Number(r.latitude), Number(r.longitude)];
            feats.push(f);
        }
    } else if (layer === 'poles') {
        const rows = await all(db, `SELECT id, pole_code, pole_type, status, latitude, longitude FROM poles
            WHERE latitude IS NOT NULL AND longitude IS NOT NULL`);
        for (const r of rows) {
            if (!validPoint(r.latitude, r.longitude)) continue;
            const f = pointFeature(Number(r.latitude), Number(r.longitude), {
                id: r.id, name: r.pole_code, type: r.pole_type, status: r.status
            });
            f._pt = [Number(r.latitude), Number(r.longitude)];
            feats.push(f);
        }
    } else if (layer === 'ap' || layer === 'olt') {
        const table = DEVICE_TABLES[layer];
        if (!(await hasColumn(db, table, 'latitude'))) return feats; // kolom belum ada: layer kosong
        // Jangan pernah memilih kolom username/password
        const rows = await all(db, `SELECT id, name, ip_address, brand, latitude, longitude FROM ${table}
            WHERE latitude IS NOT NULL AND longitude IS NOT NULL`);
        for (const r of rows) {
            if (!validPoint(r.latitude, r.longitude)) continue;
            const f = pointFeature(Number(r.latitude), Number(r.longitude), {
                id: r.id, name: r.name, ip: r.ip_address, brand: r.brand
            });
            f._pt = [Number(r.latitude), Number(r.longitude)];
            feats.push(f);
        }
    } else if (layer === 'cables') {
        const hasCoords = await hasColumn(db, 'cable_routes', 'coordinates');
        const rows = await all(db, `SELECT cr.id, cr.status, cr.port_number, cr.cable_length,
                ${hasCoords ? 'cr.coordinates' : 'NULL'} as coordinates,
                c.name as customer_name, c.latitude as clat, c.longitude as clng,
                o.name as odp_name, o.latitude as olat, o.longitude as olng
            FROM cable_routes cr
            JOIN customers c ON cr.customer_id = c.id
            JOIN odps o ON cr.odp_id = o.id`);
        for (const r of rows) {
            const line = resolveLineCoords(r.coordinates, null, [[r.olat, r.olng], [r.clat, r.clng]]);
            if (line.length < 2) continue;
            const f = lineFeature(line, {
                id: r.id, status: r.status, port: r.port_number, length: r.cable_length,
                from: r.odp_name, to: r.customer_name
            });
            f._line = line;
            feats.push(f);
        }
    } else if (layer === 'backbone') {
        const [segHas, connHasC, connHasG] = await Promise.all([
            hasColumn(db, 'network_segments', 'coordinates'),
            hasColumn(db, 'odp_connections', 'coordinates'),
            hasColumn(db, 'odp_connections', 'polyline_geojson')
        ]);
        const seg = await all(db, `SELECT ns.id, ns.name, ns.segment_type, ns.status, ns.cable_length,
                ${segHas ? 'ns.coordinates' : 'NULL'} as coordinates, NULL as geo,
                a.name as from_name, a.latitude as alat, a.longitude as alng,
                b.name as to_name, b.latitude as blat, b.longitude as blng
            FROM network_segments ns
            JOIN odps a ON ns.start_odp_id = a.id JOIN odps b ON ns.end_odp_id = b.id`).catch(() => []);
        const conn = await all(db, `SELECT oc.id + 10000 as id, oc.connection_type as segment_type, oc.status, oc.cable_length,
                ${connHasC ? 'oc.coordinates' : 'NULL'} as coordinates,
                ${connHasG ? 'oc.polyline_geojson' : 'NULL'} as geo,
                a.name as from_name, a.latitude as alat, a.longitude as alng,
                b.name as to_name, b.latitude as blat, b.longitude as blng
            FROM odp_connections oc
            JOIN odps a ON oc.from_odp_id = a.id JOIN odps b ON oc.to_odp_id = b.id
            WHERE oc.status = 'active'`).catch(() => []);
        for (const r of seg.concat(conn)) {
            const line = resolveLineCoords(r.coordinates, r.geo, [[r.alat, r.alng], [r.blat, r.blng]]);
            if (line.length < 2) continue;
            const f = lineFeature(line, {
                id: r.id, name: r.name || `${r.from_name} - ${r.to_name}`, type: r.segment_type,
                status: r.status, length: r.cable_length, from: r.from_name, to: r.to_name
            });
            f._line = line;
            feats.push(f);
        }
    }
    return feats;
}

/** Terapkan bbox, simplifikasi, batas jumlah; hasil berupa FeatureCollection bersih. */
function toCollection(features, { bbox = null, zoom = null } = {}) {
    const tol = toleranceForZoom(zoom);
    const out = [];
    let truncated = false;
    for (const f of features) {
        if (bbox) {
            if (f._pt ? !pointIn(bbox, f._pt[0], f._pt[1]) : !lineIntersects(bbox, f._line)) continue;
        }
        if (out.length >= MAX_FEATURES) { truncated = true; break; }
        if (f._line && tol) {
            const s = simplifyLine(f._line, tol);
            out.push({ type: 'Feature', properties: f.properties, geometry: { type: 'LineString', coordinates: s.map(([la, lo]) => [round6(lo), round6(la)]) } });
        } else {
            out.push({ type: 'Feature', properties: f.properties, geometry: f.geometry });
        }
    }
    return { type: 'FeatureCollection', features: out, truncated };
}

/** Batas area data (untuk fitBounds awal): titik tidak mencurigakan lebih diutamakan. */
function computeBounds(featuresByLayer) {
    const calc = (skipSuspect) => {
        let s = 90, n = -90, w = 180, e = -180, any = false;
        for (const name of ['customers', 'odp', 'odc', 'poles', 'ap', 'olt']) {
            for (const f of featuresByLayer[name] || []) {
                if (!f._pt || (skipSuspect && f.properties && f.properties.suspect)) continue;
                const [la, lo] = f._pt;
                if (la < s) s = la; if (la > n) n = la;
                if (lo < w) w = lo; if (lo > e) e = lo;
                any = true;
            }
        }
        return any ? [[s, w], [n, e]] : null;
    };
    return calc(true) || calc(false);
}

const escLike = (q) => q.replace(/[\\%_]/g, (m) => '\\' + m);

/** Pencarian ringan di server: pelanggan, ODP/ODC, tiang. Hanya hasil berkoordinat valid. */
async function searchMap(db, q, limit = 15) {
    const term = String(q || '').trim().slice(0, 60);
    if (term.length < 2) return [];
    const like = `%${escLike(term.toLowerCase())}%`;
    const out = [];
    const cust = await all(db, `SELECT c.id, c.name, c.phone, c.address, c.pppoe_username, c.status, c.latitude, c.longitude,
            p.name as package_name FROM customers c LEFT JOIN packages p ON c.package_id = p.id
        WHERE c.latitude IS NOT NULL AND c.longitude IS NOT NULL AND (
            lower(c.name) LIKE ? ESCAPE '\\' OR lower(COALESCE(c.phone,'')) LIKE ? ESCAPE '\\' OR lower(COALESCE(c.pppoe_username,'')) LIKE ? ESCAPE '\\'
            OR lower(COALESCE(c.address,'')) LIKE ? ESCAPE '\\')
        ORDER BY c.name LIMIT ?`, [like, like, like, like, limit]);
    for (const r of cust) {
        if (!validPoint(r.latitude, r.longitude)) continue;
        out.push({ type: 'customer', id: r.id, title: r.name, status: r.status || '',
            subtitle: [r.pppoe_username && 'PPPoE: ' + r.pppoe_username, r.package_name].filter(Boolean).join(' • '),
            address: r.address || '', lat: Number(r.latitude), lng: Number(r.longitude),
            suspect: isDefaultPoint(Number(r.latitude), Number(r.longitude)) ? 1 : 0 });
    }
    const hasType = await hasColumn(db, 'odps', 'type');
    const odps = await all(db, `SELECT id, name, code, address, status, capacity, used_ports, latitude, longitude, ${hasType ? 'type' : "'ODP' as type"}
        FROM odps WHERE latitude IS NOT NULL AND longitude IS NOT NULL AND (
            lower(name) LIKE ? ESCAPE '\\' OR lower(COALESCE(code,'')) LIKE ? ESCAPE '\\' OR lower(COALESCE(address,'')) LIKE ? ESCAPE '\\')
        ORDER BY name LIMIT ?`, [like, like, like, limit]);
    for (const r of odps) {
        if (!validPoint(r.latitude, r.longitude)) continue;
        out.push({ type: String(r.type || '').toUpperCase() === 'ODC' ? 'odc' : 'odp', id: r.id, title: r.name, status: r.status || '',
            subtitle: `Kode: ${r.code || '-'} • Port: ${r.used_ports || 0}/${r.capacity || 0}`,
            address: r.address || '', lat: Number(r.latitude), lng: Number(r.longitude) });
    }
    const poles = await all(db, `SELECT id, pole_code, pole_type, status, latitude, longitude FROM poles
        WHERE lower(pole_code) LIKE ? ESCAPE '\\' LIMIT ?`, [like, limit]).catch(() => []);
    for (const r of poles) {
        if (!validPoint(r.latitude, r.longitude)) continue;
        out.push({ type: 'pole', id: r.id, title: r.pole_code, status: r.status || '', subtitle: r.pole_type || '', address: '',
            lat: Number(r.latitude), lng: Number(r.longitude) });
    }
    return out.slice(0, limit * 2);
}

/** Perangkat (OLT/AP) yang belum punya koordinat valid. */
async function listUnplaced(db) {
    const out = [];
    for (const [type, table] of Object.entries(DEVICE_TABLES)) {
        const hasLat = await hasColumn(db, table, 'latitude');
        const rows = await all(db, `SELECT id, name, ${hasLat ? 'latitude, longitude' : 'NULL as latitude, NULL as longitude'} FROM ${table} ORDER BY name`);
        for (const r of rows) {
            if (!validPoint(r.latitude, r.longitude)) out.push({ type, id: r.id, name: r.name });
        }
    }
    return out;
}

/**
 * Simpan koordinat OLT/AP. Kolom dibuat otomatis bila belum ada (ADD COLUMN saja, tidak destruktif).
 * @returns {Promise<boolean>} true bila baris ditemukan dan diperbarui
 */
async function setDeviceLocation(db, type, id, lat, lng) {
    const table = DEVICE_TABLES[type];
    if (!table) throw new Error('Tipe perangkat tidak valid');
    if (!validPoint(lat, lng) || isDefaultPoint(Number(lat), Number(lng))) throw new Error('Koordinat tidak valid');
    const run = (sql, params) => new Promise((resolve, reject) => {
        db.run(sql, params, function (err) { return err ? reject(err) : resolve(this.changes); });
    });
    if (!(await hasColumn(db, table, 'latitude'))) await run(`ALTER TABLE ${table} ADD COLUMN latitude REAL`, []);
    if (!(await hasColumn(db, table, 'longitude'))) await run(`ALTER TABLE ${table} ADD COLUMN longitude REAL`, []);
    const changes = await run(`UPDATE ${table} SET latitude = ?, longitude = ? WHERE id = ?`, [round6(lat), round6(lng), id]);
    return changes > 0;
}

module.exports = { listUnplaced, setDeviceLocation, DEVICE_TABLES, computeBounds, searchMap, LAYERS, MAX_FEATURES, parseBbox, loadLayer, toCollection, simplifyLine, toleranceForZoom, validPoint, isDefaultPoint };
