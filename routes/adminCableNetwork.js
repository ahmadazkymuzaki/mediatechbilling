const express = require('express');
const router = express.Router();
const sqlite3 = require('sqlite3').verbose();
const path = require('path');
const logger = require('../config/logger');
const { adminAuth } = require('./adminAuth');
const { getSetting } = require('../config/settingsManager');
const { getVersionInfo, getVersionBadge } = require('../config/version-utils');
const CableNetworkUtils = require('../utils/cableNetworkUtils');
const cacheManager = require('../config/cacheManager');

function invalidateMapCache() {
    try {
        cacheManager.del('mapping:new_api_data');
        ['customers', 'odp', 'odc', 'poles', 'ap', 'olt', 'cables', 'backbone'].forEach(k => cacheManager.del(`maplayer:${k}`));
    } catch (_) { /* ignore */ }
}
const multer = require('multer');
const ExcelJS = require('exceljs');
const fs = require('fs');

// Konfigurasi Multer untuk upload file Excel
const uploadDir = path.join(__dirname, '../tmp/uploads');
if (!fs.existsSync(uploadDir)) {
    fs.mkdirSync(uploadDir, { recursive: true });
}
const upload = multer({ 
    dest: uploadDir,
    fileFilter: (req, file, cb) => {
        if (file.mimetype === 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' || file.mimetype === 'application/vnd.ms-excel') {
            cb(null, true);
        } else {
            cb(new Error('Hanya file Excel (.xlsx, .xls) yang diperbolehkan!'), false);
        }
    }
});
// Middleware untuk mendapatkan pengaturan aplikasi
const getAppSettings = (req, res, next) => {
    req.appSettings = {
        companyHeader: getSetting('company_header', 'ISP Monitor'),
        companyName: getSetting('company_name', 'ISP Company'),
        companyAddress: getSetting('company_address', ''),
        companyPhone: getSetting('company_phone', ''),
        companyEmail: getSetting('company_email', ''),
        logoUrl: getSetting('logo_url', ''),
        whatsappNumber: getSetting('whatsapp_number', ''),
        whatsappApiKey: getSetting('whatsapp_api_key', ''),
        midtransServerKey: getSetting('midtrans_server_key', ''),
        midtransClientKey: getSetting('midtrans_client_key', ''),
        xenditSecretKey: getSetting('xendit_secret_key', ''),
        xenditPublicKey: getSetting('xendit_public_key', ''),
        timezone: getSetting('timezone', 'Asia/Jakarta')
    };
    next();
};

// Database path
const dbPath = path.join(__dirname, '../data/billing.db');

// Helper function untuk koneksi database
function getDatabase() {
    return new sqlite3.Database(dbPath);
}

// ===== DATABASE INITIALIZATION =====
const db = getDatabase();
db.serialize(() => {
    // Ensure FTTH columns in odps
    const columns = [
        'uplink_source TEXT',
        'core_in TEXT',
        'tube_in TEXT',
        'splitter_type TEXT',
        'splitter_ratio TEXT',
        'input_attenuation REAL',
        'type TEXT DEFAULT "ODP"',
        'coverage_area_id INTEGER',
        'host_customer_id INTEGER'
    ];
    columns.forEach(col => {
        db.run(`ALTER TABLE odps ADD COLUMN ${col}`, (err) => { /* ignore if already exists */ });
    });

    // Create ODP Splicing table
    db.run(`
        CREATE TABLE IF NOT EXISTS odp_splicing (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            odp_id INTEGER NOT NULL,
            core_number INTEGER NOT NULL,
            color TEXT,
            status TEXT DEFAULT 'Spare',
            notes TEXT,
            created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
            updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
            FOREIGN KEY (odp_id) REFERENCES odps(id) ON DELETE CASCADE
        )
    `);
});
db.close();

// Idempotent helper: pastikan tabel metro_sources ada, routers punya kolom lat/lng opsional,
// dan odp_connections mendukung METRO, ROUTER (MikroTik/x86), OLT, serta ODP/ODC di sisi sumber & tujuan.
function ensureMetroSourcesTable(db) {
    return new Promise((resolve) => {
        db.run(`
            CREATE TABLE IF NOT EXISTS metro_sources (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                name TEXT NOT NULL,
                provider TEXT,
                capacity TEXT,
                latitude REAL,
                longitude REAL,
                notes TEXT,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
            )
        `, () => resolve());
    });
}

function ensureRouterCoordsColumns(db) {
    return new Promise((resolve) => {
        db.run('ALTER TABLE routers ADD COLUMN latitude REAL', () => {
            db.run('ALTER TABLE routers ADD COLUMN longitude REAL', () => resolve());
        });
    });
}

function ensureOdpConnectionsOltSupport(db) {
    const runQ = (sql) => new Promise((ok, no) => db.run(sql, (e) => (e ? no(e) : ok())));
    const allQ = (sql) => new Promise((ok, no) => db.all(sql, [], (e, r) => (e ? no(e) : ok(r || []))));

    return (async () => {
        await ensureMetroSourcesTable(db);
        const cols = await allQ('PRAGMA table_info(odp_connections)');
        if (!cols.length) return false;
        const byName = new Map(cols.map(c => [c.name, c]));
        const hasFromType = byName.has('from_type');
        const hasFromOltId = byName.has('from_olt_id');
        const hasToType = byName.has('to_type');
        const hasToOltId = byName.has('to_olt_id');
        const fromOdpCol = byName.get('from_odp_id');
        const toOdpCol = byName.get('to_odp_id');
        const needsRebuild = !hasFromType || !hasFromOltId || !hasToType || !hasToOltId
            || (fromOdpCol && fromOdpCol.notnull === 1)
            || (toOdpCol && toOdpCol.notnull === 1);

        if (needsRebuild) {
            const existingCols = new Set(cols.map(c => c.name));
            const colExpr = (name, fallback = 'NULL') => existingCols.has(name) ? name : fallback;

            let inTx = false;
            try {
                await runQ('PRAGMA foreign_keys = OFF');
                await runQ('BEGIN TRANSACTION');
                inTx = true;
                await runQ('DROP TABLE IF EXISTS odp_connections_new');
                await runQ(`
                    CREATE TABLE odp_connections_new (
                        id INTEGER PRIMARY KEY AUTOINCREMENT,
                        from_type VARCHAR(12) NOT NULL DEFAULT 'ODP',
                        from_odp_id INTEGER,
                        from_olt_id INTEGER,
                        from_router_id INTEGER,
                        from_metro_id INTEGER,
                        to_type VARCHAR(12) NOT NULL DEFAULT 'ODP',
                        to_odp_id INTEGER,
                        to_olt_id INTEGER,
                        to_router_id INTEGER,
                        to_metro_id INTEGER,
                        connection_type VARCHAR(50) DEFAULT 'fiber' CHECK (connection_type IN ('fiber', 'copper', 'wireless', 'microwave')),
                        cable_length DECIMAL(8,2),
                        cable_capacity VARCHAR(20) DEFAULT '1G' CHECK (cable_capacity IN ('100M', '1G', '10G', '100G')),
                        status VARCHAR(20) DEFAULT 'active' CHECK (status IN ('active', 'maintenance', 'inactive', 'damaged')),
                        installation_date DATE,
                        notes TEXT,
                        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                        polyline_geojson TEXT,
                        coordinates TEXT,
                        tube_core_mapping TEXT,
                        FOREIGN KEY (from_odp_id) REFERENCES odps(id) ON DELETE CASCADE,
                        FOREIGN KEY (from_olt_id) REFERENCES olts(id) ON DELETE CASCADE,
                        FOREIGN KEY (to_odp_id) REFERENCES odps(id) ON DELETE CASCADE,
                        FOREIGN KEY (to_olt_id) REFERENCES olts(id) ON DELETE CASCADE
                    )
                `);
                await runQ(`
                    INSERT INTO odp_connections_new (
                        id, from_type, from_odp_id, from_olt_id, from_router_id, from_metro_id,
                        to_type, to_odp_id, to_olt_id, to_router_id, to_metro_id,
                        connection_type, cable_length, cable_capacity, status,
                        installation_date, notes, created_at, updated_at,
                        polyline_geojson, coordinates, tube_core_mapping
                    )
                    SELECT
                        id,
                        COALESCE(${colExpr('from_type', "'ODP'")}, 'ODP'),
                        from_odp_id,
                        ${colExpr('from_olt_id', 'NULL')},
                        ${colExpr('from_router_id', 'NULL')},
                        ${colExpr('from_metro_id', 'NULL')},
                        COALESCE(${colExpr('to_type', "'ODP'")}, 'ODP'),
                        to_odp_id,
                        ${colExpr('to_olt_id', 'NULL')},
                        ${colExpr('to_router_id', 'NULL')},
                        ${colExpr('to_metro_id', 'NULL')},
                        ${colExpr('connection_type', "'fiber'")},
                        ${colExpr('cable_length', 'NULL')},
                        ${colExpr('cable_capacity', "'1G'")},
                        ${colExpr('status', "'active'")},
                        ${colExpr('installation_date', 'NULL')},
                        ${colExpr('notes', 'NULL')},
                        ${colExpr('created_at', 'CURRENT_TIMESTAMP')},
                        ${colExpr('updated_at', 'CURRENT_TIMESTAMP')},
                        ${colExpr('polyline_geojson', 'NULL')},
                        ${colExpr('coordinates', 'NULL')},
                        ${colExpr('tube_core_mapping', 'NULL')}
                    FROM odp_connections
                `);
                await runQ('DROP TABLE odp_connections');
                await runQ('ALTER TABLE odp_connections_new RENAME TO odp_connections');
                await runQ('COMMIT');
                inTx = false;
                logger.info('Migrated odp_connections to support METRO, ROUTER, OLT, and ODP endpoints.');
            } catch (err) {
                if (inTx) {
                    try { await runQ('ROLLBACK'); } catch (_) { /* ignore */ }
                }
                logger.error('Failed migrating odp_connections for extended endpoints:', err);
                return false;
            } finally {
                try { await runQ('PRAGMA foreign_keys = ON'); } catch (_) { /* ignore */ }
            }
        } else {
            for (const c of ['from_router_id', 'from_metro_id', 'to_router_id', 'to_metro_id']) {
                if (!byName.has(c)) {
                    try { await runQ(`ALTER TABLE odp_connections ADD COLUMN ${c} INTEGER`); } catch (_) { /* ignore */ }
                }
            }
        }

        await runQ("CREATE UNIQUE INDEX IF NOT EXISTS idx_odp_conn_odp_unique ON odp_connections(from_odp_id, to_odp_id) WHERE from_type = 'ODP' AND to_type = 'ODP' AND from_odp_id IS NOT NULL AND to_odp_id IS NOT NULL");
        await runQ("CREATE UNIQUE INDEX IF NOT EXISTS idx_odp_conn_olt_odp_unique ON odp_connections(from_olt_id, to_odp_id) WHERE from_type = 'OLT' AND to_type = 'ODP' AND from_olt_id IS NOT NULL AND to_odp_id IS NOT NULL");
        await runQ("CREATE UNIQUE INDEX IF NOT EXISTS idx_odp_conn_odp_olt_unique ON odp_connections(from_odp_id, to_olt_id) WHERE from_type = 'ODP' AND to_type = 'OLT' AND from_odp_id IS NOT NULL AND to_olt_id IS NOT NULL");
        await runQ("CREATE UNIQUE INDEX IF NOT EXISTS idx_odp_conn_olt_olt_unique ON odp_connections(from_olt_id, to_olt_id) WHERE from_type = 'OLT' AND to_type = 'OLT' AND from_olt_id IS NOT NULL AND to_olt_id IS NOT NULL");
        return true;
    })();
}

function parseEndpointValue(rawVal) {
    const raw = String(rawVal || '').trim();
    if (!raw) return null;
    const mMetro = raw.match(/^METRO:(\d+)$/i);
    if (mMetro) return { type: 'METRO', id: Number(mMetro[1]), metro_id: Number(mMetro[1]), router_id: null, olt_id: null, odp_id: null };
    const mRouter = raw.match(/^ROUTER:(\d+)$/i);
    if (mRouter) return { type: 'ROUTER', id: Number(mRouter[1]), router_id: Number(mRouter[1]), metro_id: null, olt_id: null, odp_id: null };
    const mOlt = raw.match(/^OLT:(\d+)$/i);
    if (mOlt) return { type: 'OLT', id: Number(mOlt[1]), olt_id: Number(mOlt[1]), router_id: null, metro_id: null, odp_id: null };
    const mOdp = raw.match(/^ODP:(\d+)$/i);
    if (mOdp) return { type: 'ODP', id: Number(mOdp[1]), odp_id: Number(mOdp[1]), olt_id: null, router_id: null, metro_id: null };
    if (/^\d+$/.test(raw)) return { type: 'ODP', id: Number(raw), odp_id: Number(raw), olt_id: null, router_id: null, metro_id: null };
    return null;
}

function parseFromSource(body) {
    return parseEndpointValue(body && (body.from_source || body.from_odp_id));
}

function parseToTarget(body) {
    return parseEndpointValue(body && (body.to_target || body.to_odp_id));
}

const ODP_CONNECTIONS_SELECT = `
    SELECT oc.*,
           COALESCE(oc.from_type, 'ODP') as from_type,
           CASE COALESCE(oc.from_type, 'ODP')
               WHEN 'METRO' THEN 'METRO:' || oc.from_metro_id
               WHEN 'ROUTER' THEN 'ROUTER:' || oc.from_router_id
               WHEN 'OLT' THEN 'OLT:' || oc.from_olt_id
               ELSE 'ODP:' || oc.from_odp_id
           END as from_source_value,
           CASE COALESCE(oc.from_type, 'ODP')
               WHEN 'METRO' THEN COALESCE(from_metro.name, 'Metro #' || oc.from_metro_id)
               WHEN 'ROUTER' THEN COALESCE(from_router.name, 'MikroTik #' || oc.from_router_id)
               WHEN 'OLT' THEN COALESCE(from_olt.name, 'OLT #' || oc.from_olt_id)
               ELSE from_odp.name
           END as from_odp_name,
           CASE COALESCE(oc.from_type, 'ODP')
               WHEN 'METRO' THEN 'METRO-' || oc.from_metro_id
               WHEN 'ROUTER' THEN 'RTR-' || oc.from_router_id
               WHEN 'OLT' THEN 'OLT-' || oc.from_olt_id
               ELSE from_odp.code
           END as from_odp_code,
           from_olt.latitude as from_olt_latitude,
           from_olt.longitude as from_olt_longitude,
           COALESCE(oc.to_type, 'ODP') as to_type,
           CASE COALESCE(oc.to_type, 'ODP')
               WHEN 'METRO' THEN 'METRO:' || oc.to_metro_id
               WHEN 'ROUTER' THEN 'ROUTER:' || oc.to_router_id
               WHEN 'OLT' THEN 'OLT:' || oc.to_olt_id
               ELSE 'ODP:' || oc.to_odp_id
           END as to_target_value,
           CASE COALESCE(oc.to_type, 'ODP')
               WHEN 'METRO' THEN COALESCE(to_metro.name, 'Metro #' || oc.to_metro_id)
               WHEN 'ROUTER' THEN COALESCE(to_router.name, 'MikroTik #' || oc.to_router_id)
               WHEN 'OLT' THEN COALESCE(to_olt.name, 'OLT #' || oc.to_olt_id)
               ELSE to_odp.name
           END as to_odp_name,
           CASE COALESCE(oc.to_type, 'ODP')
               WHEN 'METRO' THEN 'METRO-' || oc.to_metro_id
               WHEN 'ROUTER' THEN 'RTR-' || oc.to_router_id
               WHEN 'OLT' THEN 'OLT-' || oc.to_olt_id
               ELSE to_odp.code
           END as to_odp_code,
           to_olt.latitude as to_olt_latitude,
           to_olt.longitude as to_olt_longitude
    FROM odp_connections oc
    LEFT JOIN odps from_odp ON oc.from_odp_id = from_odp.id
    LEFT JOIN olts from_olt ON oc.from_olt_id = from_olt.id
    LEFT JOIN routers from_router ON oc.from_router_id = from_router.id
    LEFT JOIN metro_sources from_metro ON oc.from_metro_id = from_metro.id
    LEFT JOIN odps to_odp ON oc.to_odp_id = to_odp.id
    LEFT JOIN olts to_olt ON oc.to_olt_id = to_olt.id
    LEFT JOIN routers to_router ON oc.to_router_id = to_router.id
    LEFT JOIN metro_sources to_metro ON oc.to_metro_id = to_metro.id
    WHERE (from_odp.id IS NOT NULL OR from_olt.id IS NOT NULL OR from_router.id IS NOT NULL OR from_metro.id IS NOT NULL)
      AND (to_odp.id IS NOT NULL OR to_olt.id IS NOT NULL OR to_router.id IS NOT NULL OR to_metro.id IS NOT NULL)
    ORDER BY oc.created_at DESC
`;

// ===== CABLE NETWORK DASHBOARD =====

// GET: Halaman utama Cable Network
router.get('/', adminAuth, getAppSettings, async (req, res) => {
    try {
        const db = getDatabase();
        
        // Ambil statistik umum
        const stats = await new Promise((resolve, reject) => {
            db.all(`
                SELECT 
                    (SELECT COUNT(*) FROM odps) as total_odps,
                    (SELECT COUNT(*) FROM odps WHERE status = 'active') as active_odps,
                    (SELECT COUNT(*) FROM odps WHERE status = 'maintenance') as maintenance_odps,
                    (SELECT COUNT(*) FROM cable_routes) as total_cables,
                    (SELECT COUNT(*) FROM cable_routes WHERE status = 'connected') as connected_cables,
                    (SELECT COUNT(*) FROM customers WHERE latitude IS NOT NULL AND longitude IS NOT NULL) as mapped_customers
            `, (err, rows) => {
                if (err) reject(err);
                else resolve(rows[0]);
            });
        });

        // Ambil ODP terbaru
        const recentODPs = await new Promise((resolve, reject) => {
            db.all(`
                SELECT * FROM odps 
                ORDER BY created_at DESC 
                LIMIT 5
            `, (err, rows) => {
                if (err) reject(err);
                else resolve(rows);
            });
        });

        // Ambil cable routes terbaru
        const recentCables = await new Promise((resolve, reject) => {
            db.all(`
                SELECT cr.*, c.name as customer_name, c.phone as customer_phone
                FROM cable_routes cr
                LEFT JOIN customers c ON cr.customer_id = c.id
                ORDER BY cr.created_at DESC 
                LIMIT 5
            `, (err, rows) => {
                if (err) reject(err);
                else resolve(rows);
            });
        });

        db.close();

        res.render('admin/network/cable-dashboard', {
            title: 'Cable Network Dashboard',
            page: 'cable-network',
            stats,
            recentODPs,
            recentCables,
            appSettings: req.appSettings,
            versionInfo: getVersionInfo(),
            versionBadge: getVersionBadge()
        });

    } catch (error) {
        logger.error('Error loading cable network dashboard:', error);
        res.status(500).render('error', { 
            error: 'Failed to load cable network dashboard',
            appSettings: req.appSettings 
        });
    }
});

// ===== ODP MANAGEMENT =====

// GET: Halaman ODP Management
router.get('/odp', adminAuth, getAppSettings, async (req, res) => {
    try {
        const db = getDatabase();
        
        // Ambil data ODP dengan statistik, parent ODP, coverage area, dan host customer (untuk Splitter 1:2)
        const odps = await new Promise((resolve, reject) => {
            db.all(`
                SELECT o.*, 
                       p.name as parent_name,
                       p.code as parent_code,
                       ca.name as coverage_area_name,
                       ca.code as coverage_area_code,
                       hc.name as host_customer_name,
                       hc.phone as host_customer_phone,
                       COUNT(CASE WHEN cr.customer_id IS NOT NULL THEN cr.id END) as connected_customers,
                       COUNT(CASE WHEN cr.status = 'connected' AND cr.customer_id IS NOT NULL THEN 1 END) as active_connections
                FROM odps o
                LEFT JOIN odps p ON o.parent_odp_id = p.id
                LEFT JOIN coverage_areas ca ON o.coverage_area_id = ca.id
                LEFT JOIN customers hc ON o.host_customer_id = hc.id
                LEFT JOIN cable_routes cr ON o.id = cr.odp_id
                GROUP BY o.id
                ORDER BY o.name
            `, [], (err, rows) => {
                if (err) reject(err);
                else resolve(rows);
            });
        });

        // Ambil daftar coverage area untuk filter & form tambah/edit ODP/ODC
        const coverageAreas = await new Promise((resolve) => {
            db.all('SELECT id, name, code FROM coverage_areas ORDER BY name ASC', [], (err, rows) => {
                resolve(err ? [] : (rows || []));
            });
        });

        // Ambil daftar pelanggan ringan untuk pilihan lokasi host Splitter 1:2
        const customersList = await new Promise((resolve) => {
            db.all('SELECT id, name, phone, address, latitude, longitude, coverage_area_id, odp_id FROM customers ORDER BY name ASC', [], (err, rows) => {
                resolve(err ? [] : (rows || []));
            });
        });

        // Ambil data parent ODP untuk dropdown (hanya ODP yang tidak memiliki parent)
        const parentOdps = await new Promise((resolve, reject) => {
            db.all(`
                SELECT id, name, code, capacity, used_ports, status
                FROM odps 
                WHERE parent_odp_id IS NULL AND status = 'active'
                ORDER BY name
            `, [], (err, rows) => {
                if (err) reject(err);
                else resolve(rows);
            });
        });

        // Ambil data OLT untuk dropdown uplink source
        const olts = await new Promise((resolve, reject) => {
            db.all('SELECT id, name FROM olts ORDER BY name', [], (err, rows) => {
                if (err) reject(err);
                else resolve(rows);
            });
        });

        // Ambil data ODC (ODP type ODC) untuk dropdown uplink source
        const odcs = await new Promise((resolve, reject) => {
            db.all('SELECT id, name, code FROM odps WHERE type = "ODC" ORDER BY name', [], (err, rows) => {
                if (err) reject(err);
                else resolve(rows);
            });
        });
        
        db.close();
        
        res.render('admin/network/odp', {
            title: 'ODP Management',
            page: 'cable-network-odp',
            appSettings: req.appSettings,
            odps: odps,
            parentOdps: parentOdps,
            olts: olts,
            odcs: odcs,
            coverageAreas: coverageAreas,
            customersList: customersList,
            versionInfo: getVersionInfo(),
            versionBadge: getVersionBadge()
        });
    } catch (error) {
        logger.error('Error loading ODP page:', error);
        res.status(500).render('error', {
            message: 'Error loading ODP page',
            error: error.message,
            appSettings: req.appSettings
        });
    }
});

// POST: Tambah ODP baru
router.post('/odp', adminAuth, async (req, res) => {
    try {
        const { 
            name, code, parent_odp_id, coverage_area_id, host_customer_id, latitude, longitude, address, capacity, status, notes,
            enable_connection, from_odp_id, connection_type, cable_capacity, connection_status, connection_notes, cable_length,
            uplink_source, core_in, tube_in, splitter_type, splitter_ratio, input_attenuation, type
        } = req.body;
        const parsedAreaId = coverage_area_id !== undefined && coverage_area_id !== null && String(coverage_area_id).trim() !== ''
            ? Number(coverage_area_id) || null
            : null;
        const parsedHostCustId = host_customer_id !== undefined && host_customer_id !== null && String(host_customer_id).trim() !== ''
            ? Number(host_customer_id) || null
            : null;
        
        // Validasi input
        if (!name || !code || !latitude || !longitude) {
            return res.status(400).json({
                success: false,
                message: 'Nama, kode, latitude, dan longitude wajib diisi'
            });
        }
        
        // Validasi koordinat
        if (!CableNetworkUtils.validateODPCoordinates(parseFloat(latitude), parseFloat(longitude))) {
            return res.status(400).json({
                success: false,
                message: 'Koordinat tidak valid'
            });
        }
        
        const db = getDatabase();
        
        // Cek apakah kode sudah ada
        const existingODP = await new Promise((resolve, reject) => {
            db.get('SELECT id FROM odps WHERE code = ?', [code], (err, row) => {
                if (err) reject(err);
                else resolve(row);
            });
        });
        
        if (existingODP) {
            db.close();
            return res.status(400).json({
                success: false,
                message: 'Kode ODP sudah digunakan'
            });
        }
        
        // Insert ODP baru
        const newODPId = await new Promise((resolve, reject) => {
            db.run(`
                INSERT INTO odps (
                    name, code, parent_odp_id, coverage_area_id, host_customer_id, latitude, longitude, address, capacity, status, notes,
                    uplink_source, core_in, tube_in, splitter_type, splitter_ratio, input_attenuation, type
                )
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            `, [
                name, code, parent_odp_id || null, parsedAreaId, parsedHostCustId, latitude, longitude, address, capacity || 64, status || 'active', notes,
                uplink_source, core_in, tube_in, splitter_type, splitter_ratio, input_attenuation, type || 'ODP'
            ], function(err) {
                if (err) reject(err);
                else resolve(this.lastID);
            });
        });
        
        // Jika ada koneksi ODP yang diaktifkan
        if (enable_connection && from_odp_id) {
            try {
                // Validasi ODP sumber ada
                const sourceODP = await new Promise((resolve, reject) => {
                    db.get('SELECT id, name, code FROM odps WHERE id = ?', [from_odp_id], (err, row) => {
                        if (err) reject(err);
                        else resolve(row);
                    });
                });
                
                if (!sourceODP) {
                    throw new Error('ODP sumber tidak ditemukan');
                }
                
                // Cek apakah koneksi sudah ada
                const existingConnection = await new Promise((resolve, reject) => {
                    db.get(`
                        SELECT id FROM odp_connections 
                        WHERE (from_odp_id = ? AND to_odp_id = ?) OR (from_odp_id = ? AND to_odp_id = ?)
                    `, [from_odp_id, newODPId, newODPId, from_odp_id], (err, row) => {
                        if (err) reject(err);
                        else resolve(row);
                    });
                });
                
                if (existingConnection) {
                    logger.warn(`Connection already exists between ODP ${from_odp_id} and ${newODPId}`);
                } else {
                    // Insert koneksi ODP
                    await new Promise((resolve, reject) => {
                        db.run(`
                            INSERT INTO odp_connections (from_odp_id, to_odp_id, connection_type, cable_length, cable_capacity, status, notes)
                            VALUES (?, ?, ?, ?, ?, ?, ?)
                        `, [
                            from_odp_id, 
                            newODPId, 
                            connection_type || 'fiber', 
                            cable_length || null, 
                            cable_capacity || '1G', 
                            connection_status || 'active', 
                            connection_notes || `Auto-created connection from ${sourceODP.name} to ${name}`
                        ], function(err) {
                            if (err) reject(err);
                            else resolve(this.lastID);
                        });
                    });
                    
                    logger.info(`ODP connection created: ${sourceODP.name} (${sourceODP.code}) -> ${name} (${code})`);
                }
            } catch (connectionError) {
                logger.error('Error creating ODP connection:', connectionError);
                // Jangan gagal seluruh proses jika koneksi gagal
            }
        }
        
        // Ambil data lengkap ODP baru (dengan parent_name, coverage_area_name, & host_customer_name) untuk update UI tanpa reload
        const createdODP = await new Promise((resolve) => {
            db.get(`
                SELECT o.*,
                       p.name as parent_name,
                       p.code as parent_code,
                       ca.name as coverage_area_name,
                       ca.code as coverage_area_code,
                       hc.name as host_customer_name,
                       hc.phone as host_customer_phone,
                       0 as connected_customers,
                       0 as active_connections
                FROM odps o
                LEFT JOIN odps p ON o.parent_odp_id = p.id
                LEFT JOIN coverage_areas ca ON o.coverage_area_id = ca.id
                LEFT JOIN customers hc ON o.host_customer_id = hc.id
                WHERE o.id = ?
            `, [newODPId], (err, row) => resolve(err ? null : row));
        });

        // Save splicing plan if provided
        if (req.body.splicing && Array.isArray(req.body.splicing)) {
            const splicingData = req.body.splicing;
            const splicingDb = getDatabase();
            splicingDb.serialize(() => {
                const stmt = splicingDb.prepare(`
                    INSERT INTO odp_splicing (odp_id, core_number, color, status, notes)
                    VALUES (?, ?, ?, ?, ?)
                `);
                splicingData.forEach(item => {
                    if (item.status) {
                        stmt.run(newODPId, item.core_number, item.color, item.status, item.notes || '');
                    }
                });
                stmt.finalize();
                splicingDb.close();
            });
            db.close();
        } else {
            db.close();
        }
        
        invalidateMapCache();
        res.json({
            success: true,
            message: 'ODP berhasil ditambahkan' + (enable_connection ? ' dengan koneksi kabel' : ''),
            data: createdODP || { id: newODPId }
        });
        
    } catch (error) {
        logger.error('Error adding ODP:', error);
        res.status(500).json({
            success: false,
            message: 'Gagal menambahkan ODP'
        });
    }
});

// PUT: Update ODP
router.put('/odp/:id', adminAuth, async (req, res) => {
    try {
        const { id } = req.params;
        const { 
            name, code, parent_odp_id, coverage_area_id, host_customer_id, latitude, longitude, address, capacity, status, notes,
            uplink_source, core_in, tube_in, splitter_type, splitter_ratio, input_attenuation, type
        } = req.body;
        const parsedAreaId = coverage_area_id !== undefined && coverage_area_id !== null && String(coverage_area_id).trim() !== ''
            ? Number(coverage_area_id) || null
            : null;
        const parsedHostCustId = host_customer_id !== undefined && host_customer_id !== null && String(host_customer_id).trim() !== ''
            ? Number(host_customer_id) || null
            : null;
        
        // Log data yang diterima
        console.log('Updating ODP ID:', id);
        console.log('Received data:', { 
            name, code, parent_odp_id, latitude, longitude, address, capacity, status, notes,
            uplink_source, core_in, tube_in, splitter_type, splitter_ratio, input_attenuation, type
        });
        
        const db = getDatabase();
        
        // Cek apakah ODP ada sebelum update
        const existingODP = await new Promise((resolve, reject) => {
            db.get('SELECT * FROM odps WHERE id = ?', [id], (err, row) => {
                if (err) reject(err);
                else resolve(row);
            });
        });
        
        if (!existingODP) {
            db.close();
            return res.status(404).json({
                success: false,
                message: 'ODP tidak ditemukan'
            });
        }
        
        console.log('Existing ODP before update:', existingODP);
        
        const result = await new Promise((resolve, reject) => {
            db.run(`
                UPDATE odps 
                SET name = ?, code = ?, parent_odp_id = ?, coverage_area_id = ?, host_customer_id = ?, latitude = ?, longitude = ?, address = ?, 
                    capacity = ?, status = ?, notes = ?, 
                    uplink_source = ?, core_in = ?, tube_in = ?, splitter_type = ?, 
                    splitter_ratio = ?, input_attenuation = ?, type = ?,
                    updated_at = CURRENT_TIMESTAMP
                WHERE id = ?
            `, [
                name, code, parent_odp_id || null, parsedAreaId, parsedHostCustId, latitude, longitude, address, capacity, status || 'active', notes, 
                uplink_source, core_in, tube_in, splitter_type, splitter_ratio, input_attenuation, type || 'ODP',
                id
            ], function(err) {
                if (err) reject(err);
                else resolve(this.changes);
            });
        });
        
        console.log('Update result:', result);
        
        // Verifikasi data setelah update (lengkap dengan join parent, coverage area, host customer, & hitungan klien)
        const updatedODP = await new Promise((resolve, reject) => {
            db.get(`
                SELECT o.*,
                       p.name as parent_name,
                       p.code as parent_code,
                       ca.name as coverage_area_name,
                       ca.code as coverage_area_code,
                       hc.name as host_customer_name,
                       hc.phone as host_customer_phone,
                       COUNT(CASE WHEN cr.customer_id IS NOT NULL THEN cr.id END) as connected_customers,
                       COUNT(CASE WHEN cr.status = 'connected' AND cr.customer_id IS NOT NULL THEN 1 END) as active_connections
                FROM odps o
                LEFT JOIN odps p ON o.parent_odp_id = p.id
                LEFT JOIN coverage_areas ca ON o.coverage_area_id = ca.id
                LEFT JOIN customers hc ON o.host_customer_id = hc.id
                LEFT JOIN cable_routes cr ON o.id = cr.odp_id
                WHERE o.id = ?
                GROUP BY o.id
            `, [id], (err, row) => {
                if (err) reject(err);
                else resolve(row);
            });
        });
        
        console.log('ODP after update:', updatedODP);
        
        // Update splicing plan if provided
        if (req.body.splicing && Array.isArray(req.body.splicing)) {
            const splicingData = req.body.splicing;
            const splicingDb = getDatabase();
            splicingDb.serialize(() => {
                splicingDb.run('DELETE FROM odp_splicing WHERE odp_id = ?', [id]);
                const stmt = splicingDb.prepare(`
                    INSERT INTO odp_splicing (odp_id, core_number, color, status, notes)
                    VALUES (?, ?, ?, ?, ?)
                `);
                splicingData.forEach(item => {
                    if (item.status) {
                        stmt.run(id, item.core_number, item.color, item.status, item.notes || '');
                    }
                });
                stmt.finalize();
                splicingDb.close();
            });
        } else {
            db.close();
        }
        
        invalidateMapCache();
        res.json({
            success: true,
            message: 'ODP berhasil diperbarui',
            data: updatedODP
        });
        
    } catch (error) {
        logger.error('Error updating ODP:', error);
        console.error('Error updating ODP:', error);
        res.status(500).json({
            success: false,
            message: 'Gagal memperbarui ODP'
        });
    }
});

// DELETE: Hapus ODP
router.delete('/odp/:id', adminAuth, async (req, res) => {
    try {
        const { id } = req.params;
        
        const db = getDatabase();
        
        // Enable foreign keys untuk cascade delete
        await new Promise((resolve, reject) => {
            db.run("PRAGMA foreign_keys = ON", (err) => {
                if (err) reject(err);
                else resolve();
            });
        });
        
        // Cek apakah ODP ada
        const existingODP = await new Promise((resolve, reject) => {
            db.get('SELECT * FROM odps WHERE id = ?', [id], (err, row) => {
                if (err) reject(err);
                else resolve(row);
            });
        });
        
        if (!existingODP) {
            db.close();
            return res.status(404).json({
                success: false,
                message: 'ODP tidak ditemukan'
            });
        }
        
        // Hapus ODP
        const result = await new Promise((resolve, reject) => {
            db.serialize(() => {
                db.run('BEGIN TRANSACTION');
                
                // 1. Reset ODP info di customers yang terhubung ke ODP ini
                db.run(`
                    UPDATE customers 
                    SET odp_id = NULL, port_number = NULL, onu_sn = NULL 
                    WHERE id IN (SELECT customer_id FROM cable_routes WHERE odp_id = ?)
                `, [id]);
                
                // 2. Hapus ODP (cable_routes & odp_splicing akan terhapus otomatis karena cascade delete)
                db.run('DELETE FROM odps WHERE id = ?', [id], function(err) {
                    if (err) {
                        db.run('ROLLBACK');
                        reject(err);
                    } else {
                        db.run('COMMIT');
                        resolve(this.changes);
                    }
                });
            });
        });
        
        db.close();
        
        invalidateMapCache();
        res.json({
            success: true,
            message: `ODP "${existingODP.name}" berhasil dihapus. Semua kabel yang terhubung juga terhapus.`
        });
        
    } catch (error) {
        logger.error('Error deleting ODP:', error);
        res.status(500).json({
            success: false,
            message: 'Gagal menghapus ODP'
        });
    }
});

// GET: Export ODP Excel
router.get('/odp/export', adminAuth, async (req, res) => {
    try {
        const db = getDatabase();
        const odps = await new Promise((resolve, reject) => {
            db.all(`SELECT o.*, p.name as parent_name FROM odps o LEFT JOIN odps p ON o.parent_odp_id = p.id ORDER BY o.name`, [], (err, rows) => {
                if (err) reject(err);
                else resolve(rows);
            });
        });
        db.close();

        const workbook = new ExcelJS.Workbook();
        const worksheet = workbook.addWorksheet('Data ODP');

        worksheet.columns = [
            { header: 'Nama ODP', key: 'name', width: 20 },
            { header: 'Kode ODP', key: 'code', width: 20 },
            { header: 'Kapasitas', key: 'capacity', width: 10 },
            { header: 'Status', key: 'status', width: 15 },
            { header: 'Latitude', key: 'latitude', width: 15 },
            { header: 'Longitude', key: 'longitude', width: 15 },
            { header: 'Alamat', key: 'address', width: 30 },
            { header: 'Type', key: 'type', width: 10 },
            { header: 'Uplink Source', key: 'uplink_source', width: 20 },
            { header: 'Parent ODP Name', key: 'parent_name', width: 20 },
            { header: 'Catatan', key: 'notes', width: 30 }
        ];

        odps.forEach(odp => worksheet.addRow(odp));

        res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
        res.setHeader('Content-Disposition', 'attachment; filename=' + 'data_odp.xlsx');

        await workbook.xlsx.write(res);
        res.end();
    } catch (error) {
        logger.error('Error exporting ODP:', error);
        res.status(500).json({ success: false, message: 'Gagal export data ODP' });
    }
});

// POST: Import ODP Excel
router.post('/odp/import', adminAuth, upload.single('excelFile'), async (req, res) => {
    if (!req.file) {
        return res.status(400).json({ success: false, message: 'File tidak ditemukan' });
    }

    try {
        const db = getDatabase();
        const workbook = new ExcelJS.Workbook();
        await workbook.xlsx.readFile(req.file.path);
        const worksheet = workbook.getWorksheet(1);
        
        let countImported = 0;

        await new Promise((resolve, reject) => {
            db.serialize(async () => {
                db.run('BEGIN TRANSACTION');
                const stmt = db.prepare(`
                    INSERT INTO odps (name, code, capacity, status, latitude, longitude, address, type, uplink_source, notes) 
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    ON CONFLICT(code) DO UPDATE SET 
                        name=excluded.name, capacity=excluded.capacity, status=excluded.status, 
                        latitude=excluded.latitude, longitude=excluded.longitude, address=excluded.address, 
                        type=excluded.type, uplink_source=excluded.uplink_source, notes=excluded.notes
                `);
                
                try {
                    // Skip header row
                    for (let i = 2; i <= worksheet.rowCount; i++) {
                        const row = worksheet.getRow(i);
                        const name = row.getCell(1).value;
                        const code = row.getCell(2).value;
                        if (!name || !code) continue; // Skip invalid rows
                        
                        const capacity = row.getCell(3).value || 64;
                        const status = row.getCell(4).value || 'active';
                        const latitude = row.getCell(5).value || 0;
                        const longitude = row.getCell(6).value || 0;
                        const address = row.getCell(7).value || '';
                        const type = row.getCell(8).value || 'ODP';
                        const uplink_source = row.getCell(9).value || '';
                        const notes = row.getCell(11).value || '';

                        await new Promise((resolveStmt, rejectStmt) => {
                            stmt.run([name, code, capacity, status, latitude, longitude, address, type, uplink_source, notes], function(err) {
                                if (err) return rejectStmt(err);
                                if (this.changes > 0) countImported++;
                                resolveStmt();
                            });
                        });
                    }
                    
                    stmt.finalize();
                    db.run('COMMIT');
                    resolve();
                } catch (err) {
                    db.run('ROLLBACK');
                    reject(err);
                }
            });
        });

        db.close();
        if (fs.existsSync(req.file.path)) fs.unlinkSync(req.file.path);

        res.json({ success: true, message: `Berhasil import/update ${countImported} ODP.` });
    } catch (error) {
        logger.error('Error importing ODP:', error);
        if (req.file && fs.existsSync(req.file.path)) fs.unlinkSync(req.file.path);
        res.status(500).json({ success: false, message: 'Gagal import data ODP: ' + error.message });
    }
});

// ===== CABLE ROUTE MANAGEMENT =====

// GET: Halaman Cable Route Management
router.get('/cables', adminAuth, getAppSettings, async (req, res) => {
    try {
        const db = getDatabase();
        
        // Ambil data cable routes dengan detail customer dan ODP
        const cableRoutes = await new Promise((resolve, reject) => {
            db.all(`
                SELECT cr.*, 
                       c.name as customer_name, c.phone as customer_phone, c.address as customer_address,
                       c.latitude as customer_latitude, c.longitude as customer_longitude,
                       c.coverage_area_id as customer_area_id,
                       o.name as odp_name, o.code as odp_code, o.type as odp_type,
                       o.latitude as odp_latitude, o.longitude as odp_longitude,
                       o.coverage_area_id as odp_area_id
                FROM cable_routes cr
                JOIN customers c ON cr.customer_id = c.id
                JOIN odps o ON cr.odp_id = o.id
                ORDER BY cr.created_at DESC
            `, [], (err, rows) => {
                if (err) reject(err);
                else resolve(rows);
            });
        });
        
        // Ambil data ODP/ODC aktif beserta coverage area
        const odps = await new Promise((resolve, reject) => {
            db.all(`
                SELECT o.*, ca.name as coverage_area_name
                FROM odps o
                LEFT JOIN coverage_areas ca ON o.coverage_area_id = ca.id
                WHERE o.status = 'active'
                ORDER BY o.name
            `, [], (err, rows) => {
                if (err) reject(err);
                else resolve(rows);
            });
        });
        
        // Ambil data customers tanpa cable route (beserta nama coverage area)
        const customersWithoutCable = await new Promise((resolve, reject) => {
            db.all(`
                SELECT c.id, c.name, c.phone, c.address, c.latitude, c.longitude, c.coverage_area_id,
                       ca.name as coverage_area_name
                FROM customers c
                LEFT JOIN cable_routes cr ON c.id = cr.customer_id
                LEFT JOIN coverage_areas ca ON c.coverage_area_id = ca.id
                WHERE cr.id IS NULL AND c.latitude IS NOT NULL AND c.longitude IS NOT NULL
                ORDER BY c.name
            `, [], (err, rows) => {
                if (err) reject(err);
                else resolve(rows);
            });
        });

        const coverageAreas = await new Promise((resolve) => {
            db.all('SELECT id, name, code FROM coverage_areas ORDER BY name ASC', [], (err, rows) => {
                resolve(err ? [] : (rows || []));
            });
        });
        
        db.close();
        
        res.render('admin/network/cables', {
            title: 'Cable Route Management',
            page: 'cable-network-cables',
            appSettings: req.appSettings,
            cableRoutes: cableRoutes,
            odps: odps,
            customersWithoutCable: customersWithoutCable,
            coverageAreas: coverageAreas,
            versionInfo: getVersionInfo(),
            versionBadge: getVersionBadge()
        });
    } catch (error) {
        logger.error('Error loading cable routes page:', error);
        res.status(500).render('error', {
            message: 'Error loading cable routes page',
            error: error.message,
            appSettings: req.appSettings
        });
    }
});

// POST: Tambah Cable Route
router.post('/cables', adminAuth, async (req, res) => {
    try {
        const { 
            customer_id, odp_id, cable_length, cable_type, port_number, notes,
            odp_attenuation, house_attenuation, connector_type, ont_sn
        } = req.body;
        
        // Validasi input
        if (!customer_id || !odp_id) {
            return res.status(400).json({
                success: false,
                message: 'Customer dan ODP wajib dipilih'
            });
        }
        
        const db = getDatabase();
        
        // Cek apakah customer sudah punya cable route
        const existingRoute = await new Promise((resolve, reject) => {
            db.get('SELECT id FROM cable_routes WHERE customer_id = ?', [customer_id], (err, row) => {
                if (err) reject(err);
                else resolve(row);
            });
        });
        
        if (existingRoute) {
            db.close();
            return res.status(400).json({
                success: false,
                message: 'Customer sudah memiliki jalur kabel'
            });
        }
        
        // Hitung panjang kabel otomatis jika tidak diisi
        let calculatedLength = cable_length;
        if (!cable_length) {
            const customer = await new Promise((resolve, reject) => {
                db.get('SELECT latitude, longitude FROM customers WHERE id = ?', [customer_id], (err, row) => {
                    if (err) reject(err);
                    else resolve(row);
                });
            });
            
            const odp = await new Promise((resolve, reject) => {
                db.get('SELECT latitude, longitude FROM odps WHERE id = ?', [odp_id], (err, row) => {
                    if (err) reject(err);
                    else resolve(row);
                });
            });
            
            if (customer && odp) {
                calculatedLength = CableNetworkUtils.calculateCableDistance(
                    { latitude: customer.latitude, longitude: customer.longitude },
                    { latitude: odp.latitude, longitude: odp.longitude }
                );
            }
        }
        
        // Insert cable route
        const cableId = await new Promise((resolve, reject) => {
            db.run(`
                INSERT INTO cable_routes (
                    customer_id, odp_id, cable_length, cable_type, port_number, notes,
                    odp_attenuation, house_attenuation, connector_type, ont_sn
                )
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            `, [
                customer_id, odp_id, calculatedLength, cable_type || 'Fiber Optic', port_number, notes,
                odp_attenuation, house_attenuation, connector_type, ont_sn
            ], function(err) {
                if (err) reject(err);
                else resolve(this.lastID);
            });
        });

        // SYNC: Update ODP info in customers table
        await new Promise((resolve, reject) => {
            db.run(`
                UPDATE customers 
                SET odp_id = ?, port_number = ?, onu_sn = ?
                WHERE id = ?
            `, [odp_id, port_number, ont_sn, customer_id], (err) => {
                if (err) reject(err);
                else resolve();
            });
        });

        // Ambil baris lengkap cable route untuk update peta & tabel tanpa reload
        const createdRoute = await new Promise((resolve) => {
            db.get(`
                SELECT cr.*,
                       c.name as customer_name, c.phone as customer_phone, c.address as customer_address,
                       c.latitude as customer_latitude, c.longitude as customer_longitude,
                       c.coverage_area_id as customer_area_id,
                       o.name as odp_name, o.code as odp_code, o.type as odp_type,
                       o.latitude as odp_latitude, o.longitude as odp_longitude,
                       o.coverage_area_id as odp_area_id
                FROM cable_routes cr
                JOIN customers c ON cr.customer_id = c.id
                JOIN odps o ON cr.odp_id = o.id
                WHERE cr.id = ?
            `, [cableId], (err, row) => resolve(err ? null : row));
        });
        
        db.close();
        
        invalidateMapCache();
        res.json({
            success: true,
            message: 'Jalur kabel berhasil ditambahkan dan disinkronkan ke pelanggan',
            data: createdRoute || { 
                id: cableId,
                cable_length: calculatedLength
            }
        });
        
    } catch (error) {
        logger.error('Error adding cable route:', error);
        res.status(500).json({
            success: false,
            message: 'Gagal menambahkan jalur kabel'
        });
    }
});

// PUT: Update Cable Route Status
router.put('/cables/:id/status', adminAuth, async (req, res) => {
    try {
        const { id } = req.params;
        const { status, notes } = req.body;
        
        const db = getDatabase();
        
        await new Promise((resolve, reject) => {
            db.run(`
                UPDATE cable_routes 
                SET status = ?, notes = ?, updated_at = CURRENT_TIMESTAMP
                WHERE id = ?
            `, [status, notes, id], function(err) {
                if (err) reject(err);
                else resolve(this.changes);
            });
        });
        
        db.close();
        
        invalidateMapCache();
        res.json({
            success: true,
            message: 'Status kabel berhasil diperbarui'
        });
        
    } catch (error) {
        logger.error('Error updating cable status:', error);
        res.status(500).json({
            success: false,
            message: 'Gagal memperbarui status kabel'
        });
    }
});

// PUT: Update Cable Route
router.put('/cables/:id', adminAuth, async (req, res) => {
    try {
        const { id } = req.params;
        const { 
            cable_type, cable_length, port_number, status, notes,
            odp_attenuation, house_attenuation, connector_type, ont_sn
        } = req.body;
        
        // Log data yang diterima
        console.log('Updating Cable Route ID:', id);
        console.log('Received data:', { 
            cable_type, cable_length, port_number, status, notes,
            odp_attenuation, house_attenuation, connector_type, ont_sn
        });
        
        const db = getDatabase();
        
        // Cek apakah cable route ada sebelum update
        const existingCable = await new Promise((resolve, reject) => {
            db.get('SELECT * FROM cable_routes WHERE id = ?', [id], (err, row) => {
                if (err) reject(err);
                else resolve(row);
            });
        });
        
        if (!existingCable) {
            db.close();
            return res.status(404).json({
                success: false,
                message: 'Cable route tidak ditemukan'
            });
        }
        
        console.log('Existing cable route before update:', existingCable);
        
        const result = await new Promise((resolve, reject) => {
            db.run(`
                UPDATE cable_routes 
                SET cable_type = ?, cable_length = ?, port_number = ?, status = ?, notes = ?, 
                    odp_attenuation = ?, house_attenuation = ?, connector_type = ?, ont_sn = ?,
                    updated_at = CURRENT_TIMESTAMP
                WHERE id = ?
            `, [
                cable_type, cable_length, port_number, status || 'connected', notes, 
                odp_attenuation, house_attenuation, connector_type, ont_sn,
                id
            ], function(err) {
                if (err) reject(err);
                else resolve(this.changes);
            });
        });
        
        console.log('Update result:', result);
        
        // SYNC: Update ODP info in customers table
        await new Promise((resolve, reject) => {
            db.run(`
                UPDATE customers 
                SET odp_id = ?, port_number = ?, onu_sn = ?
                WHERE id = ?
            `, [existingCable.odp_id, port_number, ont_sn, existingCable.customer_id], (err) => {
                if (err) reject(err);
                else resolve();
            });
        });

        // Verifikasi data setelah update (lengkap untuk update peta & tabel tanpa reload)
        const updatedCable = await new Promise((resolve, reject) => {
            db.get(`
                SELECT cr.*,
                       c.name as customer_name, c.phone as customer_phone, c.address as customer_address,
                       c.latitude as customer_latitude, c.longitude as customer_longitude,
                       c.coverage_area_id as customer_area_id,
                       o.name as odp_name, o.code as odp_code, o.type as odp_type,
                       o.latitude as odp_latitude, o.longitude as odp_longitude,
                       o.coverage_area_id as odp_area_id
                FROM cable_routes cr
                JOIN customers c ON cr.customer_id = c.id
                JOIN odps o ON cr.odp_id = o.id
                WHERE cr.id = ?
            `, [id], (err, row) => {
                if (err) reject(err);
                else resolve(row);
            });
        });
        
        db.close();
        
        invalidateMapCache();
        res.json({
            success: true,
            message: 'Cable route berhasil diperbarui dan disinkronkan',
            data: updatedCable
        });
        
    } catch (error) {
        logger.error('Error updating cable route:', error);
        res.status(500).json({ success: false, message: 'Gagal memperbarui cable route' });
    }
});

// DELETE: Hapus Jalur Kabel & Reset Customer ODP Info
router.delete('/cables/:id', adminAuth, async (req, res) => {
    try {
        const { id } = req.params;
        const db = getDatabase();
        
        // Ambil info customer_id dulu sebelum dihapus
        const cable = await new Promise((resolve, reject) => {
            db.get('SELECT customer_id FROM cable_routes WHERE id = ?', [id], (err, row) => {
                if (err) reject(err);
                else resolve(row);
            });
        });

        if (!cable) {
            db.close();
            return res.status(404).json({ success: false, message: 'Jalur kabel tidak ditemukan' });
        }

        // Jalankan transaksi
        await new Promise((resolve, reject) => {
            db.serialize(() => {
                db.run('BEGIN TRANSACTION');
                
                // 1. Hapus dari cable_routes
                db.run('DELETE FROM cable_routes WHERE id = ?', [id]);
                
                // 2. Reset ODP info di customers
                db.run(`
                    UPDATE customers 
                    SET odp_id = NULL, port_number = NULL, onu_sn = NULL 
                    WHERE id = ?
                `, [cable.customer_id]);
                
                db.run('COMMIT', (err) => {
                    if (err) reject(err);
                    else resolve();
                });
            });
        });

        db.close();
        invalidateMapCache();
        res.json({ success: true, message: 'Jalur kabel berhasil dihapus dan data pelanggan di-reset' });
        
    } catch (error) {
        logger.error('Error deleting cable route:', error);
        res.status(500).json({ success: false, message: 'Gagal menghapus jalur kabel' });
    }
});

// GET: Export Cable Routes Excel
router.get('/cables/export', adminAuth, async (req, res) => {
    try {
        const db = getDatabase();
        const cables = await new Promise((resolve, reject) => {
            db.all(`
                SELECT cr.*, c.name as customer_name, c.pppoe_username, o.name as odp_name, o.code as odp_code
                FROM cable_routes cr
                JOIN customers c ON cr.customer_id = c.id
                JOIN odps o ON cr.odp_id = o.id
                ORDER BY cr.created_at DESC
            `, [], (err, rows) => {
                if (err) reject(err);
                else resolve(rows);
            });
        });
        db.close();

        const workbook = new ExcelJS.Workbook();
        const worksheet = workbook.addWorksheet('Data Kabel Pelanggan');

        worksheet.columns = [
            { header: 'Nama Pelanggan', key: 'customer_name', width: 25 },
            { header: 'PPPoE Username', key: 'pppoe_username', width: 20 },
            { header: 'Nama ODP', key: 'odp_name', width: 20 },
            { header: 'Kode ODP', key: 'odp_code', width: 20 },
            { header: 'Panjang Kabel (m)', key: 'cable_length', width: 15 },
            { header: 'Tipe Kabel', key: 'cable_type', width: 15 },
            { header: 'Port ODP', key: 'port_number', width: 10 },
            { header: 'Status', key: 'status', width: 15 },
            { header: 'ONT SN', key: 'ont_sn', width: 20 },
            { header: 'Redaman ODP', key: 'odp_attenuation', width: 15 },
            { header: 'Redaman Rumah', key: 'house_attenuation', width: 15 },
            { header: 'Tipe Konektor', key: 'connector_type', width: 15 },
            { header: 'Catatan', key: 'notes', width: 30 }
        ];

        cables.forEach(cable => worksheet.addRow(cable));

        res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
        res.setHeader('Content-Disposition', 'attachment; filename=' + 'data_kabel_pelanggan.xlsx');

        await workbook.xlsx.write(res);
        res.end();
    } catch (error) {
        logger.error('Error exporting cables:', error);
        res.status(500).json({ success: false, message: 'Gagal export data kabel' });
    }
});

// POST: Import Cable Routes Excel
router.post('/cables/import', adminAuth, upload.single('excelFile'), async (req, res) => {
    if (!req.file) {
        return res.status(400).json({ success: false, message: 'File tidak ditemukan' });
    }

    try {
        const db = getDatabase();
        const workbook = new ExcelJS.Workbook();
        await workbook.xlsx.readFile(req.file.path);
        const worksheet = workbook.getWorksheet(1);
        
        let countProcessed = 0;

        // Gunakan transaksi untuk performa dan integritas
        await new Promise((resolve, reject) => {
            db.serialize(async () => {
                db.run('BEGIN TRANSACTION');
                
                try {
                    for (let i = 2; i <= worksheet.rowCount; i++) {
                        const row = worksheet.getRow(i);
                        const pppoe_username = row.getCell(2).value;
                        const odp_code = row.getCell(4).value;

                        if (!pppoe_username || !odp_code) continue;

                        // Cari Customer ID
                        const customer = await new Promise((resCust) => {
                            db.get('SELECT id FROM customers WHERE pppoe_username = ?', [pppoe_username], (err, row) => resCust(row));
                        });

                        // Cari ODP ID
                        const odp = await new Promise((resOdp) => {
                            db.get('SELECT id FROM odps WHERE code = ?', [odp_code], (err, row) => resOdp(row));
                        });

                        if (customer && odp) {
                            const cable_length = row.getCell(5).value || 0;
                            const cable_type = row.getCell(6).value || 'Fiber Optic';
                            const port_number = row.getCell(7).value;
                            const status = row.getCell(8).value || 'connected';
                            const ont_sn = row.getCell(9).value;
                            const odp_attenuation = row.getCell(10).value;
                            const house_attenuation = row.getCell(11).value;
                            const connector_type = row.getCell(12).value;
                            const notes = row.getCell(13).value || '';

                            // Insert atau Update cable_routes
                            await new Promise((resAction, rejAction) => {
                                db.run(`
                                    INSERT INTO cable_routes (
                                        customer_id, odp_id, cable_length, cable_type, port_number, status, 
                                        ont_sn, odp_attenuation, house_attenuation, connector_type, notes
                                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                                    ON CONFLICT(customer_id) DO UPDATE SET 
                                        odp_id=excluded.odp_id, cable_length=excluded.cable_length, cable_type=excluded.cable_type,
                                        port_number=excluded.port_number, status=excluded.status, ont_sn=excluded.ont_sn,
                                        odp_attenuation=excluded.odp_attenuation, house_attenuation=excluded.house_attenuation,
                                        connector_type=excluded.connector_type, notes=excluded.notes
                                `, [customer.id, odp.id, cable_length, cable_type, port_number, status, ont_sn, odp_attenuation, house_attenuation, connector_type, notes], function(err) {
                                    if (err) return rejAction(err);
                                    countProcessed++;
                                    resAction();
                                });
                            });

                            // Sync ke tabel customers
                            await new Promise((resSync) => {
                                db.run(`UPDATE customers SET odp_id = ?, port_number = ?, onu_sn = ? WHERE id = ?`, 
                                    [odp.id, port_number, ont_sn, customer.id], () => resSync());
                            });
                        }
                    }
                    db.run('COMMIT');
                    resolve();
                } catch (err) {
                    db.run('ROLLBACK');
                    reject(err);
                }
            });
        });

        db.close();
        if (fs.existsSync(req.file.path)) fs.unlinkSync(req.file.path);

        res.json({ success: true, message: `Berhasil memproses ${countProcessed} rute kabel.` });
    } catch (error) {
        logger.error('Error importing cables:', error);
        if (req.file && fs.existsSync(req.file.path)) fs.unlinkSync(req.file.path);
        res.status(500).json({ success: false, message: 'Gagal import data kabel: ' + error.message });
    }
});

// ===== API ENDPOINTS =====

// GET: API untuk data ODP dan Cable Routes untuk mapping
router.get('/api/mapping-data', adminAuth, async (req, res) => {
    try {
        const db = getDatabase();
        
        // Ambil data ODP
        const odps = await new Promise((resolve, reject) => {
            db.all(`
                SELECT o.*, 
                       COUNT(cr.id) as connected_customers,
                       COUNT(CASE WHEN cr.status = 'connected' THEN 1 END) as active_connections
                FROM odps o
                LEFT JOIN cable_routes cr ON o.id = cr.odp_id
                GROUP BY o.id
                ORDER BY o.name
            `, [], (err, rows) => {
                if (err) reject(err);
                else resolve(rows);
            });
        });
        
        // Ambil data cable routes dengan detail
        const cableRoutes = await new Promise((resolve, reject) => {
            db.all(`
                SELECT cr.*, 
                       c.name as customer_name, c.phone as customer_phone,
                       c.latitude as customer_latitude, c.longitude as customer_longitude,
                       o.name as odp_name, o.latitude as odp_latitude, o.longitude as odp_longitude
                FROM cable_routes cr
                JOIN customers c ON cr.customer_id = c.id
                JOIN odps o ON cr.odp_id = o.id
                WHERE c.latitude IS NOT NULL AND c.longitude IS NOT NULL
            `, [], (err, rows) => {
                if (err) reject(err);
                else resolve(rows);
            });
        });
        
        // Ambil data network segments
        const networkSegments = await new Promise((resolve, reject) => {
            db.all(`
                SELECT ns.*, 
                       o1.name as start_odp_name, o1.latitude as start_latitude, o1.longitude as start_longitude,
                       o2.name as end_odp_name, o2.latitude as end_latitude, o2.longitude as end_longitude
                FROM network_segments ns
                JOIN odps o1 ON ns.start_odp_id = o1.id
                LEFT JOIN odps o2 ON ns.end_odp_id = o2.id
                WHERE ns.status = 'active'
            `, [], (err, rows) => {
                if (err) reject(err);
                else resolve(rows);
            });
        });
        
        db.close();
        
        // Analisis statistik
        const odpAnalysis = CableNetworkUtils.analyzeODPCapacity(odps);
        const cableAnalysis = CableNetworkUtils.analyzeCableStatus(cableRoutes);
        
        res.json({
            success: true,
            data: {
                odps: odps,
                cableRoutes: cableRoutes,
                networkSegments: networkSegments,
                analysis: {
                    odps: odpAnalysis,
                    cables: cableAnalysis
                }
            }
        });
        
    } catch (error) {
        logger.error('Error getting mapping data:', error);
        res.status(500).json({
            success: false,
            message: 'Gagal mengambil data mapping'
        });
    }
});

// GET: Halaman Analytics
router.get('/analytics', adminAuth, getAppSettings, async (req, res) => {
    try {
        res.render('admin/network/cable-analytics', {
            title: 'Cable Network Analytics',
            page: 'cable-network-analytics',
            appSettings: req.appSettings,
            versionInfo: getVersionInfo(),
            versionBadge: getVersionBadge()
        });
    } catch (error) {
        logger.error('Error loading analytics page:', error);
        res.status(500).render('error', {
            message: 'Error loading analytics page',
            error: error.message,
            appSettings: req.appSettings
        });
    }
});

// GET: API untuk statistik cable network
router.get('/api/statistics', adminAuth, async (req, res) => {
    try {
        const db = getDatabase();
        
        // Statistik ODP
        const odpStats = await new Promise((resolve, reject) => {
            db.get(`
                SELECT 
                    COUNT(*) as total_odps,
                    SUM(capacity) as total_capacity,
                    SUM(used_ports) as total_used_ports,
                    COUNT(CASE WHEN status = 'active' THEN 1 END) as active_odps,
                    COUNT(CASE WHEN status = 'maintenance' THEN 1 END) as maintenance_odps
                FROM odps
            `, [], (err, row) => {
                if (err) reject(err);
                else resolve(row);
            });
        });
        
        // Statistik Cable Routes
        const cableStats = await new Promise((resolve, reject) => {
            db.get(`
                SELECT 
                    COUNT(*) as total_cables,
                    SUM(cable_length) as total_length,
                    COUNT(CASE WHEN status = 'connected' THEN 1 END) as connected_cables,
                    COUNT(CASE WHEN status = 'disconnected' THEN 1 END) as disconnected_cables,
                    COUNT(CASE WHEN status = 'maintenance' THEN 1 END) as maintenance_cables,
                    COUNT(CASE WHEN status = 'damaged' THEN 1 END) as damaged_cables
                FROM cable_routes
            `, [], (err, row) => {
                if (err) reject(err);
                else resolve(row);
            });
        });
        
        db.close();
        
        res.json({
            success: true,
            data: {
                odps: odpStats,
                cables: cableStats,
                utilization: odpStats.total_capacity > 0 ? 
                    (odpStats.total_used_ports / odpStats.total_capacity) * 100 : 0
            }
        });
        
    } catch (error) {
        logger.error('Error getting statistics:', error);
        res.status(500).json({
            success: false,
            message: 'Gagal mengambil statistik'
        });
    }
});

// GET: API untuk analytics data
router.get('/api/analytics', adminAuth, async (req, res) => {
    try {
        const db = getDatabase();
        
        // Ambil data ODP dengan statistik
        const odps = await new Promise((resolve, reject) => {
            db.all(`
                SELECT o.*, 
                       COUNT(CASE WHEN cr.customer_id IS NOT NULL THEN cr.id END) as connected_customers,
                       COUNT(CASE WHEN cr.status = 'connected' AND cr.customer_id IS NOT NULL THEN 1 END) as active_connections
                FROM odps o
                LEFT JOIN cable_routes cr ON o.id = cr.odp_id
                GROUP BY o.id
                ORDER BY o.name
            `, [], (err, rows) => {
                if (err) reject(err);
                else resolve(rows);
            });
        });
        
        // Ambil data cable routes
        const cableRoutes = await new Promise((resolve, reject) => {
            db.all(`
                SELECT cr.*, 
                       c.name as customer_name, c.phone as customer_phone,
                       c.latitude as customer_latitude, c.longitude as customer_longitude,
                       o.name as odp_name, o.latitude as odp_latitude, o.longitude as odp_longitude
                FROM cable_routes cr
                JOIN customers c ON cr.customer_id = c.id
                JOIN odps o ON cr.odp_id = o.id
                WHERE c.latitude IS NOT NULL AND c.longitude IS NOT NULL
            `, [], (err, rows) => {
                if (err) reject(err);
                else resolve(rows);
            });
        });
        
        db.close();
        
        // Analisis data untuk analytics
        const odpAnalysis = CableNetworkUtils.analyzeODPCapacity(odps);
        const cableAnalysis = CableNetworkUtils.analyzeCableStatus(cableRoutes);
        
        // Hitung utilization rate
        const totalCapacity = odpAnalysis.totalCapacity;
        const totalUsed = odpAnalysis.totalUsed;
        const utilization = totalCapacity > 0 ? (totalUsed / totalCapacity) * 100 : 0;
        
        // Hitung health score
        const connectedCables = cableAnalysis.connected;
        const totalCables = cableAnalysis.total;
        const healthScore = totalCables > 0 ? (connectedCables / totalCables) * 100 : 100;
        
        // Generate alerts
        const alerts = [];
        
        // Alert untuk ODP dengan kapasitas tinggi
        odpAnalysis.critical.forEach(odp => {
            alerts.push({
                type: 'danger',
                icon: 'bx-error-circle',
                title: 'Critical ODP Capacity',
                message: `${odp.name} is at ${((odp.used_ports / odp.capacity) * 100).toFixed(1)}% capacity`
            });
        });
        
        // Alert untuk cable yang disconnected
        if (cableAnalysis.disconnected > 0) {
            alerts.push({
                type: 'warning',
                icon: 'bx-wifi-off',
                title: 'Disconnected Cables',
                message: `${cableAnalysis.disconnected} cables are disconnected`
            });
        }
        
        // Alert untuk cable yang damaged
        if (cableAnalysis.damaged > 0) {
            alerts.push({
                type: 'danger',
                icon: 'bx-error',
                title: 'Damaged Cables',
                message: `${cableAnalysis.damaged} cables are damaged and need repair`
            });
        }
        
        // Top ODPs by usage
        const topODPs = odps
            .sort((a, b) => (b.used_ports / b.capacity) - (a.used_ports / a.capacity))
            .slice(0, 5);
        
        // Simulasi data trend (dalam implementasi nyata, ini akan diambil dari historical data)
        const utilizationTrend = {
            labels: ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun'],
            data: [65, 70, 75, 68, 72, utilization]
        };
        
        // Simulasi performance metrics
        const performance = {
            avgUptime: 99.5,
            avgResponseTime: 15,
            maintenanceCount: 3
        };
        
        // Simulasi cost analysis
        const totalCableLength = cableRoutes.reduce((sum, route) => 
            sum + (parseFloat(route.cable_length) || 0), 0);
        const costPerKm = 25000; // IDR per km
        const totalInvestment = totalCableLength * costPerKm;
        
        const cost = {
            costPerKm: costPerKm,
            totalInvestment: totalInvestment
        };
        
        res.json({
            success: true,
            data: {
                odps: {
                    total: odpAnalysis.total,
                    healthy: odpAnalysis.healthy.length,
                    warning: odpAnalysis.warning.length,
                    critical: odpAnalysis.critical.length,
                    utilization: odpAnalysis.utilization,
                    heatmap: odps.map(odp => ({
                        name: odp.name,
                        code: odp.code,
                        used_ports: odp.used_ports,
                        capacity: odp.capacity
                    }))
                },
                cables: {
                    total: cableAnalysis.total,
                    connected: cableAnalysis.connected,
                    disconnected: cableAnalysis.disconnected,
                    maintenance: cableAnalysis.maintenance,
                    damaged: cableAnalysis.damaged,
                    healthPercentage: cableAnalysis.healthPercentage,
                    totalLength: totalCableLength
                },
                utilization: utilization,
                healthScore: healthScore,
                alerts: alerts,
                topODPs: topODPs,
                utilizationTrend: utilizationTrend,
                performance: performance,
                cost: cost
            }
        });
        
    } catch (error) {
        logger.error('Error getting analytics data:', error);
        res.status(500).json({
            success: false,
            message: 'Gagal mengambil data analytics'
        });
    }
});

// GET: API untuk cable routes berdasarkan ODP ID
router.get('/api/odp/:id/cable-routes', adminAuth, async (req, res) => {
    try {
        const { id } = req.params;
        const db = getDatabase();
        
        const cableRoutes = await new Promise((resolve, reject) => {
            db.all(`
                SELECT cr.*, 
                       c.name as customer_name, c.phone as customer_phone,
                       c.latitude as customer_latitude, c.longitude as customer_longitude
                FROM cable_routes cr
                JOIN customers c ON cr.customer_id = c.id
                WHERE cr.odp_id = ?
                ORDER BY cr.created_at DESC
            `, [id], (err, rows) => {
                if (err) reject(err);
                else resolve(rows);
            });
        });
        
        db.close();
        
        res.json({
            success: true,
            data: cableRoutes
        });
        
    } catch (error) {
        logger.error('Error getting cable routes for ODP:', error);
        res.status(500).json({
            success: false,
            message: 'Gagal mengambil cable routes untuk ODP'
        });
    }
});

// GET: API untuk data splicing plan ODP
router.get('/api/odp/:id/splicing', adminAuth, async (req, res) => {
    try {
        const { id } = req.params;
        const db = getDatabase();
        
        const splicing = await new Promise((resolve, reject) => {
            db.all('SELECT * FROM odp_splicing WHERE odp_id = ? ORDER BY core_number', [id], (err, rows) => {
                if (err) reject(err);
                else resolve(rows);
            });
        });
        
        db.close();
        res.json({
            success: true,
            data: splicing
        });
    } catch (error) {
        logger.error('Error fetching ODP splicing data:', error);
        res.status(500).json({
            success: false,
            message: 'Gagal mengambil data splicing ODP'
        });
    }
});

// ===== ODP CONNECTIONS MANAGEMENT =====

// GET: Halaman ODP Connections
router.get('/odp-connections', adminAuth, getAppSettings, async (req, res) => {
    try {
        const db = getDatabase();
        await ensureOdpConnectionsOltSupport(db);
        await ensureRouterCoordsColumns(db);
        
        // Ambil data ODP connections (mendukung METRO, ROUTER/MikroTik, OLT, dan ODP/ODC)
        const connections = await new Promise((resolve, reject) => {
            db.all(ODP_CONNECTIONS_SELECT, [], (err, rows) => {
                if (err) reject(err);
                else resolve(rows || []);
            });
        });
        
        // Ambil data ODP untuk dropdown
        const odps = await new Promise((resolve, reject) => {
            db.all('SELECT * FROM odps WHERE status = "active" ORDER BY name', [], (err, rows) => {
                if (err) reject(err);
                else resolve(rows || []);
            });
        });

        // Ambil data OLT untuk dropdown sumber/tujuan (tanpa username/password)
        const olts = await new Promise((resolve) => {
            db.all('SELECT id, name, ip_address, brand, latitude, longitude FROM olts ORDER BY name', [], (err, rows) => {
                if (err) {
                    db.all('SELECT id, name, ip_address, brand, NULL as latitude, NULL as longitude FROM olts ORDER BY name', [], (e2, r2) => resolve(r2 || []));
                } else {
                    resolve(rows || []);
                }
            });
        });

        // Ambil data Router MikroTik / x86 (tanpa username/password)
        const routers = await new Promise((resolve) => {
            db.all('SELECT id, name, ip_address, latitude, longitude FROM routers ORDER BY name', [], (err, rows) => {
                if (err) {
                    db.all('SELECT id, name, ip_address, NULL as latitude, NULL as longitude FROM routers ORDER BY name', [], (e2, r2) => resolve(r2 || []));
                } else {
                    resolve(rows || []);
                }
            });
        });

        // Ambil data Metro / Upstream
        const metroSources = await new Promise((resolve) => {
            db.all('SELECT id, name, provider, capacity, latitude, longitude, notes FROM metro_sources ORDER BY name', [], (err, rows) => resolve(err ? [] : (rows || [])));
        });
        
        db.close();
        
        res.render('admin/network/odp-connections', {
            title: 'ODP Backbone Connections',
            connections: connections,
            odps: odps,
            olts: olts,
            routers: routers,
            metroSources: metroSources,
            settings: req.appSettings
        });
        
    } catch (error) {
        logger.error('Error loading ODP connections page:', error);
        res.status(500).render('error', {
            message: 'Gagal memuat halaman ODP connections',
            error: process.env.NODE_ENV === 'development' ? error : {}
        });
    }
});

// ===== METRO / UPSTREAM CRUD API =====
router.get('/api/metro-sources', adminAuth, async (req, res) => {
    try {
        const db = getDatabase();
        await ensureMetroSourcesTable(db);
        const rows = await new Promise((ok, no) => db.all('SELECT * FROM metro_sources ORDER BY name', [], (e, r) => e ? no(e) : ok(r || [])));
        db.close();
        res.json({ success: true, data: rows });
    } catch (error) {
        logger.error('Error loading metro sources:', error);
        res.status(500).json({ success: false, message: 'Gagal memuat sumber metro' });
    }
});

router.post('/api/metro-sources', adminAuth, async (req, res) => {
    try {
        const { name, provider, capacity, latitude, longitude, notes } = req.body || {};
        if (!name || !String(name).trim()) {
            return res.status(400).json({ success: false, message: 'Nama sumber Metro wajib diisi' });
        }
        const lat = (latitude !== undefined && latitude !== null && String(latitude).trim() !== '') ? Number(latitude) : null;
        const lng = (longitude !== undefined && longitude !== null && String(longitude).trim() !== '') ? Number(longitude) : null;
        if ((lat !== null && (!Number.isFinite(lat) || Math.abs(lat) > 90)) || (lng !== null && (!Number.isFinite(lng) || Math.abs(lng) > 180))) {
            return res.status(400).json({ success: false, message: 'Koordinat Metro tidak valid' });
        }
        const db = getDatabase();
        await ensureMetroSourcesTable(db);
        const id = await new Promise((ok, no) => {
            db.run(
                'INSERT INTO metro_sources (name, provider, capacity, latitude, longitude, notes) VALUES (?, ?, ?, ?, ?, ?)',
                [String(name).trim(), provider ? String(provider).trim() : null, capacity ? String(capacity).trim() : null, lat, lng, notes ? String(notes).trim() : null],
                function (err) { return err ? no(err) : ok(this.lastID); }
            );
        });
        db.close();
        invalidateMapCache();
        res.json({ success: true, message: 'Sumber Metro berhasil ditambahkan', data: { id } });
    } catch (error) {
        logger.error('Error creating metro source:', error);
        res.status(500).json({ success: false, message: 'Gagal menambahkan sumber Metro' });
    }
});

router.delete('/api/metro-sources/:id', adminAuth, async (req, res) => {
    try {
        const id = Number(req.params.id);
        if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ success: false, message: 'ID tidak valid' });
        const db = getDatabase();
        await ensureMetroSourcesTable(db);
        await new Promise((ok, no) => db.run('DELETE FROM metro_sources WHERE id = ?', [id], (e) => e ? no(e) : ok()));
        db.close();
        invalidateMapCache();
        res.json({ success: true, message: 'Sumber Metro berhasil dihapus' });
    } catch (error) {
        logger.error('Error deleting metro source:', error);
        res.status(500).json({ success: false, message: 'Gagal menghapus sumber Metro' });
    }
});

// GET: API untuk ODP connections
router.get('/api/odp-connections', adminAuth, async (req, res) => {
    try {
        const db = getDatabase();
        await ensureOdpConnectionsOltSupport(db);
        
        const connections = await new Promise((resolve, reject) => {
            db.all(ODP_CONNECTIONS_SELECT, [], (err, rows) => {
                if (err) reject(err);
                else resolve(rows || []);
            });
        });
        
        db.close();
        
        res.json({
            success: true,
            data: connections
        });
        
    } catch (error) {
        logger.error('Error getting ODP connections:', error);
        res.status(500).json({
            success: false,
            message: 'Gagal mengambil data ODP connections'
        });
    }
});

// POST: Tambah ODP connection (mendukung OLT->OLT, OLT->ODP, ODP->OLT, ODP->ODP)
router.post('/api/odp-connections', adminAuth, async (req, res) => {
    try {
        const { connection_type, cable_length, cable_capacity, status, installation_date, notes, polyline_geojson, tube_core_mapping } = req.body;
        const source = parseFromSource(req.body);
        const target = parseToTarget(req.body);

        if (!source || !target) {
            return res.status(400).json({
                success: false,
                message: 'Sumber dan Tujuan (OLT / ODP) harus diisi'
            });
        }
        
        if (source.type === target.type && source.id === target.id) {
            return res.status(400).json({
                success: false,
                message: 'Sumber dan Tujuan tidak boleh sama'
            });
        }
        
        const db = getDatabase();
        await ensureOdpConnectionsOltSupport(db);
        
        // Cek apakah connection sudah ada
        const existingConnection = await new Promise((resolve, reject) => {
            if (source.type === 'ODP' && target.type === 'ODP') {
                db.get(`SELECT id FROM odp_connections WHERE COALESCE(from_type, 'ODP') = 'ODP' AND COALESCE(to_type, 'ODP') = 'ODP' AND ((from_odp_id = ? AND to_odp_id = ?) OR (from_odp_id = ? AND to_odp_id = ?))`,
                    [source.odp_id, target.odp_id, target.odp_id, source.odp_id], (err, row) => err ? reject(err) : resolve(row));
            } else {
                db.get(`SELECT id FROM odp_connections
                    WHERE COALESCE(from_type, 'ODP') = ?
                      AND COALESCE(from_odp_id, -1) = COALESCE(?, -1)
                      AND COALESCE(from_olt_id, -1) = COALESCE(?, -1)
                      AND COALESCE(from_router_id, -1) = COALESCE(?, -1)
                      AND COALESCE(from_metro_id, -1) = COALESCE(?, -1)
                      AND COALESCE(to_type, 'ODP') = ?
                      AND COALESCE(to_odp_id, -1) = COALESCE(?, -1)
                      AND COALESCE(to_olt_id, -1) = COALESCE(?, -1)
                      AND COALESCE(to_router_id, -1) = COALESCE(?, -1)
                      AND COALESCE(to_metro_id, -1) = COALESCE(?, -1)`,
                    [source.type, source.odp_id, source.olt_id, source.router_id, source.metro_id,
                     target.type, target.odp_id, target.olt_id, target.router_id, target.metro_id],
                    (err, row) => err ? reject(err) : resolve(row));
            }
        });
        
        if (existingConnection) {
            db.close();
            return res.status(400).json({
                success: false,
                message: 'Koneksi antara sumber dan tujuan ini sudah ada'
            });
        }
        
        // Insert connection (with optional polyline and core mapping)
        const result = await new Promise((resolve, reject) => {
            db.run(`
                INSERT INTO odp_connections (
                    from_type, from_odp_id, from_olt_id, from_router_id, from_metro_id,
                    to_type, to_odp_id, to_olt_id, to_router_id, to_metro_id,
                    connection_type, cable_length, cable_capacity, status, 
                    installation_date, notes, polyline_geojson, tube_core_mapping
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            `, [
                source.type, source.odp_id, source.olt_id, source.router_id, source.metro_id,
                target.type, target.odp_id, target.olt_id, target.router_id, target.metro_id,
                connection_type || 'fiber', cable_length || null, cable_capacity || '1G', status || 'active',
                installation_date || null, notes || '', polyline_geojson || null, tube_core_mapping || null
            ], function(err) {
                if (err) reject(err);
                else resolve({ id: this.lastID });
            });
        });
        
        db.close();
        
        invalidateMapCache();
        res.json({
            success: true,
            message: 'Koneksi backbone berhasil ditambahkan',
            data: { id: result.id }
        });
        
    } catch (error) {
        logger.error('Error adding ODP connection:', error);
        res.status(500).json({
            success: false,
            message: 'Gagal menambahkan ODP connection'
        });
    }
});

// PUT: Update ODP connection (mendukung OLT->OLT, OLT->ODP, ODP->OLT, ODP->ODP)
router.put('/api/odp-connections/:id', adminAuth, async (req, res) => {
    try {
        const { id } = req.params;
        const { connection_type, cable_length, cable_capacity, status, installation_date, notes, polyline_geojson, tube_core_mapping } = req.body;
        const source = parseFromSource(req.body);
        const target = parseToTarget(req.body);

        if (!source || !target) {
            return res.status(400).json({
                success: false,
                message: 'Sumber dan Tujuan (OLT / ODP) harus diisi'
            });
        }
        if (source.type === target.type && source.id === target.id) {
            return res.status(400).json({
                success: false,
                message: 'Sumber dan Tujuan tidak boleh sama'
            });
        }
        
        const db = getDatabase();
        await ensureOdpConnectionsOltSupport(db);
        
        const result = await new Promise((resolve, reject) => {
            db.run(`
                UPDATE odp_connections 
                SET from_type = ?, from_odp_id = ?, from_olt_id = ?, from_router_id = ?, from_metro_id = ?,
                    to_type = ?, to_odp_id = ?, to_olt_id = ?, to_router_id = ?, to_metro_id = ?,
                    connection_type = ?, cable_length = ?, cable_capacity = ?, status = ?,
                    installation_date = ?, notes = ?, polyline_geojson = ?, tube_core_mapping = ?,
                    updated_at = CURRENT_TIMESTAMP
                WHERE id = ?
            `, [
                source.type, source.odp_id, source.olt_id, source.router_id, source.metro_id,
                target.type, target.odp_id, target.olt_id, target.router_id, target.metro_id,
                connection_type || 'fiber', cable_length || null, cable_capacity || '1G', status || 'active',
                installation_date || null, notes || '', polyline_geojson || null, tube_core_mapping || null, id
            ], function(err) {
                if (err) reject(err);
                else resolve({ changes: this.changes });
            });
        });
        
        db.close();
        
        if (result.changes === 0) {
            return res.status(404).json({
                success: false,
                message: 'ODP connection tidak ditemukan'
            });
        }
        
        invalidateMapCache();
        res.json({
            success: true,
            message: 'Koneksi backbone berhasil diupdate'
        });
        
    } catch (error) {
        logger.error('Error updating ODP connection:', error);
        res.status(500).json({
            success: false,
            message: 'Gagal mengupdate ODP connection'
        });
    }
});

// DELETE: Hapus ODP connection
router.delete('/api/odp-connections/:id', adminAuth, async (req, res) => {
    try {
        const { id } = req.params;
        const db = getDatabase();
        
        const result = await new Promise((resolve, reject) => {
            db.run('DELETE FROM odp_connections WHERE id = ?', [id], function(err) {
                if (err) reject(err);
                else resolve({ changes: this.changes });
            });
        });
        
        db.close();
        
        if (result.changes === 0) {
            return res.status(404).json({
                success: false,
                message: 'ODP connection tidak ditemukan'
            });
        }
        
        invalidateMapCache();
        res.json({
            success: true,
            message: 'ODP connection berhasil dihapus'
        });
        
    } catch (error) {
        logger.error('Error deleting ODP connection:', error);
        res.status(500).json({
            success: false,
            message: 'Gagal menghapus ODP connection'
        });
    }
});
// GET: API untuk search Pelanggan (autocomplete)
router.get('/api/customers/search', adminAuth, async (req, res) => {
    try {
        const queryStr = req.query.query || req.query.q || '';
        const db = getDatabase();
        
        let sql = `
            SELECT c.id, c.name, c.phone, c.address, c.username, c.pppoe_username,
                   c.odp_id, c.port_number, c.cable_length, c.cable_type, c.join_date,
                   COALESCE(NULLIF(TRIM(c.onu_sn), ''),
                       (SELECT sn FROM olt_onus WHERE customer_id = c.id AND sn IS NOT NULL AND TRIM(sn) != '' ORDER BY id DESC LIMIT 1),
                       (SELECT serial_number FROM onu_devices WHERE customer_id = c.id AND serial_number IS NOT NULL AND TRIM(serial_number) != '' ORDER BY id DESC LIMIT 1)
                   ) as onu_sn,
                   COALESCE(
                       (SELECT rx_power FROM olt_onus WHERE customer_id = c.id AND rx_power IS NOT NULL AND TRIM(rx_power) != '' ORDER BY id DESC LIMIT 1),
                       (SELECT last_rx_power FROM onu_devices WHERE customer_id = c.id AND last_rx_power IS NOT NULL AND TRIM(last_rx_power) != '' ORDER BY id DESC LIMIT 1)
                   ) as house_attenuation,
                   o.input_attenuation as odp_attenuation
            FROM customers c
            LEFT JOIN odps o ON c.odp_id = o.id
            WHERE c.status != 'deleted'
        `;
        let params = [];

        if (queryStr && queryStr.length >= 2) {
            sql += ` AND (c.name LIKE ? OR c.phone LIKE ? OR c.username LIKE ? OR c.pppoe_username LIKE ?)`;
            params.push(`%${queryStr}%`, `%${queryStr}%`, `%${queryStr}%`, `%${queryStr}%`);
        }
        
        sql += ` ORDER BY c.name LIMIT 15`;
        
        const customers = await new Promise((resolve, reject) => {
            db.all(sql, params, (err, rows) => {
                if (err) reject(err);
                else resolve(rows);
            });
        });
        
        db.close();
        res.json({ success: true, data: customers });
        
    } catch (error) {
        logger.error('Error searching customer for admin:', error);
        res.status(500).json({ success: false, message: 'Gagal mencari pelanggan' });
    }
});

// ===== SPLICING PLAN MANAGEMENT =====

// GET: Ambil data splicing plan untuk suatu segmen
router.get('/api/splicing-plan/:segment_id', adminAuth, async (req, res) => {
    try {
        const { segment_id } = req.params;
        const db = getDatabase();
        
        const plans = await new Promise((resolve, reject) => {
            db.all('SELECT * FROM splicing_plans WHERE segment_id = ? ORDER BY core_number', [segment_id], (err, rows) => {
                if (err) reject(err);
                else resolve(rows);
            });
        });
        
        db.close();
        res.json({ success: true, data: plans });
    } catch (error) {
        logger.error('Error fetching splicing plan:', error);
        res.status(500).json({ success: false, message: 'Gagal mengambil data splicing plan' });
    }
});

// POST: Update/Save splicing plan untuk suatu segmen
router.post('/api/splicing-plan/:segment_id', adminAuth, async (req, res) => {
    try {
        const { segment_id } = req.params;
        const { plans } = req.body; // Array of { core_number, status, notes }
        
        if (!Array.isArray(plans)) {
            return res.status(400).json({ success: false, message: 'Data plans harus berupa array' });
        }
        
        const db = getDatabase();
        
        // Gunakan transaksi untuk update masal
        db.serialize(() => {
            db.run('BEGIN TRANSACTION');
            
            // Hapus yang lama (opsional, tergantung logic)
            // Atau update if exists, insert if not. Untuk simpelnya kita hapus dan re-insert.
            db.run('DELETE FROM splicing_plans WHERE segment_id = ?', [segment_id]);
            
            const stmt = db.prepare('INSERT INTO splicing_plans (segment_id, core_number, status, notes) VALUES (?, ?, ?, ?)');
            plans.forEach(p => {
                stmt.run(segment_id, p.core_number, p.status || 'Spare', p.notes || '');
            });
            stmt.finalize();
            
            db.run('COMMIT', (err) => {
                db.close();
                if (err) {
                    return res.status(500).json({ success: false, message: 'Gagal menyimpan splicing plan' });
                }
                res.json({ success: true, message: 'Splicing plan berhasil disimpan' });
            });
        });
    } catch (error) {
        logger.error('Error saving splicing plan:', error);
        res.status(500).json({ success: false, message: 'Gagal menyimpan splicing plan' });
    }
});

// ============================================================================
// PIN LOKASI PELANGGAN (Peta Khusus Update Titik Rumah Pelanggan Tanpa Reload)
// ============================================================================
router.get('/customer-locations', adminAuth, getAppSettings, async (req, res) => {
    try {
        const db = getDatabase();
        const customers = await new Promise((resolve, reject) => {
            db.all(`
                SELECT c.id, c.name, c.phone, c.pppoe_username, c.address, c.status,
                       c.latitude, c.longitude, c.coverage_area_id,
                       ca.name as coverage_area_name
                FROM customers c
                LEFT JOIN coverage_areas ca ON c.coverage_area_id = ca.id
                ORDER BY c.name ASC
            `, [], (err, rows) => {
                if (err) reject(err);
                else resolve(rows || []);
            });
        });

        const coverageAreas = await new Promise((resolve) => {
            db.all('SELECT id, name, code FROM coverage_areas ORDER BY name ASC', [], (err, rows) => {
                resolve(err ? [] : (rows || []));
            });
        });

        db.close();

        res.render('admin/network/customer-locations', {
            title: 'Pin Lokasi Pelanggan',
            page: 'customer-locations',
            appSettings: req.appSettings,
            customers,
            coverageAreas,
            versionInfo: getVersionInfo(),
            versionBadge: getVersionBadge()
        });
    } catch (error) {
        logger.error('Error loading customer locations page:', error);
        res.status(500).render('error', {
            message: 'Gagal memuat halaman Pin Lokasi Pelanggan',
            error: error.message,
            appSettings: req.appSettings
        });
    }
});

router.put('/api/customers/:id/location', adminAuth, async (req, res) => {
    try {
        const id = Number(req.params.id);
        const lat = parseFloat(req.body.latitude);
        const lng = parseFloat(req.body.longitude);

        if (!Number.isInteger(id) || id <= 0) {
            return res.status(400).json({ success: false, message: 'ID pelanggan tidak valid.' });
        }
        if (!Number.isFinite(lat) || !Number.isFinite(lng) || lat < -90 || lat > 90 || lng < -180 || lng > 180) {
            return res.status(400).json({ success: false, message: 'Koordinat latitude/longitude tidak valid.' });
        }

        const db = getDatabase();
        const changes = await new Promise((resolve, reject) => {
            db.run(
                'UPDATE customers SET latitude = ?, longitude = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?',
                [lat, lng, id],
                function (err) {
                    if (err) reject(err);
                    else resolve(this.changes);
                }
            );
        });
        db.close();

        if (!changes) {
            return res.status(404).json({ success: false, message: 'Pelanggan tidak ditemukan.' });
        }

        invalidateMapCache();
        return res.json({
            success: true,
            message: 'Titik lokasi pelanggan berhasil diperbarui.',
            data: { id, latitude: lat, longitude: lng }
        });
    } catch (error) {
        logger.error('Error updating customer location:', error);
        return res.status(500).json({ success: false, message: 'Gagal memperbarui lokasi pelanggan.' });
    }
});

router.put('/api/odp/:id/location', adminAuth, async (req, res) => {
    try {
        const id = Number(req.params.id);
        const lat = parseFloat(req.body.latitude);
        const lng = parseFloat(req.body.longitude);

        if (!Number.isInteger(id) || id <= 0) {
            return res.status(400).json({ success: false, message: 'ID ODP tidak valid.' });
        }
        if (!Number.isFinite(lat) || !Number.isFinite(lng) || lat < -90 || lat > 90 || lng < -180 || lng > 180) {
            return res.status(400).json({ success: false, message: 'Koordinat latitude/longitude tidak valid.' });
        }

        const db = getDatabase();
        const changes = await new Promise((resolve, reject) => {
            db.run(
                'UPDATE odps SET latitude = ?, longitude = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?',
                [lat, lng, id],
                function (err) {
                    if (err) reject(err);
                    else resolve(this.changes);
                }
            );
        });
        db.close();

        if (!changes) {
            return res.status(404).json({ success: false, message: 'ODP/ODC tidak ditemukan.' });
        }

        invalidateMapCache();
        return res.json({
            success: true,
            message: 'Titik lokasi ODP/ODC berhasil diperbarui.',
            data: { id, latitude: lat, longitude: lng }
        });
    } catch (error) {
        logger.error('Error updating ODP location:', error);
        return res.status(500).json({ success: false, message: 'Gagal memperbarui lokasi ODP/ODC.' });
    }
});

module.exports = router;
