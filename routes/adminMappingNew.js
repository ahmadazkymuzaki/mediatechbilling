/**
 * FIXED VERSION v3 - adminMappingNew.js
 * Fitur:
 * 1. Integrasi Leaflet-Geoman (Penyimpanan Rute Kabel)
 * 2. Auto-create kolom 'coordinates' di SQLite jika belum ada
 * 3. Fallback pemetaan ONU (ACS vs Simulasi DB)
 * 4. Kode dirapikan & Duplikasi fungsi dihapus
 */

const express = require('express');
const router = express.Router();
const sqlite3 = require('sqlite3').verbose();
const path = require('path');
const { adminAuth } = require('./adminAuth');
const cacheManager = require('../config/cacheManager');
const { resolveLineCoords } = require('../utils/mappingGeometry');
const { loadLayer } = require('../utils/mapLayers');

// ============================================================================
// HELPER FUNCTIONS
// ============================================================================

// Mendapatkan parameter value dari device ACS
function getParameterValue(device, parameterPath) {
    try {
        if (!device || !parameterPath) return null;
        
        const parts = parameterPath.split('.');
        let current = device;
        
        for (const part of parts) {
            if (current && typeof current === 'object' && current.hasOwnProperty(part)) {
                current = current[part];
            } else {
                return null;
            }
        }
        
        // Cek apakah ini objek parameter dari ACS yang memiliki property _value
        if (current !== null && typeof current === 'object' && current._value !== undefined) {
            return current._value;
        }
        
        if (current === null || current === undefined) {
            return null;
        }

        if (typeof current === 'object') {
            return JSON.stringify(current);
        }
        
        return String(current);
    } catch (error) {
        console.error(`Error getting parameter ${parameterPath}:`, error);
        return null;
    }
}

// Mendapatkan status device berdasarkan lastInform
function getDeviceStatus(lastInform) {
    if (!lastInform) return 'Offline';
    
    const now = new Date();
    const lastInformTime = new Date(lastInform);
    const diffMinutes = (now - lastInformTime) / (1000 * 60);
    
    if (diffMinutes <= 60) return 'Online';
    if (diffMinutes <= 1440) return 'Warning'; // 24 hours
    return 'Offline';
}

// Format URL foto dari database
function formatPhotoUrl(filename) {
    if (!filename) return null;
    if (typeof filename !== 'string') return null;
    filename = filename.trim();
    if (!filename || filename === 'null' || filename === 'undefined') return null;
    if (filename.startsWith('http://') || filename.startsWith('https://') || filename.startsWith('/')) {
        return filename;
    }
    return `/uploads/customers/${filename}`;
}

// Memvalidasi dan membersihkan PPPoE username
function sanitizePPPoEUsername(username) {
    if (!username) return null;
    if (typeof username === 'object') username = JSON.stringify(username);
    if (typeof username !== 'string') return null;
    
    username = username.trim();
    if (username === '-' || username === '' || username === 'null' || username === 'undefined') {
        return null;
    }
    return username;
}

// Memvalidasi device ID
function getValidDeviceId(device) {
    if (!device) return null;
    
    const possibleIds = [device._id, device.id, device.DeviceID, device._deviceId];
    for (const id of possibleIds) {
        if (id && typeof id === 'string' && id.trim() !== '') {
            return id.trim();
        }
    }
    
    return `device_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
}

// Mendapatkan nilai RXPower
function getRXPowerValue(device) {
    try {
        const rxPowerPaths = [
            'VirtualParameters.RXPower',
            'VirtualParameters.redaman',
            'InternetGatewayDevice.WANDevice.1.WANPONInterfaceConfig.RXPower',
            'Device.XPON.Interface.1.Stats.RXPower',
            'InternetGatewayDevice.WANDevice.1.WANPONInterfaceConfig.RXPower._value',
            'VirtualParameters.RXPower._value',
            'Device.XPON.Interface.1.Stats.RXPower._value'
        ];
        
        for (const path of rxPowerPaths) {
            const value = getParameterValue(device, path);
            if (value !== null && value !== undefined && value !== '') {
                const numValue = parseFloat(value);
                if (!isNaN(numValue)) {
                    return value;
                }
            }
        }
        return null;
    } catch (error) {
        console.error('Error getting RXPower:', error);
        return null;
    }
}

// Mendapatkan nilai TXPower
function getTXPowerValue(device) {
    try {
        const txPowerPaths = [
            'VirtualParameters.TXPower',
            'InternetGatewayDevice.WANDevice.1.WANPONInterfaceConfig.TXPower',
            'Device.XPON.Interface.1.Stats.TXPower',
            'InternetGatewayDevice.WANDevice.1.WANPONInterfaceConfig.TXPower._value',
            'VirtualParameters.TXPower._value',
            'Device.XPON.Interface.1.Stats.TXPower._value'
        ];
        
        for (const path of txPowerPaths) {
            const value = getParameterValue(device, path);
            if (value !== null && value !== undefined && value !== '') {
                const numValue = parseFloat(value);
                if (!isNaN(numValue)) {
                    return value;
                }
            }
        }
        return null;
    } catch (error) {
        console.error('Error getting TXPower:', error);
        return null;
    }
}


// ============================================================================
// MAIN GET MAPPING API
// ============================================================================

router.get('/api/mapping/new', adminAuth, async (req, res) => {
    try {
        console.log('🚀 New Mapping API - Loading network data...');

        // Check short-TTL cache (15s) for instant response
        const cacheKey = 'mapping:new_api_data';
        const onuOnly = req.query.onuOnly === '1';
        const slim = (p) => (onuOnly ? { onuDevices: p.onuDevices, statistics: p.statistics } : p);
        const cachedPayload = cacheManager.get(cacheKey);
        if (cachedPayload) {
            console.log('⚡ Returning cached mapping data');
            return res.json({ success: true, data: slim(cachedPayload) });
        }

        const dbPath = path.join(__dirname, '../data/billing.db');
        const db = new sqlite3.Database(dbPath);
        
        console.log('🔍 Loading network data in parallel...');

        // Fetch MikroTik active connections with 2s timeout race condition
        const getMikrotikActiveConnectionsWithTimeout = async () => {
            let timeoutId;
            try {
                const timeoutPromise = new Promise((resolve) => {
                    timeoutId = setTimeout(() => resolve(null), 2000);
                });
                const { getActivePPPoEConnections } = require('../config/mikrotik');
                const pppoePromise = getActivePPPoEConnections();
                const result = await Promise.race([pppoePromise, timeoutPromise]);
                clearTimeout(timeoutId);
                return result;
            } catch (e) {
                if (timeoutId) clearTimeout(timeoutId);
                return null;
            }
        };

        const [customers, customerMapRows, odps, olts, cableFeats, backboneFeats, pppoeResult, modemDevicesResult] = await Promise.all([
            // 1. Load customers basic
            new Promise((resolve) => {
                db.all(`
                    SELECT id, name, phone, pppoe_username, latitude, longitude, 
                           address, package_id, status, join_date, odp_id, foto_rumah, foto_modem
                    FROM customers 
                    WHERE latitude IS NOT NULL AND longitude IS NOT NULL
                    ORDER BY name
                `, [], (err, rows) => resolve(rows || []));
            }),
            
            // 2. Load customer details with package, ODP, & cached PPPoE online/offline status (zero load to MikroTik)
            new Promise((resolve) => {
                db.all(`
                    SELECT c.id, c.name, c.phone, c.pppoe_username, c.latitude, c.longitude, 
                           c.address, c.status, c.package_id, c.foto_rumah, c.foto_modem,
                           p.name as package_name, o.name as odp_name,
                           pds.online as pppoe_online
                    FROM customers c
                    LEFT JOIN packages p ON c.package_id = p.id
                    LEFT JOIN odps o ON c.odp_id = o.id
                    LEFT JOIN pppoe_downtime_state pds ON LOWER(TRIM(c.pppoe_username)) = LOWER(TRIM(pds.username))
                    WHERE c.latitude IS NOT NULL AND c.longitude IS NOT NULL
                `, [], (err, rows) => {
                    if (err) {
                        db.all(`
                            SELECT c.id, c.name, c.phone, c.pppoe_username, c.latitude, c.longitude, 
                                   c.address, c.status, c.package_id, c.foto_rumah, c.foto_modem, p.name as package_name, o.name as odp_name
                            FROM customers c
                            LEFT JOIN packages p ON c.package_id = p.id
                            LEFT JOIN odps o ON c.odp_id = o.id
                            WHERE c.latitude IS NOT NULL AND c.longitude IS NOT NULL
                        `, [], (e2, r2) => resolve(r2 || []));
                    } else {
                        resolve(rows || []);
                    }
                });
            }),
            
            // 3. Load ODPs & ODCs
            new Promise((resolve) => {
                db.all(`
                    SELECT id, name, code, latitude, longitude, address, 
                           capacity, used_ports, status, installation_date,
                           parent_odp_id, uplink_source, COALESCE(type, 'ODP') as type
                    FROM odps 
                    ORDER BY name
                `, [], (err, rows) => {
                    if (err) {
                        db.all(`SELECT id, name, code, latitude, longitude, address, capacity, used_ports, status, installation_date FROM odps ORDER BY name`, [], (e2, r2) => resolve(r2 || []));
                    } else {
                        resolve(rows || []);
                    }
                });
            }),

            // 4. Load placed OLTs (tanpa pernah memilih username/password)
            new Promise((resolve) => {
                db.all(`
                    SELECT id, name, ip_address, brand, latitude, longitude
                    FROM olts
                    WHERE latitude IS NOT NULL AND longitude IS NOT NULL
                `, [], (err, rows) => resolve(err ? [] : (rows || [])));
            }),
            
            // 5. Load all Dropcore cables (cable_routes + auto-derived customers.odp_id)
            loadLayer(db, 'cables').catch(() => []),
            
            // 6. Load all Backbone/Distribution/Sub-ODP/Feeder cables
            loadLayer(db, 'backbone').catch(() => []),

            // 7. Active PPPoE sessions
            getMikrotikActiveConnectionsWithTimeout(),

            // 8. ACS devices cached
            (async () => {
                try {
                    const { getDevicesCached } = require('../services/modem');
                    return await getDevicesCached();
                } catch (e) {
                    return null;
                }
            })()
        ]);

        db.close();

        // Build active PPPoE set
        const activePPPoEUsernames = new Set();
        if (pppoeResult && pppoeResult.success && Array.isArray(pppoeResult.data)) {
            pppoeResult.data.forEach(conn => {
                if (conn.name) activePPPoEUsernames.add(conn.name);
            });
        }

        // Build in-memory Customer Map for O(1) lookup
        const customerMap = new Map();
        if (Array.isArray(customerMapRows)) {
            customerMapRows.forEach(c => {
                if (c.pppoe_username) {
                    customerMap.set(c.pppoe_username.trim(), c);
                }
            });
        }

        // Process ONU Devices
        let onuDevices = [];
        const modemDevices = modemDevicesResult;
        
        if (Array.isArray(modemDevices) && modemDevices.length > 0) {
            for (const device of modemDevices) {
                const deviceId = getValidDeviceId(device);
                if (!deviceId) continue;
                
                const pppoeUsername1 = getParameterValue(device, 'InternetGatewayDevice.WANDevice.1.WANConnectionDevice.1.WANPPPConnection.1.Username');
                const pppoeUsername2 = getParameterValue(device, 'VirtualParameters.pppoeUsername');
                const pppoeUsername = sanitizePPPoEUsername(pppoeUsername2 || pppoeUsername1);
                
                const customerData = pppoeUsername ? customerMap.get(pppoeUsername) : null;
                
                if (customerData) {
                    const isPppoeActive = activePPPoEUsernames.has(customerData.pppoe_username);
                    const genieStatus = getDeviceStatus(device._lastInform);
                    
                    onuDevices.push({
                        id: deviceId,
                        serialNumber: getParameterValue(device, 'VirtualParameters.getSerialNumber') || getParameterValue(device, 'Device.DeviceInfo.SerialNumber') || 'N/A',
                        name: getParameterValue(device, 'DeviceID.ProductClass') || getParameterValue(device, 'Device.DeviceInfo.ProductClass') || 'N/A',
                        model: getParameterValue(device, 'Device.DeviceInfo.ModelName') || 'N/A',
                        status: isPppoeActive ? 'Online' : genieStatus,
                        ssid: getParameterValue(device, 'InternetGatewayDevice.LANDevice.1.WLANConfiguration.1.SSID') || 'N/A',
                        latitude: customerData.latitude,
                        longitude: customerData.longitude,
                        customerName: customerData.name,
                        customerPhone: customerData.phone,
                        customerPPPoE: customerData.pppoe_username,
                        customerAddress: customerData.address,
                        customerPackage: customerData.package_name,
                        customerStatus: customerData.status,
                        customerFotoRumah: formatPhotoUrl(customerData.foto_rumah),
                        customerFotoModem: formatPhotoUrl(customerData.foto_modem),
                        odpName: customerData.odp_name || 'N/A',
                        rxPower: getRXPowerValue(device) || 'N/A',
                        txPower: getTXPowerValue(device) || 'N/A',
                        temperature: getParameterValue(device, 'VirtualParameters.temperature') || 'N/A',
                        uptime: getParameterValue(device, 'VirtualParameters.deviceUptime') || 'N/A',
                        lastInform: device._lastInform || new Date().toISOString(),
                        firmware: getParameterValue(device, 'Device.DeviceInfo.SoftwareVersion') || 'N/A',
                        hardware: getParameterValue(device, 'Device.DeviceInfo.HardwareVersion') || 'N/A',
                        ipAddress: getParameterValue(device, 'InternetGatewayDevice.WANDevice.1.WANConnectionDevice.1.WANPPPConnection.1.ExternalIPAddress') || 'N/A',
                        macAddress: getParameterValue(device, 'InternetGatewayDevice.LANDevice.1.LANHostConfigManagement.1.MACAddress') || 'N/A'
                    });
                }
            }
        }

        // Tanpa data ACS: daftar ONU dibiarkan kosong (tidak membuat ONU simulasi/dummy)

        // Format basic customers list with photo URLs
        const namesById = new Map((customerMapRows || []).map(r => [r.id, r]));
        const formattedCustomers = customers.map(c => ({
            ...c,
            package_name: (namesById.get(c.id) || {}).package_name || null,
            odp_name: (namesById.get(c.id) || {}).odp_name || null,
            foto_rumah: formatPhotoUrl(c.foto_rumah),
            foto_modem: formatPhotoUrl(c.foto_modem)
        }));

        // Format Cable Routes (dari loadLayer 'cables')
        const formattedCables = (cableFeats || []).map(f => {
            const p = f.properties || {};
            const cust = namesById.get(p.customer_id) || {};
            return {
                id: p.id,
                customer_id: p.customer_id || null,
                odp_id: p.odp_id || null,
                coordinates: f._line || (f.geometry && f.geometry.coordinates ? f.geometry.coordinates.map(c => [c[1], c[0]]) : []),
                from: p.from,
                to: p.to,
                tier: p.tier || 'dropcore',
                type: 'Dropcore (ODP → Pelanggan)',
                length: p.length || 'N/A',
                status: p.status || 'connected',
                customer_status: p.customer_status || cust.status || 'active',
                customer_name: p.to,
                customer_phone: cust.phone || null,
                odp_name: p.from,
                port_number: p.port || null,
                suspect: p.suspect || 0
            };
        });
        
        const formattedBackboneCables = (backboneFeats || []).map(f => {
            const p = f.properties || {};
            return {
                id: p.id,
                coordinates: f._line || (f.geometry && f.geometry.coordinates ? f.geometry.coordinates.map(c => [c[1], c[0]]) : []),
                from: p.from,
                to: p.to,
                tier: p.tier || 'backbone',
                type: p.type || 'Backbone',
                length: p.length || 'N/A',
                status: p.status || 'active',
                name: p.name || `${p.from || '?'} → ${p.to || '?'}`
            };
        });

        // Statistics
        const statistics = {
            totalCustomers: customers.length,
            totalONU: onuDevices.length,
            onlineONU: onuDevices.filter(d => d.status === 'Online').length,
            offlineONU: onuDevices.filter(d => d.status === 'Offline').length,
            totalODP: odps.length,
            totalCables: formattedCables.length + formattedBackboneCables.length,
            totalAccessCables: formattedCables.length,
            totalBackboneCables: formattedBackboneCables.length,
            connectedCables: formattedCables.filter(c => c.status === 'connected').length,
            disconnectedCables: formattedCables.filter(c => c.status === 'disconnected').length
        };

        const responsePayload = {
            customers: formattedCustomers,
            onuDevices,
            odps,
            olts,
            cables: formattedCables,
            backboneCables: formattedBackboneCables,
            statistics
        };

        // Cache response for 15 seconds
        cacheManager.set(cacheKey, responsePayload, 15 * 1000);

        res.json({
            success: true,
            data: slim(responsePayload)
        });
        
    } catch (error) {
        console.error('❌ Error in new mapping API:', error);
        res.status(500).json({ success: false, error: error.message });
    }
});


// ============================================================================
// CRUD / EDIT ENDPOINTS
// ============================================================================

// API endpoint untuk menyimpan RUTE KABEL yang digeser (Geoman Plugin)
router.post('/api/mapping/update-cable', adminAuth, async (req, res) => {
    try {
        console.log('🔄 Update Cable Route API - Processing request...');
        const { id, type, coordinates } = req.body;

        if (!id || !type || !coordinates) {
            return res.status(400).json({ success: false, message: 'Data tidak lengkap' });
        }

        const dbPath = path.join(__dirname, '../data/billing.db');
        const db = new sqlite3.Database(dbPath);
        const coordinatesStr = JSON.stringify(coordinates);

        let savedId = id;
        const ensureCol = (tbl, col) => new Promise((ok) => {
            db.run(`ALTER TABLE ${tbl} ADD COLUMN ${col} TEXT`, () => ok());
        });
        const runSql = (sql, params = []) => new Promise((ok, no) => {
            db.run(sql, params, function (err) { return err ? no(err) : ok(this); });
        });
        const getSql = (sql, params = []) => new Promise((ok, no) => {
            db.get(sql, params, (err, row) => (err ? no(err) : ok(row)));
        });

        const rawId = String(id);
        if (type === 'access') {
            await ensureCol('cable_routes', 'coordinates');
            const mCust = rawId.match(/^cust:(\d+)$/);
            if (mCust) {
                const custId = Number(mCust[1]);
                const cust = await getSql(`SELECT id, odp_id, port_number, cable_length, cable_status FROM customers WHERE id = ?`, [custId]);
                if (!cust || !cust.odp_id) {
                    db.close();
                    return res.status(404).json({ success: false, message: 'Pelanggan belum terhubung ke ODP' });
                }
                const existing = await getSql(`SELECT id FROM cable_routes WHERE customer_id = ?`, [custId]);
                if (existing) {
                    await runSql(`UPDATE cable_routes SET coordinates = ?, odp_id = ? WHERE id = ?`, [coordinatesStr, cust.odp_id, existing.id]);
                    savedId = existing.id;
                } else {
                    const ins = await runSql(
                        `INSERT INTO cable_routes (customer_id, odp_id, cable_length, cable_type, status, port_number, coordinates) VALUES (?, ?, ?, 'Drop Core', ?, ?, ?)`,
                        [cust.id, cust.odp_id, cust.cable_length || null, cust.cable_status || 'connected', cust.port_number || null, coordinatesStr]
                    );
                    savedId = ins.lastID;
                }
            } else {
                await runSql(`UPDATE cable_routes SET coordinates = ? WHERE id = ?`, [coordinatesStr, Number(rawId)]);
            }
        } else if (type === 'backbone') {
            const mOdp = rawId.match(/^odp:(\d+):(\d+)$/);
            const mOlt = rawId.match(/^olt:(\d+):(\d+)$/);
            if (mOdp) {
                await ensureCol('odp_connections', 'coordinates');
                const fromId = Number(mOdp[1]), toId = Number(mOdp[2]);
                const existing = await getSql(
                    `SELECT id FROM odp_connections WHERE (from_odp_id = ? AND to_odp_id = ?) OR (from_odp_id = ? AND to_odp_id = ?)`,
                    [fromId, toId, toId, fromId]
                );
                if (existing) {
                    await runSql(`UPDATE odp_connections SET coordinates = ? WHERE id = ?`, [coordinatesStr, existing.id]);
                    savedId = existing.id + 10000;
                } else {
                    const ins = await runSql(
                        `INSERT INTO odp_connections (from_odp_id, to_odp_id, connection_type, status, coordinates) VALUES (?, ?, 'fiber', 'active', ?)`,
                        [fromId, toId, coordinatesStr]
                    );
                    savedId = ins.lastID + 10000;
                }
            } else if (mOlt) {
                await ensureCol('odps', 'uplink_coordinates');
                await runSql(`UPDATE odps SET uplink_coordinates = ? WHERE id = ?`, [coordinatesStr, Number(mOlt[2])]);
            } else if (Number(rawId) >= 10000) {
                await ensureCol('odp_connections', 'coordinates');
                await runSql(`UPDATE odp_connections SET coordinates = ? WHERE id = ?`, [coordinatesStr, Number(rawId) - 10000]);
            } else {
                await ensureCol('network_segments', 'coordinates');
                await runSql(`UPDATE network_segments SET coordinates = ? WHERE id = ?`, [coordinatesStr, Number(rawId)]);
            }
        } else {
            db.close();
            return res.status(400).json({ success: false, message: 'Tipe kabel tidak valid' });
        }

        db.close();
        cacheManager.del('mapping:new_api_data');
        cacheManager.del('maplayer:cables');
        cacheManager.del('maplayer:backbone');
        res.json({ success: true, id: savedId, message: 'Rute kabel berhasil disimpan' });

    } catch (error) {
        console.error('❌ Error saving cable route:', error);
        res.status(500).json({ success: false, message: 'Terjadi kesalahan server saat menyimpan rute' });
    }
});


// API endpoint untuk mendapatkan detail ODP
router.get('/odp/:id', adminAuth, async (req, res) => {
    try {
        const { id } = req.params;
        if (!id) return res.status(400).json({ success: false, message: 'ODP ID is required' });
        
        const dbPath = path.join(__dirname, '../data/billing.db');
        const db = new sqlite3.Database(dbPath);
        
        const odp = await new Promise((resolve, reject) => {
            db.get(`SELECT * FROM odps WHERE id = ?`, [id], (err, row) => {
                err ? reject(err) : resolve(row);
            });
        });
        
        db.close();
        
        if (!odp) return res.status(404).json({ success: false, message: 'ODP not found' });
        res.json({ success: true, data: odp });
        
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

// API endpoint untuk update ODP
router.post('/update-odp', adminAuth, async (req, res) => {
    try {
        const { id, name, code, capacity, used_ports, status, address, latitude, longitude, installation_date } = req.body;
        if (!id) return res.status(400).json({ success: false, message: 'Missing id' });
        
        const dbPath = path.join(__dirname, '../data/billing.db');
        const db = new sqlite3.Database(dbPath);
        
        const existingODP = await new Promise((resolve, reject) => {
            db.get(`SELECT id FROM odps WHERE id = ?`, [id], (err, row) => err ? reject(err) : resolve(row));
        });
        
        if (existingODP) {
            const fields = []; const values = [];
            if (name !== undefined) { fields.push('name = ?'); values.push(name); }
            if (code !== undefined) { fields.push('code = ?'); values.push(code); }
            if (capacity !== undefined) { fields.push('capacity = ?'); values.push(capacity); }
            if (used_ports !== undefined) { fields.push('used_ports = ?'); values.push(used_ports); }
            if (status !== undefined) { fields.push('status = ?'); values.push(status); }
            if (address !== undefined) { fields.push('address = ?'); values.push(address); }
            if (latitude !== undefined) { fields.push('latitude = ?'); values.push(latitude); }
            if (longitude !== undefined) { fields.push('longitude = ?'); values.push(longitude); }
            if (installation_date !== undefined) { fields.push('installation_date = ?'); values.push(installation_date); }
            
            fields.push('updated_at = CURRENT_TIMESTAMP');
            
            if (fields.length > 1) {
                await new Promise((resolve, reject) => {
                    values.push(id);
                    db.run(`UPDATE odps SET ${fields.join(', ')} WHERE id = ?`, values, (err) => err ? reject(err) : resolve());
                });
            }
        } else {
            if (!name || !code || !capacity) {
                db.close();
                return res.status(400).json({ success: false, message: 'Missing fields' });
            }
            await new Promise((resolve, reject) => {
                db.run(`
                    INSERT INTO odps (id, name, code, capacity, used_ports, status, address, latitude, longitude, installation_date, created_at, updated_at) 
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
                `, [id, name, code, capacity, used_ports||0, status||'active', address||'', latitude||0, longitude||0, installation_date], (err) => err ? reject(err) : resolve());
            });
        }
        
        db.close();
        
        try {
            cacheManager.del('mapping:new_api_data');
            ['odp', 'odc', 'cables', 'backbone'].forEach(k => cacheManager.del(`maplayer:${k}`));
            cacheManager.invalidatePattern('modem:*');
        } catch (e) {}
        
        res.json({ success: true, message: 'ODP updated successfully' });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

// API endpoint untuk update Customer
router.post('/update-customer', adminAuth, async (req, res) => {
    try {
        const { id, name, phone, email, pppoe_username, status, address, latitude, longitude, package_id, odp_id, join_date } = req.body;
        if (!id || !name || !phone) return res.status(400).json({ success: false, message: 'Missing fields' });
        
        const dbPath = path.join(__dirname, '../data/billing.db');
        const db = new sqlite3.Database(dbPath);
        
        const existing = await new Promise((resolve, reject) => {
            db.get(`SELECT id FROM customers WHERE id = ?`, [id], (err, row) => err ? reject(err) : resolve(row));
        });
        
        if (existing) {
            await new Promise((resolve, reject) => {
                db.run(`
                    UPDATE customers SET 
                        name=?, phone=?, email=?, pppoe_username=?, status=?, address=?, 
                        latitude=?, longitude=?, package_id=?, odp_id=?, join_date=?
                    WHERE id=?
                `, [name, phone, email, pppoe_username, status, address, latitude, longitude, package_id, odp_id, join_date, id], (err) => err ? reject(err) : resolve());
            });
        }
        
        db.close();
        
        try {
            cacheManager.del('mapping:new_api_data');
            ['odp', 'odc', 'cables', 'backbone'].forEach(k => cacheManager.del(`maplayer:${k}`));
            cacheManager.invalidatePattern('modem:*');
        } catch (e) {}
        
        res.json({ success: true, message: 'Customer updated' });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

// API endpoint untuk update ONU device (Local DB tracking)
router.post('/update-onu', adminAuth, async (req, res) => {
    try {
        const { id, name, serial_number, mac_address, ip_address, status, latitude, longitude, customer_id, odp_id } = req.body;
        if (!id || !name || !serial_number || !mac_address) return res.status(400).json({ success: false, message: 'Missing fields' });
        
        const dbPath = path.join(__dirname, '../data/billing.db');
        const db = new sqlite3.Database(dbPath);
        
        const existing = await new Promise((resolve, reject) => {
            db.get(`SELECT id FROM onu_devices WHERE id = ?`, [id], (err, row) => err ? reject(err) : resolve(row));
        });
        
        if (existing) {
            await new Promise((resolve, reject) => {
                db.run(`
                    UPDATE onu_devices SET name=?, serial_number=?, mac_address=?, ip_address=?, status=?, latitude=?, longitude=?, customer_id=?, odp_id=?, updated_at=CURRENT_TIMESTAMP WHERE id=?
                `, [name, serial_number, mac_address, ip_address, status, latitude, longitude, customer_id, odp_id, id], (err) => err ? reject(err) : resolve());
            });
        } else {
            await new Promise((resolve, reject) => {
                db.run(`
                    INSERT INTO onu_devices (id, name, serial_number, mac_address, ip_address, status, latitude, longitude, customer_id, odp_id, created_at, updated_at) 
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
                `, [id, name, serial_number, mac_address, ip_address, status, latitude, longitude, customer_id, odp_id], (err) => err ? reject(err) : resolve());
            });
        }
        
        db.close();
        cacheManager.del('mapping:new_api_data');
        res.json({ success: true, message: 'ONU updated in tracking db' });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

// API endpoint untuk restart ONU device via ACS
router.post('/restart-onu', adminAuth, async (req, res) => {
    res.status(503).json({ success: false, message: require('../services/modem').PESAN });
});

module.exports = router;