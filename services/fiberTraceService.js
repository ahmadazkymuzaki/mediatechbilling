/**
 * FNMS Phase G — Fiber Trace Engine (Bidirectional Graph Traversal).
 * Traverses physical cables, cores, splices (Straight/Branch/Termination), splitters, ODC/ODP, OLT, POP, and customers
 * strictly using permanent IDs and foreign keys (never name ordering).
 */
const fnmsSplitter = require('./fnmsSplitterService');
const { resolveLineCoords } = require('../utils/mappingGeometry');

const get = (db, sql, params = []) => new Promise((resolve, reject) => {
    db.get(sql, params, (err, row) => (err ? reject(err) : resolve(row || null)));
});

const all = (db, sql, params = []) => new Promise((resolve, reject) => {
    db.all(sql, params, (err, rows) => (err ? reject(err) : resolve(rows || [])));
});

async function hasTable(db, name) {
    const r = await get(db, `SELECT name FROM sqlite_master WHERE type='table' AND name = ?`, [name]).catch(() => null);
    return !!r;
}

async function getSegmentFeaturesForCable(db, cableId) {
    const segs = await all(db, `SELECT id, segment_order, segment_name, from_label, to_label, length_m, status, coordinates_geojson
        FROM fo_cable_segments WHERE cable_id = ? ORDER BY segment_order ASC, id ASC`, [cableId]);
    const features = [];
    for (const s of segs) {
        const line = resolveLineCoords(null, s.coordinates_geojson, []);
        if (line.length >= 2) {
            features.push({
                type: 'Feature',
                geometry: { type: 'LineString', coordinates: line.map(([la, lo]) => [lo, la]) },
                properties: {
                    kind: 'segment',
                    segment_id: s.id,
                    cable_id: cableId,
                    name: s.segment_name || `Segmen #${s.segment_order}`,
                    from: s.from_label,
                    to: s.to_label,
                    length_m: s.length_m,
                    status: s.status
                }
            });
        }
    }
    return features;
}

/**
 * Forward trace from a starting core ID through splices -> splitters -> customers.
 */
async function traceCoreForward(db, startCoreId, maxHops = 32) {
    const visitedCores = new Set();
    const visitedSplitters = new Set();
    const nodes = [];
    const edges = [];
    const geoFeatures = [];
    const affectedCustomers = [];
    const unconnectedEndpoints = [];

    const addNode = (n) => {
        if (!nodes.some(x => x.key === n.key)) nodes.push(n);
    };

    async function walkCore(coreId, depth) {
        if (!coreId || depth > maxHops || visitedCores.has(Number(coreId))) return;
        visitedCores.add(Number(coreId));

        const core = await get(db, `SELECT co.*, c.cable_code, c.name as cable_name, c.category, c.status as cable_status,
                c.start_label, c.end_label
            FROM fo_cores co
            JOIN fo_cables c ON co.cable_id = c.id
            WHERE co.id = ?`, [coreId]);
        if (!core) return;

        const coreKey = `core:${core.id}`;
        addNode({
            key: coreKey,
            type: 'CORE',
            id: core.id,
            cable_id: core.cable_id,
            label: `${core.cable_code} #${core.core_number} (${core.core_color})`,
            sublabel: `${core.cable_name} • ${core.status}`,
            status: core.cable_status === 'damaged' ? 'damaged' : core.status
        });

        const segFeats = await getSegmentFeaturesForCable(db, core.cable_id);
        geoFeatures.push(...segFeats);

        // Cari sambungan keluar dari core ini
        const splice = await get(db, `SELECT sp.*, cl.code as closure_code, cl.name as closure_name, cl.latitude as clat, cl.longitude as clng
            FROM fo_splices sp
            LEFT JOIN fo_closures cl ON sp.closure_id = cl.id
            WHERE sp.in_core_id = ?`, [core.id]);

        // Cek juga jika ada splitter yang menjadikan core ini sebagai input_core_id
        const directSplitters = await all(db, `SELECT * FROM fo_splitters WHERE input_core_id = ?`, [core.id]);

        if (!splice && directSplitters.length === 0) {
            unconnectedEndpoints.push({
                key: coreKey,
                cable_code: core.cable_code,
                core_number: core.core_number,
                core_color: core.core_color,
                reason: 'Tidak ada sambungan atau terminasi lanjutan'
            });
            return;
        }

        if (splice) {
            if (splice.closure_id) {
                const clKey = `closure:${splice.closure_id}`;
                addNode({
                    key: clKey,
                    type: 'CLOSURE',
                    id: splice.closure_id,
                    label: `${splice.closure_code || 'JC'} — ${splice.closure_name || 'Closure'}`,
                    sublabel: splice.splice_type
                });
                if (splice.clat && splice.clng) {
                    geoFeatures.push({
                        type: 'Feature',
                        geometry: { type: 'Point', coordinates: [Number(splice.clng), Number(splice.clat)] },
                        properties: { kind: 'closure', label: splice.closure_code || splice.closure_name }
                    });
                }
            }

            if ((splice.splice_type === 'STRAIGHT' || splice.splice_type === 'BRANCH') && splice.out_core_id) {
                const nextKey = `core:${splice.out_core_id}`;
                edges.push({
                    from: coreKey,
                    to: nextKey,
                    label: `${splice.splice_type} (${splice.splice_code})`,
                    splice_id: splice.id
                });
                await walkCore(splice.out_core_id, depth + 1);
            } else if (splice.splice_type === 'TERMINATION') {
                const tType = String(splice.termination_target_type || '').toUpperCase();
                const tKey = `term:${tType}:${splice.termination_target_id || splice.termination_target_label || splice.id}`;
                addNode({
                    key: tKey,
                    type: tType,
                    id: splice.termination_target_id || null,
                    label: `${tType} ${splice.termination_target_label || ''}`.trim(),
                    sublabel: splice.termination_port ? `Port ${splice.termination_port}` : 'Termination'
                });
                edges.push({
                    from: coreKey,
                    to: tKey,
                    label: `TERMINATION (${splice.splice_code})`,
                    splice_id: splice.id
                });

                if (tType === 'SPLITTER' && splice.termination_target_id) {
                    await walkSplitter(splice.termination_target_id, tKey, depth + 1);
                }
            }
        }

        for (const spl of directSplitters) {
            await walkSplitter(spl.id, coreKey, depth + 1);
        }
    }

    async function walkSplitter(splitterId, fromKey, depth) {
        if (!splitterId || depth > maxHops || visitedSplitters.has(Number(splitterId))) return;
        visitedSplitters.add(Number(splitterId));
        const spl = await get(db, `SELECT * FROM fo_splitters WHERE id = ?`, [splitterId]);
        if (!spl) return;
        const splKey = `splitter:${spl.id}`;
        addNode({
            key: splKey,
            type: 'SPLITTER',
            id: spl.id,
            label: `${spl.code} (${spl.ratio})`,
            sublabel: `${spl.name} • ${spl.used_ports}/${spl.total_ports} port`
        });
        if (fromKey !== splKey) {
            edges.push({ from: fromKey, to: splKey, label: `Splitter ${spl.ratio}` });
        }
        if (spl.latitude && spl.longitude) {
            geoFeatures.push({
                type: 'Feature',
                geometry: { type: 'Point', coordinates: [Number(spl.longitude), Number(spl.latitude)] },
                properties: { kind: 'splitter', label: `${spl.code} (${spl.ratio})` }
            });
        }

        const ports = await all(db, `SELECT sp.*, cust.name as customer_name, cust.pppoe_username, cust.latitude as clat, cust.longitude as clng, cust.status as cust_status
            FROM fo_splitter_ports sp
            LEFT JOIN customers cust ON sp.customer_id = cust.id
            WHERE sp.splitter_id = ? AND sp.customer_id IS NOT NULL`, [spl.id]);

        for (const p of ports) {
            const custKey = `customer:${p.customer_id}`;
            addNode({
                key: custKey,
                type: 'CUSTOMER',
                id: p.customer_id,
                label: p.customer_name || `Customer #${p.customer_id}`,
                sublabel: `Port #${p.port_number}${p.pppoe_username ? ' • ' + p.pppoe_username : ''}`,
                status: p.cust_status || 'active'
            });
            edges.push({ from: splKey, to: custKey, label: `Port #${p.port_number}` });
            affectedCustomers.push({
                customer_id: p.customer_id,
                name: p.customer_name,
                pppoe_username: p.pppoe_username,
                splitter_id: spl.id,
                port_number: p.port_number,
                dropcore_cable_id: p.dropcore_cable_id
            });
            if (p.clat && p.clng) {
                geoFeatures.push({
                    type: 'Feature',
                    geometry: { type: 'Point', coordinates: [Number(p.clng), Number(p.clat)] },
                    properties: { kind: 'customer', label: p.customer_name }
                });
            }
            if (p.dropcore_cable_id) {
                geoFeatures.push(...await getSegmentFeaturesForCable(db, p.dropcore_cable_id));
            }
        }
    }

    await walkCore(startCoreId, 0);
    return {
        direction: 'forward',
        start_core_id: Number(startCoreId),
        nodes,
        edges,
        affected_customers: affectedCustomers,
        unconnected_endpoints: unconnectedEndpoints,
        geojson: { type: 'FeatureCollection', features: geoFeatures }
    };
}

/**
 * Backward trace from a core ID back to upstream core / cable origin.
 */
async function traceCoreBackward(db, endCoreId, maxHops = 32) {
    const visited = new Set();
    const nodes = [];
    const edges = [];
    const geoFeatures = [];

    let curId = Number(endCoreId);
    let rootNode = null;
    for (let step = 0; step < maxHops && curId && !visited.has(curId); step++) {
        visited.add(curId);
        const core = await get(db, `SELECT co.*, c.cable_code, c.name as cable_name, c.start_node_type, c.start_node_id, c.start_label
            FROM fo_cores co JOIN fo_cables c ON co.cable_id = c.id WHERE co.id = ?`, [curId]);
        if (!core) break;
        const curKey = `core:${core.id}`;
        nodes.unshift({
            key: curKey,
            type: 'CORE',
            id: core.id,
            cable_id: core.cable_id,
            label: `${core.cable_code} #${core.core_number} (${core.core_color})`,
            sublabel: core.cable_name
        });
        geoFeatures.push(...await getSegmentFeaturesForCable(db, core.cable_id));

        const prevSplice = await get(db, `SELECT * FROM fo_splices WHERE out_core_id = ?`, [curId]);
        if (!prevSplice) {
            rootNode = {
                key: `origin:${core.cable_id}`,
                type: core.start_node_type || 'ORIGIN',
                id: core.start_node_id || null,
                label: core.start_label || `${core.cable_code} Origin`
            };
            nodes.unshift(rootNode);
            edges.unshift({ from: rootNode.key, to: curKey, label: 'Kabel Awal' });
            break;
        }
        const prevKey = `core:${prevSplice.in_core_id}`;
        edges.unshift({ from: prevKey, to: curKey, label: `${prevSplice.splice_type} (${prevSplice.splice_code})` });
        curId = prevSplice.in_core_id;
    }

    return {
        direction: 'backward',
        end_core_id: Number(endCoreId),
        root: rootNode,
        nodes,
        edges,
        geojson: { type: 'FeatureCollection', features: geoFeatures }
    };
}

/**
 * Full customer fiber trace (Customer -> Dropcore -> Splitter -> ODP -> ODC -> OLT -> POP Metro),
 * combining `fo_customer_links`, `fo_splices`, and existing `customers`/`odps`/`olts` relations.
 */
async function traceCustomer(db, customerId) {
    const cust = await get(db, `SELECT id, name, pppoe_username, odp_id, olt_id, latitude, longitude, status FROM customers WHERE id = ?`, [customerId]);
    if (!cust) throw new Error('Pelanggan tidak ditemukan');

    const link = (await hasTable(db, 'fo_customer_links'))
        ? await get(db, `SELECT * FROM fo_customer_links WHERE customer_id = ?`, [customerId])
        : null;

    const nodes = [];
    const edges = [];
    const geoFeatures = [];

    const addPt = (lat, lng, kind, label) => {
        if (lat !== null && lng !== null && Number.isFinite(Number(lat)) && Number.isFinite(Number(lng)) && !(Number(lat) === 0 && Number(lng) === 0)) {
            geoFeatures.push({
                type: 'Feature',
                geometry: { type: 'Point', coordinates: [Number(lng), Number(lat)] },
                properties: { kind, label }
            });
        }
    };

    const popId = link ? link.pop_metro_id : null;
    const oltId = (link && link.olt_id) || cust.olt_id || null;
    const odcId = link ? link.odc_id : null;
    const odpId = (link && link.odp_id) || cust.odp_id || null;
    const splitterId = link ? link.splitter_id : null;

    const chain = [];
    if (popId && await hasTable(db, 'metro_sources')) {
        const m = await get(db, `SELECT id, name, provider, latitude, longitude FROM metro_sources WHERE id = ?`, [popId]);
        if (m) {
            chain.push({ key: `metro:${m.id}`, type: 'METRO', id: m.id, label: `POP ${m.name}`, sublabel: m.provider || 'Metro', lat: m.latitude, lng: m.longitude });
        }
    }
    if (oltId && await hasTable(db, 'olts')) {
        const o = await get(db, `SELECT id, name, brand, latitude, longitude FROM olts WHERE id = ?`, [oltId]);
        if (o) {
            chain.push({ key: `olt:${o.id}`, type: 'OLT', id: o.id, label: `OLT ${o.name}`, sublabel: (link && link.pon_port) ? `PON ${link.pon_port}` : (o.brand || 'OLT'), lat: o.latitude, lng: o.longitude });
        }
    }
    if (odcId && await hasTable(db, 'odps')) {
        const c = await get(db, `SELECT id, name, code, latitude, longitude FROM odps WHERE id = ?`, [odcId]);
        if (c) {
            chain.push({ key: `odc:${c.id}`, type: 'ODC', id: c.id, label: c.name, sublabel: c.code || 'ODC', lat: c.latitude, lng: c.longitude });
        }
    }
    if (odpId && await hasTable(db, 'odps')) {
        const p = await get(db, `SELECT id, name, code, latitude, longitude FROM odps WHERE id = ?`, [odpId]);
        if (p) {
            chain.push({ key: `odp:${p.id}`, type: 'ODP', id: p.id, label: p.name, sublabel: p.code || 'ODP', lat: p.latitude, lng: p.longitude });
        }
    }
    if (splitterId && await hasTable(db, 'fo_splitters')) {
        const sp = await get(db, `SELECT * FROM fo_splitters WHERE id = ?`, [splitterId]);
        if (sp) {
            chain.push({ key: `splitter:${sp.id}`, type: 'SPLITTER', id: sp.id, label: `${sp.code} (${sp.ratio})`, sublabel: sp.name, lat: sp.latitude, lng: sp.longitude });
            if (sp.input_core_id) {
                const up = await traceCoreBackward(db, sp.input_core_id);
                for (const un of up.nodes) {
                    if (!nodes.some(x => x.key === un.key)) nodes.push(un);
                }
                for (const ue of up.edges) edges.push(ue);
                geoFeatures.push(...up.geojson.features);
            }
        }
    }
    chain.push({
        key: `customer:${cust.id}`,
        type: 'CUSTOMER',
        id: cust.id,
        label: cust.name,
        sublabel: cust.pppoe_username || cust.status || 'Pelanggan',
        lat: cust.latitude,
        lng: cust.longitude
    });

    for (let i = 0; i < chain.length; i++) {
        const item = chain[i];
        if (!nodes.some(x => x.key === item.key)) nodes.push(item);
        addPt(item.lat, item.lng, item.type.toLowerCase(), item.label);
        if (i > 0) {
            const prev = chain[i - 1];
            edges.push({ from: prev.key, to: item.key, label: `${prev.type} → ${item.type}` });
            if (prev.lat && prev.lng && item.lat && item.lng) {
                geoFeatures.push({
                    type: 'Feature',
                    geometry: { type: 'LineString', coordinates: [[Number(prev.lng), Number(prev.lat)], [Number(item.lng), Number(item.lat)]] },
                    properties: { kind: 'trace_link', from: prev.label, to: item.label }
                });
            }
        }
    }

    if (link && link.dropcore_cable_id) {
        geoFeatures.push(...await getSegmentFeaturesForCable(db, link.dropcore_cable_id));
    }

    return {
        direction: 'customer',
        customer: cust,
        link,
        nodes,
        edges,
        geojson: { type: 'FeatureCollection', features: geoFeatures }
    };
}

module.exports = {
    traceCoreForward,
    traceCoreBackward,
    traceCustomer
};
