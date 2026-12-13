/**
 * FNMS Phase F — ODC/ODP Splitter & Centralized Customer Fiber Connection Service.
 * Non-destructive: manages `fo_splitters`, `fo_splitter_ports`, `fo_customer_links`.
 */
const fnmsSplice = require('./fnmsSpliceService');

const SPLITTER_RATIOS = ['1:2', '1:4', '1:8', '1:16', '1:32', '1:64'];

const run = (db, sql, params = []) => new Promise((resolve, reject) => {
    db.run(sql, params, function (err) {
        if (err) return reject(err);
        resolve({ lastID: this.lastID, changes: this.changes });
    });
});

const get = (db, sql, params = []) => new Promise((resolve, reject) => {
    db.get(sql, params, (err, row) => (err ? reject(err) : resolve(row || null)));
});

const all = (db, sql, params = []) => new Promise((resolve, reject) => {
    db.all(sql, params, (err, rows) => (err ? reject(err) : resolve(rows || [])));
});

function parseRatioPorts(ratio) {
    const m = String(ratio || '1:8').match(/1\s*:\s*(\d+)/);
    const n = m ? parseInt(m[1], 10) : 8;
    return [2, 4, 8, 16, 32, 64].includes(n) ? n : 8;
}

async function ensureTables(db, dbPath = null) {
    await fnmsSplice.ensureTables(db, dbPath);

    await run(db, `CREATE TABLE IF NOT EXISTS fo_splitters (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        code TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        parent_type TEXT NOT NULL DEFAULT 'ODP' CHECK (parent_type IN ('ODC', 'ODP', 'CLOSURE')),
        parent_id INTEGER,
        ratio TEXT NOT NULL DEFAULT '1:8' CHECK (ratio IN ('1:2', '1:4', '1:8', '1:16', '1:32', '1:64')),
        total_ports INTEGER NOT NULL DEFAULT 8,
        used_ports INTEGER NOT NULL DEFAULT 0,
        input_cable_id INTEGER,
        input_core_id INTEGER,
        latitude REAL,
        longitude REAL,
        status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'maintenance', 'damaged', 'inactive')),
        notes TEXT,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (input_cable_id) REFERENCES fo_cables(id) ON DELETE SET NULL,
        FOREIGN KEY (input_core_id) REFERENCES fo_cores(id) ON DELETE SET NULL
    )`);

    await run(db, `CREATE TABLE IF NOT EXISTS fo_splitter_ports (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        splitter_id INTEGER NOT NULL,
        port_number INTEGER NOT NULL,
        status TEXT NOT NULL DEFAULT 'Available' CHECK (status IN ('Available', 'In Use', 'Reserved', 'Damaged')),
        customer_id INTEGER,
        dropcore_cable_id INTEGER,
        onu_sn TEXT,
        notes TEXT,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (splitter_id) REFERENCES fo_splitters(id) ON DELETE CASCADE,
        FOREIGN KEY (dropcore_cable_id) REFERENCES fo_cables(id) ON DELETE SET NULL,
        UNIQUE (splitter_id, port_number)
    )`);

    await run(db, `CREATE TABLE IF NOT EXISTS fo_customer_links (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        customer_id INTEGER NOT NULL UNIQUE,
        pop_metro_id INTEGER,
        olt_id INTEGER,
        pon_port TEXT,
        odc_id INTEGER,
        odp_id INTEGER,
        splitter_id INTEGER,
        splitter_port_id INTEGER,
        dropcore_cable_id INTEGER,
        dropcore_core_id INTEGER,
        onu_sn TEXT,
        installation_date DATE,
        notes TEXT,
        updated_by TEXT,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (splitter_id) REFERENCES fo_splitters(id) ON DELETE SET NULL,
        FOREIGN KEY (splitter_port_id) REFERENCES fo_splitter_ports(id) ON DELETE SET NULL,
        FOREIGN KEY (dropcore_cable_id) REFERENCES fo_cables(id) ON DELETE SET NULL,
        FOREIGN KEY (dropcore_core_id) REFERENCES fo_cores(id) ON DELETE SET NULL
    )`);

    await run(db, `CREATE INDEX IF NOT EXISTS idx_fo_splitters_parent ON fo_splitters(parent_type, parent_id)`);
    await run(db, `CREATE INDEX IF NOT EXISTS idx_fo_splitter_ports_cust ON fo_splitter_ports(customer_id)`);
    await run(db, `CREATE INDEX IF NOT EXISTS idx_fo_cust_links_odp ON fo_customer_links(odp_id)`);
    await run(db, `CREATE INDEX IF NOT EXISTS idx_fo_cust_links_splitter ON fo_customer_links(splitter_id)`);
}

async function generateSplitterCode(db) {
    const row = await get(db, `SELECT COUNT(*) as c FROM fo_splitters`);
    let seq = (row ? Number(row.c) : 0) + 1;
    while (seq < 99999) {
        const code = `SPL-${String(seq).padStart(3, '0')}`;
        const exists = await get(db, `SELECT id FROM fo_splitters WHERE code = ?`, [code]);
        if (!exists) return code;
        seq++;
    }
    return `SPL-${Date.now()}`;
}

async function ensurePortsForSplitter(db, splitterId, totalPorts) {
    const existing = await all(db, `SELECT port_number FROM fo_splitter_ports WHERE splitter_id = ?`, [splitterId]);
    const have = new Set(existing.map(r => Number(r.port_number)));
    for (let p = 1; p <= totalPorts; p++) {
        if (have.has(p)) continue;
        await run(db, `INSERT OR IGNORE INTO fo_splitter_ports (splitter_id, port_number, status) VALUES (?, ?, 'Available')`, [splitterId, p]);
    }
}

async function recalcSplitterUsedPorts(db, splitterId) {
    const row = await get(db, `SELECT COUNT(*) as cnt FROM fo_splitter_ports WHERE splitter_id = ? AND status = 'In Use'`, [splitterId]);
    await run(db, `UPDATE fo_splitters SET used_ports = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?`, [
        row ? Number(row.cnt) : 0,
        splitterId
    ]);
}

async function listSplitters(db) {
    return all(db, `SELECT s.*,
            o.name as parent_odp_name,
            c.cable_code as input_cable_code,
            co.core_number as input_core_number, co.core_color as input_core_color
        FROM fo_splitters s
        LEFT JOIN odps o ON s.parent_type IN ('ODC', 'ODP') AND s.parent_id = o.id
        LEFT JOIN fo_cables c ON s.input_cable_id = c.id
        LEFT JOIN fo_cores co ON s.input_core_id = co.id
        ORDER BY s.id DESC`);
}

async function getSplitterWithPorts(db, id) {
    const splitter = await get(db, `SELECT * FROM fo_splitters WHERE id = ?`, [id]);
    if (!splitter) return null;
    await ensurePortsForSplitter(db, splitter.id, splitter.total_ports);
    const ports = await all(db, `SELECT sp.*, cust.name as customer_name, cust.pppoe_username
        FROM fo_splitter_ports sp
        LEFT JOIN customers cust ON sp.customer_id = cust.id
        WHERE sp.splitter_id = ?
        ORDER BY sp.port_number ASC`, [id]);
    return { ...splitter, ports };
}

async function createSplitter(db, data) {
    const name = String(data.name || '').trim();
    if (!name) throw new Error('Nama Splitter wajib diisi');
    const ratio = SPLITTER_RATIOS.includes(data.ratio) ? data.ratio : '1:8';
    const totalPorts = parseRatioPorts(ratio);
    const parentType = ['ODC', 'ODP', 'CLOSURE'].includes(String(data.parent_type || 'ODP').toUpperCase())
        ? String(data.parent_type || 'ODP').toUpperCase()
        : 'ODP';
    const parentId = data.parent_id ? parseInt(data.parent_id, 10) || null : null;
    const code = String(data.code || '').trim() || await generateSplitterCode(db);

    let lat = (data.latitude !== undefined && data.latitude !== '' && data.latitude !== null) ? Number(data.latitude) : null;
    let lng = (data.longitude !== undefined && data.longitude !== '' && data.longitude !== null) ? Number(data.longitude) : null;
    if ((!Number.isFinite(lat) || !Number.isFinite(lng)) && parentId && (parentType === 'ODP' || parentType === 'ODC')) {
        const p = await get(db, `SELECT latitude, longitude FROM odps WHERE id = ?`, [parentId]).catch(() => null);
        if (p && p.latitude && p.longitude) {
            lat = Number(p.latitude);
            lng = Number(p.longitude);
        }
    }

    const res = await run(db, `INSERT INTO fo_splitters (
        code, name, parent_type, parent_id, ratio, total_ports, used_ports,
        input_cable_id, input_core_id, latitude, longitude, status, notes
    ) VALUES (?,?,?,?,?,?,0,?,?,?,?,?,?)`, [
        code, name, parentType, parentId, ratio, totalPorts,
        data.input_cable_id ? parseInt(data.input_cable_id, 10) || null : null,
        data.input_core_id ? parseInt(data.input_core_id, 10) || null : null,
        Number.isFinite(lat) ? lat : null,
        Number.isFinite(lng) ? lng : null,
        data.status || 'active',
        data.notes ? String(data.notes).trim() : null
    ]);
    await ensurePortsForSplitter(db, res.lastID, totalPorts);
    return getSplitterWithPorts(db, res.lastID);
}

async function deleteSplitter(db, id) {
    const res = await run(db, `DELETE FROM fo_splitters WHERE id = ?`, [id]);
    return res.changes > 0;
}

async function assignSplitterPort(db, splitterId, portNumber, { customer_id = null, dropcore_cable_id = null, onu_sn = null, notes = null } = {}) {
    const splitter = await get(db, `SELECT * FROM fo_splitters WHERE id = ?`, [splitterId]);
    if (!splitter) throw new Error('Splitter tidak ditemukan');
    const pNum = parseInt(portNumber, 10);
    if (!pNum || pNum < 1 || pNum > splitter.total_ports) {
        throw new Error(`Nomor port tidak valid. Kapasitas splitter ${splitter.ratio} hanya 1..${splitter.total_ports}.`);
    }
    await ensurePortsForSplitter(db, splitterId, splitter.total_ports);
    const port = await get(db, `SELECT * FROM fo_splitter_ports WHERE splitter_id = ? AND port_number = ?`, [splitterId, pNum]);
    if (port.status === 'In Use' && customer_id && Number(port.customer_id) !== Number(customer_id)) {
        throw new Error(`Port #${pNum} pada ${splitter.code} sudah digunakan pelanggan lain. Pilih port yang Available.`);
    }
    await run(db, `UPDATE fo_splitter_ports SET
        status = ?, customer_id = ?, dropcore_cable_id = ?, onu_sn = ?, notes = ?, updated_at = CURRENT_TIMESTAMP
        WHERE id = ?`, [
        customer_id ? 'In Use' : 'Available',
        customer_id || null,
        dropcore_cable_id || null,
        onu_sn || null,
        notes || null,
        port.id
    ]);
    await recalcSplitterUsedPorts(db, splitterId);
    return get(db, `SELECT * FROM fo_splitter_ports WHERE id = ?`, [port.id]);
}

async function hasTable(db, name) {
    const r = await get(db, `SELECT name FROM sqlite_master WHERE type='table' AND name = ?`, [name]).catch(() => null);
    return !!r;
}

async function listCustomerLinks(db, q = '') {
    const hasMetro = await hasTable(db, 'metro_sources');
    const hasOlt = await hasTable(db, 'olts');
    const term = String(q || '').trim().toLowerCase();
    const where = term ? `WHERE (lower(cust.name) LIKE ? OR lower(COALESCE(cust.pppoe_username,'')) LIKE ? OR lower(COALESCE(l.onu_sn,'')) LIKE ?)` : '';
    const params = term ? [`%${term}%`, `%${term}%`, `%${term}%`] : [];
    return all(db, `SELECT l.*,
            cust.name as customer_name, cust.pppoe_username, cust.status as customer_status, cust.latitude, cust.longitude,
            ${hasMetro ? 'm.name' : 'NULL'} as pop_name,
            ${hasOlt ? 'o.name' : 'NULL'} as olt_name,
            odc.name as odc_name,
            odp.name as odp_name,
            sp.code as splitter_code, sp.ratio as splitter_ratio,
            spp.port_number as splitter_port_number,
            dc.cable_code as dropcore_code
        FROM fo_customer_links l
        JOIN customers cust ON l.customer_id = cust.id
        ${hasMetro ? 'LEFT JOIN metro_sources m ON l.pop_metro_id = m.id' : ''}
        ${hasOlt ? 'LEFT JOIN olts o ON l.olt_id = o.id' : ''}
        LEFT JOIN odps odc ON l.odc_id = odc.id
        LEFT JOIN odps odp ON l.odp_id = odp.id
        LEFT JOIN fo_splitters sp ON l.splitter_id = sp.id
        LEFT JOIN fo_splitter_ports spp ON l.splitter_port_id = spp.id
        LEFT JOIN fo_cables dc ON l.dropcore_cable_id = dc.id
        ${where}
        ORDER BY l.updated_at DESC, l.id DESC`, params);
}

async function getCustomerLink(db, customerId) {
    const hasMetro = await hasTable(db, 'metro_sources');
    const hasOlt = await hasTable(db, 'olts');
    return get(db, `SELECT l.*,
            ${hasMetro ? 'm.name' : 'NULL'} as pop_name,
            ${hasOlt ? 'o.name' : 'NULL'} as olt_name,
            odc.name as odc_name, odp.name as odp_name,
            sp.code as splitter_code, sp.ratio as splitter_ratio, spp.port_number as splitter_port_number,
            dc.cable_code as dropcore_code
        FROM fo_customer_links l
        ${hasMetro ? 'LEFT JOIN metro_sources m ON l.pop_metro_id = m.id' : ''}
        ${hasOlt ? 'LEFT JOIN olts o ON l.olt_id = o.id' : ''}
        LEFT JOIN odps odc ON l.odc_id = odc.id
        LEFT JOIN odps odp ON l.odp_id = odp.id
        LEFT JOIN fo_splitters sp ON l.splitter_id = sp.id
        LEFT JOIN fo_splitter_ports spp ON l.splitter_port_id = spp.id
        LEFT JOIN fo_cables dc ON l.dropcore_cable_id = dc.id
        WHERE l.customer_id = ?`, [customerId]);
}

async function upsertCustomerLink(db, customerId, data, actor = 'admin') {
    const cust = await get(db, `SELECT id, name FROM customers WHERE id = ?`, [customerId]);
    if (!cust) throw new Error('Pelanggan tidak ditemukan');

    const prev = await get(db, `SELECT * FROM fo_customer_links WHERE customer_id = ?`, [customerId]);
    let splitterPortId = data.splitter_port_id ? parseInt(data.splitter_port_id, 10) || null : null;
    const splitterId = data.splitter_id ? parseInt(data.splitter_id, 10) || null : null;
    const dropcoreCableId = data.dropcore_cable_id ? parseInt(data.dropcore_cable_id, 10) || null : null;

    if (prev && prev.splitter_port_id && (!splitterPortId || Number(prev.splitter_port_id) !== Number(splitterPortId))) {
        const oldPort = await get(db, `SELECT splitter_id FROM fo_splitter_ports WHERE id = ?`, [prev.splitter_port_id]);
        await run(db, `UPDATE fo_splitter_ports SET status = 'Available', customer_id = NULL, dropcore_cable_id = NULL, onu_sn = NULL WHERE id = ? AND customer_id = ?`, [
            prev.splitter_port_id, customerId
        ]);
        if (oldPort) await recalcSplitterUsedPorts(db, oldPort.splitter_id);
    }

    if (splitterId && data.splitter_port_number) {
        const assigned = await assignSplitterPort(db, splitterId, data.splitter_port_number, {
            customer_id: customerId,
            dropcore_cable_id: dropcoreCableId,
            onu_sn: data.onu_sn || null
        });
        splitterPortId = assigned.id;
    }

    await run(db, `INSERT INTO fo_customer_links (
        customer_id, pop_metro_id, olt_id, pon_port, odc_id, odp_id,
        splitter_id, splitter_port_id, dropcore_cable_id, dropcore_core_id,
        onu_sn, installation_date, notes, updated_by
    ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(customer_id) DO UPDATE SET
        pop_metro_id = excluded.pop_metro_id,
        olt_id = excluded.olt_id,
        pon_port = excluded.pon_port,
        odc_id = excluded.odc_id,
        odp_id = excluded.odp_id,
        splitter_id = excluded.splitter_id,
        splitter_port_id = excluded.splitter_port_id,
        dropcore_cable_id = excluded.dropcore_cable_id,
        dropcore_core_id = excluded.dropcore_core_id,
        onu_sn = excluded.onu_sn,
        installation_date = excluded.installation_date,
        notes = excluded.notes,
        updated_by = excluded.updated_by,
        updated_at = CURRENT_TIMESTAMP`, [
        customerId,
        data.pop_metro_id ? parseInt(data.pop_metro_id, 10) || null : null,
        data.olt_id ? parseInt(data.olt_id, 10) || null : null,
        data.pon_port ? String(data.pon_port).trim() : null,
        data.odc_id ? parseInt(data.odc_id, 10) || null : null,
        data.odp_id ? parseInt(data.odp_id, 10) || null : null,
        splitterId,
        splitterPortId,
        dropcoreCableId,
        data.dropcore_core_id ? parseInt(data.dropcore_core_id, 10) || null : null,
        data.onu_sn ? String(data.onu_sn).trim() : null,
        data.installation_date || null,
        data.notes ? String(data.notes).trim() : null,
        actor
    ]);

    return getCustomerLink(db, customerId);
}

module.exports = {
    SPLITTER_RATIOS,
    parseRatioPorts,
    ensureTables,
    listSplitters,
    getSplitterWithPorts,
    createSplitter,
    deleteSplitter,
    assignSplitterPort,
    listCustomerLinks,
    getCustomerLink,
    upsertCustomerLink
};
