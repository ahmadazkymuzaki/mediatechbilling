/**
 * Pembangun layer GeoJSON ringkas untuk peta terpusat (hanya membaca data).
 * `db` cukup punya metode all(sql, params, cb) seperti sqlite3.
 */
const { resolveLineCoords } = require('./mappingGeometry');

const LAYERS = ['customers', 'odp', 'odc', 'poles', 'ap', 'olt', 'router', 'metro', 'closures', 'splitters', 'outages', 'cables', 'backbone'];
// Tabel perangkat yang boleh diberi koordinat dari peta (daftar putih)
const DEVICE_TABLES = { ap: 'access_points', olt: 'olts', router: 'routers', metro: 'metro_sources' };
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
        const [hasPppoeState, hasPppoeCol] = await Promise.all([
            hasColumn(db, 'pppoe_downtime_state', 'online'),
            hasColumn(db, 'customers', 'pppoe_username')
        ]);
        const rows = (hasPppoeState && hasPppoeCol)
            ? await all(db, `SELECT c.id, c.name, c.status, c.odp_id, c.latitude, c.longitude,
                    p.online AS pppoe_online
                FROM customers c
                LEFT JOIN pppoe_downtime_state p ON LOWER(TRIM(c.pppoe_username)) = LOWER(TRIM(p.username))
                WHERE c.latitude IS NOT NULL AND c.longitude IS NOT NULL`)
            : await all(db, `SELECT id, name, status, odp_id, latitude, longitude, NULL AS pppoe_online
                FROM customers
                WHERE latitude IS NOT NULL AND longitude IS NOT NULL`);
        for (const r of rows) {
            if (!validPoint(r.latitude, r.longitude)) continue;
            const pppoeOnline = r.pppoe_online === 1 ? 1 : (r.pppoe_online === 0 ? 0 : null);
            const f = pointFeature(Number(r.latitude), Number(r.longitude), {
                id: r.id, name: r.name, status: r.status, odp_id: r.odp_id || null,
                pppoe_online: pppoeOnline,
                suspect: isDefaultPoint(Number(r.latitude), Number(r.longitude)) ? 1 : 0
            });
            f._pt = [Number(r.latitude), Number(r.longitude)];
            feats.push(f);
        }
    } else if (layer === 'odp' || layer === 'odc') {
        const [hasType, hasParent, hasUplink, hasAddr] = await Promise.all([
            hasColumn(db, 'odps', 'type'),
            hasColumn(db, 'odps', 'parent_odp_id'),
            hasColumn(db, 'odps', 'uplink_source'),
            hasColumn(db, 'odps', 'address')
        ]);
        const rows = await all(db, `SELECT id, name, code, status, capacity, used_ports, latitude, longitude,
            ${hasAddr ? 'address' : 'NULL as address'},
            ${hasParent ? 'parent_odp_id' : 'NULL as parent_odp_id'},
            ${hasUplink ? 'uplink_source' : 'NULL as uplink_source'},
            ${hasType ? 'type' : "'ODP' as type"} FROM odps WHERE latitude IS NOT NULL AND longitude IS NOT NULL`);
        for (const r of rows) {
            if (!validPoint(r.latitude, r.longitude)) continue;
            const isOdc = String(r.type || '').toUpperCase() === 'ODC';
            if ((layer === 'odc') !== isOdc) continue;
            const f = pointFeature(Number(r.latitude), Number(r.longitude), {
                id: r.id, name: r.name, code: r.code, status: r.status,
                capacity: r.capacity, used_ports: r.used_ports,
                address: r.address || null,
                parent_odp_id: r.parent_odp_id || null,
                uplink_source: r.uplink_source || null,
                is_sub_odp: !isOdc && r.parent_odp_id ? 1 : 0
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
    } else if (layer === 'router') {
        if (!(await hasColumn(db, 'routers', 'latitude'))) return feats;
        const hasIp = await hasColumn(db, 'routers', 'ip_address');
        // Jangan pernah memilih kolom username/password
        const rows = await all(db, `SELECT id, name, ${hasIp ? 'ip_address' : 'NULL as ip_address'}, latitude, longitude FROM routers
            WHERE latitude IS NOT NULL AND longitude IS NOT NULL`).catch(() => []);
        for (const r of rows) {
            if (!validPoint(r.latitude, r.longitude)) continue;
            const f = pointFeature(Number(r.latitude), Number(r.longitude), {
                id: r.id, name: r.name, ip: r.ip_address || null
            });
            f._pt = [Number(r.latitude), Number(r.longitude)];
            feats.push(f);
        }
    } else if (layer === 'metro') {
        if (!(await hasColumn(db, 'metro_sources', 'latitude'))) return feats;
        const [hasProvider, hasCap] = await Promise.all([
            hasColumn(db, 'metro_sources', 'provider'),
            hasColumn(db, 'metro_sources', 'capacity')
        ]);
        const rows = await all(db, `SELECT id, name, ${hasProvider ? 'provider' : 'NULL as provider'}, ${hasCap ? 'capacity' : 'NULL as capacity'}, latitude, longitude FROM metro_sources
            WHERE latitude IS NOT NULL AND longitude IS NOT NULL`).catch(() => []);
        for (const r of rows) {
            if (!validPoint(r.latitude, r.longitude)) continue;
            const f = pointFeature(Number(r.latitude), Number(r.longitude), {
                id: r.id, name: r.name, provider: r.provider || null, capacity: r.capacity || null
            });
            f._pt = [Number(r.latitude), Number(r.longitude)];
            feats.push(f);
        }
    } else if (layer === 'closures') {
        if (!(await hasColumn(db, 'fo_closures', 'latitude'))) return feats;
        const rows = await all(db, `SELECT id, code, name, closure_type, capacity_trays, status, address, latitude, longitude FROM fo_closures
            WHERE latitude IS NOT NULL AND longitude IS NOT NULL`).catch(() => []);
        for (const r of rows) {
            if (!validPoint(r.latitude, r.longitude)) continue;
            const f = pointFeature(Number(r.latitude), Number(r.longitude), {
                id: r.id, code: r.code || null, name: r.name, closure_type: r.closure_type || 'Inline',
                capacity_trays: r.capacity_trays || 0, status: r.status || 'active', address: r.address || null
            });
            f._pt = [Number(r.latitude), Number(r.longitude)];
            feats.push(f);
        }
    } else if (layer === 'splitters') {
        const seenParent = new Set();
        if (await hasColumn(db, 'fo_splitters', 'ratio')) {
            const rows = await all(db, `SELECT s.id, s.code, s.name, s.parent_type, s.parent_id, s.ratio, s.total_ports, s.used_ports, s.status,
                    COALESCE(s.latitude, o.latitude) as lat, COALESCE(s.longitude, o.longitude) as lng, o.name as parent_name
                FROM fo_splitters s
                LEFT JOIN odps o ON s.parent_type IN ('ODP', 'ODC') AND s.parent_id = o.id`).catch(() => []);
            for (const r of rows) {
                if (!validPoint(r.lat, r.lng)) continue;
                if (r.parent_type && r.parent_id) seenParent.add(`${String(r.parent_type).toUpperCase()}:${r.parent_id}`);
                const f = pointFeature(Number(r.lat), Number(r.lng), {
                    id: r.id, code: r.code || null, name: r.name, parent_type: r.parent_type || 'ODP',
                    parent_id: r.parent_id || null, parent_name: r.parent_name || null,
                    ratio: r.ratio || '1:8', total_ports: r.total_ports || 8, used_ports: r.used_ports || 0,
                    status: r.status || 'active', derived: 0
                });
                f._pt = [Number(r.lat), Number(r.lng)];
                feats.push(f);
            }
        }
        // Auto-derive splitter dari ODP/ODC existing yang sudah punya splitter_ratio / splitter_type
        const [hasRatio, hasSType, hasType] = await Promise.all([
            hasColumn(db, 'odps', 'splitter_ratio'),
            hasColumn(db, 'odps', 'splitter_type'),
            hasColumn(db, 'odps', 'type')
        ]);
        if (hasRatio || hasSType) {
            const odpRows = await all(db, `SELECT id, name, code, status, capacity, used_ports, latitude, longitude,
                    ${hasType ? 'type' : "'ODP' as type"},
                    ${hasRatio ? 'splitter_ratio' : 'NULL as splitter_ratio'},
                    ${hasSType ? 'splitter_type' : 'NULL as splitter_type'}
                FROM odps
                WHERE latitude IS NOT NULL AND longitude IS NOT NULL
                  AND ((${hasRatio ? "splitter_ratio IS NOT NULL AND TRIM(splitter_ratio) != ''" : '0'})
                    OR (${hasSType ? "splitter_type IS NOT NULL AND TRIM(splitter_type) != ''" : '0'}))`).catch(() => []);
            for (const r of odpRows) {
                if (!validPoint(r.latitude, r.longitude)) continue;
                const pType = String(r.type || 'ODP').toUpperCase() === 'ODC' ? 'ODC' : 'ODP';
                if (seenParent.has(`${pType}:${r.id}`)) continue;
                const ratioStr = String(r.splitter_ratio || r.splitter_type || '1:8').trim();
                const mRatio = ratioStr.match(/1\s*:\s*(\d+)/);
                const totalPorts = mRatio ? Number(mRatio[1]) : (Number(r.capacity) || 8);
                const f = pointFeature(Number(r.latitude) + 0.000018, Number(r.longitude) + 0.000018, {
                    id: `odp-spl:${r.id}`, code: r.code ? `SPL-${r.code}` : null,
                    name: `Splitter ${r.name}`, parent_type: pType, parent_id: r.id, parent_name: r.name,
                    ratio: ratioStr, total_ports: totalPorts, used_ports: Number(r.used_ports || 0),
                    status: r.status || 'active', derived: 1
                });
                f._pt = [Number(r.latitude) + 0.000018, Number(r.longitude) + 0.000018];
                feats.push(f);
            }
        }
    } else if (layer === 'outages') {
        // 1. Outage eksplisit di fo_outages (jika tabel sudah ada)
        if (await hasColumn(db, 'fo_outages', 'status')) {
            const rows = await all(db, `SELECT id, title, outage_type, severity, status, latitude, longitude, affected_customers_count, reported_at
                FROM fo_outages WHERE status != 'resolved' AND latitude IS NOT NULL AND longitude IS NOT NULL`).catch(() => []);
            for (const r of rows) {
                if (!validPoint(r.latitude, r.longitude)) continue;
                const f = pointFeature(Number(r.latitude), Number(r.longitude), {
                    id: `fo:${r.id}`, title: r.title, outage_type: r.outage_type || 'Fiber Cut',
                    severity: r.severity || 'high', status: r.status || 'open',
                    affected_customers: r.affected_customers_count || 0, reported_at: r.reported_at || null, source: 'fo_outages'
                });
                f._pt = [Number(r.latitude), Number(r.longitude)];
                feats.push(f);
            }
        }
        // 2. Kabel dropcore rusak/terputus dari cable_routes existing
        const brokenDrops = await all(db, `SELECT cr.id, cr.status, c.name as cname, c.latitude as clat, c.longitude as clng,
                o.name as oname, o.latitude as olat, o.longitude as olng
            FROM cable_routes cr
            JOIN customers c ON cr.customer_id = c.id
            JOIN odps o ON cr.odp_id = o.id
            WHERE lower(COALESCE(cr.status,'')) IN ('damaged', 'disconnected', 'cut')`).catch(() => []);
        for (const r of brokenDrops) {
            if (!validPoint(r.clat, r.clng) || isDefaultPoint(Number(r.clat), Number(r.clng))) continue;
            const hasOdp = validPoint(r.olat, r.olng) && !isDefaultPoint(Number(r.olat), Number(r.olng));
            const lat = hasOdp ? (Number(r.clat) + Number(r.olat)) / 2 : Number(r.clat);
            const lng = hasOdp ? (Number(r.clng) + Number(r.olng)) / 2 : Number(r.clng);
            const f = pointFeature(lat, lng, {
                id: `drop:${r.id}`, title: `Gangguan Dropcore: ${r.cname}`,
                outage_type: r.status === 'damaged' ? 'Dropcore Rusak' : 'Dropcore Terputus',
                severity: 'medium', status: r.status, affected_customers: 1,
                detail: `${r.oname} → ${r.cname}`, source: 'cable_routes'
            });
            f._pt = [lat, lng];
            feats.push(f);
        }
        // 3. Backbone / ODP connection bermasalah dari odp_connections existing
        const brokenConns = await all(db, `SELECT oc.id, oc.status, oc.polyline_geojson,
                a.name as aname, a.latitude as alat, a.longitude as alng,
                b.name as bname, b.latitude as blat, b.longitude as blng
            FROM odp_connections oc
            LEFT JOIN odps a ON oc.from_odp_id = a.id
            LEFT JOIN odps b ON oc.to_odp_id = b.id
            WHERE lower(COALESCE(oc.status,'')) IN ('damaged', 'inactive', 'cut')`).catch(() => []);
        for (const r of brokenConns) {
            const line = resolveLineCoords(null, r.polyline_geojson, (validPoint(r.alat, r.alng) && validPoint(r.blat, r.blng)) ? [[r.alat, r.alng], [r.blat, r.blng]] : []);
            if (!line.length) continue;
            const mid = line[Math.floor(line.length / 2)];
            const f = pointFeature(mid[0], mid[1], {
                id: `conn:${r.id}`, title: `Gangguan Backbone: ${r.aname || '?'} → ${r.bname || '?'}`,
                outage_type: r.status === 'damaged' ? 'Fiber Cut / Damaged' : 'Link Inactive',
                severity: 'critical', status: r.status, affected_customers: 0,
                detail: `${r.aname || '-'} → ${r.bname || '-'}`, source: 'odp_connections'
            });
            f._pt = [mid[0], mid[1]];
            feats.push(f);
        }
        // 4. Tiang rusak
        const brokenPoles = await all(db, `SELECT id, pole_code, latitude, longitude, status FROM poles WHERE lower(COALESCE(status,'')) = 'damaged'`).catch(() => []);
        for (const r of brokenPoles) {
            if (!validPoint(r.latitude, r.longitude)) continue;
            const f = pointFeature(Number(r.latitude), Number(r.longitude), {
                id: `pole:${r.id}`, title: `Tiang Rusak: ${r.pole_code}`,
                outage_type: 'Pole Damaged', severity: 'high', status: r.status,
                affected_customers: 0, source: 'poles'
            });
            f._pt = [Number(r.latitude), Number(r.longitude)];
            feats.push(f);
        }
        // 5. Segmen kabel FO (fo_cable_segments) berstatus damaged/disconnected
        if (await hasColumn(db, 'fo_cable_segments', 'coordinates_geojson')) {
            const brokenSegs = await all(db, `SELECT s.id, s.segment_name, s.status, s.coordinates_geojson, c.cable_code, c.name as cable_name
                FROM fo_cable_segments s JOIN fo_cables c ON s.cable_id = c.id
                WHERE lower(COALESCE(s.status,'')) IN ('damaged', 'disconnected')`).catch(() => []);
            for (const r of brokenSegs) {
                const line = resolveLineCoords(null, r.coordinates_geojson, []);
                if (!line.length) continue;
                const mid = line[Math.floor(line.length / 2)];
                const f = pointFeature(mid[0], mid[1], {
                    id: `foseg:${r.id}`, title: `Segmen Bermasalah: ${r.cable_code} (${r.segment_name || '#' + r.id})`,
                    outage_type: r.status === 'damaged' ? 'Fiber Cut / Damaged' : 'Disconnected',
                    severity: 'critical', status: r.status, affected_customers: 0,
                    detail: r.cable_name, source: 'fo_cable_segments'
                });
                f._pt = [mid[0], mid[1]];
                feats.push(f);
            }
        }
    } else if (layer === 'cables') {
        const [hasCoords, hasCustCableLen, hasCustPort, hasCustCableStatus] = await Promise.all([
            hasColumn(db, 'cable_routes', 'coordinates'),
            hasColumn(db, 'customers', 'cable_length'),
            hasColumn(db, 'customers', 'port_number'),
            hasColumn(db, 'customers', 'cable_status')
        ]);
        const rows = await all(db, `SELECT cr.id, cr.customer_id, cr.odp_id, cr.status, cr.port_number, cr.cable_length,
                ${hasCoords ? 'cr.coordinates' : 'NULL'} as coordinates,
                c.name as customer_name, c.status as customer_status, c.latitude as clat, c.longitude as clng,
                o.name as odp_name, o.latitude as olat, o.longitude as olng
            FROM cable_routes cr
            JOIN customers c ON cr.customer_id = c.id
            JOIN odps o ON cr.odp_id = o.id`);
        const linkedCustomers = new Set();
        const classifyDropStatus = (cableStatus, custStatus) => {
            const cs = String(cableStatus || '').toLowerCase();
            const us = String(custStatus || '').toLowerCase();
            if (cs === 'disconnected' || cs === 'damaged' || cs === 'cut' || us === 'inactive' || us === 'deleted') return 'disconnected';
            if (cs === 'maintenance' || us === 'suspended' || us === 'isolated') return 'warning';
            return 'connected';
        };
        for (const r of rows) {
            if (r.customer_id) linkedCustomers.add(Number(r.customer_id));
            const fb = (validPoint(r.olat, r.olng) && validPoint(r.clat, r.clng)) ? [[r.olat, r.olng], [r.clat, r.clng]] : [];
            const line = resolveLineCoords(r.coordinates, null, fb);
            if (line.length < 2) continue;
            const suspect = (validPoint(r.clat, r.clng) && isDefaultPoint(Number(r.clat), Number(r.clng))) ? 1 : 0;
            const f = lineFeature(line, {
                id: r.id,
                customer_id: r.customer_id,
                odp_id: r.odp_id,
                tier: 'dropcore',
                status: classifyDropStatus(r.status, r.customer_status),
                raw_status: r.status || 'connected',
                customer_status: r.customer_status || 'active',
                port: r.port_number,
                length: r.cable_length,
                from: r.odp_name,
                to: r.customer_name,
                suspect
            });
            f._line = line;
            feats.push(f);
        }

        // Fallback otomatis: pelanggan yang sudah punya odp_id valid tapi belum tercatat di cable_routes
        const directCusts = await all(db, `SELECT c.id as customer_id, c.odp_id, c.name as customer_name, c.status as customer_status,
                c.latitude as clat, c.longitude as clng,
                ${hasCustPort ? 'c.port_number' : 'NULL'} as port_number,
                ${hasCustCableLen ? 'c.cable_length' : 'NULL'} as cable_length,
                ${hasCustCableStatus ? 'c.cable_status' : "'connected'"} as cable_status,
                o.name as odp_name, o.latitude as olat, o.longitude as olng
            FROM customers c
            JOIN odps o ON c.odp_id = o.id
            WHERE c.odp_id IS NOT NULL AND c.odp_id != '' AND c.odp_id != 0
              AND c.latitude IS NOT NULL AND c.longitude IS NOT NULL
              AND o.latitude IS NOT NULL AND o.longitude IS NOT NULL`).catch(() => []);
        for (const r of directCusts) {
            if (linkedCustomers.has(Number(r.customer_id))) continue;
            if (!validPoint(r.olat, r.olng) || !validPoint(r.clat, r.clng)) continue;
            if (isDefaultPoint(Number(r.clat), Number(r.clng)) || isDefaultPoint(Number(r.olat), Number(r.olng))) continue;
            const line = resolveLineCoords(null, null, [[r.olat, r.olng], [r.clat, r.clng]]);
            if (line.length < 2) continue;
            const f = lineFeature(line, {
                id: `cust:${r.customer_id}`,
                customer_id: r.customer_id,
                odp_id: r.odp_id,
                tier: 'dropcore',
                derived: 1,
                status: classifyDropStatus(r.cable_status, r.customer_status),
                raw_status: r.cable_status || 'connected',
                customer_status: r.customer_status || 'active',
                port: r.port_number || null,
                length: r.cable_length || null,
                from: r.odp_name,
                to: r.customer_name,
                suspect: 0
            });
            f._line = line;
            feats.push(f);
        }

        // Segmen FO Dropcore dari fo_cable_segments (jika tabel sudah ada)
        if (await hasColumn(db, 'fo_cable_segments', 'coordinates_geojson')) {
            const foDrops = await all(db, `SELECT s.id, s.segment_name, s.from_label, s.to_label, s.length_m, s.status, s.coordinates_geojson, c.cable_code, c.name as cable_name
                FROM fo_cable_segments s
                JOIN fo_cables c ON s.cable_id = c.id
                WHERE c.category = 'Dropcore'`).catch(() => []);
            for (const r of foDrops) {
                const line = resolveLineCoords(null, r.coordinates_geojson, []);
                if (line.length < 2) continue;
                const f = lineFeature(line, {
                    id: `foseg:${r.id}`,
                    tier: 'dropcore',
                    status: r.status === 'damaged' || r.status === 'disconnected' ? 'disconnected' : (r.status === 'maintenance' ? 'warning' : 'connected'),
                    length: r.length_m || null,
                    from: r.from_label || r.cable_code,
                    to: r.to_label || r.segment_name || r.cable_name,
                    suspect: 0
                });
                f._line = line;
                feats.push(f);
            }
        }
    } else if (layer === 'backbone') {
        const [segHas, connHasC, connHasG, connHasFromType, connHasFromOlt, connHasToType, connHasToOlt, odpHasType, odpHasParent, odpHasUplink, odpHasUplinkCoords, oltHasLat] = await Promise.all([
            hasColumn(db, 'network_segments', 'coordinates'),
            hasColumn(db, 'odp_connections', 'coordinates'),
            hasColumn(db, 'odp_connections', 'polyline_geojson'),
            hasColumn(db, 'odp_connections', 'from_type'),
            hasColumn(db, 'odp_connections', 'from_olt_id'),
            hasColumn(db, 'odp_connections', 'to_type'),
            hasColumn(db, 'odp_connections', 'to_olt_id'),
            hasColumn(db, 'odps', 'type'),
            hasColumn(db, 'odps', 'parent_odp_id'),
            hasColumn(db, 'odps', 'uplink_source'),
            hasColumn(db, 'odps', 'uplink_coordinates'),
            hasColumn(db, 'olts', 'latitude')
        ]);
        const pairKey = (a, b) => `${Math.min(Number(a), Number(b))}:${Math.max(Number(a), Number(b))}`;
        const seenPairs = new Set();
        const seenOltPairs = new Set();
        const classifyTier = (fromType, toType, segType) => {
            const ft = String(fromType || '').toUpperCase();
            const tt = String(toType || '').toUpperCase();
            const st = String(segType || '').toLowerCase();
            if (ft === 'OLT' || tt === 'OLT' || /feeder|trunk/.test(st)) return 'feeder';
            if (ft === 'ODC' || tt === 'ODC' || /distribusi|distribution/.test(st)) return 'distribution';
            if (/sub|cascade|odp/.test(st) || (ft === 'ODP' && tt === 'ODP')) return 'subodp';
            return 'backbone';
        };

        const seg = await all(db, `SELECT ns.id, ns.name, 'ODP' as from_kind, 'ODP' as to_kind, ns.start_odp_id as aid, ns.end_odp_id as bid,
                ns.segment_type, ns.status, ns.cable_length,
                ${segHas ? 'ns.coordinates' : 'NULL'} as coordinates, NULL as geo,
                a.name as from_name, a.latitude as alat, a.longitude as alng, ${odpHasType ? 'a.type' : "'ODP'"} as atype,
                b.name as to_name, b.latitude as blat, b.longitude as blng, ${odpHasType ? 'b.type' : "'ODP'"} as btype
            FROM network_segments ns
            JOIN odps a ON ns.start_odp_id = a.id JOIN odps b ON ns.end_odp_id = b.id`).catch(() => []);

        const connOdpOdp = await all(db, `SELECT oc.id + 10000 as id, NULL as name, 'ODP' as from_kind, 'ODP' as to_kind,
                oc.from_odp_id as aid, oc.to_odp_id as bid,
                oc.connection_type as segment_type, oc.status, oc.cable_length,
                ${connHasC ? 'oc.coordinates' : 'NULL'} as coordinates,
                ${connHasG ? 'oc.polyline_geojson' : 'NULL'} as geo,
                a.name as from_name, a.latitude as alat, a.longitude as alng, ${odpHasType ? 'a.type' : "'ODP'"} as atype,
                b.name as to_name, b.latitude as blat, b.longitude as blng, ${odpHasType ? 'b.type' : "'ODP'"} as btype
            FROM odp_connections oc
            JOIN odps a ON oc.from_odp_id = a.id JOIN odps b ON oc.to_odp_id = b.id
            ${connHasFromType || connHasToType
                ? `WHERE ${connHasFromType ? "COALESCE(oc.from_type, 'ODP') = 'ODP'" : '1=1'} AND ${connHasToType ? "COALESCE(oc.to_type, 'ODP') = 'ODP'" : '1=1'}`
                : ''}`).catch(() => []);

        const connOltOdp = (connHasFromType && connHasFromOlt && oltHasLat)
            ? await all(db, `SELECT oc.id + 10000 as id, NULL as name, 'OLT' as from_kind, 'ODP' as to_kind,
                    oc.from_olt_id as aid, oc.to_odp_id as bid,
                    oc.connection_type as segment_type, oc.status, oc.cable_length,
                    ${connHasC ? 'oc.coordinates' : 'NULL'} as coordinates,
                    ${connHasG ? 'oc.polyline_geojson' : 'NULL'} as geo,
                    'OLT ' || o.name as from_name, o.latitude as alat, o.longitude as alng, 'OLT' as atype,
                    b.name as to_name, b.latitude as blat, b.longitude as blng, ${odpHasType ? 'b.type' : "'ODP'"} as btype
                FROM odp_connections oc
                JOIN olts o ON oc.from_olt_id = o.id
                JOIN odps b ON oc.to_odp_id = b.id
                WHERE oc.from_type = 'OLT' ${connHasToType ? "AND COALESCE(oc.to_type, 'ODP') = 'ODP'" : ''}
                  AND o.latitude IS NOT NULL AND o.longitude IS NOT NULL`).catch(() => [])
            : [];

        const connOdpOlt = (connHasToType && connHasToOlt && oltHasLat)
            ? await all(db, `SELECT oc.id + 10000 as id, NULL as name, 'ODP' as from_kind, 'OLT' as to_kind,
                    oc.from_odp_id as aid, oc.to_olt_id as bid,
                    oc.connection_type as segment_type, oc.status, oc.cable_length,
                    ${connHasC ? 'oc.coordinates' : 'NULL'} as coordinates,
                    ${connHasG ? 'oc.polyline_geojson' : 'NULL'} as geo,
                    a.name as from_name, a.latitude as alat, a.longitude as alng, ${odpHasType ? 'a.type' : "'ODP'"} as atype,
                    'OLT ' || o.name as to_name, o.latitude as blat, o.longitude as blng, 'OLT' as btype
                FROM odp_connections oc
                JOIN odps a ON oc.from_odp_id = a.id
                JOIN olts o ON oc.to_olt_id = o.id
                WHERE COALESCE(oc.from_type, 'ODP') = 'ODP' AND oc.to_type = 'OLT'
                  AND o.latitude IS NOT NULL AND o.longitude IS NOT NULL`).catch(() => [])
            : [];

        const connOltOlt = (connHasFromType && connHasFromOlt && connHasToType && connHasToOlt && oltHasLat)
            ? await all(db, `SELECT oc.id + 10000 as id, NULL as name, 'OLT' as from_kind, 'OLT' as to_kind,
                    oc.from_olt_id as aid, oc.to_olt_id as bid,
                    oc.connection_type as segment_type, oc.status, oc.cable_length,
                    ${connHasC ? 'oc.coordinates' : 'NULL'} as coordinates,
                    ${connHasG ? 'oc.polyline_geojson' : 'NULL'} as geo,
                    'OLT ' || o1.name as from_name, o1.latitude as alat, o1.longitude as alng, 'OLT' as atype,
                    'OLT ' || o2.name as to_name, o2.latitude as blat, o2.longitude as blng, 'OLT' as btype
                FROM odp_connections oc
                JOIN olts o1 ON oc.from_olt_id = o1.id
                JOIN olts o2 ON oc.to_olt_id = o2.id
                WHERE oc.from_type = 'OLT' AND oc.to_type = 'OLT'
                  AND o1.latitude IS NOT NULL AND o1.longitude IS NOT NULL
                  AND o2.latitude IS NOT NULL AND o2.longitude IS NOT NULL`).catch(() => [])
            : [];

        for (const r of seg.concat(connOdpOdp, connOltOdp, connOdpOlt, connOltOlt)) {
            const fb = (validPoint(r.alat, r.alng) && validPoint(r.blat, r.blng)) ? [[r.alat, r.alng], [r.blat, r.blng]] : [];
            let line = resolveLineCoords(r.coordinates, r.geo, fb);
            if (line.length < 2) continue;
            if (r.from_kind === 'OLT' && r.to_kind === 'ODP' && r.aid && r.bid) {
                seenOltPairs.add(`${r.aid}:${r.bid}`);
            } else if (r.from_kind === 'ODP' && r.to_kind === 'ODP' && r.aid && r.bid) {
                seenPairs.add(pairKey(r.aid, r.bid));
            }
            let fromName = r.from_name, toName = r.to_name;
            // Jika garis lurus antara ODP dan ODC terbalik (ODP -> ODC), arahkan dari ODC -> ODP agar aliran data benar
            if (r.from_kind === 'ODP' && r.to_kind === 'ODP' && !r.coordinates && !r.geo && String(r.atype || '').toUpperCase() !== 'ODC' && String(r.btype || '').toUpperCase() === 'ODC') {
                line = line.slice().reverse();
                fromName = r.to_name;
                toName = r.from_name;
            }
            const tier = classifyTier(r.atype, r.btype, r.segment_type);
            const f = lineFeature(line, {
                id: r.id,
                name: r.name || `${fromName} → ${toName}`,
                type: (r.from_kind === 'OLT' && r.to_kind === 'OLT')
                    ? 'Trunk OLT → OLT'
                    : (r.segment_type || (tier === 'feeder' ? 'Feeder OLT → ODP' : (tier === 'distribution' ? 'Distribusi ODC → ODP' : 'Jalur Antar ODP'))),
                tier,
                status: r.status || 'active',
                length: r.cable_length,
                from: fromName,
                to: toName
            });
            f._line = line;
            feats.push(f);
        }

            // 1. Jalur Metro / Router (MikroTik) / OLT / ODP campuran dari odp_connections
            const hasExt = await Promise.all([
                hasColumn(db, 'odp_connections', 'from_router_id'),
                hasColumn(db, 'odp_connections', 'from_metro_id'),
                hasColumn(db, 'odp_connections', 'to_router_id'),
                hasColumn(db, 'odp_connections', 'to_metro_id'),
                hasColumn(db, 'routers', 'latitude'),
                hasColumn(db, 'metro_sources', 'latitude')
            ]);
            if (hasExt[0] && hasExt[1] && hasExt[2] && hasExt[3]) {
                const extRows = await all(db, `SELECT oc.id + 10000 as id,
                        COALESCE(oc.from_type, 'ODP') as from_kind,
                        COALESCE(oc.to_type, 'ODP') as to_kind,
                        oc.from_odp_id, oc.from_olt_id, oc.from_router_id, oc.from_metro_id,
                        oc.to_odp_id, oc.to_olt_id, oc.to_router_id, oc.to_metro_id,
                        oc.connection_type as segment_type, oc.status, oc.cable_length,
                        ${connHasC ? 'oc.coordinates' : 'NULL'} as coordinates,
                        ${connHasG ? 'oc.polyline_geojson' : 'NULL'} as geo,
                        CASE COALESCE(oc.from_type, 'ODP')
                            WHEN 'METRO' THEN 'Metro ' || COALESCE(fm.name, '#' || oc.from_metro_id)
                            WHEN 'ROUTER' THEN 'MikroTik ' || COALESCE(fr.name, '#' || oc.from_router_id)
                            WHEN 'OLT' THEN 'OLT ' || COALESCE(fo.name, '#' || oc.from_olt_id)
                            ELSE NULL
                        END as from_name,
                        CASE COALESCE(oc.from_type, 'ODP')
                            WHEN 'METRO' THEN ${hasExt[5] ? 'fm.latitude' : 'NULL'}
                            WHEN 'ROUTER' THEN ${hasExt[4] ? 'fr.latitude' : 'NULL'}
                            WHEN 'OLT' THEN ${oltHasLat ? 'fo.latitude' : 'NULL'}
                            ELSE fp.latitude
                        END as alat,
                        CASE COALESCE(oc.from_type, 'ODP')
                            WHEN 'METRO' THEN ${hasExt[5] ? 'fm.longitude' : 'NULL'}
                            WHEN 'ROUTER' THEN ${hasExt[4] ? 'fr.longitude' : 'NULL'}
                            WHEN 'OLT' THEN ${oltHasLat ? 'fo.longitude' : 'NULL'}
                            ELSE fp.longitude
                        END as alng,
                        CASE COALESCE(oc.from_type, 'ODP')
                            WHEN 'ODP' THEN fp.name
                            ELSE NULL
                        END as fp_name,
                        CASE COALESCE(oc.to_type, 'ODP')
                            WHEN 'METRO' THEN 'Metro ' || COALESCE(tm.name, '#' || oc.to_metro_id)
                            WHEN 'ROUTER' THEN 'MikroTik ' || COALESCE(tr.name, '#' || oc.to_router_id)
                            WHEN 'OLT' THEN 'OLT ' || COALESCE(to_.name, '#' || oc.to_olt_id)
                            ELSE NULL
                        END as to_name,
                        CASE COALESCE(oc.to_type, 'ODP')
                            WHEN 'METRO' THEN ${hasExt[5] ? 'tm.latitude' : 'NULL'}
                            WHEN 'ROUTER' THEN ${hasExt[4] ? 'tr.latitude' : 'NULL'}
                            WHEN 'OLT' THEN ${oltHasLat ? 'to_.latitude' : 'NULL'}
                            ELSE tp.latitude
                        END as blat,
                        CASE COALESCE(oc.to_type, 'ODP')
                            WHEN 'METRO' THEN ${hasExt[5] ? 'tm.longitude' : 'NULL'}
                            WHEN 'ROUTER' THEN ${hasExt[4] ? 'tr.longitude' : 'NULL'}
                            WHEN 'OLT' THEN ${oltHasLat ? 'to_.longitude' : 'NULL'}
                            ELSE tp.longitude
                        END as blng,
                        CASE COALESCE(oc.to_type, 'ODP')
                            WHEN 'ODP' THEN tp.name
                            ELSE NULL
                        END as tp_name
                    FROM odp_connections oc
                    LEFT JOIN odps fp ON oc.from_odp_id = fp.id
                    LEFT JOIN olts fo ON oc.from_olt_id = fo.id
                    ${hasExt[4] ? 'LEFT JOIN routers fr ON oc.from_router_id = fr.id' : 'LEFT JOIN (SELECT NULL id, NULL name, NULL latitude, NULL longitude) fr ON 0'}
                    ${hasExt[5] ? 'LEFT JOIN metro_sources fm ON oc.from_metro_id = fm.id' : 'LEFT JOIN (SELECT NULL id, NULL name, NULL latitude, NULL longitude) fm ON 0'}
                    LEFT JOIN odps tp ON oc.to_odp_id = tp.id
                    LEFT JOIN olts to_ ON oc.to_olt_id = to_.id
                    ${hasExt[4] ? 'LEFT JOIN routers tr ON oc.to_router_id = tr.id' : 'LEFT JOIN (SELECT NULL id, NULL name, NULL latitude, NULL longitude) tr ON 0'}
                    ${hasExt[5] ? 'LEFT JOIN metro_sources tm ON oc.to_metro_id = tm.id' : 'LEFT JOIN (SELECT NULL id, NULL name, NULL latitude, NULL longitude) tm ON 0'}
                    WHERE COALESCE(oc.from_type, 'ODP') IN ('METRO', 'ROUTER')
                       OR COALESCE(oc.to_type, 'ODP') IN ('METRO', 'ROUTER')`).catch(() => []);
                for (const r of extRows) {
                    const fb = (validPoint(r.alat, r.alng) && validPoint(r.blat, r.blng)) ? [[r.alat, r.alng], [r.blat, r.blng]] : [];
                    const line = resolveLineCoords(r.coordinates, r.geo, fb);
                    if (line.length < 2) continue;
                    const fName = r.from_name || r.fp_name || '-';
                    const tName = r.to_name || r.tp_name || '-';
                    const f = lineFeature(line, {
                        id: r.id,
                        name: `${fName} → ${tName}`,
                        type: `Backbone (${r.from_kind} → ${r.to_kind})`,
                        tier: 'feeder',
                        status: r.status || 'active',
                        length: r.cable_length,
                        from: fName,
                        to: tName
                    });
                    f._line = line;
                    feats.push(f);
                }
            }

            // Auto-derive dari hierarki parent_odp_id (ODC -> ODP maupun Parent ODP -> Sub-ODP)
        if (odpHasParent) {
            const subLinks = await all(db, `SELECT c.id as cid, c.name as cname, c.latitude as clat, c.longitude as clng, c.status as cstatus,
                    ${odpHasType ? 'c.type' : "'ODP'"} as ctype,
                    p.id as pid, p.name as pname, p.latitude as plat, p.longitude as plng,
                    ${odpHasType ? 'p.type' : "'ODP'"} as ptype
                FROM odps c
                JOIN odps p ON c.parent_odp_id = p.id
                WHERE c.parent_odp_id IS NOT NULL AND c.id != c.parent_odp_id`).catch(() => []);
            for (const r of subLinks) {
                const key = pairKey(r.pid, r.cid);
                if (seenPairs.has(key)) continue;
                if (!validPoint(r.plat, r.plng) || !validPoint(r.clat, r.clng)) continue;
                const line = resolveLineCoords(null, null, [[r.plat, r.plng], [r.clat, r.clng]]);
                if (line.length < 2) continue;
                seenPairs.add(key);
                const isFromOdc = String(r.ptype || '').toUpperCase() === 'ODC';
                const tier = isFromOdc ? 'distribution' : 'subodp';
                const f = lineFeature(line, {
                    id: `odp:${r.pid}:${r.cid}`,
                    name: `${r.pname} → ${r.cname}`,
                    type: isFromOdc ? 'Distribusi ODC → ODP' : 'Sub-ODP (ODP → ODP)',
                    tier,
                    derived: 1,
                    status: r.cstatus === 'inactive' ? 'inactive' : 'active',
                    length: null,
                    from: r.pname,
                    to: r.cname
                });
                f._line = line;
                feats.push(f);
            }
        }

        // Auto-derive dari uplink_source ("ODC:<id>" atau "OLT:<id>")
        if (odpHasUplink) {
            const uplinkRows = await all(db, `SELECT id, name, latitude, longitude, status, uplink_source,
                    ${odpHasType ? 'type' : "'ODP'"} as type,
                    ${odpHasUplinkCoords ? 'uplink_coordinates' : 'NULL'} as uplink_coordinates
                FROM odps
                WHERE uplink_source IS NOT NULL AND TRIM(uplink_source) != ''`).catch(() => []);
            if (uplinkRows.length) {
                const allOdps = new Map((await all(db, `SELECT id, name, latitude, longitude, ${odpHasType ? 'type' : "'ODP'"} as type FROM odps`).catch(() => [])).map(o => [Number(o.id), o]));
                const allOlts = oltHasLat
                    ? new Map((await all(db, `SELECT id, name, latitude, longitude FROM olts WHERE latitude IS NOT NULL AND longitude IS NOT NULL`).catch(() => [])).map(o => [Number(o.id), o]))
                    : new Map();

                for (const r of uplinkRows) {
                    if (!validPoint(r.latitude, r.longitude)) continue;
                    const src = String(r.uplink_source || '').trim();
                    const mOdc = src.match(/^ODC:(\d+)$/i);
                    const mOlt = src.match(/^OLT:(\d+)$/i);
                    if (mOdc) {
                        const odc = allOdps.get(Number(mOdc[1]));
                        if (!odc || Number(odc.id) === Number(r.id) || !validPoint(odc.latitude, odc.longitude)) continue;
                        const key = pairKey(odc.id, r.id);
                        if (seenPairs.has(key)) continue;
                        const line = resolveLineCoords(r.uplink_coordinates, null, [[odc.latitude, odc.longitude], [r.latitude, r.longitude]]);
                        if (line.length < 2) continue;
                        seenPairs.add(key);
                        const f = lineFeature(line, {
                            id: `odp:${odc.id}:${r.id}`,
                            name: `${odc.name} → ${r.name}`,
                            type: 'Distribusi ODC → ODP',
                            tier: 'distribution',
                            derived: 1,
                            status: r.status === 'inactive' ? 'inactive' : 'active',
                            length: null,
                            from: odc.name,
                            to: r.name
                        });
                        f._line = line;
                        feats.push(f);
                    } else if (mOlt) {
                        const olt = allOlts.get(Number(mOlt[1]));
                        if (!olt || !validPoint(olt.latitude, olt.longitude)) continue;
                        if (seenOltPairs.has(`${olt.id}:${r.id}`)) continue;
                        seenOltPairs.add(`${olt.id}:${r.id}`);
                        const line = resolveLineCoords(r.uplink_coordinates, null, [[olt.latitude, olt.longitude], [r.latitude, r.longitude]]);
                        if (line.length < 2) continue;
                        const isTargetOdc = String(r.type || '').toUpperCase() === 'ODC';
                        const f = lineFeature(line, {
                            id: `olt:${olt.id}:${r.id}`,
                            name: `OLT ${olt.name} → ${r.name}`,
                            type: isTargetOdc ? 'Feeder OLT → ODC' : 'Feeder OLT → ODP',
                            tier: 'feeder',
                            derived: 1,
                            status: r.status === 'inactive' ? 'inactive' : 'active',
                            length: null,
                            from: `OLT ${olt.name}`,
                            to: r.name
                        });
                        f._line = line;
                        feats.push(f);
                    }
                }
            }
        }

        // Segmen FO Inventaris Terpusat (fo_cables + fo_cable_segments, kategori non-Dropcore)
        if (await hasColumn(db, 'fo_cable_segments', 'coordinates_geojson')) {
            const foSegs = await all(db, `SELECT s.id, s.cable_id, s.segment_order, s.segment_name, s.from_label, s.to_label,
                    s.length_m, s.status, s.coordinates_geojson,
                    c.cable_code, c.name as cable_name, c.category, c.fiber_count, c.legacy_connection_id
                FROM fo_cable_segments s
                JOIN fo_cables c ON s.cable_id = c.id
                WHERE c.category != 'Dropcore'
                ORDER BY c.id ASC, s.segment_order ASC`).catch(() => []);
            for (const r of foSegs) {
                if (r.legacy_connection_id) continue; // sudah tergambar dari odp_connections
                const line = resolveLineCoords(null, r.coordinates_geojson, []);
                if (line.length < 2) continue;
                const cat = String(r.category || '').toLowerCase();
                const tier = cat === 'distribution' ? 'distribution' : 'feeder';
                const f = lineFeature(line, {
                    id: `foseg:${r.id}`,
                    cable_id: r.cable_id,
                    cable_code: r.cable_code,
                    name: `${r.cable_code}: ${r.segment_name || ('Segmen #' + r.segment_order)}`,
                    type: `${r.category} (${r.fiber_count} Core)`,
                    tier,
                    status: r.status === 'active' ? 'active' : r.status,
                    length: r.length_m || null,
                    from: r.from_label || '-',
                    to: r.to_label || '-'
                });
                f._line = line;
                feats.push(f);
            }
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
        for (const name of ['customers', 'odp', 'odc', 'poles', 'ap', 'olt', 'router', 'metro', 'closures', 'splitters', 'outages']) {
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
    const olts = await all(db, `SELECT id, name, ip_address, brand, latitude, longitude FROM olts
        WHERE latitude IS NOT NULL AND longitude IS NOT NULL AND (lower(name) LIKE ? ESCAPE '\\' OR lower(COALESCE(ip_address,'')) LIKE ? ESCAPE '\\') LIMIT ?`, [like, like, limit]).catch(() => []);
    for (const r of olts) {
        if (!validPoint(r.latitude, r.longitude)) continue;
        out.push({ type: 'olt', id: r.id, title: `OLT ${r.name}`, status: 'active', subtitle: `${r.brand || 'OLT'} • ${r.ip_address || '-'}`, address: '',
            lat: Number(r.latitude), lng: Number(r.longitude) });
    }
    const routers = await all(db, `SELECT id, name, ip_address, latitude, longitude FROM routers
        WHERE latitude IS NOT NULL AND longitude IS NOT NULL AND (lower(name) LIKE ? ESCAPE '\\' OR lower(COALESCE(ip_address,'')) LIKE ? ESCAPE '\\') LIMIT ?`, [like, like, limit]).catch(() => []);
    for (const r of routers) {
        if (!validPoint(r.latitude, r.longitude)) continue;
        out.push({ type: 'router', id: r.id, title: `MikroTik ${r.name}`, status: 'active', subtitle: r.ip_address || 'Router', address: '',
            lat: Number(r.latitude), lng: Number(r.longitude) });
    }
    const metros = await all(db, `SELECT id, name, provider, capacity, latitude, longitude FROM metro_sources
        WHERE latitude IS NOT NULL AND longitude IS NOT NULL AND (lower(name) LIKE ? ESCAPE '\\' OR lower(COALESCE(provider,'')) LIKE ? ESCAPE '\\') LIMIT ?`, [like, like, limit]).catch(() => []);
    for (const r of metros) {
        if (!validPoint(r.latitude, r.longitude)) continue;
        out.push({ type: 'metro', id: r.id, title: `Metro ${r.name}`, status: 'active', subtitle: [r.provider, r.capacity].filter(Boolean).join(' • '), address: '',
            lat: Number(r.latitude), lng: Number(r.longitude) });
    }
    const closures = await all(db, `SELECT id, code, name, closure_type, status, address, latitude, longitude FROM fo_closures
        WHERE latitude IS NOT NULL AND longitude IS NOT NULL AND (lower(name) LIKE ? ESCAPE '\\' OR lower(COALESCE(code,'')) LIKE ? ESCAPE '\\') LIMIT ?`, [like, like, limit]).catch(() => []);
    for (const r of closures) {
        if (!validPoint(r.latitude, r.longitude)) continue;
        out.push({ type: 'closure', id: r.id, title: r.name, status: r.status || 'active', subtitle: `${r.code || '-'} • ${r.closure_type || 'Joint Closure'}`, address: r.address || '',
            lat: Number(r.latitude), lng: Number(r.longitude) });
    }
    return out.slice(0, limit * 2);
}

/** Perangkat (OLT/AP/Router/Metro) yang belum punya koordinat valid. */
async function listUnplaced(db) {
    const out = [];
    for (const [type, table] of Object.entries(DEVICE_TABLES)) {
        const hasLat = await hasColumn(db, table, 'latitude');
        const rows = await all(db, `SELECT id, name, ${hasLat ? 'latitude, longitude' : 'NULL as latitude, NULL as longitude'} FROM ${table} ORDER BY name`).catch(() => []);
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
