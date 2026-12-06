const express = require('express');
const router = express.Router();
const { authManager } = require('./technicianAuth');
const { dbGet } = require('../services/dbService');
const mikrotik = require('../config/mikrotik');
const genieacs = require('../config/genieacs');
const logger = require('../config/logger');

// Middleware untuk mengizinkan akses dari admin atau teknisi (dengan validasi session DB teknisi)
const authMiddleware = async (req, res, next) => {
    if (req.session && req.session.isAdmin) {
        return next();
    }
    if (req.session && req.session.technicianSessionId) {
        try {
            const session = await authManager.validateSession(req.session.technicianSessionId);
            if (session) {
                req.technician = {
                    id: session.technician_id || session.id,
                    name: session.name,
                    phone: session.phone,
                    area_ids: session.area_ids ? session.area_ids.split(',').map(id => parseInt(id, 10)).filter(n => !isNaN(n)) : []
                };
                return next();
            }
        } catch (err) {
            logger.warn('[DIAGNOSTICS] Session check failed:', err.message);
        }
    }
    res.status(401).json({ success: false, message: 'Unauthorized' });
};

/**
 * API: Pencarian pelanggan untuk troubleshoot
 * GET /api/diagnostics/search-customers?q=nama
 */
router.get('/search-customers', authMiddleware, async (req, res) => {
    try {
        const query = req.query.q;
        if (!query || query.length < 2) {
            return res.json({ success: true, data: [] });
        }

        let sql = `
            SELECT id, name, pppoe_username, phone, address 
            FROM customers 
            WHERE (name LIKE ? OR pppoe_username LIKE ? OR phone LIKE ?)
        `;
        const params = [`%${query}%`, `%${query}%`, `%${query}%`];

        if (!req.session.isAdmin && req.technician && Array.isArray(req.technician.area_ids) && req.technician.area_ids.length > 0) {
            const ph = req.technician.area_ids.map(() => '?').join(',');
            sql += ` AND coverage_area_id IN (${ph})`;
            params.push(...req.technician.area_ids);
        }
        sql += ` LIMIT 10`;

        const { dbAll } = require('../services/dbService');
        const customers = await dbAll(sql, params);

        res.json({ success: true, data: customers });
    } catch (error) {
        logger.error('Error searching customers for troubleshoot:', error);
        res.status(500).json({ success: false, message: 'Gagal mencari pelanggan' });
    }
});

/**
 * API: Troubleshoot Real-time
 * GET /api/diagnostics/troubleshoot/:customerId
 */
router.get('/troubleshoot/:customerId', authMiddleware, async (req, res) => {
    try {
        const { customerId } = req.params;
        const customer = await dbGet('SELECT * FROM customers WHERE id = ?', [customerId]);

        if (!customer) {
            return res.status(404).json({ success: false, message: 'Pelanggan tidak ditemukan' });
        }

        if (!req.session.isAdmin && req.technician && Array.isArray(req.technician.area_ids) && req.technician.area_ids.length > 0) {
            if (!req.technician.area_ids.includes(Number(customer.coverage_area_id))) {
                return res.status(403).json({ success: false, message: 'Akses ditolak: pelanggan di luar area teknisi' });
            }
        }

        const username = customer.pppoe_username;
        if (!username) {
            return res.status(400).json({ success: false, message: 'Pelanggan tidak memiliki username PPPoE' });
        }

        const results = {
            customer: {
                id: customer.id,
                name: customer.name,
                username: username,
                phone: customer.phone
            },
            mikrotik: {
                online: false,
                uptime: 'N/A',
                address: 'N/A',
                callerId: 'N/A',
                traffic: { rx: 0, tx: 0 },
                ping: { avg: 0, loss: 0, details: [] },
                lastLogout: 'N/A'
            },
            genieacs: null,
            summary: ''
        };

        // 1. Cek MikroTik Active Session
        const activeConns = await mikrotik.getActivePPPoEConnections();
        const active = activeConns.success && Array.isArray(activeConns.data) 
            ? activeConns.data.find(c => c.name === username) 
            : null;

        if (active) {
            results.mikrotik.online = true;
            results.mikrotik.uptime = active.uptime;
            results.mikrotik.address = active.address;
            results.mikrotik.callerId = active['caller-id'];

            // 1a. Monitor Traffic (Real-time 2 detik)
            try {
                const traffic = await mikrotik.getPPPoETraffic(username);
                results.mikrotik.traffic = traffic;
            } catch (e) {
                logger.warn(`Failed to get traffic for ${username}: ${e.message}`);
            }

            // 1b. Ping Test
            try {
                // Get router config for this specific active connection
                let routerConfig = null;
                if (active.router_id) {
                    routerConfig = await dbGet('SELECT * FROM routers WHERE id = ?', [active.router_id]);
                }

                const pingResult = await mikrotik.pingHost(active.address, '5', routerConfig);
                
                if (pingResult.success && Array.isArray(pingResult.data)) {
                    // Helper untuk membaca waktu MikroTik (mendukung ms, us, s)
                    const parseTime = (timeStr) => {
                        if (!timeStr) return 0;
                        let str = timeStr.toString().toLowerCase();
                        if (str.includes('<')) return 0.5;
                        if (/^[0-9.]+$/.test(str)) return parseFloat(str);

                        let totalMs = 0;
                        let msMatch = str.match(/([0-9.]+)\s*ms/);
                        if (msMatch) totalMs += parseFloat(msMatch[1]);
                        
                        let usMatch = str.match(/([0-9.]+)\s*us/);
                        if (usMatch) totalMs += parseFloat(usMatch[1]) / 1000;

                        let noMsUs = str.replace(/[0-9.]+\s*ms/, '').replace(/[0-9.]+\s*us/, '');
                        let sMatch = noMsUs.match(/([0-9.]+)\s*s/);
                        if (sMatch) totalMs += parseFloat(sMatch[1]) * 1000;

                        if (totalMs === 0 && /[0-9.]/.test(str)) {
                            let numericMatch = str.match(/[0-9.]+/);
                            return numericMatch ? parseFloat(numericMatch[0]) : 0;
                        }
                        return totalMs;
                    };

                    // Cari baris summary (biasanya baris terakhir di v7) yang punya field 'avg-rtt'
                    const summary = pingResult.data.find(p => p['avg-rtt'] !== undefined);
                    
                    if (summary) {
                        // Jika ada summary, ambil langsung dari situ
                        let avgMs = parseTime(summary['avg-rtt']);
                        results.mikrotik.ping.avg = avgMs.toFixed(2);
                        results.mikrotik.ping.loss = parseInt(summary['packet-loss']) || 0;
                    } else {
                        // Fallback ke hitung manual jika summary tidak ada (v6)
                        const successfulPings = pingResult.data.filter(p => (p.host || p.address) && (p.status === 'received' || !p.status));
                        const total = pingResult.data.filter(p => p.host || p.address).length || 5;
                        const received = successfulPings.length;
                        
                        results.mikrotik.ping.loss = Math.round(((total - received) / total) * 100);
                        
                        if (received > 0) {
                            const totalTime = successfulPings.reduce((sum, p) => sum + parseTime(p.time), 0);
                            results.mikrotik.ping.avg = (totalTime / received).toFixed(2);
                        }
                    }
                    results.mikrotik.ping.details = pingResult.data;
                }
            } catch (e) {
                logger.warn(`Failed to ping ${active.address}: ${e.message}`);
            }
        } else {
            // 1c. Get Last Logout if Offline
            try {
                const secret = await mikrotik.getPPPoEUserByUsername(username);
                if (secret) {
                    results.mikrotik.lastLogout = secret['last-logged-out'] || 'N/A';
                    results.mikrotik.lastDisconnectReason = secret['last-disconnect-reason'] || 'N/A';
                    results.mikrotik.disabled = secret.disabled === 'true' || secret.disabled === true;
                }
            } catch (e) {}
        }

        // 2. Cek GenieACS (ONU)
        try {
            let device = await genieacs.genieacsApi.findDeviceByPPPoE(username).catch(() => null);
            
            // Fallback 1: Cari berdasarkan Serial Number jika ada di DB pelanggan
            if (!device && customer.onu_sn) {
                logger.info(`[DIAG] Device not found by PPPoE ${username}, trying SN: ${customer.onu_sn}`);
                device = await genieacs.genieacsApi.findDeviceBySN(customer.onu_sn).catch((err) => {
                    logger.error(`[DIAG] SN Search error: ${err.message}`);
                    return null;
                });
            }

            // Fallback 2: Cari berdasarkan MAC Address dari Caller-ID MikroTik
            if (!device && active && active.callerId) {
                logger.info(`[DIAG] Device not found by SN, trying Caller-ID (MAC): ${active.callerId}`);
                device = await genieacs.genieacsApi.findDeviceBySN(active.callerId).catch((err) => {
                    logger.error(`[DIAG] Caller-ID Search error: ${err.message}`);
                    return null;
                });
            }

            if (device) {
                logger.info(`[DIAG] Found device: ${device._id}`);
                const summary = await genieacs.getTechnicalSummary(device._id);
                results.genieacs = summary;
                logger.info(`[DIAG] GenieACS summary for ${username}: ${JSON.stringify(summary)}`);
            } else {
                logger.warn(`[DIAG] Device not found for ${username} (PPPoE/SN/MAC)`);
            }
        } catch (e) {
            logger.error(`[DIAG] GenieACS failed for ${username}: ${e.message}`);
        }

        // 3. Generate Summary
        if (!results.mikrotik.online) {
            results.summary = `Pelanggan sedang OFFLINE. Terakhir terlihat: ${results.mikrotik.lastLogout}.`;
            if (results.mikrotik.disabled) results.summary += " Akun dalam status NONAKTIF (Isolir/Disable).";
        } else {
            const loss = results.mikrotik.ping.loss;
            const avgPing = results.mikrotik.ping.avg;
            
            if (loss > 20) {
                results.summary = `Koneksi TIDAK STABIL. Packet Loss tinggi (${loss}%). Perlu pengecekan kabel/signal.`;
            } else if (avgPing > 100) {
                results.summary = `Koneksi LAMBAT/Laten Tinggi (${avgPing}ms). Mungkin ada gangguan transmisi atau penggunaan bandwidth penuh.`;
            } else {
                results.summary = `Koneksi NORMAL. Ping stabil di ${avgPing}ms tanpa packet loss berarti.`;
            }

            if (results.genieacs && results.genieacs.rxPower !== 'N/A') {
                const rx = parseFloat(results.genieacs.rxPower);
                if (rx < -27) {
                    results.summary += ` WARNING: Redaman ONU lemah (${rx} dBm).`;
                }
            }
        }

        res.json({ success: true, data: results });
    } catch (error) {
        logger.error('Troubleshoot API Error:', error);
        res.status(500).json({ success: false, message: error.message });
    }
});

/**
 * API: Kick Session (Disconnect PPPoE)
 * POST /api/diagnostics/kick-session (and authenticated GET fallback for legacy UI)
 */
async function handleKickSession(req, res) {
    try {
        const username = req.params.username || req.body?.username;
        if (!username || !/^[a-zA-Z0-9._@-]{1,64}$/.test(String(username))) {
            return res.status(400).json({ success: false, message: 'Username PPPoE tidak valid' });
        }

        if (!req.session.isAdmin && req.technician && Array.isArray(req.technician.area_ids) && req.technician.area_ids.length > 0) {
            const cust = await dbGet('SELECT coverage_area_id FROM customers WHERE pppoe_username = ?', [username]);
            if (!cust || !req.technician.area_ids.includes(Number(cust.coverage_area_id))) {
                return res.status(403).json({ success: false, message: 'Akses ditolak: pelanggan di luar area teknisi' });
            }
        }

        const conn = await mikrotik.getMikrotikConnection();
        if (!conn) throw new Error('Koneksi MikroTik gagal');

        // Cari ID di ppp/active
        const active = await conn.write('/ppp/active/print', [`?name=${username}`]);
        if (active && active.length > 0) {
            for (const session of active) {
                await conn.write('/ppp/active/remove', [`=.id=${session['.id']}`]);
            }
            res.json({ success: true, message: `Sesi PPPoE untuk ${username} berhasil diputus.` });
        } else {
            res.json({ success: false, message: 'Sesi pelanggan tidak aktif.' });
        }
    } catch (error) {
        res.status(500).json({ success: false, message: 'Gagal memutus sesi pelanggan' });
    }
}

router.post('/kick-session', authMiddleware, handleKickSession);
router.post('/kick-session/:username', authMiddleware, handleKickSession);
router.get('/kick-session/:username', authMiddleware, handleKickSession);

module.exports = router;
