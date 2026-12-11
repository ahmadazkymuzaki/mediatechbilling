const express = require('express');
const router = express.Router();
const { addHotspotUser, getActiveHotspotUsers, getHotspotProfiles, deleteHotspotUser, generateHotspotVouchers, getHotspotServers, disconnectHotspotUser } = require('../config/mikrotik');
const { getMikrotikConnection } = require('../config/mikrotik');
const fs = require('fs');
const path = require('path');
const { getSettingsWithCache } = require('../config/settingsManager')
const { getVersionInfo, getVersionBadge } = require('../config/version-utils');
const mikrotikMirrorService = require('../services/mikrotikMirrorService');
const { adminAuth } = require('./adminAuth');

// Require authenticated admin session for all hotspot management routes
router.use(adminAuth);

// Helper function untuk mengambil setting voucher online
async function getVoucherOnlineSettings() {
    const sqlite3 = require('sqlite3').verbose();
    const db = new sqlite3.Database('./data/billing.db');

    return new Promise((resolve, reject) => {
        // Ensure table exists
        db.run(`
            CREATE TABLE IF NOT EXISTS voucher_online_settings (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                package_id TEXT NOT NULL UNIQUE,
                name TEXT NOT NULL DEFAULT '',
                profile TEXT NOT NULL,
                digits INTEGER NOT NULL DEFAULT 5,
                price INTEGER DEFAULT 0,
                duration INTEGER DEFAULT 24,
                duration_type TEXT DEFAULT 'hours',
                enabled INTEGER NOT NULL DEFAULT 1,
                created_at DATETIME DEFAULT (datetime('now', '+7 hours')),
                updated_at DATETIME DEFAULT (datetime('now', '+7 hours'))
            )
        `, (err) => {
            if (err) {
                console.error('Error creating voucher_online_settings table:', err);
                resolve({});
                return;
            }

            // Insert default settings if table is empty
            db.get('SELECT COUNT(*) as count FROM voucher_online_settings', (err, row) => {
                if (err || row.count === 0) {
                    // Get first available profile from Mikrotik as default
                    const { getHotspotProfiles } = require('../config/mikrotik');
                    getHotspotProfiles().then(profilesResult => {
                        const defaultProfile = (profilesResult.success && profilesResult.data && profilesResult.data.length > 0) 
                            ? profilesResult.data[0].name 
                            : 'default';
                        
                        const defaultSettings = [
                            ['3k', '3rb - 1 Hari', defaultProfile, 5, 0, 24, 'hours', 1],
                            ['5k', '5rb - 2 Hari', defaultProfile, 5, 0, 48, 'hours', 1],
                            ['10k', '10rb - 5 Hari', defaultProfile, 5, 0, 120, 'hours', 1],
                            ['15k', '15rb - 8 Hari', defaultProfile, 5, 0, 192, 'hours', 1],
                            ['25k', '25rb - 15 Hari', defaultProfile, 5, 0, 360, 'hours', 1],
                            ['50k', '50rb - 30 Hari', defaultProfile, 5, 0, 720, 'hours', 1]
                        ];

                        const insertPromises = defaultSettings.map(([packageId, name, profile, digits, price, duration, duration_type, enabled]) => {
                            return new Promise((resolveInsert, rejectInsert) => {
                                db.run(
                                    'INSERT OR IGNORE INTO voucher_online_settings (package_id, name, profile, digits, price, duration, duration_type, enabled) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
                                    [packageId, name, profile, digits, price, duration, duration_type, enabled],
                                    (err) => {
                                        if (err) rejectInsert(err);
                                        else resolveInsert();
                                    }
                                );
                            });
                        });

                        Promise.all(insertPromises).then(() => {
                            // Now get all settings
                            db.all('SELECT * FROM voucher_online_settings', (err, rows) => {
                                if (err) {
                                    console.error('Error getting voucher online settings:', err);
                                    resolve({});
                                } else {
                                    const settings = {};
                                    rows.forEach(row => {
                                        settings[row.package_id] = {
                                            name: row.name || `${row.package_id} - Paket`,
                                            profile: row.profile,
                                            digits: row.digits || 5,
                                            price: row.price || 0,
                                            duration: row.duration || 24,
                                            duration_type: row.duration_type || 'hours',
                                            enabled: row.enabled === 1
                                        };
                                    });
                                    db.close();
                                    resolve(settings);
                                }
                            });
                        }).catch((err) => {
                            console.error('Error inserting default settings:', err);
                            db.close();
                            resolve({});
                        });
                    }).catch((err) => {
                        console.error('Error getting Mikrotik profiles for default settings:', err);
                        // Fallback to hardcoded defaults
                        const fallbackSettings = [
                            ['3k', '3rb - 1 Hari', 'default', 5, 0, 24, 'hours', 1],
                            ['5k', '5rb - 2 Hari', 'default', 5, 0, 48, 'hours', 1],
                            ['10k', '10rb - 5 Hari', 'default', 5, 0, 120, 'hours', 1],
                            ['15k', '15rb - 8 Hari', 'default', 5, 0, 192, 'hours', 1],
                            ['25k', '25rb - 15 Hari', 'default', 5, 0, 360, 'hours', 1],
                            ['50k', '50rb - 30 Hari', 'default', 5, 0, 720, 'hours', 1]
                        ];
                        
                        const insertPromises = fallbackSettings.map(([packageId, name, profile, digits, price, duration, duration_type, enabled]) => {
                            return new Promise((resolveInsert, rejectInsert) => {
                                db.run(
                                    'INSERT OR IGNORE INTO voucher_online_settings (package_id, name, profile, digits, price, duration, duration_type, enabled) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
                                    [packageId, name, profile, digits, price, duration, duration_type, enabled],
                                    (err) => {
                                        if (err) rejectInsert(err);
                                        else resolveInsert();
                                    }
                                );
                            });
                        });

                        Promise.all(insertPromises).then(() => {
                            db.all('SELECT * FROM voucher_online_settings', (err, rows) => {
                                if (err) {
                                    console.error('Error getting voucher online settings:', err);
                                    resolve({});
                                } else {
                                    const settings = {};
                                    rows.forEach(row => {
                                        settings[row.package_id] = {
                                            name: row.name || `${row.package_id} - Paket`,
                                            profile: row.profile,
                                            digits: row.digits || 5,
                                            price: row.price || 0,
                                            duration: row.duration || 24,
                                            duration_type: row.duration_type || 'hours',
                                            enabled: row.enabled === 1
                                        };
                                    });
                                    db.close();
                                    resolve(settings);
                                }
                            });
                        }).catch((err) => {
                            console.error('Error inserting fallback settings:', err);
                            db.close();
                            resolve({});
                        });
                    });
                } else {
                    // Get existing settings
                    db.all('SELECT * FROM voucher_online_settings', (err, rows) => {
                        if (err) {
                            console.error('Error getting voucher online settings:', err);
                            resolve({});
                        } else {
                            const settings = {};
                            rows.forEach(row => {
                                settings[row.package_id] = {
                                    name: row.name || `${row.package_id} - Paket`,
                                    profile: row.profile,
                                    digits: row.digits || 5,
                                    price: row.price || 0,
                                    duration: row.duration || 24,
                                    duration_type: row.duration_type || 'hours',
                                    enabled: row.enabled === 1
                                };
                            });
                            db.close();
                            resolve(settings);
                        }
                    });
                }
            });
        });
    });
}

// GET: Paginated Hotspot User Data for DataTables
router.get('/api/users', adminAuth, async (req, res) => {
    try {
        const { start, length, search, draw, router_id } = req.query;
        const result = await mikrotikMirrorService.getPaginatedHotspotUsers({
            start: parseInt(start) || 0,
            length: parseInt(length) || 10,
            search: search?.value || req.query['search[value]'] || search || '',
            draw: parseInt(draw) || 0,
            router_id: router_id
        });
        res.json(result);
    } catch (err) {
        logger.error(`Error in hotspot api users: ${err.message}`);
        res.status(500).json({ error: err.message });
    }
});

// GET: Hotspot user statistics
router.get('/api/stats', adminAuth, async (req, res) => {
    try {
        const { router_id } = req.query;
        const { dbGet } = require('../services/dbService');
        
        let sql = `
            SELECT 
                COUNT(*) as total,
                SUM(CASE WHEN active = 1 THEN 1 ELSE 0 END) as active,
                SUM(CASE WHEN active = 0 THEN 1 ELSE 0 END) as offline
            FROM hotspot_users_cache
        `;
        let params = [];
        if (router_id) {
            sql += " WHERE router_id = ?";
            params.push(router_id);
        }
        
        const stats = await dbGet(sql, params);
        res.json({
            success: true,
            total: stats.total || 0,
            active: stats.active || 0,
            offline: stats.offline || 0
        });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

// GET: Tampilkan form tambah user hotspot dan daftar user hotspot
router.get('/', adminAuth, async (req, res) => {
    try {
        const { dbAll, dbGet } = require('../services/dbService');
        const routers = await dbAll('SELECT * FROM routers WHERE is_active = 1');
        let selectedRouterId = req.query.router_id || (routers.length > 0 ? routers[0].id : null);
        
        let routerConfig = null;
        if (selectedRouterId) {
            routerConfig = routers.find(r => r.id == selectedRouterId);
        }

        let profiles = [];
        try {
            const profilesResult = await getHotspotProfiles(routerConfig);
            if (profilesResult.success && Array.isArray(profilesResult.data)) {
                profiles = profilesResult.data;
            }
        } catch (e) {
            console.error('Gagal ambil profile hotspot:', e.message);
        }

        const settings = getSettingsWithCache();
        const company_header = settings.company_header || 'Voucher Hotspot';
        const adminKontak = settings['admins.0'] || '-';

        // Ambil setting voucher online
        const voucherOnlineSettings = await getVoucherOnlineSettings();

        res.render('admin/customers/adminHotspot', {
            routers,
            selectedRouterId,
            profiles,
            voucherOnlineSettings,
            success: req.query.success,
            error: req.query.error,
            company_header,
            adminKontak,
            settings,
            page: 'hotspot',
            versionInfo: getVersionInfo(),
            versionBadge: getVersionBadge()
        });
    } catch (error) {
        const settings = getSettingsWithCache();
        res.render('admin/customers/adminHotspot', {
            profiles: [],
            voucherOnlineSettings: {},
            success: null,
            error: 'Gagal memuat halaman hotspot: ' + error.message,
            settings,
            page: 'hotspot',
            versionInfo: getVersionInfo(),
            versionBadge: getVersionBadge()
        });
    }
});

// POST: Profil untuk voucher gratis pelanggan bulanan (kosong = fitur dimatikan)
router.post('/subscriber-voucher', async (req, res) => {
    const profile = String(req.body.profile || '').trim().slice(0, 64);
    try {
        if (!require('../config/settingsManager').setSetting('voucher_gratis_profile', profile)) {
            throw new Error('pengaturan tidak tersimpan');
        }
        require('../services/subscriberVoucher').sync().catch(() => {});
        const message = profile ? 'Voucher gratis pelanggan memakai profil ' + profile : 'Voucher gratis pelanggan baru dimatikan';
        res.redirect('/admin/hotspot?success=' + encodeURIComponent(message));
    } catch (error) {
        res.redirect('/admin/hotspot?error=' + encodeURIComponent('Gagal menyimpan: ' + error.message));
    }
});

// POST: Hapus user hotspot
router.post('/delete', async (req, res) => {
    const { username, router_id } = req.body;
    try {
        let routerConfig = null;
        if (router_id) {
            const { dbGet } = require('../services/dbService');
            routerConfig = await dbGet('SELECT * FROM routers WHERE id = ?', [router_id]);
        }
        await deleteHotspotUser(username, routerConfig);
        res.redirect(`/admin/hotspot?router_id=${router_id || ''}&success=User+Hotspot+berhasil+dihapus`);
    } catch (error) {
        res.redirect(`/admin/hotspot?router_id=${router_id || ''}&error=Gagal+hapus+user:+${encodeURIComponent(error.message)}`);
    }
});

// POST: Proses penambahan user hotspot
router.post('/', async (req, res) => {
    const { username, password, profile, router_id } = req.body;
    try {
        let routerConfig = null;
        if (router_id) {
            const { dbGet } = require('../services/dbService');
            routerConfig = await dbGet('SELECT * FROM routers WHERE id = ?', [router_id]);
        }
        await addHotspotUser(username, password, profile, null, routerConfig);
        // Redirect agar tidak double submit, tampilkan pesan sukses
        res.redirect(`/admin/hotspot?router_id=${router_id || ''}&success=User+Hotspot+berhasil+ditambahkan`);
    } catch (error) {
        res.redirect(`/admin/hotspot?router_id=${router_id || ''}&error=Gagal+menambah+user:+${encodeURIComponent(error.message)}`);
    }
});

// POST: Edit user hotspot
router.post('/edit', async (req, res) => {
    const { username, password, profile, router_id } = req.body;
    try {
        let routerConfig = null;
        if (router_id) {
            const { dbGet } = require('../services/dbService');
            routerConfig = await dbGet('SELECT * FROM routers WHERE id = ?', [router_id]);
        }
        await require('../config/mikrotik').updateHotspotUser(username, password, profile, routerConfig);
        res.json({ success: true, message: 'User hotspot berhasil diupdate' });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

// POST: Generate user hotspot voucher
router.post('/generate', async (req, res) => {
    const { jumlah: rawJumlah, profile: rawProfile, panjangPassword: rawPanjangPassword, router_id } = req.body;
    const jumlah = parseInt(rawJumlah) || 10;
    const profile = rawProfile || 'default';
    const panjangPassword = parseInt(rawPanjangPassword) || 6;
    const generated = [];

    // Ambil router config jika ada
    let routerConfig = null;
    if (router_id) {
        const { dbGet } = require('../services/dbService');
        routerConfig = await dbGet('SELECT * FROM routers WHERE id = ?', [router_id]);
    }

    // Ambil nama hotspot dan nomor admin dari settings.json
    const settings = getSettingsWithCache();
    const namaHotspot = settings.company_header || 'HOTSPOT VOUCHER';
    const adminKontak = settings['admins.0'] || '-';

    // Fungsi pembuat string random
    function randomString(length) {
        const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
        let str = '';
        for (let i = 0; i < length; i++) {
            str += chars.charAt(Math.floor(Math.random() * chars.length));
        }
        return str;
    }

    // Generate user dan tambahkan ke Mikrotik
    const { addHotspotUser } = require('../config/mikrotik');
    for (let i = 0; i < jumlah; i++) {
        const username = randomString(6) + randomString(2); // 8 karakter unik
        const password = randomString(panjangPassword);
        try {
            await addHotspotUser(username, password, profile, null, routerConfig);
            generated.push({ username, password, profile });
        } catch (e) {
            // Lewati user gagal
        }
    }

    // Render voucher dalam grid 4 baris per A4
    res.render('customer/billing/voucherHotspot', {
        vouchers: generated,
        namaHotspot,
        adminKontak,
        profile,
    });
});

// POST: Generate user hotspot vouchers (JSON response)
router.post('/generate-vouchers', async (req, res) => {
    const { quantity, length, profile, type, charType, router_id } = req.body;

    try {
        let routerConfig = null;
        if (router_id) {
            const { dbGet } = require('../services/dbService');
            routerConfig = await dbGet('SELECT * FROM routers WHERE id = ?', [router_id]);
        }

        // Gunakan fungsi generateHotspotVouchers dengan parameter yang benar
        const count = parseInt(quantity) || 5;
        const prefix = 'wifi-'; // Default prefix
        const server = 'all'; // Default server
        
        const result = await generateHotspotVouchers(count, prefix, profile, server, '', '', charType, routerConfig);
        
        if (result.success) {
            res.json({ success: true, vouchers: result.vouchers });
        } else {
            res.status(500).json({ success: false, message: result.message });
        }
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

// GET: Get active hotspot users count for statistics
router.get('/active-users', async (req, res) => {
    const { router_id } = req.query;
    try {
        let routerConfig = null;
        if (router_id) {
            const { dbGet } = require('../services/dbService');
            routerConfig = await dbGet('SELECT * FROM routers WHERE id = ?', [router_id]);
        }
        const result = await getActiveHotspotUsers(routerConfig);
        if (result.success) {
            // Hitung jumlah user yang aktif dari data array
            const activeCount = Array.isArray(result.data) ? result.data.length : 0;
            res.json({ success: true, activeUsers: activeCount, activeUsersList: result.data });
        } else {
            console.error('Failed to get active hotspot users:', result.message);
            res.status(500).json({ success: false, message: result.message });
        }
    } catch (error) {
        console.error('Error getting active hotspot users:', error);
        res.status(500).json({ success: false, message: error.message });
    }
});

// GET: Get active hotspot users detail for table
router.get('/active-users-detail', async (req, res) => {
    try {
        const result = await getActiveHotspotUsers();
        if (result.success) {
            res.json({ success: true, activeUsers: result.data });
        } else {
            res.status(500).json({ success: false, message: result.message });
        }
    } catch (error) {
        console.error('Error getting active hotspot users detail:', error);
        res.status(500).json({ success: false, message: error.message });
    }
});

// POST: Disconnect hotspot user
router.post('/disconnect-user', async (req, res) => {
    const { username, router_id } = req.body;
    if (!username) {
        return res.status(400).json({ success: false, message: 'Username diperlukan' });
    }
    
    try {
        let routerConfig = null;
        if (router_id) {
            const { dbGet } = require('../services/dbService');
            routerConfig = await dbGet('SELECT * FROM routers WHERE id = ?', [router_id]);
        }
        const result = await disconnectHotspotUser(username, routerConfig);
        if (result.success) {
            res.json({ success: true, message: `User ${username} berhasil diputus` });
        } else {
            res.status(500).json({ success: false, message: result.message });
        }
    } catch (error) {
        console.error('Error disconnecting hotspot user:', error);
        res.status(500).json({ success: false, message: error.message });
    }
});

// POST: Cleanup expired hotspot users
router.post('/cleanup-expired', async (req, res) => {
    const { router_id } = req.body;
    try {
        let routerConfig = null;
        if (router_id) {
            const { dbGet } = require('../services/dbService');
            routerConfig = await dbGet('SELECT * FROM routers WHERE id = ?', [router_id]);
        }
        
        const result = await mikrotikMirrorService.cleanupExpiredHotspotUsers(routerConfig);
        if (result.success) {
            res.json({ success: true, message: result.message || 'Cleanup berhasil dilakukan' });
        } else {
            res.status(500).json({ success: false, message: result.message });
        }
    } catch (error) {
        console.error('Error cleaning up expired hotspot users:', error);
        res.status(500).json({ success: false, message: error.message });
    }
});

// GET: Ambil data user hotspot aktif untuk AJAX
router.get('/active-users', async (req, res) => {
    try {
        const result = await getActiveHotspotUsers();
        if (result.success) {
            // Log data untuk debugging
            console.log('Active users data:', JSON.stringify(result.data).substring(0, 200) + '...');
            res.json({ success: true, activeUsersList: result.data });
        } else {
            console.error('Failed to get active users:', result.message);
            res.status(500).json({ success: false, message: result.message });
        }
    } catch (error) {
        console.error('Error getting active hotspot users:', error);
        res.status(500).json({ success: false, message: error.message });
    }
});

// GET: Tampilkan halaman voucher hotspot
router.get('/voucher', async (req, res) => {
    try {
        const { dbAll, dbGet } = require('../services/dbService');
        const routers = await dbAll('SELECT * FROM routers WHERE is_active = 1');
        let selectedRouterId = req.query.router_id || (routers.length > 0 ? routers[0].id : null);
        
        let routerConfig = null;
        if (selectedRouterId) {
            routerConfig = routers.find(r => r.id == selectedRouterId);
        }

        // Ambil profile hotspot
        const profilesResult = await getHotspotProfiles(routerConfig);
        let profiles = [];
        if (profilesResult.success && Array.isArray(profilesResult.data)) {
            profiles = profilesResult.data;
        }
        
        // Ambil server hotspot
        const serversResult = await getHotspotServers(routerConfig);
        let servers = [];
        if (serversResult.success && Array.isArray(serversResult.data)) {
            servers = serversResult.data;
        }
        
        // Ambil history voucher (dari user hotspot)
        const conn = await getMikrotikConnection(routerConfig);
        const allUsers = conn ? await conn.write('/ip/hotspot/user/print') : [];
        
        // Ambil active users untuk menentukan status aktif
        const activeUsersResult = await getActiveHotspotUsers(routerConfig);
        const activeUsernames = activeUsersResult.success && Array.isArray(activeUsersResult.data) 
            ? activeUsersResult.data.map(user => user.user) 
            : [];
        
        // Filter hanya voucher (berdasarkan prefix atau kriteria lain)
        const voucherHistory = allUsers.filter(user => 
            user.name && (user.name.startsWith('wifi-') || user.comment === 'voucher')
        ).map(user => ({
            username: user.name || '',
            password: user.password || '',
            profile: user.profile || 'default',
            server: user.server || 'all',
            createdAt: new Date(), // Ini seharusnya diambil dari data jika tersedia
            active: activeUsernames.includes(user.name), // Cek apakah user sedang aktif
            comment: user.comment || ''
        }));
        
        console.log(`Loaded ${voucherHistory.length} vouchers for history table`);
        
        // Ambil pengaturan dari settings.json
        const settings = getSettingsWithCache();
        const company_header = settings.company_header || 'Voucher Hotspot';
        const adminKontak = settings['footer_info'] || '-';
        
        // Ambil setting voucher online
        const voucherOnlineSettings = await getVoucherOnlineSettings();
        
        res.render('admin/customers/adminVoucher', {
            profiles,
            servers,
            voucherHistory,
            voucherOnlineSettings,
            routers,
            selectedRouterId,
            success: req.query.success,
            error: req.query.error,
            company_header,
            adminKontak,
            settings,
            page: 'voucher',
            versionInfo: getVersionInfo(),
            versionBadge: getVersionBadge()
        });
    } catch (error) {
        console.error('Error rendering voucher page:', error);
        res.render('admin/customers/adminVoucher', {
            profiles: [],
            servers: [],
            voucherHistory: [],
            voucherOnlineSettings: {},
            success: null,
            error: 'Gagal memuat halaman voucher: ' + error.message,
            page: 'voucher',
            versionInfo: getVersionInfo(),
            versionBadge: getVersionBadge()
        });
    }
});

// POST: Generate voucher dengan JSON response
router.post('/generate-voucher', async (req, res) => {
    try {
        // Log request untuk debugging
        console.log('Generate voucher request:', req.body);
        console.log('Count from request:', req.body.count);
        console.log('Profile from request:', req.body.profile);
        console.log('Price from request:', req.body.price);
        console.log('CharType from request:', req.body.charType);
        
        const count = parseInt(req.body.count) || 5;
        const prefix = req.body.prefix || 'wifi-';
        const profile = req.body.profile || 'default';
        const server = req.body.server || 'all';
        const validUntil = req.body.validUntil || '';
        const price = req.body.price || '';
        const voucherModel = req.body.voucherModel || 'standard';
        const charType = req.body.charType || 'alphanumeric';
        const router_id = req.body.router_id;

        let routerConfig = null;
        if (router_id) {
            const { dbGet } = require('../services/dbService');
            routerConfig = await dbGet('SELECT * FROM routers WHERE id = ?', [router_id]);
        }
        
        console.log('Parsed values:');
        console.log('- Count:', count);
        console.log('- Profile:', profile);
        console.log('- Price:', price);
        console.log('- CharType:', charType);
        
        // Gunakan fungsi generateHotspotVouchers yang sudah diimport di atas
        const result = await generateHotspotVouchers(count, prefix, profile, server, validUntil, price, charType, routerConfig);
        
        if (!result.success) {
            throw new Error(result.message || 'Gagal generate voucher');
        }
        
        // Ambil pengaturan dari settings.json
        const settings = getSettingsWithCache();
        const namaHotspot = settings.company_header || 'HOTSPOT VOUCHER';
        const adminKontak = settings['footer_info'] || '-';
        
        // Log response untuk debugging
        console.log(`Generated ${result.vouchers.length} vouchers successfully`);
        
        const response = {
            success: true,
            vouchers: result.vouchers.map(voucher => ({
                ...voucher,
                profile: profile, // Pastikan profile ada di setiap voucher
                price: price // Pastikan harga ada di setiap voucher
            })),
            server,
            profile,
            validUntil,
            price,
            voucherModel: voucherModel,
            namaHotspot,
            adminKontak
        };
        
        console.log('Response:', JSON.stringify(response));
        res.json(response);
    } catch (error) {
        console.error('Error generating vouchers:', error);
        res.status(500).json({
            success: false,
            message: 'Gagal generate voucher: ' + error.message
        });
    }
});

// GET: Print vouchers page
router.get('/print-vouchers', async (req, res) => {
    try {
        // Ambil pengaturan dari settings.json
        const settings = getSettingsWithCache();
        const namaHotspot = settings.company_header || 'HOTSPOT VOUCHER';
        const adminKontak = settings['admins.0'] || '-';
        
        res.render('customer/billing/voucherHotspot', {
            vouchers: [], // Voucher akan dikirim via postMessage
            namaHotspot,
            adminKontak
        });
    } catch (error) {
        res.status(500).send('Error: ' + error.message);
    }
});

// POST: Delete voucher
router.post('/delete-voucher', async (req, res) => {
    const { username, router_id } = req.body;
    if (!username) {
        return res.redirect(`/admin/hotspot/voucher?router_id=${router_id || ''}&error=Username+diperlukan`);
    }

    try {
        let routerConfig = null;
        if (router_id) {
            const { dbGet } = require('../services/dbService');
            routerConfig = await dbGet('SELECT * FROM routers WHERE id = ?', [router_id]);
        }
        await deleteHotspotUser(username, routerConfig);
        res.redirect(`/admin/hotspot/voucher?router_id=${router_id || ''}&success=Voucher+berhasil+dihapus`);
    } catch (error) {
        console.error('Error deleting voucher:', error);
        res.redirect(`/admin/hotspot/voucher?router_id=${router_id || ''}&error=` + encodeURIComponent('Gagal menghapus voucher: ' + error.message));
    }
});

// POST: Generate manual voucher for online settings
router.post('/generate-manual-voucher', async (req, res) => {
    try {
        const { username, password, profile, router_id } = req.body;

        if (!username || !password || !profile) {
            return res.status(400).json({
                success: false,
                message: 'Username, password, dan profile harus diisi'
            });
        }

        let routerConfig = null;
        if (router_id) {
            const { dbGet } = require('../services/dbService');
            routerConfig = await dbGet('SELECT * FROM routers WHERE id = ?', [router_id]);
        }

        // Add user to Mikrotik
        const result = await addHotspotUser(username, password, profile, null, routerConfig);

        if (result.success) {
            res.json({
                success: true,
                message: 'Voucher manual berhasil dibuat',
                voucher: {
                    username,
                    password,
                    profile
                }
            });
        } else {
            res.status(500).json({
                success: false,
                message: 'Gagal membuat voucher: ' + (result.message || 'Unknown error')
            });
        }

    } catch (error) {
        console.error('Error generating manual voucher:', error);
        res.status(500).json({
            success: false,
            message: 'Error membuat voucher manual: ' + error.message
        });
    }
});

// POST: Generate auto voucher for online settings
router.post('/generate-auto-voucher', async (req, res) => {
    try {
        const { count, profile, numericOnly, router_id } = req.body;

        let routerConfig = null;
        if (router_id) {
            const { dbGet } = require('../services/dbService');
            routerConfig = await dbGet('SELECT * FROM routers WHERE id = ?', [router_id]);
        }

        const numVouchers = parseInt(count) || 1;

        if (numVouchers > 10) {
            return res.status(400).json({
                success: false,
                message: 'Maksimal 10 voucher per generate'
            });
        }

        const generatedVouchers = [];

        // Function to generate random string
        function randomString(length, numeric = false) {
            const chars = numeric ? '0123456789' : 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
            let str = '';
            for (let i = 0; i < length; i++) {
                str += chars.charAt(Math.floor(Math.random() * chars.length));
            }
            return str;
        }

        // Generate vouchers
        for (let i = 0; i < numVouchers; i++) {
            let username, password;

            if (numericOnly) {
                // Username dan password sama, angka saja
                const randomNum = randomString(8, true);
                username = randomNum;
                password = randomNum;
            } else {
                // Username dan password berbeda
                username = randomString(6) + randomString(2);
                password = randomString(8);
            }

            try {
                const result = await addHotspotUser(username, password, profile, null, routerConfig);
                if (result.success) {
                    generatedVouchers.push({
                        username,
                        password,
                        profile
                    });
                }
            } catch (e) {
                console.error(`Failed to create voucher ${i + 1}:`, e.message);
            }
        }

        res.json({
            success: true,
            message: `${generatedVouchers.length} voucher otomatis berhasil dibuat`,
            vouchers: generatedVouchers
        });

    } catch (error) {
        console.error('Error generating auto voucher:', error);
        res.status(500).json({
            success: false,
            message: 'Error membuat voucher otomatis: ' + error.message
        });
    }
});

// POST: Reset setting voucher online ke profile pertama
router.post('/reset-voucher-online-settings', async (req, res) => {
    try {
        const sqlite3 = require('sqlite3').verbose();
        const db = new sqlite3.Database('./data/billing.db');

        // Get first available profile from Mikrotik
        const { getHotspotProfiles } = require('../config/mikrotik');
        
        // Get router config for first router (or pass null for default)
        const routers = await dbAll('SELECT * FROM routers WHERE is_active = 1');
        const routerConfig = routers.length > 0 ? routers[0] : null;

        const profilesResult = await getHotspotProfiles(routerConfig);
        const defaultProfile = (profilesResult.success && profilesResult.data && profilesResult.data.length > 0) 
            ? profilesResult.data[0].name 
            : 'default';

        // Update all packages to use first profile
        const packages = ['3k', '5k', '10k', '15k', '25k', '50k'];
        const updatePromises = packages.map(packageId => {
            return new Promise((resolve, reject) => {
                db.run(
                    'UPDATE voucher_online_settings SET profile = ? WHERE package_id = ?',
                    [defaultProfile, packageId],
                    (err) => {
                        if (err) reject(err);
                        else resolve();
                    }
                );
            });
        });

        await Promise.all(updatePromises);
        db.close();

        res.json({
            success: true,
            message: `Setting voucher online berhasil direset ke profile: ${defaultProfile}`,
            defaultProfile: defaultProfile
        });

    } catch (error) {
        console.error('Error resetting voucher online settings:', error);
        res.status(500).json({
            success: false,
            message: 'Gagal reset setting voucher online: ' + error.message
        });
    }
});

// POST: Save voucher online settings
router.post('/save-voucher-online-settings', async (req, res) => {
    try {
        const settings = req.body.settings;

        if (!settings || typeof settings !== 'object') {
            return res.status(400).json({
                success: false,
                message: 'Settings data tidak valid'
            });
        }

        const sqlite3 = require('sqlite3').verbose();
        const db = new sqlite3.Database('./data/billing.db');

        // Ensure voucher_online_settings table exists with duration columns
        await new Promise((resolve, reject) => {
            db.run(`
                CREATE TABLE IF NOT EXISTS voucher_online_settings (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    package_id TEXT NOT NULL UNIQUE,
                    name TEXT NOT NULL DEFAULT '',
                    profile TEXT NOT NULL,
                    digits INTEGER NOT NULL DEFAULT 5,
                    price INTEGER DEFAULT 0,
                    duration INTEGER DEFAULT 24,
                    duration_type TEXT DEFAULT 'hours',
                    enabled INTEGER NOT NULL DEFAULT 1,
                    created_at DATETIME DEFAULT (datetime('now', '+7 hours')),
                    updated_at DATETIME DEFAULT (datetime('now', '+7 hours'))
                )
            `, (err) => {
                if (err) reject(err);
                else resolve();
            });
        });

        // Update settings for each package
        const promises = Object.keys(settings).map(packageId => {
            const setting = settings[packageId];
            return new Promise((resolve, reject) => {
                const sql = `
                    INSERT OR REPLACE INTO voucher_online_settings
                    (package_id, name, profile, digits, price, duration, duration_type, enabled, updated_at)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
                `;
                db.run(sql, [
                    packageId, 
                    setting.name || `${packageId} - Paket`, 
                    setting.profile, 
                    setting.digits || 5, 
                    setting.price || 0,
                    setting.duration || 24,
                    setting.duration_type || 'hours',
                    setting.enabled ? 1 : 0
                ], function(err) {
                    if (err) reject(err);
                    else resolve();
                });
            });
        });

        await Promise.all(promises);

        db.close();

        res.json({
            success: true,
            message: 'Setting voucher online berhasil disimpan'
        });

    } catch (error) {
        console.error('Error saving voucher online settings:', error);
        res.status(500).json({
            success: false,
            message: 'Gagal menyimpan setting voucher online: ' + error.message
        });
    }
});

// POST: Save voucher generation settings
router.post('/save-voucher-generation-settings', async (req, res) => {
    try {
        const settings = req.body.settings;

        if (!settings || typeof settings !== 'object') {
            return res.status(400).json({
                success: false,
                message: 'Settings data tidak valid'
            });
        }

        const sqlite3 = require('sqlite3').verbose();
        const db = new sqlite3.Database('./data/billing.db');

        // Ensure voucher_generation_settings table exists
        await new Promise((resolve, reject) => {
            db.run(`
                CREATE TABLE IF NOT EXISTS voucher_generation_settings (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    setting_key TEXT NOT NULL UNIQUE,
                    setting_value TEXT NOT NULL,
                    created_at DATETIME DEFAULT (datetime('now', '+7 hours')),
                    updated_at DATETIME DEFAULT (datetime('now', '+7 hours'))
                )
            `, (err) => {
                if (err) reject(err);
                else resolve();
            });
        });

        // Update settings
        const promises = Object.keys(settings).map(key => {
            return new Promise((resolve, reject) => {
                const sql = `
                    INSERT OR REPLACE INTO voucher_generation_settings
                    (setting_key, setting_value, updated_at)
                    VALUES (?, ?, datetime('now'))
                `;
                db.run(sql, [key, settings[key]], function(err) {
                    if (err) reject(err);
                    else resolve();
                });
            });
        });

        await Promise.all(promises);
        db.close();

        res.json({
            success: true,
            message: 'Pengaturan generate voucher berhasil disimpan'
        });

    } catch (error) {
        console.error('Error saving voucher generation settings:', error);
        res.status(500).json({
            success: false,
            message: 'Gagal menyimpan pengaturan: ' + error.message
        });
    }
});

// POST: Test voucher generation
router.post('/test-voucher-generation', async (req, res) => {
    try {
        const settings = req.body.settings;

        if (!settings || typeof settings !== 'object') {
            return res.status(400).json({
                success: false,
                message: 'Settings data tidak valid'
            });
        }

        // Generate test voucher based on settings
        const { generateTestVoucher } = require('../config/mikrotik');
        const result = await generateTestVoucher(settings);

        if (result.success) {
            res.json({
                success: true,
                username: result.username,
                password: result.password,
                message: 'Test generate voucher berhasil'
            });
        } else {
            res.json({
                success: false,
                message: result.message
            });
        }

    } catch (error) {
        console.error('Error testing voucher generation:', error);
        res.status(500).json({
            success: false,
            message: 'Gagal test generate voucher: ' + error.message
        });
    }
});

// POST: Save voucher online settings from /admin/hotspot/voucher page
router.post('/save-voucher-online-settings-from-voucher', async (req, res) => {
    try {
        const settings = req.body.settings;

        if (!settings || typeof settings !== 'object') {
            return res.status(400).json({
                success: false,
                message: 'Settings data tidak valid'
            });
        }

        const sqlite3 = require('sqlite3').verbose();
        const db = new sqlite3.Database('./data/billing.db');

        // Update settings for each package
        const promises = Object.keys(settings).map(packageId => {
            const setting = settings[packageId];
            return new Promise((resolve, reject) => {
                const sql = `
                    INSERT OR REPLACE INTO voucher_online_settings
                    (package_id, name, profile, digits, price, duration, duration_type, enabled, updated_at)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
                `;
                db.run(sql, [
                    packageId, 
                    setting.name || `${packageId} - Paket`, 
                    setting.profile, 
                    setting.digits || 5, 
                    setting.price || 0,
                    setting.duration || 24,
                    setting.duration_type || 'hours',
                    setting.enabled ? 1 : 0
                ], function(err) {
                    if (err) reject(err);
                    else resolve();
                });
            });
        });

        await Promise.all(promises);

        db.close();

        res.json({
            success: true,
            message: 'Setting voucher online berhasil disimpan'
        });

    } catch (error) {
        console.error('Error saving voucher online settings:', error);
        res.status(500).json({
            success: false,
            message: 'Gagal menyimpan setting voucher online: ' + error.message
        });
    }
});

// POST: Save voucher online settings
router.post('/save-voucher-online-settings', adminAuth, async (req, res) => {
    const { settings } = req.body;
    try {
        const { dbRun } = require('../services/dbService');
        // Simpan setting ke database (Tabel settings dengan key hotspot_voucher_online_settings)
        // Kita simpan sebagai JSON string
        await dbRun('REPLACE INTO settings (key, value) VALUES (?, ?)', [
            'hotspot_voucher_online_settings', 
            JSON.stringify(settings)
        ]);
        
        // Clear cache settings jika ada
        const { clearSettingsCache } = require('../config/settings');
        if (typeof clearSettingsCache === 'function') {
            clearSettingsCache();
        }
        
        res.json({ success: true, message: 'Pengaturan voucher online berhasil disimpan' });
    } catch (error) {
        console.error('Error saving voucher online settings:', error);
        res.status(500).json({ success: false, message: error.message });
    }
});

module.exports = router;
