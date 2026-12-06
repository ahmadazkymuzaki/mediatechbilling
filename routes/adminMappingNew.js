/**
 * FIXED VERSION v3 - adminMappingNew.js
 * Fitur:
 * 1. Integrasi Leaflet-Geoman (Penyimpanan Rute Kabel)
 * 2. Auto-create kolom 'coordinates' di SQLite jika belum ada
 * 3. Fallback pemetaan ONU (GenieACS vs Simulasi DB)
 * 4. Kode dirapikan & Duplikasi fungsi dihapus
 */

const express = require('express');
const router = express.Router();
const sqlite3 = require('sqlite3').verbose();
const path = require('path');
const { adminAuth } = require('./adminAuth');
const cacheManager = require('../config/cacheManager');

// ============================================================================
// HELPER FUNCTIONS
// ============================================================================

// Mendapatkan parameter value dari device GenieACS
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
        
        // Cek apakah ini objek parameter dari GenieACS yang memiliki property _value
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
        const cachedPayload = cacheManager.get(cacheKey);
        if (cachedPayload) {
            console.log('⚡ Returning cached mapping data');
            return res.json({ success: true, data: cachedPayload });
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

        const [customers, customerMapRows, odps, cables, backboneCables, pppoeResult, genieacsDevicesResult] = await Promise.all([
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
            
            // 2. Load customer details with package & ODP names in 1 query for O(1) device mapping
            new Promise((resolve) => {
                db.all(`
                    SELECT c.id, c.name, c.phone, c.pppoe_username, c.latitude, c.longitude, 
                           c.address, c.status, c.package_id, c.foto_rumah, c.foto_modem, p.name as package_name, o.name as odp_name
                    FROM customers c
                    LEFT JOIN packages p ON c.package_id = p.id
                    LEFT JOIN odps o ON c.odp_id = o.id
                    WHERE c.latitude IS NOT NULL AND c.longitude IS NOT NULL
                `, [], (err, rows) => resolve(rows || []));
            }),
            
            // 3. Load ODPs
            new Promise((resolve) => {
                db.all(`
                    SELECT id, name, code, latitude, longitude, address, 
                           capacity, used_ports, status, installation_date
                    FROM odps 
                    ORDER BY name
                `, [], (err, rows) => resolve(rows || []));
            }),
            
            // 4. Load cables with coordinates
            new Promise((resolve) => {
                db.all(`
                    SELECT cr.id, cr.customer_id, cr.odp_id, cr.cable_length, cr.cable_type, 
                           cr.installation_date, cr.status, cr.port_number, cr.notes, cr.coordinates,
                           c.name as customer_name, c.phone as customer_phone,
                           c.latitude as customer_latitude, c.longitude as customer_longitude,
                           o.name as odp_name, o.code as odp_code,
                           o.latitude as odp_latitude, o.longitude as odp_longitude
                    FROM cable_routes cr
                    LEFT JOIN customers c ON cr.customer_id = c.id
                    LEFT JOIN odps o ON cr.odp_id = o.id
                    WHERE c.latitude IS NOT NULL AND c.longitude IS NOT NULL 
                    AND o.latitude IS NOT NULL AND o.longitude IS NOT NULL
                    ORDER BY cr.id
                `, [], (err, rows) => {
                    if (err && err.message.includes('no such column')) {
                        // Fallback if coordinates column does not exist
                        db.all(`
                            SELECT cr.id, cr.customer_id, cr.odp_id, cr.cable_length, cr.cable_type, 
                                   cr.installation_date, cr.status, cr.port_number, cr.notes, NULL as coordinates,
                                   c.name as customer_name, c.phone as customer_phone,
                                   c.latitude as customer_latitude, c.longitude as customer_longitude,
                                   o.name as odp_name, o.code as odp_code,
                                   o.latitude as odp_latitude, o.longitude as odp_longitude
                            FROM cable_routes cr
                            LEFT JOIN customers c ON cr.customer_id = c.id
                            LEFT JOIN odps o ON cr.odp_id = o.id
                            WHERE c.latitude IS NOT NULL AND c.longitude IS NOT NULL 
                            AND o.latitude IS NOT NULL AND o.longitude IS NOT NULL
                            ORDER BY cr.id
                        `, [], (e, r) => resolve(r || []));
                    } else {
                        resolve(rows || []);
                    }
                });
            }),
            
            // 5. Load Backbone cables
            new Promise((resolve) => {
                db.all(`
                    SELECT ns.id, ns.name, ns.start_odp_id, ns.end_odp_id, ns.cable_length, 
                           ns.segment_type, ns.installation_date, ns.status, ns.notes, ns.coordinates,
                           start_odp.name as start_odp_name, start_odp.code as start_odp_code,
                           start_odp.latitude as start_odp_latitude, start_odp.longitude as start_odp_longitude,
                           end_odp.name as end_odp_name, end_odp.code as end_odp_code,
                           end_odp.latitude as end_odp_latitude, end_odp.longitude as end_odp_longitude,
                           'network_segments' as source_table
                    FROM network_segments ns
                    LEFT JOIN odps start_odp ON ns.start_odp_id = start_odp.id
                    LEFT JOIN odps end_odp ON ns.end_odp_id = end_odp.id
                    WHERE start_odp.latitude IS NOT NULL AND start_odp.longitude IS NOT NULL 
                      AND end_odp.latitude IS NOT NULL AND end_odp.longitude IS NOT NULL
                    
                    UNION ALL
                    
                    SELECT oc.id + 10000 as id, 
                           'Connection-' || from_odp.name || '-' || to_odp.name as name,
                           oc.from_odp_id as start_odp_id, oc.to_odp_id as end_odp_id, 
                           oc.cable_length, oc.connection_type as segment_type, 
                           oc.installation_date, oc.status, oc.notes, oc.coordinates,
                           from_odp.name as start_odp_name, from_odp.code as start_odp_code,
                           from_odp.latitude as start_odp_latitude, from_odp.longitude as start_odp_longitude,
                           to_odp.name as end_odp_name, to_odp.code as end_odp_code,
                           to_odp.latitude as end_odp_latitude, to_odp.longitude as end_odp_longitude,
                           'odp_connections' as source_table
                    FROM odp_connections oc
                    LEFT JOIN odps from_odp ON oc.from_odp_id = from_odp.id
                    LEFT JOIN odps to_odp ON oc.to_odp_id = to_odp.id
                    WHERE from_odp.latitude IS NOT NULL AND from_odp.longitude IS NOT NULL 
                      AND to_odp.latitude IS NOT NULL AND to_odp.longitude IS NOT NULL
                      AND oc.status = 'active'
                `, [], (err, rows) => resolve(rows || []));
            }),

            // 6. Active PPPoE sessions
            getMikrotikActiveConnectionsWithTimeout(),

            // 7. GenieACS devices cached
            (async () => {
                try {
                    const { getDevicesCached } = require('../config/genieacs');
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
        const genieacsDevices = genieacsDevicesResult;
        
        if (Array.isArray(genieacsDevices) && genieacsDevices.length > 0) {
            for (const device of genieacsDevices) {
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
                        password: getParameterValue(device, 'InternetGatewayDevice.LANDevice.1.WLANConfiguration.1.PreSharedKey.1.KeyPassphrase') || 'N/A',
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

        // Fallback if no GenieACS data available
        if (onuDevices.length === 0) {
            onuDevices = customers.map((c, i) => {
                const isPppoeActive = activePPPoEUsernames.has(c.pppoe_username);
                return {
                    id: `fallback_${c.id}`,
                    serialNumber: `SIM${c.id.toString().padStart(4, '0')}`,
                    name: `ONU ${c.name}`,
                    model: 'Simulated ONU',
                    status: isPppoeActive ? 'Online' : 'Offline',
                    ssid: `WIFI_${c.name.split(' ')[0]}`,
                    latitude: c.latitude,
                    longitude: c.longitude,
                    customerName: c.name,
                    customerPhone: c.phone,
                    customerPPPoE: c.pppoe_username,
                    customerAddress: c.address,
                    customerStatus: c.status,
                    customerFotoRumah: formatPhotoUrl(c.foto_rumah),
                    customerFotoModem: formatPhotoUrl(c.foto_modem),
                    rxPower: isPppoeActive ? '-19.5' : 'N/A',
                    txPower: isPppoeActive ? '2.1' : 'N/A',
                    uptime: isPppoeActive ? 'Live' : 'N/A',
                    ipAddress: `192.168.1.${100 + i}`,
                    macAddress: `00:11:22:33:44:${i.toString(16).padStart(2, '0')}`
                };
            });
        }

        // Format basic customers list with photo URLs
        const formattedCustomers = customers.map(c => ({
            ...c,
            foto_rumah: formatPhotoUrl(c.foto_rumah),
            foto_modem: formatPhotoUrl(c.foto_modem)
        }));

        // Format Cable Routes
        const formattedCables = cables.map(cable => {
            let coords;
            if (cable.coordinates) {
                try {
                    coords = JSON.parse(cable.coordinates);
                } catch (e) {
                    coords = [[cable.odp_latitude, cable.odp_longitude], [cable.customer_latitude, cable.customer_longitude]];
                }
            } else {
                coords = [[cable.odp_latitude, cable.odp_longitude], [cable.customer_latitude, cable.customer_longitude]];
            }

            return {
                id: cable.id,
                coordinates: coords,
                from: cable.odp_name,
                to: cable.customer_name,
                type: 'Access Cable',
                length: cable.cable_length || 'N/A',
                status: cable.status,
                customer_name: cable.customer_name,
                customer_phone: cable.customer_phone,
                odp_name: cable.odp_name,
                port_number: cable.port_number,
                notes: cable.notes
            };
        });
        
        const formattedBackboneCables = backboneCables.map(cable => {
            let coords;
            if (cable.coordinates) {
                try {
                    coords = JSON.parse(cable.coordinates);
                } catch (e) {
                    coords = [[cable.start_odp_latitude, cable.start_odp_longitude], [cable.end_odp_latitude, cable.end_odp_longitude]];
                }
            } else {
                coords = [[cable.start_odp_latitude, cable.start_odp_longitude], [cable.end_odp_latitude, cable.end_odp_longitude]];
            }

            return {
                id: cable.id,
                coordinates: coords,
                from: cable.start_odp_name,
                to: cable.end_odp_name,
                type: cable.segment_type || 'Backbone',
                length: cable.cable_length || 'N/A',
                status: cable.status,
                name: cable.name,
                notes: cable.notes
            };
        });

        // Statistics
        const statistics = {
            totalCustomers: customers.length,
            totalONU: onuDevices.length,
            onlineONU: onuDevices.filter(d => d.status === 'Online').length,
            offlineONU: onuDevices.filter(d => d.status === 'Offline').length,
            totalODP: odps.length,
            totalCables: cables.length,
            totalBackboneCables: backboneCables.length,
            connectedCables: cables.filter(c => c.status === 'connected').length,
            disconnectedCables: cables.filter(c => c.status === 'disconnected').length
        };

        const responsePayload = {
            customers: formattedCustomers,
            onuDevices,
            odps,
            cables: formattedCables,
            backboneCables: formattedBackboneCables,
            statistics
        };

        // Cache response for 15 seconds
        cacheManager.set(cacheKey, responsePayload, 15 * 1000);

        res.json({
            success: true,
            data: responsePayload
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

        await new Promise((resolve, reject) => {
            let query = '';
            let queryId = id;
            let tableName = '';

            // Tentukan tabel berdasarkan tipe (access / backbone)
            if (type === 'access') {
                tableName = 'cable_routes';
                query = `UPDATE cable_routes SET coordinates = ? WHERE id = ?`;
            } else if (type === 'backbone') {
                // Perhatikan union all id+10000 di saat select
                if (id >= 10000) {
                    tableName = 'odp_connections';
                    query = `UPDATE odp_connections SET coordinates = ? WHERE id = ?`;
                    queryId = id - 10000;
                } else {
                    tableName = 'network_segments';
                    query = `UPDATE network_segments SET coordinates = ? WHERE id = ?`;
                }
            }

            if (!query) {
                return reject(new Error('Tipe kabel tidak valid'));
            }

            // Fungsi eksekusi agar bisa di-retry jika kolom belum ada
            const executeQuery = () => {
                db.run(query, [coordinatesStr, queryId], function(err) {
                    if (err) {
                        // Jika kolom coordinates belum ada di tabel, buat kolomnya secara otomatis
                        if (err.message.includes('no such column')) {
                            console.log(`⚠️ Kolom 'coordinates' belum ada. Menambahkan otomatis ke tabel ${tableName}...`);
                            db.run(`ALTER TABLE ${tableName} ADD COLUMN coordinates TEXT`, (alterErr) => {
                                if (alterErr) {
                                    reject(alterErr);
                                } else {
                                    console.log(`✅ Kolom 'coordinates' berhasil ditambahkan ke ${tableName}. Mengulang save...`);
                                    db.run(query, [coordinatesStr, queryId], (retryErr) => {
                                        if (retryErr) reject(retryErr);
                                        else resolve();
                                    });
                                }
                            });
                        } else {
                            reject(err);
                        }
                    } else {
                        resolve();
                    }
                });
            };

            executeQuery();
        });

        db.close();
        cacheManager.del('mapping:new_api_data');
        res.json({ success: true, message: 'Rute kabel berhasil disimpan' });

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
            cacheManager.invalidatePattern('genieacs:*');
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
            cacheManager.invalidatePattern('genieacs:*');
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

// API endpoint untuk restart ONU device via GenieACS
router.post('/restart-onu', adminAuth, async (req, res) => {
    try {
        const { deviceId, deviceName, serialNumber, customerName } = req.body;
        if (!deviceId) return res.status(400).json({ success: false, message: 'deviceId required' });
        
        const { getGenieACSConfig } = require('../config/genieacs');
        const genieacsConfig = getGenieACSConfig();
        
        if (!genieacsConfig || !genieacsConfig.url || !genieacsConfig.username || !genieacsConfig.password) {
            return res.status(500).json({ success: false, message: 'GenieACS config invalid' });
        }
        
        const genieacsUrl = `${genieacsConfig.url}/devices/${encodeURIComponent(deviceId)}/tasks`;
        const auth = Buffer.from(`${genieacsConfig.username}:${genieacsConfig.password}`).toString('base64');
        
        const restartTask = { name: 'reboot', objectName: 'Device.Reboot', object: 'Device.Reboot', parameters: { 'CommandKey': 'Reboot' } };
        
        const response = await fetch(genieacsUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'Authorization': `Basic ${auth}` },
            body: JSON.stringify(restartTask)
        });
        
        if (!response.ok) {
            const errorText = await response.text();
            return res.status(500).json({ success: false, message: `GenieACS error: ${response.status} - ${errorText}` });
        }
        
        const result = await response.json();
        
        try {
            const dbPath = path.join(__dirname, '../data/billing.db');
            const db = new sqlite3.Database(dbPath);
            await new Promise((resolve) => {
                db.run(`
                    INSERT INTO device_actions (device_id, device_name, serial_number, customer_name, action_type, action_status, action_details, created_at) 
                    VALUES (?, ?, ?, ?, 'restart', 'initiated', ?, CURRENT_TIMESTAMP)
                `, [deviceId, deviceName||'Unknown', serialNumber||'Unknown', customerName||'Unknown', JSON.stringify(result)], () => resolve());
            });
            db.close();
        } catch (logError) {}
        
        res.json({ success: true, message: 'Reboot task queued in GenieACS' });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

module.exports = router;