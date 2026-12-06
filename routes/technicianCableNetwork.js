const express = require('express');
const router = express.Router();
const sqlite3 = require('sqlite3').verbose();
const path = require('path');
const logger = require('../config/logger');
const { technicianAuth } = require('./technicianAuth');
const { getSetting } = require('../config/settingsManager');
const CableNetworkUtils = require('../utils/cableNetworkUtils');

// Database path
const dbPath = path.join(__dirname, '../data/billing.db');

// Helper function untuk koneksi database
function getDatabase() {
    return new sqlite3.Database(dbPath);
}

// ===== TECHNICIAN CABLE NETWORK API =====

// GET: API untuk data ODP dan Cable Routes untuk technician mapping
router.get('/api/cable-network-data', technicianAuth, async (req, res) => {
    try {
        const startTime = Date.now();
        // Database logic starts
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
        
        // Analisis statistik untuk teknisi
        const odpAnalysis = CableNetworkUtils.analyzeODPCapacity(odps);
        const cableAnalysis = CableNetworkUtils.analyzeCableStatus(cableRoutes);
        
        const duration = Date.now() - startTime;
        logger.info(`Technician Mapping Data Load: ${duration}ms (ODPs: ${odps.length}, Routes: ${cableRoutes.length})`);
        
        res.json({
            success: true,
            data: {
                odps: odps,
                cableRoutes: cableRoutes,
                networkSegments: networkSegments,
                duration: duration,
                analysis: {
                    odps: odpAnalysis,
                    cables: cableAnalysis
                },
                technician: {
                    name: req.session.technician_name,
                    phone: req.session.technician_phone
                }
            }
        });
        
    } catch (error) {
        logger.error('Error getting technician cable network data:', error);
        res.status(500).json({
            success: false,
            message: 'Gagal mengambil data cable network'
        });
    }
});

// GET: API untuk statistik cable network untuk teknisi
router.get('/api/cable-network-stats', technicianAuth, async (req, res) => {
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
        logger.error('Error getting technician cable network stats:', error);
        res.status(500).json({
            success: false,
            message: 'Gagal mengambil statistik cable network'
        });
    }
});

// GET: API untuk detail ODP untuk teknisi
router.get('/api/odp/:id', technicianAuth, async (req, res) => {
    try {
        const { id } = req.params;
        const db = getDatabase();
        
        // Ambil detail ODP
        const odp = await new Promise((resolve, reject) => {
            db.get(`
                SELECT o.*, 
                       COUNT(CASE WHEN cr.customer_id IS NOT NULL THEN cr.id END) as connected_customers,
                       COUNT(CASE WHEN cr.status = 'connected' AND cr.customer_id IS NOT NULL THEN 1 END) as active_connections
                FROM odps o
                LEFT JOIN cable_routes cr ON o.id = cr.odp_id
                WHERE o.id = ?
                GROUP BY o.id
            `, [id], (err, row) => {
                if (err) reject(err);
                else resolve(row);
            });
        });
        
        if (!odp) {
            db.close();
            return res.status(404).json({
                success: false,
                message: 'ODP tidak ditemukan'
            });
        }
        
        // Ambil cable routes yang terhubung ke ODP ini (hanya yang memiliki customer)
        const cableRoutes = await new Promise((resolve, reject) => {
            db.all(`
                SELECT cr.*, 
                       c.name as customer_name, c.phone as customer_phone,
                       c.latitude as customer_latitude, c.longitude as customer_longitude
                FROM cable_routes cr
                JOIN customers c ON cr.customer_id = c.id
                WHERE cr.odp_id = ? AND cr.customer_id IS NOT NULL
                ORDER BY cr.status, c.name
            `, [id], (err, rows) => {
                if (err) reject(err);
                else resolve(rows);
            });
        });
        
        db.close();
        
        res.json({
            success: true,
            data: {
                odp: odp,
                cableRoutes: cableRoutes
            }
        });
        
    } catch (error) {
        logger.error('Error getting ODP details for technician:', error);
        res.status(500).json({
            success: false,
            message: 'Gagal mengambil detail ODP'
        });
    }
});

// GET: API untuk splicing plan ODP untuk teknisi
router.get('/api/odp/:id/splicing', technicianAuth, async (req, res) => {
    try {
        const { id } = req.params;
        const db = getDatabase();
        
        const splicing = await new Promise((resolve, reject) => {
            db.all('SELECT * FROM odp_splicing WHERE odp_id = ? ORDER BY core_number ASC', [id], (err, rows) => {
                if (err) reject(err);
                else resolve(rows);
            });
        });
        
        db.close();
        res.json({ success: true, data: splicing });
    } catch (error) {
        logger.error('Error getting ODP splicing for technician:', error);
        res.status(500).json({ success: false, message: 'Gagal mengambil data splicing' });
    }
});

// GET: API untuk search ODP untuk teknisi
router.get('/api/search-odp', technicianAuth, async (req, res) => {
    try {
        const { q } = req.query;
        
        if (!q || q.length < 2) {
            return res.json({
                success: true,
                data: []
            });
        }
        
        const db = getDatabase();
        
        const odps = await new Promise((resolve, reject) => {
            db.all(`
                SELECT o.*, 
                       COUNT(cr.id) as connected_customers
                FROM odps o
                LEFT JOIN cable_routes cr ON o.id = cr.odp_id
                WHERE o.name LIKE ? OR o.code LIKE ? OR o.address LIKE ?
                GROUP BY o.id
                ORDER BY o.name
                LIMIT 10
            `, [`%${q}%`, `%${q}%`, `%${q}%`], (err, rows) => {
                if (err) reject(err);
                else resolve(rows);
            });
        });
        
        db.close();
        
        res.json({
            success: true,
            data: odps
        });
        
    } catch (error) {
        logger.error('Error searching ODP for technician:', error);
        res.status(500).json({
            success: false,
            message: 'Gagal mencari ODP'
        });
    }
});

// GET: API untuk search Pelanggan untuk teknisi (autocomplete)
router.get('/api/search-customer', technicianAuth, async (req, res) => {
    try {
        const { q } = req.query;
        
        if (!q || q.length < 2) {
            return res.json({
                success: true,
                data: []
            });
        }
        
        const db = getDatabase();
        
        const customers = await new Promise((resolve, reject) => {
            db.all(`
                SELECT id, name, username, pppoe_username 
                FROM customers 
                WHERE (name LIKE ? OR username LIKE ? OR pppoe_username LIKE ?) 
                AND status != 'deleted'
                ORDER BY name
                LIMIT 10
            `, [`%${q}%`, `%${q}%`, `%${q}%`], (err, rows) => {
                if (err) reject(err);
                else resolve(rows);
            });
        });
        
        db.close();
        
        res.json({
            success: true,
            data: customers
        });
        
    } catch (error) {
        logger.error('Error searching customer for technician:', error);
        res.status(500).json({
            success: false,
            message: 'Gagal mencari pelanggan'
        });
    }
});

// GET: API untuk cable routes berdasarkan status untuk teknisi
router.get('/api/cable-routes-by-status', technicianAuth, async (req, res) => {
    try {
        const { status } = req.query;
        
        const db = getDatabase();
        
        let query = `
            SELECT cr.*, 
                   c.name as customer_name, c.phone as customer_phone,
                   c.latitude as customer_latitude, c.longitude as customer_longitude,
                   o.name as odp_name, o.latitude as odp_latitude, o.longitude as odp_longitude
            FROM cable_routes cr
            JOIN customers c ON cr.customer_id = c.id
            JOIN odps o ON cr.odp_id = o.id
            WHERE c.latitude IS NOT NULL AND c.longitude IS NOT NULL
        `;
        
        const params = [];
        
        if (status && status !== 'all') {
            query += ' AND cr.status = ?';
            params.push(status);
        }
        
        query += ' ORDER BY cr.status, c.name';
        
        const cableRoutes = await new Promise((resolve, reject) => {
            db.all(query, params, (err, rows) => {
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
        logger.error('Error getting cable routes by status for technician:', error);
        res.status(500).json({
            success: false,
            message: 'Gagal mengambil cable routes'
        });
    }
});

// GET: API untuk maintenance log untuk teknisi
router.get('/api/maintenance-log', technicianAuth, async (req, res) => {
    try {
        const db = getDatabase();
        
        const maintenanceLogs = await new Promise((resolve, reject) => {
            db.all(`
                SELECT ml.*, 
                       cr.id as cable_route_id,
                       c.name as customer_name,
                       o.name as odp_name,
                       t.name as technician_name
                FROM cable_maintenance_logs ml
                LEFT JOIN cable_routes cr ON ml.cable_route_id = cr.id
                LEFT JOIN customers c ON cr.customer_id = c.id
                LEFT JOIN odps o ON cr.odp_id = o.id
                LEFT JOIN technicians t ON ml.performed_by = t.id
                ORDER BY ml.maintenance_date DESC, ml.created_at DESC
                LIMIT 50
            `, [], (err, rows) => {
                if (err) reject(err);
                else resolve(rows);
            });
        });
        
        db.close();
        
        res.json({
            success: true,
            data: maintenanceLogs
        });
        
    } catch (error) {
        logger.error('Error getting maintenance log for technician:', error);
        res.status(500).json({
            success: false,
            message: 'Gagal mengambil maintenance log'
        });
    }
});

// ===== ODP CRUD OPERATIONS FOR TECHNICIANS =====

// POST: Create new ODP
router.post('/api/odp', technicianAuth, async (req, res) => {
    try {
        const { 
            name, code, latitude, longitude, address, capacity, notes, status, type,
            uplink_source, core_in, tube_in, splitter_type, splitter_ratio, input_attenuation
        } = req.body;
        
        if (!name || !code || !latitude || !longitude) {
            return res.status(400).json({
                success: false,
                message: 'Nama, kode, latitude, dan longitude harus diisi'
            });
        }
        
        const db = getDatabase();
        
        const result = await new Promise((resolve, reject) => {
            db.run(`
                INSERT INTO odps (
                    name, code, latitude, longitude, address, capacity, type, notes, status, 
                    uplink_source, core_in, tube_in, splitter_type, splitter_ratio, input_attenuation,
                    created_at, updated_at
                )
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now', '+7 hours'), datetime('now', '+7 hours'))
            `, [
                name, code, latitude, longitude, address, capacity || 16, type || 'ODP', notes || '', status || 'active',
                uplink_source || '', core_in || '', tube_in || '', splitter_type || '', splitter_ratio || '', input_attenuation || ''
            ], function(err) {
                if (err) reject(err);
                else resolve({ id: this.lastID });
            });
        });

        // Save splicing plan if provided
        if (req.body.splicing && Array.isArray(req.body.splicing)) {
            const splicingData = req.body.splicing;
            await new Promise((resolve, reject) => {
                db.serialize(() => {
                    const stmt = db.prepare(`
                        INSERT INTO odp_splicing (odp_id, core_number, color, status, notes)
                        VALUES (?, ?, ?, ?, ?)
                    `);
                    splicingData.forEach(item => {
                        if (item.status) {
                            stmt.run(result.id, item.core_number, item.color, item.status, item.notes || '');
                        }
                    });
                    stmt.finalize((err) => {
                        if (err) reject(err);
                        else resolve();
                    });
                });
            });
        }
        
        // Log activity
        if (req.technician && req.technician.id) {
            db.run(`
                INSERT INTO technician_activities (technician_id, activity_type, description, metadata) 
                VALUES (?, 'odp_add', ?, ?)
            `, [
                req.technician.id, 
                `Menambahkan ODP baru: ${name} (${code})`,
                JSON.stringify({ odp_id: result.id, name, code })
            ], function(err) {
                if(err) logger.error('Error logging technician activity:', err);
            });
        }
        
        db.close();
        
        res.json({
            success: true,
            message: 'ODP berhasil ditambahkan',
            data: result
        });
        
    } catch (error) {
        logger.error('Error creating ODP for technician:', error);
        res.status(500).json({
            success: false,
            message: 'Gagal menambahkan ODP'
        });
    }
});

// PUT: Update ODP
router.put('/api/odp/:id', technicianAuth, async (req, res) => {
    try {
        const { id } = req.params;
        const { 
            name, code, latitude, longitude, address, capacity, notes, status, type,
            uplink_source, core_in, tube_in, splitter_type, splitter_ratio, input_attenuation
        } = req.body;
        
        if (!name || !code || !latitude || !longitude) {
            return res.status(400).json({
                success: false,
                message: 'Nama, kode, latitude, dan longitude harus diisi'
            });
        }
        
        const db = getDatabase();
        
        await new Promise((resolve, reject) => {
            db.run(`
                UPDATE odps 
                SET name = ?, code = ?, latitude = ?, longitude = ?, address = ?, 
                    capacity = ?, type = ?, notes = ?, status = COALESCE(?, status), 
                    uplink_source = ?, core_in = ?, tube_in = ?, splitter_type = ?, 
                    splitter_ratio = ?, input_attenuation = ?,
                    updated_at = datetime('now', '+7 hours')
                WHERE id = ?
            `, [
                name, code, latitude, longitude, address, capacity, type || 'ODP', notes, status || null, 
                uplink_source || '', core_in || '', tube_in || '', splitter_type || '', splitter_ratio || '', input_attenuation || '',
                id
            ], function(err) {
                if (err) reject(err);
                else resolve({ changes: this.changes });
            });
        });

        // Update splicing plan if provided
        if (req.body.splicing && Array.isArray(req.body.splicing)) {
            const splicingData = req.body.splicing;
            await new Promise((resolve, reject) => {
                db.serialize(() => {
                    db.run('DELETE FROM odp_splicing WHERE odp_id = ?', [id]);
                    const stmt = db.prepare(`
                        INSERT INTO odp_splicing (odp_id, core_number, color, status, notes)
                        VALUES (?, ?, ?, ?, ?)
                    `);
                    splicingData.forEach(item => {
                        if (item.status) {
                            stmt.run(id, item.core_number, item.color, item.status, item.notes || '');
                        }
                    });
                    stmt.finalize((err) => {
                        if (err) reject(err);
                        else resolve();
                    });
                });
            });
        }
        
        // Log activity
        if (req.technician && req.technician.id) {
            db.run(`
                INSERT INTO technician_activities (technician_id, activity_type, description, metadata) 
                VALUES (?, 'odp_edit', ?, ?)
            `, [
                req.technician.id, 
                `Mengedit data ODP: ${name} (${code})`,
                JSON.stringify({ odp_id: id, name, code })
            ], function(err) {
                if(err) logger.error('Error logging technician activity:', err);
            });
        }

        db.close();
        
        res.json({
            success: true,
            message: 'ODP berhasil diupdate'
        });
        
    } catch (error) {
        logger.error('Error updating ODP for technician:', error);
        res.status(500).json({
            success: false,
            message: 'Gagal mengupdate ODP'
        });
    }
});

// DELETE: Delete ODP
router.delete('/api/odp/:id', technicianAuth, async (req, res) => {
    try {
        const { id } = req.params;
        
        const db = getDatabase();
        
        // Check if ODP has connected customers
        const odp = await new Promise((resolve, reject) => {
            db.get('SELECT COUNT(*) as count FROM cable_routes WHERE odp_id = ?', [id], (err, row) => {
                if (err) reject(err);
                else resolve(row);
            });
        });
        
        if (odp.count > 0) {
            db.close();
            return res.status(400).json({
                success: false,
                message: 'Tidak dapat menghapus ODP yang masih memiliki koneksi kabel'
            });
        }
        
        await new Promise((resolve, reject) => {
            db.run('DELETE FROM odps WHERE id = ?', [id], function(err) {
                if (err) reject(err);
                else resolve({ changes: this.changes });
            });
        });
        
        db.close();
        
        res.json({
            success: true,
            message: 'ODP berhasil dihapus'
        });
        
    } catch (error) {
        logger.error('Error deleting ODP for technician:', error);
        res.status(500).json({
            success: false,
            message: 'Gagal menghapus ODP'
        });
    }
});

// POST: Tarik Kabel / Jalur Antar ODP (Fiber Tracking)
router.post('/api/cable', technicianAuth, async (req, res) => {
    try {
        const { 
            from_odp, to_odp, to_customer, 
            type, length, is_backbone,
            core_count, core_color, tube_color,
            coordinates 
        } = req.body;

        const db = getDatabase();

        // Cari ODP sumber
        const sourceOdp = await new Promise((resolve, reject) => {
            db.get('SELECT id FROM odps WHERE name = ?', [from_odp], (err, row) => {
                if (err) reject(err);
                else resolve(row);
            });
        });

        if (!sourceOdp) {
            db.close();
            return res.status(404).json({ success: false, message: 'ODP Sumber tidak ditemukan' });
        }

        if (is_backbone || to_odp) {
            // Tarik Jalur Antar ODP (Network Segment)
            const targetOdp = await new Promise((resolve, reject) => {
                db.get('SELECT id FROM odps WHERE name = ?', [to_odp], (err, row) => {
                    if (err) reject(err);
                    else resolve(row);
                });
            });

            if (!targetOdp) {
                db.close();
                return res.status(404).json({ success: false, message: 'ODP Tujuan tidak ditemukan' });
            }

            await new Promise((resolve, reject) => {
                const sql = `
                    INSERT INTO network_segments (
                        name, start_odp_id, end_odp_id, segment_type, cable_length, 
                        core_count, core_color, tube_color, coordinates, status
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'active')
                `;
                const name = `Backbone: ${from_odp} ➔ ${to_odp}`;
                db.run(sql, [
                    name, sourceOdp.id, targetOdp.id, 'Backbone', length || 0,
                    core_count || null, core_color || null, tube_color || null, coordinates || null
                ], function(err) {
                    if (err) reject(err);
                    else resolve(this.lastID);
                });
            });

        } else {
            // Tarik Kabel ke Pelanggan (Cable Route)
            const customer = await new Promise((resolve, reject) => {
                db.get('SELECT id FROM customers WHERE name = ?', [to_customer], (err, row) => {
                    if (err) reject(err);
                    else resolve(row);
                });
            });

            if (!customer) {
                db.close();
                return res.status(404).json({ success: false, message: 'Pelanggan tidak ditemukan' });
            }

            await new Promise((resolve, reject) => {
                const sql = `
                    INSERT INTO cable_routes (
                        customer_id, odp_id, cable_length, cable_type, status,
                        port_number, odp_attenuation, house_attenuation, connector_type, ont_sn
                    ) VALUES (?, ?, ?, ?, 'connected', ?, ?, ?, ?, ?)
                `;
                db.run(sql, [
                    customer.id, sourceOdp.id, length || 0, type || 'Drop Core',
                    req.body.port_number || null, req.body.odp_attenuation || '', req.body.house_attenuation || '', 
                    req.body.connector_type || 'SC/UPC', req.body.ont_sn || ''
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
                `, [sourceOdp.id, req.body.port_number || null, req.body.ont_sn || '', customer.id], (err) => {
                    if (err) reject(err);
                    else resolve();
                });
            });
        }
        
        // Log activity
        if (req.technician && req.technician.id) {
            db.run(`
                INSERT INTO technician_activities (technician_id, activity_type, description, metadata) 
                VALUES (?, 'cable_add', ?, ?)
            `, [
                req.technician.id, 
                is_backbone ? `Tarik Kabel Backbone dari ${from_odp} ke ${to_odp}` : `Tarik Kabel Drop Core dari ${from_odp} ke pelanggan ${to_customer}`,
                JSON.stringify({ from_odp, to_odp, to_customer, is_backbone })
            ], function(err) {
                if(err) logger.error('Error logging technician activity:', err);
            });
        }

        db.close();
        res.json({ success: true, message: 'Jalur kabel berhasil disimpan dan disinkronkan ke pelanggan' });

    } catch (error) {
        logger.error('Error saving cable route for technician:', error);
        res.status(500).json({ success: false, message: 'Gagal menyimpan jalur kabel: ' + error.message });
    }
});

// GET: API untuk search Pelanggan (autocomplete)
router.get('/api/customers/search', technicianAuth, async (req, res) => {
    try {
        const queryStr = req.query.query || req.query.q || '';
        const db = getDatabase();
        
        let sql = `
            SELECT id, name, phone, address, username, pppoe_username 
            FROM customers 
            WHERE status != 'deleted'
        `;
        let params = [];

        if (queryStr && queryStr.length >= 2) {
            sql += ` AND (name LIKE ? OR phone LIKE ? OR username LIKE ? OR pppoe_username LIKE ?)`;
            params.push(`%${queryStr}%`, `%${queryStr}%`, `%${queryStr}%`, `%${queryStr}%`);
        }
        
        sql += ` ORDER BY name LIMIT 15`;
        
        const customers = await new Promise((resolve, reject) => {
            db.all(sql, params, (err, rows) => {
                if (err) reject(err);
                else resolve(rows);
            });
        });
        
        db.close();
        res.json({ success: true, data: customers });
        
    } catch (error) {
        logger.error('Error searching customer for technician:', error);
        res.status(500).json({ success: false, message: 'Gagal mencari pelanggan' });
    }
});

// GET: Render ODP management page
router.get('/odp', technicianAuth, async (req, res) => {
    try {
        const technician = req.technician || {};
        const db = getDatabase();

        // Ambil data OLT untuk dropdown uplink source
        const olts = await new Promise((resolve, reject) => {
            db.all('SELECT id, name FROM olts ORDER BY name', [], (err, rows) => {
                if (err) reject(err);
                else resolve(rows || []);
            });
        });

        // Ambil data ODC (ODP type ODC) untuk dropdown uplink source
        const odcs = await new Promise((resolve, reject) => {
            db.all('SELECT id, name, code FROM odps WHERE type = "ODC" ORDER BY name', [], (err, rows) => {
                if (err) reject(err);
                else resolve(rows || []);
            });
        });

        db.close();

        res.render('technician/network/odp', { 
            technician: technician,
            olts: olts,
            odcs: odcs,
            page: 'odp'
        });
    } catch (error) {
        logger.error('Error rendering ODP page:', error);
        res.status(500).send('Gagal memuat halaman ODP');
    }
});

module.exports = router;
