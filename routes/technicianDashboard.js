const express = require('express');
const router = express.Router();
const sqlite3 = require('sqlite3').verbose();
const path = require('path');
const fs = require('fs');
const multer = require('multer');
const axios = require('axios');
const bcrypt = require('bcrypt');
const { getSetting } = require('../config/settingsManager');
const { technicianAuth, authManager } = require('./technicianAuth');
const { getVersionInfo, getVersionBadge } = require('../config/version-utils');
const logger = require('../config/logger');
const userNotificationService = require('../services/userNotificationService');
const coverageAreaService = require('../services/coverageAreaService');
const adminNotificationService = require('../services/adminNotificationService');
const whatsappNotifications = require('../config/whatsapp-notifications');
const db = require('../services/database');
const dbService = require('../services/dbService');
const { normalizePhone: normalizePhoneShared, validatePhone, toE164 } = require('../utils/phone');

// Billing manager untuk akses data
const billingManager = require('../config/billing');
const { addPPPoESecret, getPPPoEProfiles } = require('../config/mikrotik');

function getDb() {
    return db;
}

function isCustomerInTechnicianScope(req, customer) {
    if (!req.technician || !Array.isArray(req.technician.area_ids) || req.technician.area_ids.length === 0) {
        return true;
    }
    if (!customer) return false;
    return req.technician.area_ids.includes(Number(customer.coverage_area_id));
}

// Multer config for KTP Uploads (Technician)
const ktpStorage = multer.diskStorage({
    destination: function (req, file, cb) {
        const uploadPath = path.join(__dirname, '../private_uploads/ktp');
        if (!fs.existsSync(uploadPath)) {
            fs.mkdirSync(uploadPath, { recursive: true });
        }
        cb(null, uploadPath);
    },
    filename: function (req, file, cb) {
        const uniqueSuffix = Date.now() + '-' + Math.round(Math.random() * 1E9);
        const ext = path.extname(file.originalname).toLowerCase();
        cb(null, 'ktp-' + uniqueSuffix + ext);
    }
});

const uploadKtp = multer({
    storage: ktpStorage,
    fileFilter: (req, file, cb) => {
        if (file.mimetype.startsWith('image/')) {
            cb(null, true);
        } else {
            cb(new Error('Hanya file gambar yang diperbolehkan'), false);
        }
    },
    limits: { fileSize: 5 * 1024 * 1024 } // 5MB limit
});

// Multer config for Registration Photos (Smart routing: KTP in /ktp, Others in /customers)
const registrationStorage = multer.diskStorage({
    destination: function (req, file, cb) {
        let subDir = 'customers';
        let baseUploadPath = path.join(__dirname, '../public/uploads');

        if (file.fieldname === 'ktp_photo') {
            subDir = 'ktp';
            baseUploadPath = path.join(__dirname, '../private_uploads');
        }
        
        const uploadPath = path.join(baseUploadPath, subDir);
        
        if (!fs.existsSync(uploadPath)) {
            fs.mkdirSync(uploadPath, { recursive: true });
        }
        cb(null, uploadPath);
    },
    filename: function (req, file, cb) {
        const uniqueSuffix = Date.now() + '-' + Math.round(Math.random() * 1E9);
        const ext = path.extname(file.originalname).toLowerCase();
        const prefix = file.fieldname === 'ktp_photo' ? 'ktp' : file.fieldname;
        cb(null, prefix + '-' + uniqueSuffix + ext);
    }
});

const uploadRegistration = multer({
    storage: registrationStorage,
    fileFilter: (req, file, cb) => {
        if (file.mimetype.startsWith('image/')) {
            cb(null, true);
        } else {
            cb(new Error('Hanya file gambar yang diperbolehkan'), false);
        }
    },
    limits: { fileSize: 5 * 1024 * 1024 }
});

/**
 * Helper: Real operational counts for Technician Dashboard (never fake/simulated numbers).
 */
async function getTechnicianOperationalSummary(technicianId) {
    const summary = {
        pendingInstallations: null,
        openTroubles: null,
        pendingPsb: null,
        activeCustomers: null,
        jobsWaiting: null,
        jobsInProgress: null,
        jobsDone: null,
        recentJobs: []
    };
    try {
        const dbConn = getDb();
        const { ensureTechnicianPsbSchema } = require('../migrations/technician_psb_schema');
        await ensureTechnicianPsbSchema(dbConn);

        const [instRow, custRow, psbRow] = await Promise.all([
            new Promise((resolve) => {
                dbConn.get(
                    `SELECT COUNT(*) AS cnt FROM installation_jobs
                     WHERE LOWER(COALESCE(status, 'pending')) NOT IN ('completed', 'cancelled', 'done')
                       AND (assigned_technician_id IS NULL OR assigned_technician_id = ?)`,
                    [technicianId],
                    (err, row) => resolve(err ? null : (row ? row.cnt : 0))
                );
            }),
            new Promise((resolve) => {
                dbConn.get(
                    `SELECT COUNT(*) AS cnt FROM customers
                     WHERE COALESCE(status, 'active') NOT IN ('pending_approval', 'pending_verification', 'rejected')`,
                    [],
                    (err, row) => resolve(err ? null : (row ? row.cnt : 0))
                );
            }),
            new Promise((resolve) => {
                dbConn.get(
                    `SELECT COUNT(*) AS cnt FROM technician_psb_submissions
                     WHERE technician_id = ? AND status = 'PENDING_APPROVAL'`,
                    [technicianId],
                    (err, row) => resolve(err ? null : (row ? row.cnt : 0))
                );
            })
        ]);

        summary.pendingInstallations = instRow;
        summary.activeCustomers = custRow;
        summary.pendingPsb = psbRow;

        // Rincian status pekerjaan + daftar terbaru (read-only, untuk dashboard)
        const jobRows = await new Promise((resolve) => {
            dbConn.all(
                `SELECT id, job_number, customer_name, customer_address, status, priority, installation_date, installation_time
                 FROM installation_jobs
                 WHERE assigned_technician_id IS NULL OR assigned_technician_id = ?
                 ORDER BY CASE WHEN LOWER(COALESCE(status,'pending')) IN ('completed','cancelled','done') THEN 1 ELSE 0 END,
                          CASE LOWER(COALESCE(priority,'normal')) WHEN 'urgent' THEN 0 WHEN 'high' THEN 1 WHEN 'normal' THEN 2 ELSE 3 END,
                          COALESCE(installation_date, created_at) ASC
                 LIMIT 5`,
                [technicianId],
                (err, rows) => resolve(err ? [] : (rows || []))
            );
        });
        const statusRows = await new Promise((resolve) => {
            dbConn.all(
                `SELECT LOWER(COALESCE(status,'pending')) AS st, COUNT(*) AS cnt FROM installation_jobs
                 WHERE assigned_technician_id IS NULL OR assigned_technician_id = ? GROUP BY st`,
                [technicianId],
                (err, rows) => resolve(err ? [] : (rows || []))
            );
        });
        const by = {};
        statusRows.forEach((r) => { by[r.st] = r.cnt; });
        summary.jobsWaiting = (by.pending || 0) + (by.scheduled || 0) + (by.assigned || 0);
        summary.jobsInProgress = (by.in_progress || 0) + (by.on_progress || 0);
        summary.jobsDone = (by.completed || 0) + (by.done || 0);
        summary.recentJobs = jobRows;
    } catch (_) {}

    try {
        const troubleReport = require('../config/troubleReport');
        if (troubleReport && typeof troubleReport.getAllTroubleReports === 'function') {
            const reports = troubleReport.getAllTroubleReports() || [];
            summary.openTroubles = reports.filter((r) => {
                const st = String(r.status || 'open').toLowerCase();
                return st !== 'resolved' && st !== 'closed' && st !== 'completed';
            }).length;
        }
    } catch (_) {}

    return summary;
}

/**
 * Dashboard Teknisi - Halaman utama terpisah dari admin
 */
router.get('/dashboard', technicianAuth, async (req, res) => {
    try {
        let genieacsTotal = 0, genieacsOnline = 0, genieacsOffline = 0;
        let mikrotikTotal = 0, mikrotikAktif = 0, mikrotikOffline = 0;
        let settings = {};

        try {
            const { getSettingsWithCache } = require('../config/settingsManager');
            settings = getSettingsWithCache();
        } catch (e) {
            console.error('Error getting dashboard data for technician:', e);
        }

        const opSummary = await getTechnicianOperationalSummary(req.technician.id);

        // Log activity
        await authManager.logActivity(req.technician.id, 'dashboard_access', 'Mengakses dashboard');

        res.render('technician/dashboard/dashboard', {
            title: 'Dashboard Teknisi',
            technician: req.technician,
            opSummary,
            genieacsTotal,
            genieacsOnline,
            genieacsOffline,
            mikrotikTotal,
            mikrotikAktif,
            mikrotikOffline,
            settings,
            versionInfo: getVersionInfo(),
            versionBadge: getVersionBadge(),
            unreadNotifCount: await userNotificationService.countUnread(req.technician.id, 'Technician'),
            recentNotifications: await userNotificationService.getNotifications(req.technician.id, 'Technician', 5)
        });

    } catch (error) {
        logger.error('Error loading technician dashboard:', error);
        res.status(500).send('Internal Server Error');
    }
});

/**
 * Monitoring - Halaman monitoring (reuse adminGenieacs.ejs)
 */
router.get('/monitoring', technicianAuth, async (req, res) => {
    try {
        // Get the same data as admin GenieACS page
        const { getSettingsWithCache } = require('../config/settingsManager');
        const settings = getSettingsWithCache();

        // Log activity
        await authManager.logActivity(req.technician.id, 'monitoring_access', 'Mengakses halaman monitoring GenieACS');

        // Render using adminGenieacs.ejs but with technician context
        res.render('technician/network/monitoring', {
            title: 'Monitoring GenieACS - Portal Teknisi',
            devices: [],
            settings,
            genieacsTotal: 0,
            genieacsOnline: 0,
            genieacsOffline: 0,
            isTechnicianView: true,
            technician: req.technician,
            technicianRole: req.technician.role,
            versionInfo: getVersionInfo(),
            versionBadge: getVersionBadge()
        });

    } catch (error) {
        logger.error('Error loading technician monitoring:', error);
        res.render('admin/network/adminGenieacs', {
            title: 'Monitoring GenieACS - Portal Teknisi',
            devices: [],
            settings: {},
            genieacsTotal: 0,
            genieacsOnline: 0,
            genieacsOffline: 0,
            error: 'Gagal mengambil data device.',
            isTechnicianView: true,
            technician: req.technician,
            technicianRole: req.technician.role,
            versionInfo: getVersionInfo(),
            versionBadge: getVersionBadge()
        });
    }
});

/**
 * Monitoring PPPoE Active - Halaman monitoring realtime dari MikroTik
 */
router.get('/monitoring/pppoe', technicianAuth, async (req, res) => {
    try {
        const { getVersionInfo, getVersionBadge } = require('../config/version-utils');
        
        res.render('technician/network/pppoe_active', {
            title: 'Monitoring PPPoE Aktif - Portal Teknisi',
            technician: req.technician,
            versionInfo: getVersionInfo(),
            versionBadge: getVersionBadge(),
            unreadNotifCount: await userNotificationService.countUnread(req.technician.id, 'Technician')
        });
    } catch (error) {
        logger.error('Error rendering technician pppoe monitoring:', error);
        res.redirect('/technician/dashboard');
    }
});

/**
 * API (baca saja): status ACS untuk pelanggan dalam wilayah teknisi. Tanpa aksi tulis, tanpa password.
 */
router.get('/api/acs/customer/:id', technicianAuth, async (req, res) => {
    try {
        const id = Number(req.params.id);
        if (!Number.isInteger(id)) return res.status(400).json({ success: false, message: 'ID tidak valid' });
        const customer = await billingManager.getCustomerById(id);
        if (!customer || !isCustomerInTechnicianScope(req, customer)) return res.status(404).json({ success: false, message: 'Pelanggan tidak ditemukan' });
        const { isConfigured } = require('../services/acs/acsConfig');
        if (!isConfigured()) return res.json({ success: true, configured: false });
        const l = await require('../services/acs/acsMappingService').deviceForCustomer(id);
        if (!l) return res.json({ success: true, configured: true, linked: false });
        const params = require('../services/acs/acsParams');
        const online = params.isOnline(l.last_inform, require('../services/acs/acsConfig').getConfig().onlineThresholdMs);
        res.json({ success: true, configured: true, linked: true, data: { serial_number: l.serial_number, model: l.model, rx_power: l.rx_power, ssid: l.ssid, ip_address: l.ip_address, last_inform: l.last_inform, online } });
    } catch (e) {
        res.status(500).json({ success: false, message: 'Gagal memuat status ACS' });
    }
});

/**
 * API: Fetch Dashboard GenieACS & Mikrotik Stats Asynchronously
 */
router.get('/api/genieacs-stats', technicianAuth, async (req, res) => {
    try {
        const { getDevicesCached } = require('../config/genieacs');
        const { getActivePPPoEConnections } = require('../config/mikrotik');
        
        const assignedAreaIds = req.technician.area_ids || [];
        const allCustomers = await billingManager.getCustomers();
        
        let myCustomers = assignedAreaIds.length > 0 
            ? allCustomers.filter(c => assignedAreaIds.includes(c.coverage_area_id))
            : [];
            
        const myUsernames = new Set(myCustomers.map(c => c.username).filter(u => u));

        // GenieACS data
        const devicesRaw = await getDevicesCached();
        let genieacsTotal = 0, genieacsOnline = 0, genieacsOffline = 0;
        
        if (devicesRaw && devicesRaw.length > 0) {
            const devices = devicesRaw.filter(dev => {
                const devUsername = dev.VirtualParameters?.pppUsername || 
                                   dev.InternetGatewayDevice?.WANDevice?.['1']?.WANConnectionDevice?.['1']?.WANPPPConnection?.['1']?.Username?._value;
                return myUsernames.has(devUsername);
            });

            genieacsTotal = devices.length;
            const now = Date.now();
            genieacsOnline = devices.filter(dev => dev._lastInform && (now - new Date(dev._lastInform).getTime()) < 3600 * 1000).length;
            genieacsOffline = genieacsTotal - genieacsOnline;
        }

        // Mikrotik data
        let mikrotikAktif = 0;
        const aktifResult = await getActivePPPoEConnections();
        if (aktifResult && aktifResult.success && Array.isArray(aktifResult.data)) {
            const myActive = aktifResult.data.filter(conn => myUsernames.has(conn.name));
            mikrotikAktif = myActive.length;
        }
        
        const mikrotikTotal = myUsernames.size;
        const mikrotikOffline = Math.max(0, mikrotikTotal - mikrotikAktif);

        res.json({
            success: true,
            total: genieacsTotal,
            online: genieacsOnline,
            offline: genieacsOffline,
            mikrotik: {
                total: mikrotikTotal,
                online: mikrotikAktif,
                offline: mikrotikOffline
            }
        });
    } catch (error) {
        logger.error('Error fetching technician genieacs stats:', error);
        res.status(500).json({ success: false, total: 0, online: 0, offline: 0 });
    }
});

/**
 * API: Fetch Customer Stats Asynchronously
 */
router.get('/api/customer-stats', technicianAuth, async (req, res) => {
    try {
        const assignedAreaIds = req.technician.area_ids || [];
        const allCustomers = await billingManager.getCustomers();
        
        let myCustomers = assignedAreaIds.length > 0 
            ? allCustomers.filter(c => assignedAreaIds.includes(c.coverage_area_id))
            : [];

        res.json({
            success: true,
            total: myCustomers.length
        });
    } catch (error) {
        logger.error('Error fetching technician customer stats:', error);
        res.status(500).json({ success: false, total: 0 });
    }
});

/**
 * API: Fetch Active PPPoE Connections (Filtered by Area)
 */
router.get('/api/monitoring/pppoe-active', technicianAuth, async (req, res) => {
    try {
        const { getActivePPPoEConnections } = require('../config/mikrotik');
        
        // 1. Get Technician's Area IDs
        const assignedAreaIds = req.technician.area_ids || [];
        
        // 2. Get Customers in those areas
        const allCustomers = await billingManager.getCustomers();
        const myCustomers = assignedAreaIds.length > 0 
            ? allCustomers.filter(c => assignedAreaIds.includes(c.coverage_area_id))
            : [];
        
        // 3. Get Realtime data from MikroTik
        const result = await getActivePPPoEConnections();
        
        if (result.success && Array.isArray(result.data)) {
            // Map MikroTik connections by name (lowercase) for fast lookup
            const mikrotikMap = new Map();
            result.data.forEach(conn => {
                const name = conn.name ? conn.name.toLowerCase() : '';
                if (name) mikrotikMap.set(name, conn);
            });

            let onlineCount = 0;
            let offlineCount = 0;

            // 4. Combine Database customers with MikroTik status
            const combinedData = myCustomers.map(customer => {
                const pppoeUser = customer.pppoe_username ? customer.pppoe_username.toLowerCase() : null;
                const dbUser = customer.username ? customer.username.toLowerCase() : null;
                
                // Find match in mikrotikMap
                const conn = (pppoeUser && mikrotikMap.get(pppoeUser)) || (dbUser && mikrotikMap.get(dbUser));
                
                if (conn) {
                    onlineCount++;
                    return {
                        ...conn,
                        customer_id: customer.id,
                        customer_name: customer.name,
                        customer_address: customer.alamat || customer.address,
                        status: 'online'
                    };
                } else {
                    offlineCount++;
                    return {
                        customer_id: customer.id,
                        customer_name: customer.name,
                        customer_address: customer.alamat || customer.address,
                        name: customer.pppoe_username || customer.username || '-',
                        address: '-',
                        uptime: '-',
                        'caller-id': '-',
                        router_name: '-',
                        status: 'offline'
                    };
                }
            });

            // Sort: Online first
            combinedData.sort((a, b) => (a.status === 'online' ? -1 : 1));

            res.json({
                success: true,
                data: combinedData,
                count: combinedData.length,
                onlineCount,
                offlineCount
            });
        } else {
            logger.error(`[Technician PPPoE API] MikroTik API Error: ${result.message}`);
            res.status(500).json({ success: false, message: result.message || 'Gagal mengambil data MikroTik' });
        }
    } catch (error) {
        logger.error('Error fetching technician pppoe status data:', error);
        res.status(500).json({ success: false, message: 'Internal Server Error' });
    }
});

/**
 * Customers - Halaman manajemen pelanggan untuk teknisi (reuse admin/billing/customers.ejs)
 */
router.get('/customers', technicianAuth, async (req, res) => {
    try {
        // Ambil data customers & packages
        let allCustomers = await billingManager.getCustomers();
        const packages = await billingManager.getPackages();

        // Implementasi Pembatasan Area (Multi-Area Coverage)
        const assignedAreaIds = req.technician.area_ids || [];
        
        // Filter pelanggan berdasarkan area penugasan
        if (assignedAreaIds.length === 0) {
            // Jika belum ditugaskan area, kosongkan data
            allCustomers = [];
        } else {
            // Karena tidak ada ID 'Semua', jika teknisi punya areaIds, filter pelanggannya
            // (Kecuali jika kita mau mendefinisikan flag khusus untuk Semua)
            allCustomers = allCustomers.filter(c => assignedAreaIds.includes(c.coverage_area_id));
        }

        // Get ODPs for dropdown selection (termasuk sub ODP)
        const odps = await new Promise((resolve, reject) => {
            const db = getDb();
            db.all(`
                SELECT o.id, o.name, o.code, o.capacity, o.used_ports, o.status, o.parent_odp_id,
                       p.name as parent_name, p.code as parent_code
                FROM odps o
                LEFT JOIN odps p ON o.parent_odp_id = p.id
                WHERE o.status = 'active' 
                ORDER BY p.name, o.name
            `, (err, rows) => {
                if (err) reject(err);
                else resolve(rows || []);
            });
        });

        // Query params untuk pencarian & pagination
        const search = (req.query.search || '').trim();
        const page = Math.max(parseInt(req.query.page) || 1, 1);
        const limit = 20;

        // Filter sederhana di sisi server (name/phone/username)
        const filtered = !search
            ? allCustomers
            : allCustomers.filter(c => {
                const s = search.toLowerCase();
                return (
                    (c.name || '').toLowerCase().includes(s) ||
                    (c.phone || '').toLowerCase().includes(s) ||
                    (c.username || '').toLowerCase().includes(s)
                );
            });

        const totalCustomers = filtered.length;
        const totalPages = Math.max(1, Math.ceil(totalCustomers / limit));
        const currentPage = Math.min(page, totalPages);
        const offset = (currentPage - 1) * limit;
        const customers = filtered.slice(offset, offset + limit);

        // Log activity
        await authManager.logActivity(req.technician.id, 'customers_access', 'Mengakses halaman pelanggan');

        // Render technician customers view
        res.render('technician/tickets/customers', {
            title: 'Kelola Pelanggan - Portal Teknisi',
            page: 'customers',
            customers,
            packages,
            odps,
            search,
            pagination: {
                currentPage,
                totalPages,
                totalCustomers,
                hasNext: currentPage < totalPages,
                hasPrev: currentPage > 1
            },
            technician: req.technician,
            // View ini mengakses settings.company_header
            settings: {
                company_header: getSetting('company_header', 'MEDIATECH DIGITAL'),
                footer_info: getSetting('footer_info', 'Portal Teknisi'),
                logo_filename: getSetting('logo_filename', 'logo.png')
            },
            isTechnicianView: true,
            technician: req.technician,
            technicianRole: req.technician.role,
            versionInfo: getVersionInfo(),
            versionBadge: getVersionBadge()
        });

    } catch (error) {
        logger.error('Error loading technician customers:', error);
        res.status(500).send('Internal Server Error');
    }
});

/**
 * Add Customer - Tambah pelanggan baru
 */
router.post('/customers/add', technicianAuth, async (req, res) => {
    try {
        const { name, username: reqUsername, phone, email, address, package_id, odp_id, pppoe_username, pppoe_profile, create_pppoe_now, create_pppoe_user, pppoe_password, auto_suspension, billing_day, latitude, longitude, static_ip, assigned_ip, mac_address, nik, onu_type } = req.body;

        // Validasi input
        if (!name || !phone || !package_id) {
            return res.status(400).json({
                success: false,
                message: 'Nama, nomor telepon, dan paket wajib diisi'
            });
        }

        const techRegCheck = validatePhone(phone, req.body.phone_country_code || 'ID');
        if (!techRegCheck.valid) {
            return res.status(400).json({
                success: false,
                message: techRegCheck.message || 'Format nomor telepon internasional tidak valid'
            });
        }
        const normalizedPhone = techRegCheck.e164;

        // Username wajib jika disamakan dengan admin; jika kosong, auto-generate
        const username = (reqUsername && String(reqUsername).trim()) || generateUsername(name, normalizedPhone);

        // Data customer
        const customerData = {
            username,
            name,
            phone: normalizedPhone,
            email: email || null,
            address: address || null,
            package_id: parseInt(package_id),
            odp_id: odp_id || null,
            pppoe_username: pppoe_username || null,
            pppoe_profile: pppoe_profile || null,
            auto_suspension: typeof auto_suspension !== 'undefined' ? parseInt(auto_suspension) : 1,
            billing_day: billing_day ? parseInt(billing_day) : 15,
            latitude: latitude !== undefined && latitude !== '' ? parseFloat(latitude) : undefined,
            longitude: longitude !== undefined && longitude !== '' ? parseFloat(longitude) : undefined,
            static_ip: static_ip || null,
            assigned_ip: assigned_ip || null,
            mac_address: mac_address || null,
            created_by_technician_id: req.technician.id,
            nik: nik || null,
            onu_type: onu_type || 'XPON'
        };

        // Lengkapi pppoe_profile dari paket jika belum ada
        if (!customerData.pppoe_profile && customerData.package_id) {
            try {
                const pkg = await billingManager.getPackageById(customerData.package_id);
                if (pkg && pkg.pppoe_profile) customerData.pppoe_profile = pkg.pppoe_profile;
            } catch (_) { }
        }

        // Tambah customer via billing manager
        const newCustomer = await billingManager.createCustomer(customerData);

        // Opsional: buat PPPoE secret langsung di Mikrotik (terima create_pppoe_user atau create_pppoe_now)
        const createNow = String(create_pppoe_now).toLowerCase() === 'true' || String(create_pppoe_user).toLowerCase() === 'true';
        if (createNow) {
            try {
                const pppUser = (pppoe_username && pppoe_username.trim()) ? pppoe_username.trim() : username;
                const pppProfile = (customerData.pppoe_profile && String(customerData.pppoe_profile).trim()) ? String(customerData.pppoe_profile).trim() : 'default';
                // Password: pakai isian atau samakan dengan username
                const pppPass = (pppoe_password && String(pppoe_password).trim().length >= 6) ? String(pppoe_password).trim() : pppUser;
                const mkResult = await addPPPoESecret(pppUser, pppPass, pppProfile, '');
                await authManager.logActivity(
                    req.technician.id,
                    'pppoe_create',
                    `Create PPPoE secret ${pppUser} (profile: ${pppProfile})`,
                    { customer_id: newCustomer.id, pppoe_username: pppUser, profile: pppProfile, mikrotik: mkResult?.success }
                );
            } catch (mkErr) {
                // Jangan gagal total jika Mikrotik gagal
                console.warn('Failed to create PPPoE secret on Mikrotik:', mkErr.message);
            }
        }

        // Log activity
        await authManager.logActivity(
            req.technician.id,
            'customer_add',
            `Menambah pelanggan baru: ${name}`,
            { customer_id: newCustomer.id, customer_name: name }
        );

        res.json({
            success: true,
            message: 'Pelanggan berhasil ditambahkan',
            customer: newCustomer
        });

        // Kirim notifikasi WhatsApp ke Admin secara background
        try {
            logger.info('[DEBUG] Triggering admin notification for technician registration');
            // Ambil nama paket & ODP untuk notifikasi
            const pkg = await billingManager.getPackageById(customerData.package_id);
            const packageName = pkg ? pkg.name : '-';
            
            const odpName = customerData.odp_id ? await new Promise((resolve) => {
                db.get('SELECT name FROM odps WHERE id = ?', [customerData.odp_id], (err, row) => {
                    resolve(row ? row.name : '-');
                });
            }) : '-';

            logger.info(`[DEBUG] Technician: ${req.technician.name}, Package: ${packageName}, ODP: ${odpName}`);
            const notifResult = await whatsappNotifications.sendTechnicianRegistrationNotification(
                req.technician,
                newCustomer,
                packageName,
                odpName
            );
            logger.info(`[DEBUG] Notification result: ${JSON.stringify(notifResult)}`);

            // Send Push to Admin
            await userNotificationService.sendSystemNotification(
                null,
                'Admin',
                'system_new_registration',
                { name: newCustomer.name }
            );
        } catch (notifErr) {
            logger.error('Error sending technician registration notification to admin:', notifErr);
        }

    } catch (error) {
        logger.error('Error adding customer by technician:', error);
        res.status(500).json({
            success: false,
            message: 'Gagal menambah pelanggan: ' + error.message
        });
    }
});

/**
 * Registration History - Riwayat pendaftaran oleh teknisi
 */
router.get('/registration-history', technicianAuth, async (req, res) => {
    return res.redirect('/technician/registrations');
});

// API: ambil daftar PPPoE Profiles dari Mikrotik
router.get('/api/mikrotik/pppoe-profiles', technicianAuth, async (req, res) => {
    try {
        const result = await getPPPoEProfiles();
        if (!result?.success) {
            return res.status(500).json({ success: false, message: result?.message || 'Gagal mengambil PPPoE profiles' });
        }
        const profiles = (result.data || []).map(p => ({ name: p.name, rate_limit: p['rate-limit'] || null }));
        res.json({ success: true, profiles });
    } catch (e) {
        res.status(500).json({ success: false, message: e.message });
    }
});


/**
 * Update customer (PUT)
 */
router.put('/api/customers/:id', technicianAuth, async (req, res) => {
    try {
        const customerId = parseInt(req.params.id);
        if (!customerId) {
            return res.status(400).json({ success: false, message: 'ID customer tidak valid' });
        }

        // 1. TAMBAHKAN notes, latitude, dan longitude DI SINI
        const {
            name,
            phone,
            email,
            address,
            package_id,
            status,
            pppoe_username,
            odp_id,
            notes,
            latitude,
            longitude,
            nik
        } = req.body;

        // Validate required fields
        if (!name || !phone) {
            return res.status(400).json({
                success: false,
                message: 'Nama dan nomor telepon harus diisi'
            });
        }

        // Validate phone format
        const phoneRegex = /^(\+62|62|0)[0-9]{9,13}$/;
        if (!phoneRegex.test(phone)) {
            return res.status(400).json({
                success: false,
                message: 'Format nomor telepon tidak valid'
            });
        }

        // Check if customer exists and belongs to technician's coverage area
        const existingCustomer = await billingManager.getCustomerById(customerId);
        if (!existingCustomer) {
            return res.status(404).json({
                success: false,
                message: 'Customer tidak ditemukan'
            });
        }
        if (!isCustomerInTechnicianScope(req, existingCustomer)) {
            return res.status(403).json({
                success: false,
                message: 'Akses ditolak: pelanggan berada di luar wilayah tugas Anda'
            });
        }

        // Validate ODP if changed
        if (odp_id && odp_id != existingCustomer.odp_id) {
            const db = getDb();
            const odp = await new Promise((resolve, reject) => {
                db.get('SELECT id, capacity, used_ports FROM odps WHERE id = ? AND status = "active"', [odp_id], (err, row) => {
                    if (err) reject(err);
                    else resolve(row);
                });
            });
            if (!odp) {
                return res.status(400).json({ success: false, message: 'ODP tidak valid atau tidak aktif' });
            }
            if (odp.used_ports >= odp.capacity) {
                return res.status(400).json({ success: false, message: 'ODP sudah penuh' });
            }
        }

        // Restricted fields: Technician only can edit phone, coordinates, notes, odp_id
        // We enforce this by using existingCustomer values for restricted fields regardless of req.body
        const updateData = {
            id: customerId,
            name: existingCustomer.name,
            phone: phone || existingCustomer.phone,
            email: existingCustomer.email,
            address: existingCustomer.address,
            package_id: existingCustomer.package_id,
            status: existingCustomer.status,
            pppoe_username: existingCustomer.pppoe_username,
            pppoe_password: existingCustomer.pppoe_password,
            pppoe_profile: existingCustomer.pppoe_profile,
            odp_id: odp_id !== undefined ? odp_id : existingCustomer.odp_id,
            notes: notes !== undefined ? notes : (existingCustomer.notes || existingCustomer.cable_notes),
            latitude: latitude !== undefined ? (latitude === '' ? null : latitude) : existingCustomer.latitude,
            longitude: longitude !== undefined ? (longitude === '' ? null : longitude) : existingCustomer.longitude,
            nik: existingCustomer.nik
        };

        // Detect changes for notification and logging
        let changeDesc = [];
        if (phone && phone !== existingCustomer.phone) {
            changeDesc.push(`Nomor HP: ${existingCustomer.phone} -> ${phone}`);
            await adminNotificationService.addNotification(
                'customer_update',
                'Nomor HP Pelanggan Diperbarui',
                `Teknisi ${req.technician.name} mengubah nomor HP pelanggan ${existingCustomer.name} dari ${existingCustomer.phone} menjadi ${phone}`,
                req.technician.id
            );
        }

        if ((latitude && latitude != existingCustomer.latitude) || (longitude && longitude != existingCustomer.longitude)) {
            changeDesc.push(`Koordinat GPS diperbarui`);
            await adminNotificationService.addNotification(
                'customer_update',
                'Lokasi GPS Pelanggan Diperbarui',
                `Teknisi ${req.technician.name} mengubah lokasi GPS pelanggan ${existingCustomer.name}`,
                req.technician.id
            );
        }

        if (odp_id && odp_id != existingCustomer.odp_id) {
            changeDesc.push(`Perpindahan ODP (ID: ${existingCustomer.odp_id} -> ${odp_id})`);
        }

        // Use billingManager.updateCustomerById to ensure cable routes are synced
        const updatedCustomer = await billingManager.updateCustomerById(customerId, updateData);

        // Log activity with details for history
        const logMsg = changeDesc.length > 0 
            ? `Mengedit customer ${existingCustomer.name} (${changeDesc.join(', ')})`
            : `Mengedit customer ${existingCustomer.name}`;
            
        await authManager.logActivity(req.technician.id, 'customer_edit', logMsg, { customer_id: customerId });

        res.json({
            success: true,
            message: 'Customer berhasil diupdate',
            customer: updatedCustomer
        });

    } catch (error) {
        logger.error('Error updating customer by technician:', error);
        res.status(500).json({
            success: false,
            message: 'Gagal mengupdate customer',
            error: error && error.message ? error.message : error
        });
    }
});

/**
 * Update customer (PUT)
 */
router.put('/customers/:id', technicianAuth, async (req, res) => {
    try {
        const id = parseInt(req.params.id);
        const { name, phone, email, address, latitude, longitude, package_id, odp_id, pppoe_username, pppoe_profile, status } = req.body;
        if (!id) return res.status(400).json({ success: false, message: 'ID tidak valid' });

        const existing = await billingManager.getCustomerById(id);
        if (!existing) return res.status(404).json({ success: false, message: 'Pelanggan tidak ditemukan' });
        if (!isCustomerInTechnicianScope(req, existing)) {
            return res.status(403).json({ success: false, message: 'Akses ditolak: pelanggan berada di luar wilayah tugas Anda' });
        }

        let normalizedPhone = existing.phone;
        if (phone && String(phone).trim()) {
            const techEditCheck = validatePhone(phone, req.body.phone_country_code || existing.phone_country_code || 'ID');
            if (!techEditCheck.valid) {
                return res.status(400).json({ success: false, message: techEditCheck.message });
            }
            normalizedPhone = techEditCheck.e164;
        }

        // Enforce technician update scope (cannot escalate customer status/package arbitrarily outside existing values unless already matching)
        const updateData = {
            id,
            name: existing.name,
            phone: normalizedPhone,
            email: email ?? existing.email,
            address: address ?? existing.address,
            latitude: latitude ?? existing.latitude,
            longitude: longitude ?? existing.longitude,
            package_id: existing.package_id,
            odp_id: odp_id !== undefined ? odp_id : existing.odp_id,
            pppoe_username: existing.pppoe_username,
            pppoe_profile: existing.pppoe_profile,
            status: existing.status
        };

        const updated = await billingManager.updateCustomerById(id, updateData);

        // Log activity
        await authManager.logActivity(
            req.technician.id,
            'customer_update',
            `Update pelanggan: ${updateData.name}`,
            { customer_id: id }
        );

        res.json({ success: true, message: 'Pelanggan berhasil diperbarui', customer: updated || updateData });
    } catch (error) {
        logger.error('Error updating customer by technician:', error);
        res.status(500).json({ success: false, message: 'Gagal memperbarui pelanggan: ' + error.message });
    }
});

/**
 * Delete customer (DELETE)
 */
router.delete('/customers/:id', technicianAuth, async (req, res) => {
    try {
        const id = parseInt(req.params.id);
        if (!id) return res.status(400).json({ success: false, message: 'ID tidak valid' });
        const existing = await billingManager.getCustomerById(id);
        if (!existing) return res.status(404).json({ success: false, message: 'Pelanggan tidak ditemukan' });
        if (!isCustomerInTechnicianScope(req, existing)) {
            return res.status(403).json({ success: false, message: 'Akses ditolak: pelanggan berada di luar wilayah tugas Anda' });
        }

        // Hapus berdasar ID (menggunakan method baru yang sinkron dengan cable routes)
        const result = await billingManager.deleteCustomerById(id);

        // Log activity
        await authManager.logActivity(
            req.technician.id,
            'customer_delete',
            `Hapus pelanggan: ${existing.name}`,
            { customer_id: id }
        );

        res.json({ success: true, message: 'Pelanggan berhasil dihapus', deleted: Boolean(result) });
    } catch (error) {
        logger.error('Error deleting customer by technician:', error);
        res.status(500).json({ success: false, message: 'Gagal menghapus pelanggan: ' + error.message });
    }
});

/**
 * API Endpoints untuk Edit Customer
 */

// API untuk mendapatkan packages
router.get('/api/packages', technicianAuth, async (req, res) => {
    try {
        const packages = await billingManager.getPackages();
        res.json({
            success: true,
            packages: packages
        });
    } catch (error) {
        logger.error('Error getting packages for technician:', error);
        res.status(500).json({
            success: false,
            message: 'Gagal mengambil data packages'
        });
    }
});

// API untuk mendapatkan ODPs
router.get('/api/odps', technicianAuth, async (req, res) => {
    try {
        const db = getDb();
        const odps = await new Promise((resolve, reject) => {
            db.all(`
                SELECT id, name, code, capacity, used_ports, status
                FROM odps 
                WHERE status = 'active'
                ORDER BY name
            `, (err, rows) => {
                if (err) reject(err);
                else resolve(rows || []);
            });
        });

        res.json({
            success: true,
            odps: odps
        });
    } catch (error) {
        logger.error('Error getting ODPs for technician:', error);
        res.status(500).json({
            success: false,
            message: 'Gagal mengambil data ODPs'
        });
    }
});

/**
 * API Endpoints untuk Mapping Technician
 */

// API untuk mendapatkan data customers (untuk mapping)
router.get('/api/customers', technicianAuth, async (req, res) => {
    try {
        let customers = await billingManager.getCustomers();
        const assignedAreaIds = req.technician.area_ids || [];

        if (assignedAreaIds.length === 0) {
            customers = [];
        } else {
            customers = customers.filter(c => assignedAreaIds.includes(c.coverage_area_id));
        }

        res.json({
            success: true,
            customers: customers
        });
    } catch (error) {
        logger.error('Error getting customers API for technician:', error);
        res.status(500).json({
            success: false,
            error: error.message
        });
    }
});

// API untuk mendapatkan single customer (untuk edit)
router.get('/api/customers/:id', technicianAuth, async (req, res) => {
    try {
        const id = parseInt(req.params.id);
        if (!id) return res.status(400).json({ success: false, message: 'ID tidak valid' });
        const customer = await billingManager.getCustomerById(id);
        if (!customer) return res.status(404).json({ success: false, message: 'Pelanggan tidak ditemukan' });

        // Check area access
        const assignedAreaIds = req.technician.area_ids || [];
        if (assignedAreaIds.length === 0 || !assignedAreaIds.includes(customer.coverage_area_id)) {
            return res.status(403).json({ success: false, message: 'Anda tidak memiliki akses ke area pelanggan ini' });
        }

        res.json({ success: true, customer });
    } catch (error) {
        logger.error('Error get customer by technician:', error);
        res.status(500).json({ success: false, message: 'Gagal mengambil data pelanggan' });
    }
});

// API untuk mendapatkan data packages (untuk mapping filter)
router.get('/api/packages', technicianAuth, async (req, res) => {
    try {
        const packages = await billingManager.getPackages();
        res.json({
            success: true,
            packages: packages
        });
    } catch (error) {
        logger.error('Error getting packages API for technician:', error);
        res.status(500).json({
            success: false,
            error: error.message
        });
    }
});

// API untuk mendapatkan statistik (untuk mapping)
router.get('/api/statistics', technicianAuth, async (req, res) => {
    try {
        const { getDevices } = require('../config/genieacs');
        // ENHANCEMENT: Gunakan cached version untuk performa lebih baik
        const { getDevicesCached } = require('../config/genieacs');
        const devices = await getDevicesCached();
        const now = Date.now();
        const onlineDevices = devices.filter(dev => dev._lastInform && (now - new Date(dev._lastInform).getTime()) < 3600 * 1000).length;

        // Implement area filtering for statistics if possible
        // (This might require joining with customers table to see which devices belong to which areas)
        // For simplicity, we can fetch customers in the assigned areas and count online devices for them.
        const assignedAreaIds = req.technician.area_ids || [];
        let restrictedOnline = onlineDevices;
        
        if (assignedAreaIds.length === 0) {
            restrictedOnline = 0;
        } else {
            // Count online devices only for customers in assigned areas
            const customersInAreas = await billingManager.getCustomers();
            const validCustomerPppoe = customersInAreas
                .filter(c => assignedAreaIds.includes(c.coverage_area_id))
                .map(c => c.pppoe_username)
                .filter(Boolean);
            
            restrictedOnline = devices.filter(dev => 
                validCustomerPppoe.includes(dev.VirtualParameters?.pppoe_username || dev.pppoe_username) &&
                dev._lastInform && (now - new Date(dev._lastInform).getTime()) < 3600 * 1000
            ).length;
        }

        res.json({
            success: true,
            data: {
                totalDevices: devices.length,
                onlineDevices: restrictedOnline,
                offlineDevices: devices.length - restrictedOnline
            }
        });
    } catch (error) {
        logger.error('Error getting statistics API for technician:', error);
        res.status(500).json({
            success: false,
            error: error.message
        });
    }
});

// API untuk mendapatkan data mapping devices
router.get('/api/mapping/devices', technicianAuth, async (req, res) => {
    try {
        const { getDevices } = require('../config/genieacs');
        const { pppoe, phone } = req.query;

        // Jika ada parameter query, filter devices berdasarkan kriteria
        if (pppoe || phone) {
            let customer = null;
            const buildPhoneVariants = (input) => {
                const norm = normalizePhone(String(input || ''));
                const local = norm.replace(/^62/, '0');
                const plus = '+' + norm;
                const shortLocal = local.startsWith('0') ? local.slice(1) : local;
                return Array.from(new Set([norm, local, plus, shortLocal].filter(Boolean)));
            };

            // Cari customer berdasarkan parameter
            if (pppoe) {
                customer = await billingManager.getCustomerByPPPoE(pppoe);
            } else if (phone) {
                const variants = buildPhoneVariants(phone);
                for (const v of variants) {
                    customer = await billingManager.getCustomerByPhone(v);
                    if (customer) break;
                }
            }

            // Check area access
            if (customer) {
                const assignedAreaIds = req.technician.area_ids || [];
                if (assignedAreaIds.length === 0 || !assignedAreaIds.includes(customer.coverage_area_id)) {
                    customer = null; // Hide if no access
                }
            }

            if (!customer) {
                return res.json({
                    success: true,
                    data: {
                        devicesWithCoords: [],
                        devicesWithoutCoords: [],
                        statistics: {
                            totalDevices: 0,
                            onlineDevices: 0,
                            offlineDevices: 0
                        },
                        coordinateSources: {
                            pppoe_username: 0,
                            device_tag: 0,
                            serial_number: 0
                        }
                    }
                });
            }

            // Cari device berdasarkan customer yang ditemukan
            // ENHANCEMENT: Gunakan cached version untuk performa lebih baik
            const { getDevicesCached } = require('../config/genieacs');
            const devicesRaw = await getDevicesCached();
            const devicesWithCoords = [];
            const devicesWithoutCoords = [];

            for (const device of devicesRaw) {
                let deviceCustomer = null;
                let coordinateSource = 'none';

                // Coba berbagai cara untuk mencocokkan device dengan customer
                const devicePPPoE = device.VirtualParameters?.pppoeUsername || device.VirtualParameters?.pppUsername;
                const tags = Array.isArray(device.Tags) ? device.Tags.join(',') : (device.Tags || device._tags || '');
                const tagString = typeof tags === 'string' ? tags : '';
                const variants = buildPhoneVariants(customer.phone);

                if (devicePPPoE && customer.pppoe_username && devicePPPoE === customer.pppoe_username) {
                    deviceCustomer = customer;
                    coordinateSource = 'pppoe_username';
                } else if (tagString && variants.some(v => tagString.includes(v))) {
                    deviceCustomer = customer;
                    coordinateSource = 'device_tag';
                }

                if (deviceCustomer && deviceCustomer.latitude && deviceCustomer.longitude) {
                    const now = Date.now();
                    const isOnline = device._lastInform && (now - new Date(device._lastInform).getTime()) < 3600 * 1000;
                    const ssid5g = device.InternetGatewayDevice?.LANDevice?.['1']?.WLANConfiguration?.['5']?.SSID?._value || '-';
                    const pass5g = device.InternetGatewayDevice?.LANDevice?.['1']?.WLANConfiguration?.['5']?.KeyPassphrase?._value || '-';
                    const pppoeIP = device.InternetGatewayDevice?.WANDevice?.['1']?.WANConnectionDevice?.['1']?.WANPPPConnection?.['1']?.ExternalIPAddress?._value || '-';
                    const uptime = (device.InternetGatewayDevice?.DeviceInfo?.UpTime?._value
                        || device.InternetGatewayDevice?.DeviceInfo?.['1']?.UpTime?._value
                        || device.VirtualParameters?.getdeviceuptime
                        || '-')

                    devicesWithCoords.push({
                        id: device._id,
                        serialNumber: device.DeviceID?.SerialNumber || device._id,
                        model: device.DeviceID?.ProductClass,
                        latitude: deviceCustomer.latitude,
                        longitude: deviceCustomer.longitude,
                        status: isOnline ? 'Online' : 'Offline',
                        lastInform: device._lastInform,
                        pppoeUsername: devicePPPoE || '-',
                        ssid: device.InternetGatewayDevice?.LANDevice?.['1']?.WLANConfiguration?.['1']?.SSID?._value || '-',
                        password: device.InternetGatewayDevice?.LANDevice?.['1']?.WLANConfiguration?.['1']?.KeyPassphrase?._value || '-',
                        userConnected: device.InternetGatewayDevice?.LANDevice?.['1']?.WLANConfiguration?.['1']?.TotalAssociations?._value || '0',
                        rxPower: device.VirtualParameters?.RXPower || device.VirtualParameters?.redaman || '-',
                        customerId: deviceCustomer.id,
                        customerName: deviceCustomer.name,
                        customerPhone: deviceCustomer.phone,
                        packageId: deviceCustomer.package_id,
                        coordinateSource: coordinateSource,
                        tag: device.Tags ? (Array.isArray(device.Tags) ? device.Tags.join(', ') : device.Tags) : '-',
                        uptime: uptime,
                        pppoeIP: pppoeIP,
                        ssid5g: ssid5g,
                        password5g: pass5g
                    });
                } else {
                    const now = Date.now();
                    const isOnline = device._lastInform && (now - new Date(device._lastInform).getTime()) < 3600 * 1000;
                    const ssid5g = device.InternetGatewayDevice?.LANDevice?.['1']?.WLANConfiguration?.['5']?.SSID?._value || '-';
                    const pass5g = device.InternetGatewayDevice?.LANDevice?.['1']?.WLANConfiguration?.['5']?.KeyPassphrase?._value || '-';
                    const pppoeIP = device.InternetGatewayDevice?.WANDevice?.['1']?.WANConnectionDevice?.['1']?.WANPPPConnection?.['1']?.ExternalIPAddress?._value || '-';
                    const uptime = (device.InternetGatewayDevice?.DeviceInfo?.UpTime?._value
                        || device.InternetGatewayDevice?.DeviceInfo?.['1']?.UpTime?._value
                        || device.VirtualParameters?.getdeviceuptime
                        || '-')
                    devicesWithoutCoords.push({
                        id: device._id,
                        serialNumber: device.DeviceID?.SerialNumber || device._id,
                        model: device.DeviceID?.ProductClass,
                        pppoeUsername: devicePPPoE || '-',
                        lastInform: device._lastInform || null,
                        status: isOnline ? 'Online' : 'Offline',
                        ssid: device.InternetGatewayDevice?.LANDevice?.['1']?.WLANConfiguration?.['1']?.SSID?._value || '-',
                        password: device.InternetGatewayDevice?.LANDevice?.['1']?.WLANConfiguration?.['1']?.KeyPassphrase?._value || '-',
                        userConnected: device.InternetGatewayDevice?.LANDevice?.['1']?.WLANConfiguration?.['1']?.TotalAssociations?._value || '0',
                        rxPower: device.VirtualParameters?.RXPower || device.VirtualParameters?.redaman || '-',
                        uptime: uptime,
                        pppoeIP: pppoeIP,
                        ssid5g: ssid5g,
                        password5g: pass5g
                    });
                }
            }

            return res.json({
                success: true,
                data: {
                    devicesWithCoords,
                    devicesWithoutCoords,
                    statistics: {
                        totalDevices: devicesWithCoords.length + devicesWithoutCoords.length,
                        onlineDevices: devicesWithCoords.filter(d => d.status === 'Online').length,
                        offlineDevices: devicesWithCoords.filter(d => d.status === 'Offline').length
                    },
                    coordinateSources: {
                        pppoe_username: devicesWithCoords.filter(d => d.coordinateSource === 'pppoe_username').length,
                        device_tag: 0,
                        serial_number: 0
                    }
                }
            });
        }

        // Jika tidak ada parameter, kembalikan semua devices dengan koordinat
        // ENHANCEMENT: Gunakan cached version untuk performa lebih baik
        const { getDevicesCached } = require('../config/genieacs');
        const allDevices = await getDevicesCached();
        const customers = await billingManager.getCustomers();
        const devicesWithCoords = [];
        const devicesWithoutCoords = [];

        // Map devices dengan customer coordinates
        for (const device of allDevices) {
            let deviceCustomer = null;
            let coordinateSource = 'none';

            const devicePPPoE = device.VirtualParameters?.pppoeUsername || device.VirtualParameters?.pppUsername;

            if (devicePPPoE) {
                deviceCustomer = customers.find(c => c.pppoe_username === devicePPPoE);
                if (deviceCustomer) {
                    coordinateSource = 'pppoe_username';
                }
            }

            if (deviceCustomer && deviceCustomer.latitude && deviceCustomer.longitude) {
                const now = Date.now();
                const isOnline = device._lastInform && (now - new Date(device._lastInform).getTime()) < 3600 * 1000;

                devicesWithCoords.push({
                    id: device._id,
                    serialNumber: device.DeviceID?.SerialNumber || device._id,
                    model: device.DeviceID?.ProductClass,
                    latitude: deviceCustomer.latitude,
                    longitude: deviceCustomer.longitude,
                    status: isOnline ? 'Online' : 'Offline',
                    lastInform: device._lastInform,
                    pppoeUsername: devicePPPoE || '-',
                    ssid: device.InternetGatewayDevice?.LANDevice?.['1']?.WLANConfiguration?.['1']?.SSID?._value || '-',
                    password: device.InternetGatewayDevice?.LANDevice?.['1']?.WLANConfiguration?.['1']?.KeyPassphrase?._value || '-',
                    userConnected: device.InternetGatewayDevice?.LANDevice?.['1']?.WLANConfiguration?.['1']?.TotalAssociations?._value || '0',
                    rxPower: device.VirtualParameters?.RXPower || device.VirtualParameters?.redaman || '-',
                    customerId: deviceCustomer.id,
                    customerName: deviceCustomer.name,
                    customerPhone: deviceCustomer.phone,
                    packageId: deviceCustomer.package_id,
                    coordinateSource: coordinateSource,
                    tag: device.Tags ? (Array.isArray(device.Tags) ? device.Tags.join(', ') : device.Tags) : '-'
                });
            } else {
                devicesWithoutCoords.push({
                    id: device._id,
                    serialNumber: device.DeviceID?.SerialNumber || device._id,
                    model: device.DeviceID?.ProductClass,
                    pppoeUsername: devicePPPoE || '-'
                });
            }
        }

        // Ambil data ODP connections untuk backbone visualization
        let odpConnections = [];
        try {
            const db = new sqlite3.Database(dbPath);
            odpConnections = await new Promise((resolve, reject) => {
                db.all(`
                    SELECT oc.*, 
                           from_odp.name as from_odp_name, from_odp.code as from_odp_code,
                           from_odp.latitude as from_odp_latitude, from_odp.longitude as from_odp_longitude,
                           to_odp.name as to_odp_name, to_odp.code as to_odp_code,
                           to_odp.latitude as to_odp_latitude, to_odp.longitude as to_odp_longitude
                    FROM odp_connections oc
                    JOIN odps from_odp ON oc.from_odp_id = from_odp.id
                    JOIN odps to_odp ON oc.to_odp_id = to_odp.id
                    WHERE oc.status = 'active'
                    ORDER BY oc.created_at DESC
                `, [], (err, rows) => {
                    if (err) reject(err);
                    else resolve(rows || []);
                });
            });
            db.close();
        } catch (error) {
            console.log('Error getting ODP connections for technician:', error.message);
        }

        res.json({
            success: true,
            data: {
                devicesWithCoords,
                devicesWithoutCoords,
                statistics: {
                    totalDevices: devicesWithCoords.length + devicesWithoutCoords.length,
                    onlineDevices: devicesWithCoords.filter(d => d.status === 'Online').length,
                    offlineDevices: devicesWithCoords.filter(d => d.status === 'Offline').length
                },
                coordinateSources: {
                    pppoe_username: devicesWithCoords.filter(d => d.coordinateSource === 'pppoe_username').length,
                    device_tag: 0,
                    serial_number: 0
                },
                odpConnections: odpConnections
            }
        });

    } catch (error) {
        logger.error('Error getting mapping devices for technician:', error);
        res.status(500).json({
            success: false,
            message: 'Gagal mengambil data mapping devices'
        });
    }
});

/**
 * Mapping - Halaman monitoring mapping (reuse admin/billing/mapping.ejs)
 */
router.get('/mapping', technicianAuth, async (req, res) => {
    try {
        // Log activity
        await authManager.logActivity(req.technician.id, 'mapping_access', 'Mengakses halaman mapping');

        // Ambil data pelanggan untuk ditampilkan di peta
        const customers = await billingManager.getCustomers();

        // Render mapping khusus teknisi
        res.render('technician/network/mapping', {
            title: 'Network Mapping - Portal Teknisi',
            settings: {
                company_header: getSetting('company_header', 'MEDIATECH DIGITAL'),
                footer_info: getSetting('footer_info', 'Portal Teknisi'),
                logo_filename: getSetting('logo_filename', 'logo.png')
            },
            customers,
            isTechnicianView: true,
            technician: req.technician,
            technicianRole: req.technician.role,
            versionInfo: getVersionInfo(),
            versionBadge: getVersionBadge()
        });

    } catch (error) {
        logger.error('Error loading technician mapping:', error);
        res.status(500).render('error', {
            message: 'Error loading mapping page',
            error: error.message,
            appSettings: {
                companyHeader: getSetting('company_header', 'MEDIATECH DIGITAL'),
                footerInfo: getSetting('footer_info', 'Portal Teknisi')
            }
        });
    }
});

// API untuk edit device GenieACS (untuk mapping)
router.put('/genieacs/devices/:deviceId', technicianAuth, async (req, res) => {
    try {
        const { deviceId } = req.params;
        const { ssid, password, ssid5g, tag } = req.body;

        // Import GenieACS functions
        const { updateDevice } = require('../config/genieacs');

        // Prepare device parameters to update
        const updates = {};

        if (ssid !== undefined && ssid !== '') {
            updates['InternetGatewayDevice.LANDevice.1.WLANConfiguration.1.SSID'] = ssid;
            // SSID 5GHz: gunakan ssid5g bila dikirim, fallback {ssid}-5G
            const ssid5 = (typeof ssid5g === 'string' && ssid5g.trim()) ? ssid5g.trim() : `${ssid}-5G`;
            updates['InternetGatewayDevice.LANDevice.1.WLANConfiguration.5.SSID'] = ssid5;
        }

        if (password !== undefined && password !== '') {
            updates['InternetGatewayDevice.LANDevice.1.WLANConfiguration.1.KeyPassphrase'] = password;
            updates['InternetGatewayDevice.LANDevice.1.WLANConfiguration.5.KeyPassphrase'] = password;
        }

        if (tag !== undefined) {
            updates['Tags'] = tag;
        }

        // Update device di GenieACS
        const result = await updateDevice(deviceId, updates);

        if (result.success) {
            // Log activity
            await authManager.logActivity(
                req.technician.id,
                'device_update',
                `Update device ${deviceId}`,
                { device_id: deviceId, updates: Object.keys(updates) }
            );

            res.json({
                success: true,
                message: 'Device berhasil diperbarui',
                data: result.data
            });
        } else {
            res.status(400).json({
                success: false,
                message: result.message || 'Gagal memperbarui device'
            });
        }
    } catch (error) {
        logger.error('Error updating device by technician:', error);
        res.status(500).json({
            success: false,
            message: 'Internal server error: ' + error.message
        });
    }
});

/**
 * Installations - Halaman instalasi baru (show installation jobs from admin)
 */
router.get('/installations', technicianAuth, async (req, res) => {
    try {
        const page = parseInt(req.query.page) || 1;
        const limit = 20;
        const offset = (page - 1) * limit;
        const search = req.query.search || '';
        const status = req.query.status || ''; // Filter untuk status instalasi

        // Build query conditions for technician access
        let whereConditions = ['(assigned_technician_id = ? OR assigned_technician_id IS NULL)'];
        let params = [req.technician.id];

        if (search) {
            whereConditions.push('(job_number LIKE ? OR customer_name LIKE ? OR customer_phone LIKE ?)');
            params.push(`%${search}%`, `%${search}%`, `%${search}%`);
        }

        if (status && status !== 'all') {
            whereConditions.push('status = ?');
            params.push(status);
        }

        const whereClause = whereConditions.length > 0 ? 'WHERE ' + whereConditions.join(' AND ') : '';

        // Get installation jobs assigned to this technician
        const installationJobs = await new Promise((resolve, reject) => {
            const query = `
                SELECT ij.*, 
                       p.name as package_name, p.price as package_price,
                       t.name as technician_name
                FROM installation_jobs ij
                LEFT JOIN packages p ON ij.package_id = p.id
                LEFT JOIN technicians t ON ij.assigned_technician_id = t.id
                ${whereClause}
                ORDER BY ij.installation_date ASC, ij.created_at DESC 
                LIMIT ? OFFSET ?
            `;

            db.all(query, [...params, limit, offset], (err, rows) => {
                if (err) reject(err);
                else resolve(rows);
            });
        });

        // Get total count
        const totalJobs = await new Promise((resolve, reject) => {
            const countQuery = `SELECT COUNT(*) as count FROM installation_jobs ${whereClause}`;
            db.get(countQuery, params, (err, row) => {
                if (err) reject(err);
                else resolve(row.count);
            });
        });

        const totalPages = Math.ceil(totalJobs / limit);

        // Calculate statistics for this technician
        const stats = await new Promise((resolve, reject) => {
            db.all(`
                SELECT status, COUNT(*) as count 
                FROM installation_jobs 
                WHERE assigned_technician_id = ? OR assigned_technician_id IS NULL
                GROUP BY status
            `, [req.technician.id], (err, rows) => {
                if (err) reject(err);
                else {
                    const statistics = {
                        total: totalJobs,
                        scheduled: 0,
                        assigned: 0,
                        in_progress: 0,
                        completed: 0,
                        cancelled: 0
                    };

                    rows.forEach(row => {
                        statistics[row.status] = row.count;
                    });

                    resolve(statistics);
                }
            });
        });

        // Log activity
        await authManager.logActivity(req.technician.id, 'installations_access', 'Mengakses halaman instalasi');

        // Create a new template specifically for technician installation jobs
        res.render('technician/tickets/installations', {
            title: 'Jadwal Instalasi - Portal Teknisi',
            technician: req.technician,
            installationJobs,
            stats,
            pagination: {
                currentPage: page,
                totalPages,
                totalJobs,
                hasNext: page < totalPages,
                hasPrev: page > 1
            },
            search,
            status,
            settings: {
                company_header: getSetting('company_header', 'MEDIATECH DIGITAL'),
                footer_info: getSetting('footer_info', 'Portal Teknisi')
            },
            versionInfo: getVersionInfo(),
            versionBadge: getVersionBadge()
        });

    } catch (error) {
        logger.error('Error loading technician installations:', error);
        res.status(500).send('Internal Server Error');
    }
});

/**
 * Trouble Tickets - Halaman laporan gangguan (reuse admin/trouble-reports.ejs)
 */
router.get('/troubletickets', technicianAuth, async (req, res) => {
    try {
        // Get trouble reports with technician-specific filtering
        const reports = await getTroubleReportsForTechnician(req.technician.id, req.technician.role);

        // Calculate stats
        const stats = {
            total: reports.length,
            open: reports.filter(r => r.status === 'open').length,
            inProgress: reports.filter(r => r.status === 'in_progress').length,
            resolved: reports.filter(r => r.status === 'resolved').length,
            closed: reports.filter(r => r.status === 'closed').length
        };

        // Log activity
        await authManager.logActivity(req.technician.id, 'troubletickets_access', 'Mengakses laporan gangguan');

        // Render using admin/trouble-reports.ejs but with technician context
        res.render('admin/customers/troubleTechnician', {
            title: 'Laporan Gangguan - Portal Teknisi',
            reports,
            stats,
            appSettings: {
                companyHeader: getSetting('company_header', 'MEDIATECH DIGITAL'),
                footerInfo: getSetting('footer_info', 'Portal Teknisi'),
                logoFilename: getSetting('logo_filename', 'logo.png'),
                company_slogan: getSetting('company_slogan', ''),
                company_website: getSetting('company_website', ''),
                invoice_notes: getSetting('invoice_notes', '')
            },
            settings: {
                company_header: getSetting('company_header', 'MEDIATECH DIGITAL'),
                footer_info: getSetting('footer_info', 'Portal Teknisi')
            },
            versionInfo: getVersionInfo(),
            versionBadge: getVersionBadge(),
            // Add technician context to differentiate from admin
            isTechnicianView: true,
            technician: req.technician,
            technicianRole: req.technician.role
        });

    } catch (error) {
        logger.error('Error loading technician trouble tickets:', error);
        res.status(500).send('Internal Server Error');
    }
});

/**
 * Trouble Ticket Detail - Halaman detail laporan gangguan (reuse admin/trouble-report-detail.ejs)
 */
router.get('/troubletickets/detail/:id', technicianAuth, async (req, res) => {
    try {
        const reportId = req.params.id;

        // Import trouble report functions
        const { getTroubleReportById } = require('../config/troubleReport');
        const report = getTroubleReportById(reportId);

        if (!report) {
            return res.status(404).send('Laporan gangguan tidak ditemukan');
        }

        // Check if technician has access to this report
        const canAccess = await canTechnicianAccessReport(req.technician.id, req.technician.role, report);
        if (!canAccess) {
            return res.status(403).send('Akses ditolak untuk laporan ini');
        }

        // Log activity
        await authManager.logActivity(
            req.technician.id,
            'troubleticket_detail_view',
            `Melihat detail laporan #${reportId}`,
            { report_id: reportId }
        );

        // Render using technician/tickets/trouble-detail.ejs
        res.render('technician/tickets/trouble-detail', {
            title: `Detail Laporan #${reportId} - Portal Teknisi`,
            report,
            appSettings: {
                companyHeader: getSetting('company_header', 'MEDIATECH DIGITAL'),
                footerInfo: getSetting('footer_info', 'Portal Teknisi'),
                logoFilename: getSetting('logo_filename', 'logo.png'),
                company_slogan: getSetting('company_slogan', ''),
                company_website: getSetting('company_website', ''),
                invoice_notes: getSetting('invoice_notes', '')
            },
            settings: {
                company_header: getSetting('company_header', 'MEDIATECH DIGITAL'),
                footer_info: getSetting('footer_info', 'Portal Teknisi')
            },
            versionInfo: getVersionInfo(),
            versionBadge: getVersionBadge(),
            // Add technician context to differentiate from admin
            isTechnicianView: true,
            technician: req.technician,
            technicianRole: req.technician.role
        });

    } catch (error) {
        logger.error('Error loading trouble ticket detail:', error);
        res.status(500).send('Internal Server Error');
    }
});

/**
 * GET: Claim Tiket (Konfirmasi Klaim)
 */
router.get('/troubletickets/claim/:id', technicianAuth, async (req, res) => {
    try {
        const { id } = req.params;
        const { getTroubleReportById } = require('../config/troubleReport');
        const report = getTroubleReportById(id);

        if (!report) {
            return res.status(404).render('technician/error', {
                message: 'Tiket tidak ditemukan',
                technician: req.technician
            });
        }

        res.render('technician/tickets/trouble-claim', {
            title: 'Klaim Tiket Gangguan',
            report,
            technician: req.technician,
            settings: {
                company_header: getSetting('company_header', 'MEDIATECH DIGITAL'),
                footer_info: getSetting('footer_info', 'Portal Teknisi')
            },
            versionInfo: getVersionInfo(),
            versionBadge: getVersionBadge()
        });
    } catch (error) {
        logger.error('Error loading claim page:', error);
        res.status(500).send('Internal Server Error');
    }
});

/**
 * POST: Proses Klaim Tiket
 */
router.post('/troubletickets/claim/:id', technicianAuth, async (req, res) => {
    try {
        const { id } = req.params;
        const { assignTechnician } = require('../config/troubleReport');
        
        const result = await assignTechnician(id, req.technician.id, req.technician.name);
        
        if (result) {
            // Log activity
            await authManager.logActivity(req.technician.id, 'ticket_claim', `Mengklaim tiket #${id}`, { ticket_id: id });
            
            res.json({ 
                success: true, 
                message: 'Tiket berhasil diklaim. Silakan lakukan pengecekan.',
                redirectUrl: `/technician/troubletickets/detail/${id}`
            });
        } else {
            res.status(500).json({ success: false, message: 'Gagal mengklaim tiket. Mungkin tiket sudah diklaim oleh teknisi lain.' });
        }
    } catch (error) {
        logger.error('Error processing ticket claim:', error);
        res.status(500).json({ success: false, message: 'Terjadi kesalahan sistem' });
    }
});

/**
 * Update trouble ticket status
 */
router.post('/troubletickets/:id/update', technicianAuth, async (req, res) => {
    try {
        const { id } = req.params;
        const { status, technician_notes } = req.body;

        // Update trouble ticket status
        const updated = await updateTroubleTicketStatus(id, status, technician_notes, req.technician.id);

        if (!updated) {
            return res.status(404).json({
                success: false,
                message: 'Laporan gangguan tidak ditemukan'
            });
        }

        // Log activity
        await authManager.logActivity(
            req.technician.id,
            'troubleticket_update',
            `Update status laporan #${id} menjadi ${status}`,
            { ticket_id: id, new_status: status }
        );

        res.json({
            success: true,
            message: 'Status laporan gangguan berhasil diperbarui'
        });

    } catch (error) {
        logger.error('Error updating trouble ticket:', error);
        res.status(500).json({
            success: false,
            message: 'Gagal memperbarui status: ' + error.message
        });
    }
});

/**
 * Payments - Halaman monitoring dan penerimaan pembayaran (khusus kolektor)
 */
router.get('/payments', technicianAuth, async (req, res) => {
    try {
        // Cek apakah teknisi adalah kolektor
        if (req.technician.role !== 'collector' && req.technician.role !== 'field_officer') {
            return res.status(403).send('Akses ditolak. Hanya kolektor yang dapat mengakses halaman ini.');
        }

        const page = parseInt(req.query.page) || 1;
        const limit = 20;
        const offset = (page - 1) * limit;
        const status = req.query.status || 'all';

        // Get payments data
        const payments = await getPaymentsForCollector(req.technician.id, status, limit, offset);
        const totalPayments = await getTotalPaymentsForCollector(req.technician.id, status);
        const totalPages = Math.ceil(totalPayments / limit);

        // Get payment statistics
        const paymentStats = await getPaymentStatsForCollector(req.technician.id);

        res.render('technician/tickets/collectors', {
            technician: req.technician,
            payments,
            paymentStats,
            pagination: {
                currentPage: page,
                totalPages,
                totalPayments,
                hasNext: page < totalPages,
                hasPrev: page > 1
            },
            statusFilter: status,
            settings: {
                company_header: getSetting('company_header', 'MEDIATECH DIGITAL'),
                footer_info: getSetting('footer_info', 'Portal Teknisi')
            },
            versionInfo: getVersionInfo(),
            versionBadge: getVersionBadge()
        });

    } catch (error) {
        logger.error('Error loading technician payments:', error);
        res.status(500).send('Internal Server Error');
    }
});

/**
 * Record Payment - Catat pembayaran yang diterima kolektor
 */
router.post('/payments/record', technicianAuth, async (req, res) => {
    try {
        // Cek role kolektor
        if (req.technician.role !== 'collector' && req.technician.role !== 'field_officer') {
            return res.status(403).json({ success: false, message: 'Akses ditolak' });
        }

        const { invoice_id, amount, payment_method, reference_number, notes } = req.body;

        if (!invoice_id || !amount) {
            return res.status(400).json({
                success: false,
                message: 'Invoice ID dan jumlah pembayaran wajib diisi'
            });
        }


        const paymentId = await billingManager.recordCollectorPayment({
            collector_id: req.technician.id,
            invoice_id: parseInt(invoice_id),
            amount: parseFloat(amount),
            payment_method: payment_method || 'cash',
            reference_number: reference_number || null,
            notes: notes || null,
            commission_amount: 0, // Default for technicians who aren't in collectors table
            admin_id: 0 // System/Technician recorded (no direct admin_id)
        });

        // Log activity
        await authManager.logActivity(
            req.technician.id,
            'payment_record',
            `Mencatat pembayaran invoice #${invoice_id}`,
            { invoice_id, amount, payment_method }
        );

        res.json({
            success: true,
            message: 'Pembayaran berhasil dicatat',
            payment_id: paymentId
        });

    } catch (error) {
        logger.error('Error recording payment by collector:', error);
        res.status(500).json({
            success: false,
            message: 'Gagal mencatat pembayaran: ' + error.message
        });
    }
});

/**
 * HELPER FUNCTIONS
 */

async function getDashboardStats() {
    return new Promise((resolve, reject) => {
        const sql = `
            SELECT 
                (SELECT COUNT(*) FROM customers WHERE status = 'active') as active_customers,
                (SELECT COUNT(*) FROM customers WHERE status = 'suspended') as suspended_customers,
                (SELECT COUNT(*) FROM invoices WHERE status = 'unpaid') as unpaid_invoices,
                (SELECT COUNT(*) FROM invoices WHERE status = 'paid') as paid_invoices
        `;

        db.get(sql, [], (err, row) => {
            if (err) {
                reject(err);
            } else {
                resolve(row || {});
            }
        });
    });
}

async function getRecentActivities(technicianId) {
    return new Promise((resolve, reject) => {
        const sql = `
            SELECT * FROM technician_activities 
            WHERE technician_id = ? 
            ORDER BY created_at DESC 
            LIMIT 10
        `;

        db.all(sql, [technicianId], (err, rows) => {
            if (err) {
                reject(err);
            } else {
                resolve(rows || []);
            }
        });
    });
}

async function getPendingTasks(role) {
    // Return different tasks based on role
    const tasks = [];

    if (role === 'technician' || role === 'field_officer') {
        tasks.push(
            { title: 'Laporan Gangguan Pending', count: 0, url: '/technician/troubletickets' },
            { title: 'Instalasi Baru', count: 0, url: '/technician/installations' }
        );
    }

    if (role === 'collector' || role === 'field_officer') {
        tasks.push(
            { title: 'Tagihan Belum Ditagih', count: 0, url: '/technician/payments' },
            { title: 'Pembayaran Pending Verifikasi', count: 0, url: '/technician/payments?status=pending' }
        );
    }

    return tasks;
}

async function getMonitoringData() {
    // Simplified monitoring data for technicians
    return {
        system_status: 'operational',
        active_connections: 0,
        total_bandwidth: '0 Mbps',
        last_updated: new Date().toISOString()
    };
}

async function getCustomersForTechnician(search, limit, offset) {
    return new Promise((resolve, reject) => {
        let sql = `
            SELECT c.*, p.name as package_name, p.speed as package_speed
            FROM customers c
            LEFT JOIN packages p ON c.package_id = p.id
        `;

        const params = [];

        if (search) {
            sql += ` WHERE c.name LIKE ? OR c.phone LIKE ? OR c.username LIKE ?`;
            params.push(`%${search}%`, `%${search}%`, `%${search}%`);
        }

        sql += ` ORDER BY c.join_date DESC LIMIT ? OFFSET ?`;
        params.push(limit, offset);

        db.all(sql, params, (err, rows) => {
            if (err) {
                reject(err);
            } else {
                resolve(rows || []);
            }
        });
    });
}

async function getTotalCustomers(search) {
    return new Promise((resolve, reject) => {
        let sql = `SELECT COUNT(*) as total FROM customers`;
        const params = [];

        if (search) {
            sql += ` WHERE name LIKE ? OR phone LIKE ? OR username LIKE ?`;
            params.push(`%${search}%`, `%${search}%`, `%${search}%`);
        }

        db.get(sql, params, (err, row) => {
            if (err) {
                reject(err);
            } else {
                resolve(row?.total || 0);
            }
        });
    });
}

async function getCustomersWithCoordinates() {
    return new Promise((resolve, reject) => {
        const sql = `
            SELECT c.*, p.name as package_name 
            FROM customers c
            LEFT JOIN packages p ON c.package_id = p.id
            WHERE c.latitude IS NOT NULL AND c.longitude IS NOT NULL
            ORDER BY c.name
        `;

        db.all(sql, [], (err, rows) => {
            if (err) {
                reject(err);
            } else {
                resolve(rows || []);
            }
        });
    });
}

// Helper function untuk instalasi baru
async function getInstallationRequests(search, limit, offset, status = 'pending') {
    return new Promise((resolve, reject) => {
        let sql = `
            SELECT c.*, p.name as package_name, p.speed as package_speed
            FROM customers c
            LEFT JOIN packages p ON c.package_id = p.id
            WHERE c.status = ?
        `;

        const params = [status];

        if (search) {
            sql += ` AND (c.name LIKE ? OR c.phone LIKE ? OR c.username LIKE ?)`;
            params.push(`%${search}%`, `%${search}%`, `%${search}%`);
        }

        sql += ` ORDER BY c.join_date DESC LIMIT ? OFFSET ?`;
        params.push(limit, offset);

        db.all(sql, params, (err, rows) => {
            if (err) {
                reject(err);
            } else {
                resolve(rows || []);
            }
        });
    });
}

async function getTotalInstallations(search, status = 'pending') {
    return new Promise((resolve, reject) => {
        let sql = `SELECT COUNT(*) as total FROM customers WHERE status = ?`;
        const params = [status];

        if (search) {
            sql += ` AND (name LIKE ? OR phone LIKE ? OR username LIKE ?)`;
            params.push(`%${search}%`, `%${search}%`, `%${search}%`);
        }

        db.get(sql, params, (err, row) => {
            if (err) {
                reject(err);
            } else {
                resolve(row?.total || 0);
            }
        });
    });
}

// Helper function untuk trouble tickets
async function getTroubleReportsForTechnician(technicianId, role) {
    // Import trouble report functions
    try {
        const { getAllTroubleReports } = require('../config/troubleReport');
        const allReports = getAllTroubleReports();

        // Filter berdasarkan role teknisi
        if (role === 'technician') {
            // Teknisi hanya melihat laporan yang assigned ke dia atau belum di-assign
            return allReports.filter(report =>
                !report.assigned_technician_id ||
                report.assigned_technician_id === technicianId
            );
        } else if (role === 'field_officer') {
            // Field officer bisa melihat semua laporan
            return allReports;
        } else {
            // Role lain (collector) hanya melihat laporan terbatas
            return allReports.filter(report => report.status === 'resolved' || report.status === 'closed');
        }
    } catch (error) {
        console.error('Error loading trouble reports:', error);
        return [];
    }
}

// Helper function to check if technician can access a specific report
async function canTechnicianAccessReport(technicianId, role, report) {
    try {
        // Field officer can access all reports
        if (role === 'field_officer') {
            return true;
        }

        // Technician can access unassigned reports or reports assigned to them
        if (role === 'technician') {
            return !report.assigned_technician_id || report.assigned_technician_id === technicianId;
        }

        // Collector can access resolved/closed reports
        if (role === 'collector') {
            return report.status === 'resolved' || report.status === 'closed';
        }

        // Default: no access
        return false;
    } catch (error) {
        console.error('Error checking technician access:', error);
        return false;
    }
}

async function updateTroubleTicketStatus(ticketId, status, notes, technicianId) {
    try {
        const { updateTroubleReportStatus } = require('../config/troubleReport');

        // Format catatan dengan informasi teknisi
        const technicianNote = notes ? `[Teknisi]: ${notes}` : '';

        // Call the function with the correct parameter signature
        return updateTroubleReportStatus(ticketId, status, technicianNote, true);
    } catch (error) {
        console.error('Error updating trouble ticket:', error);
        return false;
    }
}

async function getPaymentsForCollector(collectorId, status, limit, offset) {
    return new Promise((resolve, reject) => {
        let sql = `
            SELECT cp.*, i.invoice_number, i.amount as invoice_amount, 
                   c.name as customer_name, c.phone as customer_phone
            FROM collector_payments cp
            JOIN invoices i ON cp.invoice_id = i.id
            JOIN customers c ON i.customer_id = c.id
            WHERE cp.collector_id = ?
        `;

        const params = [collectorId];

        if (status !== 'all') {
            sql += ` AND cp.status = ?`;
            params.push(status);
        }

        sql += ` ORDER BY cp.created_at DESC LIMIT ? OFFSET ?`;
        params.push(limit, offset);

        db.all(sql, params, (err, rows) => {
            if (err) {
                reject(err);
            } else {
                resolve(rows || []);
            }
        });
    });
}

async function getTotalPaymentsForCollector(collectorId, status) {
    return new Promise((resolve, reject) => {
        let sql = `SELECT COUNT(*) as total FROM collector_payments WHERE collector_id = ?`;
        const params = [collectorId];

        if (status !== 'all') {
            sql += ` AND status = ?`;
            params.push(status);
        }

        db.get(sql, params, (err, row) => {
            if (err) {
                reject(err);
            } else {
                resolve(row?.total || 0);
            }
        });
    });
}

async function getPaymentStatsForCollector(collectorId) {
    return new Promise((resolve, reject) => {
        const sql = `
            SELECT 
                COUNT(*) as total_payments,
                SUM(amount) as total_amount,
                COUNT(CASE WHEN status = 'pending' THEN 1 END) as pending_count,
                COUNT(CASE WHEN status = 'verified' THEN 1 END) as verified_count
            FROM collector_payments 
            WHERE collector_id = ?
        `;

        db.get(sql, [collectorId], (err, row) => {
            if (err) {
                reject(err);
            } else {
                resolve(row || {});
            }
        });
    });
}

function generateUsername(name, phone) {
    // Generate username dari nama dan nomor telepon
    const cleanName = name.toLowerCase().replace(/[^a-z]/g, '');
    const phoneDigits = phone.slice(-4);
    return `${cleanName}${phoneDigits}`;
}

function normalizePhone(phone) {
    return normalizePhoneShared(phone);
}

// Update installation job status
router.post('/installations/update-status', technicianAuth, async (req, res) => {
    try {
        const { jobId, status, notes } = req.body;

        if (!jobId || !status) {
            return res.status(400).json({
                success: false,
                message: 'Job ID dan status diperlukan'
            });
        }

        // Validate status
        const validStatuses = ['scheduled', 'assigned', 'in_progress', 'completed', 'cancelled'];
        if (!validStatuses.includes(status)) {
            return res.status(400).json({
                success: false,
                message: 'Status tidak valid'
            });
        }

        // Get current job data first
        const currentJob = await new Promise((resolve, reject) => {
            db.get('SELECT * FROM installation_jobs WHERE id = ?', [jobId], (err, row) => {
                if (err) reject(err);
                else resolve(row);
            });
        });

        if (!currentJob) {
            return res.status(404).json({
                success: false,
                message: 'Job instalasi tidak ditemukan'
            });
        }

        // Update installation job status
        const updateQuery = `
            UPDATE installation_jobs 
            SET status = ?, 
                notes = COALESCE(?, notes),
                updated_at = CURRENT_TIMESTAMP
            WHERE id = ?
        `;

        db.run(updateQuery, [status, notes || null, jobId], function (err) {
            if (err) {
                console.error('Error updating installation status:', err);
                return res.status(500).json({
                    success: false,
                    message: 'Gagal mengupdate status instalasi'
                });
            }

            if (this.changes === 0) {
                return res.status(404).json({
                    success: false,
                    message: 'Job instalasi tidak ditemukan'
                });
            }

            // Log the status change
            console.log(`Installation job ${jobId} status updated to ${status}`);

            // Send WhatsApp notification to technician about status update
            (async () => {
                try {
                    const whatsappNotifications = require('../config/whatsapp-notifications');

                    // Get technician details
                    const technician = await new Promise((resolve, reject) => {
                        db.get('SELECT id, name, phone, role FROM technicians WHERE id = ?', [req.session.technicianId], (err, row) => {
                            if (err) reject(err);
                            else resolve(row);
                        });
                    });

                    if (technician) {
                        // Prepare customer data
                        const customer = {
                            name: currentJob.customer_name,
                            phone: currentJob.customer_phone,
                            address: currentJob.customer_address
                        };

                        // Send status update notification
                        const notificationResult = await whatsappNotifications.sendInstallationStatusUpdateNotification(
                            technician,
                            currentJob,
                            customer,
                            status,
                            notes
                        );

                        if (notificationResult.success) {
                            console.log(`WhatsApp status update notification sent to technician ${technician.name} for job ${currentJob.job_number}`);
                        } else {
                            console.warn(`Failed to send WhatsApp status update notification to technician ${technician.name}:`, notificationResult.error);
                        }

                        // If installation is completed, send completion notification
                        if (status === 'completed') {
                            const completionNotificationResult = await whatsappNotifications.sendInstallationCompletionNotification(
                                technician,
                                currentJob,
                                customer,
                                notes
                            );

                            if (completionNotificationResult.success) {
                                console.log(`WhatsApp completion notification sent to technician ${technician.name} for job ${currentJob.job_number}`);
                            } else {
                                console.warn(`Failed to send WhatsApp completion notification to technician ${technician.name}:`, notificationResult.error);
                            }
                        }
                    }

                } catch (notificationError) {
                    console.error('Error sending WhatsApp notification:', notificationError);
                    // Don't fail the status update if notification fails
                }
            })();

            res.json({
                success: true,
                message: 'Status instalasi berhasil diupdate',
                data: {
                    jobId,
                    status,
                    notes,
                    updatedAt: new Date().toISOString()
                }
            });
        });

    } catch (error) {
        console.error('Error in update installation status:', error);
        res.status(500).json({
            success: false,
            message: 'Terjadi kesalahan server'
        });
    }
});

// ===== ENHANCEMENT: CACHE MONITORING API FOR TECHNICIAN =====

// API endpoint untuk monitoring cache performance
router.get('/genieacs/api/cache-stats', technicianAuth, async (req, res) => {
    try {
        const { getCacheStats } = require('../config/genieacs');
        const stats = getCacheStats();

        res.json({
            success: true,
            data: {
                cache: stats,
                timestamp: new Date().toISOString(),
                performance: {
                    memoryUsage: process.memoryUsage(),
                    uptime: process.uptime()
                }
            }
        });
    } catch (error) {
        console.error('Error getting cache stats:', error);
        res.status(500).json({
            success: false,
            message: 'Gagal mengambil statistik cache'
        });
    }
});

// API endpoint untuk clear cache
router.post('/genieacs/api/cache-clear', technicianAuth, async (req, res) => {
    try {
        const { clearDeviceCache, clearAllCache } = require('../config/genieacs');
        const { deviceId, clearAll = false } = req.body;

        console.log('Cache clear request:', { deviceId, clearAll });

        if (clearAll) {
            clearAllCache();
            res.json({
                success: true,
                message: 'All cache cleared successfully'
            });
        } else if (deviceId) {
            clearDeviceCache(deviceId);
            res.json({
                success: true,
                message: `Cache cleared for device ${deviceId}`
            });
        } else {
            // Default: clear all GenieACS devices cache
            clearDeviceCache();
            res.json({
                success: true,
                message: 'GenieACS devices cache cleared'
            });
        }
    } catch (error) {
        console.error('Error clearing cache:', error);
        res.status(500).json({
            success: false,
            message: `Gagal clear cache: ${error.message}`,
            error: process.env.NODE_ENV === 'development' ? error.message : undefined
        });
    }
});

/**
 * API ROUTES FOR DASHBOARD STATS
 */

// API: GenieACS Stats untuk dashboard
router.get('/api/genieacs-stats', technicianAuth, async (req, res) => {
    try {
        const { getDevicesCached } = require('../config/genieacs');
        const devicesAll = await getDevicesCached();

        // --- AREA FILTERING LOGIC ---
        const assignedAreaIds = req.technician.area_ids || [];
        const allCustomers = await billingManager.getCustomers();
        
        const myCustomers = assignedAreaIds.length > 0 
            ? allCustomers.filter(c => assignedAreaIds.includes(c.coverage_area_id))
            : [];
        
        const myUsernames = new Set(myCustomers.map(c => c.username).filter(u => u));

        // Filter devices by my customer usernames
        const devices = devicesAll.filter(dev => {
            const devUsername = dev.VirtualParameters?.pppUsername || 
                               dev.InternetGatewayDevice?.WANDevice?.['1']?.WANConnectionDevice?.['1']?.WANPPPConnection?.['1']?.Username?._value;
            return myUsernames.has(devUsername);
        });

        const total = devices.length;
        const now = Date.now();
        const online = devices.filter(dev => dev._lastInform && (now - new Date(dev._lastInform).getTime()) < 3600 * 1000).length;
        const offline = total - online;

        res.json({
            success: true,
            total,
            online,
            offline
        });
    } catch (error) {
        logger.error('Error getting GenieACS stats:', error);
        res.json({
            success: false,
            total: 0,
            online: 0,
            offline: 0
        });
    }
});

// API: Customer Stats untuk dashboard
router.get('/api/customer-stats', technicianAuth, async (req, res) => {
    try {
        const assignedAreaIds = req.technician.area_ids || [];
        const allCustomers = await billingManager.getCustomers();
        
        let total = 0;
        if (assignedAreaIds.length > 0) {
            total = allCustomers.filter(c => assignedAreaIds.includes(c.coverage_area_id)).length;
        }

        res.json({
            success: true,
            total
        });
    } catch (error) {
        logger.error('Error getting customer stats:', error);
        res.json({
            success: false,
            total: 0
        });
    }
});

/**
 * MAPPING ROUTES
 */

/**
 * Mapping Network untuk Teknisi
 */
router.get('/mobile/mapping', technicianAuth, async (req, res) => {
    try {
        // Log activity
        await authManager.logActivity(req.technician.id, 'mapping_access', 'Mengakses network mapping');

        res.render('technician/network/mapping', {
            title: 'Network Mapping - Teknisi',
            technician: req.technician,
            versionInfo: getVersionInfo(),
            versionBadge: getVersionBadge()
        });
    } catch (error) {
        logger.error('Error loading technician mapping:', error);
        res.status(500).send('Internal Server Error');
    }
});

/**
 * GET /api/global-search
 * Search ODPs and Customers globally for mapping index
 */
router.get('/api/global-search', technicianAuth, async (req, res) => {
    const query = (req.query.q || '').trim();
    if (!query || query.length < 2) {
        return res.json({ success: true, data: [] });
    }

    try {
        const db = billingManager.db;
        const searchPattern = `%${query}%`;

        // Search ODPs
        const odps = await new Promise((resolve, reject) => {
            db.all(`
                SELECT id, name, code, latitude, longitude, 'ODP' as type 
                FROM odps 
                WHERE (name LIKE ? OR code LIKE ?) AND latitude IS NOT NULL 
                LIMIT 10
            `, [searchPattern, searchPattern], (err, rows) => {
                if (err) reject(err); else resolve(rows || []);
            });
        });

        // Search Customers
        const customers = await new Promise((resolve, reject) => {
            db.all(`
                SELECT id, name, pppoe_username as sub, latitude, longitude, 'Klien' as type 
                FROM customers 
                WHERE (name LIKE ? OR pppoe_username LIKE ?) AND latitude IS NOT NULL 
                LIMIT 10
            `, [searchPattern, searchPattern], (err, rows) => {
                if (err) reject(err); else resolve(rows || []);
            });
        });

        const results = [...odps, ...customers];
        res.json({ success: true, data: results });
    } catch (error) {
        console.error('Error in global search:', error);
        res.status(500).json({ success: false, message: 'Error searching database' });
    }
});

// API: Mapping data untuk teknisi (menggunakan data real dari database seperti admin)
router.get('/api/mapping-data', technicianAuth, async (req, res) => {
    try {
        const assignedAreaIds = req.technician.area_ids || [];
        const areaFilter = assignedAreaIds.length > 0 ? assignedAreaIds.join(',') : '0';
        const db = billingManager.db;

        // 1. Get ODPs data
        const odps = await new Promise((resolve, reject) => {
            db.all(`
                SELECT o.id, o.name, o.code, o.capacity, o.used_ports, o.status,
                       o.latitude, o.longitude, o.address, o.notes
                FROM odps o
                WHERE o.latitude IS NOT NULL AND o.longitude IS NOT NULL
                ORDER BY o.name
            `, (err, rows) => {
                if (err) reject(err);
                else resolve(rows || []);
            });
        });

        // 2. Get customers data (Filtered by area)
        const customers = await new Promise((resolve, reject) => {
            db.all(`
                SELECT c.id, c.name, c.phone, c.email, c.address, c.latitude, c.longitude,
                       c.pppoe_username, c.status, c.package_id, c.odp_id,
                       o.name as odp_name, c.coverage_area_id
                FROM customers c
                LEFT JOIN odps o ON c.odp_id = o.id
                WHERE c.latitude IS NOT NULL AND c.longitude IS NOT NULL
                  AND (c.coverage_area_id IN (${areaFilter}))
                ORDER BY c.name
            `, (err, rows) => {
                if (err) reject(err);
                else resolve(rows || []);
            });
        });

        // 3. Get cables data (Filtered by area)
        const cablesRaw = await new Promise((resolve, reject) => {
            db.all(`
                SELECT c.id, c.customer_id, c.odp_id, c.cable_length, c.cable_type,
                       c.status, c.port_number, c.notes,
                       o.name as odp_name, o.latitude as odp_lat, o.longitude as odp_lng,
                       cust.name as customer_name, cust.latitude as customer_lat, cust.longitude as customer_lng
                FROM cable_routes c
                LEFT JOIN odps o ON c.odp_id = o.id
                LEFT JOIN customers cust ON c.customer_id = cust.id
                WHERE o.latitude IS NOT NULL AND o.longitude IS NOT NULL
                  AND cust.latitude IS NOT NULL AND cust.longitude IS NOT NULL
                  AND (cust.coverage_area_id IN (${areaFilter}))
                ORDER BY c.id
            `, (err, rows) => {
                if (err) reject(err);
                else resolve(rows || []);
            });
        });

        // 4. Get backbone data
        const backboneRaw = await new Promise((resolve, reject) => {
            db.all(`
                SELECT oc.id, (o1.name || ' -> ' || o2.name) as name, 
                       oc.from_odp_id, oc.to_odp_id, oc.connection_type, oc.cable_length,
                       oc.status, oc.cable_capacity, oc.notes,
                       o1.name as start_odp_name, o1.latitude as start_lat, o1.longitude as start_lng,
                       o2.name as end_odp_name, o2.latitude as end_lat, o2.longitude as end_lng
                FROM odp_connections oc
                LEFT JOIN odps o1 ON oc.from_odp_id = o1.id
                LEFT JOIN odps o2 ON oc.to_odp_id = o2.id
                WHERE o1.latitude IS NOT NULL AND o1.longitude IS NOT NULL
                  AND o2.latitude IS NOT NULL AND o2.longitude IS NOT NULL
                ORDER BY oc.id
            `, (err, rows) => {
                if (err) reject(err);
                else resolve(rows || []);
            });
        });

        // Format data for response
        const formattedCables = cablesRaw.map(cable => ({
            id: cable.id,
            name: `Cable-${cable.id}`,
            start_lat: cable.odp_lat,
            start_lng: cable.odp_lng,
            end_lat: cable.customer_lat,
            end_lng: cable.customer_lng,
            length: cable.cable_length,
            type: cable.cable_type,
            status: cable.status,
            from_odp: cable.odp_name,
            to_customer: cable.customer_name
        }));

        const formattedBackbone = backboneRaw.map(bb => ({
            id: bb.id,
            name: bb.name,
            start_lat: bb.start_lat,
            start_lng: bb.start_lng,
            end_lat: bb.end_lat,
            end_lng: bb.end_lng,
            length: bb.cable_length,
            type: bb.connection_type,
            status: bb.status,
            capacity: bb.cable_capacity,
            from_odp: bb.start_odp_name,
            to_odp: bb.end_odp_name
        }));

        res.json({
            success: true,
            data: {
                odps: odps,
                customers: customers,
                cables: formattedCables,
                backbone: formattedBackbone
            }
        });
    } catch (error) {
        logger.error('Error getting technician mapping data:', error);
        res.status(500).json({
            success: false,
            message: 'Gagal memuat data mapping'
        });
    }
});


// TEST: Mapping data (terproteksi teknisi)
router.get('/api/test-mapping-data', technicianAuth, async (req, res) => {
    try {
        // Fix database connection issue
        const sqlite3 = require('sqlite3').verbose();
        const dbPath = path.join(__dirname, '../data/billing.db');
        const db = new sqlite3.Database(dbPath);

        // Get ODPs data from database
        const odps = await new Promise((resolve, reject) => {
            db.all(`SELECT * FROM odps WHERE latitude IS NOT NULL AND longitude IS NOT NULL`, (err, rows) => {
                if (err) reject(err);
                else resolve(rows || []);
            });
        });

        // Close database connection
        db.close();

        console.log(`✅ Test mapping data: ${odps.length} ODPs found`);

        res.json({
            success: true,
            data: {
                odps: odps,
                message: `${odps.length} ODPs loaded successfully`
            }
        });
    } catch (error) {
        console.error('Test mapping error:', error);
        res.json({
            success: false,
            message: 'Test mapping failed: ' + error.message
        });
    }
});

/**
 * MONITORING ROUTES
 */

/**
 * Device Monitoring untuk Teknisi
 */
router.get('/mobile/monitoring', technicianAuth, async (req, res) => {
    try {
        // Log activity
        await authManager.logActivity(req.technician.id, 'monitoring_access', 'Mengakses device monitoring');

        res.render('technician/network/monitoring', {
            title: 'Device Monitoring - Teknisi',
            technician: req.technician,
            versionInfo: getVersionInfo(),
            versionBadge: getVersionBadge()
        });
    } catch (error) {
        logger.error('Error loading technician monitoring:', error);
        res.status(500).send('Internal Server Error');
    }
});

// API: Monitoring data untuk teknisi
router.get('/api/monitoring-data', technicianAuth, async (req, res) => {
    try {
        const { getDevicesCached } = require('../config/genieacs');
        const devicesRaw = await getDevicesCached();

        // ParameterPaths yang sama dengan admin GenieACS
        const parameterPaths = {
            pppUsername: [
                'VirtualParameters.pppoeUsername',
                'VirtualParameters.pppUsername',
                'InternetGatewayDevice.WANDevice.1.WANConnectionDevice.1.WANPPPConnection.1.Username'
            ],
            rxPower: [
                'VirtualParameters.RXPower',
                'VirtualParameters.redaman',
                'InternetGatewayDevice.WANDevice.1.WANPONInterfaceConfig.RXPower'
            ],
            deviceTags: [
                'Tags',
                '_tags',
                'VirtualParameters.Tags'
            ],
            serialNumber: [
                'DeviceID.SerialNumber',
                'InternetGatewayDevice.DeviceInfo.SerialNumber._value'
            ],
            model: [
                'DeviceID.ProductClass',
                'InternetGatewayDevice.DeviceInfo.ModelName._value'
            ],
            ssid: [
                'InternetGatewayDevice.LANDevice.1.WLANConfiguration.1.SSID._value',
                'InternetGatewayDevice.LANDevice.1.WLANConfiguration.5.SSID._value',
                'VirtualParameters.SSID'
            ],
            password: [
                'InternetGatewayDevice.LANDevice.1.WLANConfiguration.1.KeyPassphrase._value',
                'InternetGatewayDevice.LANDevice.1.WLANConfiguration.5.KeyPassphrase._value',
                'VirtualParameters.Password'
            ],
            userConnected: [
                'InternetGatewayDevice.LANDevice.1.WLANConfiguration.1.TotalAssociations'
            ]
        };

        // Helper function untuk mengambil parameter dengan multiple paths
        function getParameterWithPaths(device, paths) {
            for (const path of paths) {
                const parts = path.split('.');
                let value = device;

                for (const part of parts) {
                    if (value && typeof value === 'object' && part in value) {
                        value = value[part];
                        if (value && value._value !== undefined) value = value._value;
                    } else {
                        value = undefined;
                        break;
                    }
                }

                if (value !== undefined && value !== null && value !== '') {
                    // Handle special case for device tags
                    if (path.includes('Tags') || path.includes('_tags')) {
                        if (Array.isArray(value)) {
                            return value.filter(tag => tag && tag !== '').join(', ');
                        } else if (typeof value === 'string') {
                            return value;
                        }
                    }
                    return value;
                }
            }
            return 'N/A';
        }

        // Helper function untuk menentukan status device
        function getDeviceStatus(lastInform) {
            if (!lastInform) return 'Offline';
            const lastInformTime = new Date(lastInform);
            const now = new Date();
            const diffMinutes = (now - lastInformTime) / (1000 * 60);
            return diffMinutes <= 60 ? 'Online' : 'Offline';
        }

        // Process devices data dengan parameter lengkap
        const devices = devicesRaw.map(device => {
            const status = getDeviceStatus(device._lastInform);

            return {
                _id: device._id,
                id: device._id,
                serialNumber: getParameterWithPaths(device, parameterPaths.serialNumber),
                model: getParameterWithPaths(device, parameterPaths.model),
                status: status,
                isOnline: status === 'Online',
                lastInform: device._lastInform,
                lastInformFormatted: device._lastInform ? new Date(device._lastInform).toLocaleString('id-ID') : 'N/A',
                username: getParameterWithPaths(device, parameterPaths.pppUsername),
                pppoeUsername: getParameterWithPaths(device, parameterPaths.pppUsername),
                rxPower: getParameterWithPaths(device, parameterPaths.rxPower),
                ssid: getParameterWithPaths(device, parameterPaths.ssid),
                password: getParameterWithPaths(device, parameterPaths.password),
                userConnected: getParameterWithPaths(device, parameterPaths.userConnected),
                tag: getParameterWithPaths(device, parameterPaths.deviceTags)
            };
        });

        // Calculate statistics
        const statistics = {
            total: devices.length,
            online: devices.filter(d => d.isOnline).length,
            offline: devices.filter(d => !d.isOnline).length
        };

        res.json({
            success: true,
            devices,
            statistics
        });
    } catch (error) {
        logger.error('Error getting monitoring data:', error);
        res.json({
            success: false,
            message: 'Failed to load monitoring data'
        });
    }
});

/**
 * CUSTOMER MANAGEMENT ROUTES
 */

/**
 * Customer Management untuk Teknisi
 */
router.get('/mobile/customers', technicianAuth, async (req, res) => {
    try {
        // Log activity
        await authManager.logActivity(req.technician.id, 'customers_access', 'Mengakses customer management');

        res.render('technician/tickets/customers', {
            title: 'Customer Management - Teknisi',
            technician: req.technician,
            versionInfo: getVersionInfo(),
            versionBadge: getVersionBadge()
        });
    } catch (error) {
        logger.error('Error loading technician customers:', error);
        res.status(500).send('Internal Server Error');
    }
});

// API: Customer data untuk teknisi
router.get('/api/customer-data', technicianAuth, async (req, res) => {
    try {
        let customers = await billingManager.getCustomers();
        const assignedAreaIds = req.technician.area_ids || [];

        // Apply area filtering
        if (assignedAreaIds.length === 0) {
            customers = [];
        } else {
            customers = customers.filter(c => assignedAreaIds.includes(c.coverage_area_id));
        }

        // Calculate statistics
        const statistics = {
            total: customers.length,
            active: customers.filter(c => c.status === 'active').length,
            suspended: customers.filter(c => c.status === 'suspended' || c.status === 'isolated').length,
            isolated: customers.filter(c => c.status === 'isolated').length,
            pending: customers.filter(c => c.status === 'pending').length
        };

        res.json({
            success: true,
            customers,
            statistics
        });
    } catch (error) {
        logger.error('Error getting customer data:', error);
        res.json({
            success: false,
            message: 'Failed to load customer data'
        });
    }
});

// API: Suspend customer (untuk teknisi)
router.post('/api/suspend-customer/:customerId', technicianAuth, async (req, res) => {
    try {
        const { customerId } = req.params;

        // Get customer data
        const customer = await billingManager.getCustomerById(customerId);
        if (!customer) {
            return res.json({
                success: false,
                message: 'Customer not found'
            });
        }
        if (!isCustomerInTechnicianScope(req, customer)) {
            return res.status(403).json({
                success: false,
                message: 'Akses ditolak: pelanggan berada di luar wilayah tugas Anda'
            });
        }

        // Use service suspension system
        const serviceSuspension = require('../config/serviceSuspension');
        const result = await serviceSuspension.suspendCustomerService(customer);

        if (result.success) {
            // Log activity
            await authManager.logActivity(req.technician.id, 'customer_suspend', `Suspended customer ${customer.username || customer.pppoe_username}`, {
                customerId,
                customerUsername: customer.username || customer.pppoe_username
            });

            res.json({
                success: true,
                message: 'Customer suspended successfully'
            });
        } else {
            res.json({
                success: false,
                message: result.message || 'Failed to suspend customer'
            });
        }
    } catch (error) {
        logger.error('Error suspending customer:', error);
        res.json({
            success: false,
            message: 'Failed to suspend customer'
        });
    }
});

// API: Restore customer (untuk teknisi)
router.post('/api/restore-customer/:customerId', technicianAuth, async (req, res) => {
    try {
        const { customerId } = req.params;

        // Get customer data
        const customer = await billingManager.getCustomerById(customerId);
        if (!customer) {
            return res.json({
                success: false,
                message: 'Customer not found'
            });
        }
        if (!isCustomerInTechnicianScope(req, customer)) {
            return res.status(403).json({
                success: false,
                message: 'Akses ditolak: pelanggan berada di luar wilayah tugas Anda'
            });
        }

        // Use service suspension system
        const serviceSuspension = require('../config/serviceSuspension');
        const result = await serviceSuspension.restoreCustomerService(customer);

        if (result.success) {
            // Log activity
            await authManager.logActivity(req.technician.id, 'customer_restore', `Restored customer ${customer.username || customer.pppoe_username}`, {
                customerId,
                customerUsername: customer.username || customer.pppoe_username
            });

            res.json({
                success: true,
                message: 'Customer restored successfully'
            });
        } else {
            res.json({
                success: false,
                message: result.message || 'Failed to restore customer'
            });
        }
    } catch (error) {
        logger.error('Error restoring customer:', error);
        res.json({
            success: false,
            message: 'Failed to restore customer'
        });
    }
});

/**
 * MOBILE ROUTES
 */

/**
 * Mobile Dashboard Teknisi
 */
router.get('/mobile/dashboard', technicianAuth, async (req, res) => {
    try {
        // Get the same data as admin dashboard but with technician context
        let genieacsTotal = 0, genieacsOnline = 0, genieacsOffline = 0;
        let mikrotikTotal = 0, mikrotikAktif = 0, mikrotikOffline = 0;
        let settings = {};

        try {
            // Import functions for dashboard data
            const { getDevices } = require('../config/genieacs');
            const { getActivePPPoEConnections, getInactivePPPoEUsers } = require('../config/mikrotik');
            const { getSettingsWithCache } = require('../config/settingsManager');

            // Baca settings.json
            settings = getSettingsWithCache();

            // GenieACS data
            const { getDevicesCached } = require('../config/genieacs');
            const devices = await getDevicesCached();
            genieacsTotal = devices.length;
            const now = Date.now();
            genieacsOnline = devices.filter(dev => dev._lastInform && (now - new Date(dev._lastInform).getTime()) < 3600 * 1000).length;
            genieacsOffline = genieacsTotal - genieacsOnline;

            // Mikrotik data
            const aktifResult = await getActivePPPoEConnections();
            mikrotikAktif = aktifResult.success ? aktifResult.data.length : 0;
            const offlineResult = await getInactivePPPoEUsers();
            mikrotikOffline = offlineResult.success ? offlineResult.totalInactive : 0;
            mikrotikTotal = (offlineResult.success ? offlineResult.totalSecrets : 0);

        } catch (e) {
            console.error('Error getting dashboard data for technician mobile:', e);
            // Use default values if error
        }

        // Log activity
        await authManager.logActivity(req.technician.id, 'mobile_dashboard_access', 'Mengakses mobile dashboard');

        const opSummary = await getTechnicianOperationalSummary(req.technician.id);

        // Render mobile dashboard
        res.render('technician/dashboard/dashboard', {
            title: 'Dashboard Teknisi',
            page: 'dashboard',
            opSummary,
            genieacsTotal,
            genieacsOnline,
            genieacsOffline,
            mikrotikTotal,
            mikrotikAktif,
            mikrotikOffline,
            settings,
            technician: req.technician,
            isTechnicianView: true,
            versionInfo: getVersionInfo(),
            versionBadge: getVersionBadge()
        });

    } catch (error) {
        logger.error('Error loading technician mobile dashboard:', error);
        res.status(500).send('Internal Server Error');
    }
});

/**
 * Mobile Monitoring Teknisi
 */
router.get('/mobile/monitoring', technicianAuth, async (req, res) => {
    try {
        // Get the same data as admin GenieACS page
        const { getDevices } = require('../config/genieacs');
        const { getSettingsWithCache } = require('../config/settingsManager');

        // Get devices data
        const { getDevicesCached } = require('../config/genieacs');
        const devicesRaw = await getDevicesCached();

        // Use the exact same parameter paths as admin GenieACS
        const parameterPaths = {
            pppUsername: [
                'VirtualParameters.pppoeUsername',
                'VirtualParameters.pppUsername',
                'InternetGatewayDevice.WANDevice.1.WANConnectionDevice.1.WANPPPConnection.1.Username'
            ],
            rxPower: [
                'VirtualParameters.RXPower',
                'VirtualParameters.redaman',
                'InternetGatewayDevice.WANDevice.1.WANPONInterfaceConfig.RXPower'
            ],
            deviceTags: [
                'Tags',
                '_tags',
                'VirtualParameters.Tags'
            ],
            serialNumber: [
                'DeviceID.SerialNumber',
                'InternetGatewayDevice.DeviceInfo.SerialNumber._value'
            ],
            model: [
                'DeviceID.ProductClass',
                'InternetGatewayDevice.DeviceInfo.ModelName._value'
            ],
            status: [
                'InternetGatewayDevice.WANDevice.1.WANConnectionDevice.1.WANIPConnection.1.Status._value',
                'InternetGatewayDevice.WANDevice.1.WANConnectionDevice.1.WANPPPConnection.1.Status._value',
                'VirtualParameters.Status'
            ],
            ssid: [
                'InternetGatewayDevice.LANDevice.1.WLANConfiguration.1.SSID._value',
                'InternetGatewayDevice.LANDevice.1.WLANConfiguration.5.SSID._value',
                'VirtualParameters.SSID'
            ],
            password: [
                'InternetGatewayDevice.LANDevice.1.WLANConfiguration.1.KeyPassphrase._value',
                'InternetGatewayDevice.LANDevice.1.WLANConfiguration.5.KeyPassphrase._value',
                'VirtualParameters.Password'
            ],
            userConnected: [
                'InternetGatewayDevice.LANDevice.1.WLANConfiguration.1.TotalAssociations'
            ]
        };

        // Use the exact same getParameterWithPaths function as admin
        function getParameterWithPaths(device, paths) {
            for (const path of paths) {
                const parts = path.split('.');
                let value = device;

                for (const part of parts) {
                    if (value && typeof value === 'object' && part in value) {
                        value = value[part];
                        if (value && value._value !== undefined) value = value._value;
                    } else {
                        value = undefined;
                        break;
                    }
                }

                if (value !== undefined && value !== null && value !== '') {
                    // Handle special case for device tags
                    if (path.includes('Tags') || path.includes('_tags')) {
                        if (Array.isArray(value)) {
                            return value.filter(tag => tag && tag !== '').join(', ');
                        } else if (typeof value === 'string') {
                            return value;
                        }
                    }
                    return value;
                }
            }
            return '-';
        }

        // Map devices data exactly like admin GenieACS
        const devices = devicesRaw.map((device, i) => ({
            id: device._id || '-',
            serialNumber: device.DeviceID?.SerialNumber || device._id || '-',
            model: device.DeviceID?.ProductClass || device.InternetGatewayDevice?.DeviceInfo?.ModelName?._value || '-',
            lastInform: device._lastInform ? new Date(device._lastInform).toLocaleString('id-ID') : '-',
            pppoeUsername: getParameterWithPaths(device, parameterPaths.pppUsername),
            ssid: device.InternetGatewayDevice?.LANDevice?.['1']?.WLANConfiguration?.['1']?.SSID?._value || device.VirtualParameters?.SSID || '-',
            password: device.InternetGatewayDevice?.LANDevice?.['1']?.WLANConfiguration?.['1']?.KeyPassphrase?._value || '-',
            userKonek: device.InternetGatewayDevice?.LANDevice?.['1']?.WLANConfiguration?.['1']?.TotalAssociations?._value || '-',
            rxPower: getParameterWithPaths(device, parameterPaths.rxPower),
            tag: (Array.isArray(device.Tags) && device.Tags.length > 0)
                ? device.Tags.join(', ')
                : (typeof device.Tags === 'string' && device.Tags)
                    ? device.Tags
                    : (Array.isArray(device._tags) && device._tags.length > 0)
                        ? device._tags.join(', ')
                        : (typeof device._tags === 'string' && device._tags)
                            ? device._tags
                            : '-'
        }));

        // Calculate statistics
        const genieacsTotal = devicesRaw.length;
        const now = Date.now();
        const genieacsOnline = devicesRaw.filter(dev => dev._lastInform && (now - new Date(dev._lastInform).getTime()) < 3600 * 1000).length;
        const genieacsOffline = genieacsTotal - genieacsOnline;
        const settings = getSettingsWithCache();

        // Log activity
        await authManager.logActivity(req.technician.id, 'mobile_monitoring_access', 'Mengakses mobile monitoring');

        // Render mobile monitoring
        res.render('technician/network/monitoring', {
            title: 'Monitoring Device - Portal Teknisi',
            devices,
            settings,
            genieacsTotal,
            genieacsOnline,
            genieacsOffline,
            isTechnicianView: true,
            technician: req.technician,
            technicianRole: req.technician.role,
            versionInfo: getVersionInfo(),
            versionBadge: getVersionBadge()
        });

    } catch (error) {
        logger.error('Error loading technician mobile monitoring:', error);
        res.render('technician/network/monitoring', {
            title: 'Monitoring Device - Portal Teknisi',
            devices: [],
            settings: {},
            genieacsTotal: 0,
            genieacsOnline: 0,
            genieacsOffline: 0,
            error: 'Gagal mengambil data device.',
            isTechnicianView: true,
            technician: req.technician,
            technicianRole: req.technician.role,
            versionInfo: getVersionInfo(),
            versionBadge: getVersionBadge()
        });
    }
});

/**
 * Mobile Customers Teknisi
 */
router.get('/mobile/customers', technicianAuth, async (req, res) => {
    try {
        // Ambil data customers & packages
        let allCustomers = await billingManager.getCustomers();
        const packages = await billingManager.getPackages();

        // Implementasi Pembatasan Area (Multi-Area Coverage)
        const assignedAreaIds = req.technician.area_ids || [];
        
        // Filter pelanggan berdasarkan area penugasan
        if (assignedAreaIds.length === 0) {
            allCustomers = [];
        } else {
            allCustomers = allCustomers.filter(c => assignedAreaIds.includes(c.coverage_area_id));
        }

        // Get ODPs for dropdown selection (termasuk sub ODP)
        const odps = await new Promise((resolve, reject) => {
            const db = getDb();
            db.all(`
                SELECT o.id, o.name, o.code, o.capacity, o.used_ports, o.status, o.parent_odp_id,
                       p.name as parent_name, p.code as parent_code
                FROM odps o
                LEFT JOIN odps p ON o.parent_odp_id = p.id
                WHERE o.status = 'active' 
                ORDER BY p.name, o.name
            `, (err, rows) => {
                if (err) reject(err);
                else resolve(rows || []);
            });
        });

        // Query params untuk pencarian & pagination
        const search = (req.query.search || '').trim();
        const page = Math.max(parseInt(req.query.page) || 1, 1);
        const limit = 20;

        // Filter sederhana di sisi server (name/phone/username)
        const filtered = !search
            ? allCustomers
            : allCustomers.filter(c => {
                const s = search.toLowerCase();
                return (
                    (c.name || '').toLowerCase().includes(s) ||
                    (c.phone || '').toLowerCase().includes(s) ||
                    (c.username || '').toLowerCase().includes(s)
                );
            });

        const totalCustomers = filtered.length;
        const totalPages = Math.max(1, Math.ceil(totalCustomers / limit));
        const currentPage = Math.min(page, totalPages);
        const offset = (currentPage - 1) * limit;
        const customers = filtered.slice(offset, offset + limit);

        // Log activity
        await authManager.logActivity(req.technician.id, 'mobile_customers_access', 'Mengakses mobile pelanggan');

        // Render mobile customers
        res.render('technician/tickets/customers', {
            title: 'Kelola Pelanggan - Portal Teknisi',
            page: 'customers',
            customers,
            packages,
            odps,
            search,
            pagination: {
                currentPage,
                totalPages,
                totalCustomers,
                hasNext: currentPage < totalPages,
                hasPrev: currentPage > 1
            },
            settings: {
                company_header: getSetting('company_header', 'MEDIATECH DIGITAL'),
                footer_info: getSetting('footer_info', 'Portal Teknisi'),
                logo_filename: getSetting('logo_filename', 'logo.png')
            },
            isTechnicianView: true,
            technician: req.technician,
            technicianRole: req.technician.role,
            versionInfo: getVersionInfo(),
            versionBadge: getVersionBadge()
        });

    } catch (error) {
        logger.error('Error loading technician mobile customers:', error);
        res.status(500).send('Internal Server Error');
    }
});

// Route untuk Tukang Tagih (Collectors)
router.get('/collectors', technicianAuth, async (req, res) => {
    try {
        // Get collectors data untuk technician
        const collectors = await new Promise((resolve, reject) => {
            const query = `
                SELECT c.*, 
                       COUNT(cp.id) as total_payments,
                       SUM(cp.amount) as total_amount
                FROM collectors c
                LEFT JOIN collector_payments cp ON c.id = cp.collector_id
                GROUP BY c.id
                ORDER BY c.name ASC
            `;
            db.all(query, [], (err, rows) => {
                if (err) reject(err);
                else resolve(rows || []);
            });
        });

        // Log activity
        await authManager.logActivity(req.technician.id, 'collectors_access', 'Mengakses halaman tukang tagih');

        res.render('technician/tickets/collectors', {
            title: 'Tukang Tagih - Portal Teknisi',
            technician: req.technician,
            collectors: collectors,
            versionInfo: getVersionInfo(),
            versionBadge: getVersionBadge()
        });
    } catch (error) {
        console.error('Error loading collectors:', error);
        res.status(500).render('error', {
            message: 'Gagal memuat data tukang tagih',
            error: error
        });
    }
});

// Route untuk Settings/Pengaturan
router.get('/settings', technicianAuth, async (req, res) => {
    try {
        // Log activity
        await authManager.logActivity(req.technician.id, 'settings_access', 'Mengakses halaman pengaturan');

        res.render('technician/dashboard/settings', {
            title: 'Pengaturan - Portal Teknisi',
            technician: req.technician,
            versionInfo: getVersionInfo(),
            versionBadge: getVersionBadge()
        });
    } catch (error) {
        console.error('Error loading settings:', error);
        res.status(500).render('error', {
            message: 'Gagal memuat halaman pengaturan',
            error: error
        });
    }
});

// Route untuk update password
router.post('/settings/update-password', technicianAuth, async (req, res) => {
    try {
        const { currentPassword, newPassword, confirmPassword } = req.body;

        // Validasi input
        if (!currentPassword || !newPassword || !confirmPassword) {
            return res.status(400).json({
                success: false,
                message: 'Semua field harus diisi'
            });
        }

        if (newPassword !== confirmPassword) {
            return res.status(400).json({
                success: false,
                message: 'Password baru dan konfirmasi password tidak sama'
            });
        }

        if (newPassword.length < 6) {
            return res.status(400).json({
                success: false,
                message: 'Password baru minimal 6 karakter'
            });
        }

        // Verify current password
        const technician = await new Promise((resolve, reject) => {
            db.get('SELECT * FROM technicians WHERE id = ?', [req.technician.id], (err, row) => {
                if (err) reject(err);
                else resolve(row);
            });
        });

        if (!technician) {
            return res.status(404).json({
                success: false,
                message: 'Teknisi tidak ditemukan'
            });
        }

        const isCurrentPasswordValid = await bcrypt.compare(currentPassword, technician.password);
        if (!isCurrentPasswordValid) {
            return res.status(400).json({
                success: false,
                message: 'Password lama tidak benar'
            });
        }

        // Hash new password
        const hashedPassword = await bcrypt.hash(newPassword, 10);

        // Update password
        await new Promise((resolve, reject) => {
            db.run('UPDATE technicians SET password = ? WHERE id = ?', [hashedPassword, req.technician.id], (err) => {
                if (err) reject(err);
                else resolve();
            });
        });

        // Log activity
        await authManager.logActivity(req.technician.id, 'password_change', 'Mengubah password');

        res.json({
            success: true,
            message: 'Password berhasil diubah'
        });
    } catch (error) {
        console.error('Error updating password:', error);
        res.status(500).json({
            success: false,
            message: 'Gagal mengubah password'
        });
    }
});

/**
 * Update Location via QR Scanner
 */
router.post('/api/customers/:id/update-location', technicianAuth, async (req, res) => {
    try {
        const customerId = parseInt(req.params.id);
        const { latitude, longitude } = req.body;

        if (!customerId || !latitude || !longitude) {
            return res.status(400).json({ success: false, message: 'Data tidak lengkap' });
        }

        // Cek apakah customer ada
        const existingCustomer = await billingManager.getCustomerById(customerId);
        if (!existingCustomer) {
            return res.status(404).json({ success: false, message: 'Pelanggan tidak ditemukan' });
        }
        if (!isCustomerInTechnicianScope(req, existingCustomer)) {
            return res.status(403).json({ success: false, message: 'Akses ditolak: pelanggan berada di luar wilayah tugas Anda' });
        }

        // Update HANYA latitude dan longitude
        const updateQuery = `
            UPDATE customers 
            SET latitude = ?, longitude = ?
            WHERE id = ?
        `;

        await new Promise((resolve, reject) => {
            const db = getDb();
            db.run(updateQuery, [latitude, longitude, customerId], function(err) {
                if (err) reject(err);
                else resolve();
            });
        });

        // Log activity
        await authManager.logActivity(
            req.technician.id, 
            'location_update_scan', 
            `Update lokasi via Scan QR untuk customer ${existingCustomer.name}`
        );

        res.json({
            success: true,
            message: 'Lokasi berhasil diperbarui via Scanner',
            customerName: existingCustomer.name
        });

    } catch (error) {
        console.error('Error updating location via scan:', error);
        res.status(500).json({ success: false, message: 'Gagal update lokasi' });
    }
});

// GET: All notifications for technician
router.get('/notifications', technicianAuth, async (req, res) => {
    try {
        const technicianId = req.technician.id;
        const appSettings = {
            companyHeader: getSetting('company_header', 'MEDIATECH DIGITAL')
        };
        const notifications = await userNotificationService.getNotifications(technicianId, 'Technician', 50);
        
        res.render('technician/notifications', {
            title: 'Pusat Notifikasi',
            appSettings,
            notifications,
            technician: req.technician
        });
    } catch (error) {
        console.error('Error loading notifications:', error);
        res.redirect('/technician/dashboard');
    }
});

// POST: Mark notification as read
router.post('/notifications/mark-read/:id', technicianAuth, async (req, res) => {
    try {
        const technicianId = req.technician.id;
        await userNotificationService.markAsRead(req.params.id, technicianId, 'Technician');
        res.json({ success: true });
    } catch (error) {
        console.error('Error marking notification as read:', error);
        res.status(500).json({ success: false, message: 'Internal Server Error' });
    }
});

// POST: Mark all notifications as read
router.post('/notifications/mark-all-read', technicianAuth, async (req, res) => {
    try {
        const technicianId = req.technician.id;
        await userNotificationService.markAllAsRead(technicianId, 'Technician');
        res.json({ success: true });
    } catch (error) {
        console.error('Error marking all notifications as read:', error);
        res.status(500).json({ success: false, message: 'Internal Server Error' });
    }
});


/**
 * GET /technician/registration - Halaman Form Registrasi Pelanggan Baru
 */
router.get('/registration', technicianAuth, async (req, res) => {
    try {
        const packages = await billingManager.getPackages();
        const coverageAreas = await coverageAreaService.getAll();
        const myAreas = coverageAreas;

        const odps = await new Promise((resolve, reject) => {
            db.all(`
                SELECT o.id, o.name, o.code, o.capacity, o.used_ports, o.status, o.parent_odp_id,
                       p.name as parent_name, p.code as parent_code
                FROM odps o
                LEFT JOIN odps p ON o.parent_odp_id = p.id
                WHERE o.status = 'active' AND (o.type = 'ODP' OR o.type IS NULL)
                ORDER BY p.name, o.name ASC
            `, (err, rows) => {
                if (err) reject(err);
                else resolve(rows || []);
            });
        });

        const routers = await new Promise((resolve) => {
            db.all("SELECT id, name, ip_address FROM routers WHERE is_active = 1 ORDER BY name ASC", (err, rows) => {
                resolve(err ? [] : (rows || []));
            });
        });

        const oltService = require('../services/oltService');
        const olts = await oltService.getAllOlts();

        res.render('technician/registration/register', {
            title: 'Registrasi Pelanggan Baru (PSB)',
            activePage: 'registration',
            technician: req.technician,
            packages,
            coverageAreas: myAreas,
            odps,
            routers,
            olts,
            unreadNotifCount: await userNotificationService.countUnread(req.technician.id, 'Technician')
        });
    } catch (error) {
        logger.error('Error loading technician registration page:', error);
        res.status(500).render('error', { message: 'Gagal memuat halaman registrasi' });
    }
});

/**
 * POST /technician/api/registration - Submit Registrasi Pelanggan Baru (Admin-aligned schema, PENDING_APPROVAL workflow)
 */
router.post('/api/registration', technicianAuth, (req, res, next) => {
    uploadRegistration.fields([
        { name: 'ktp_photo', maxCount: 1 },
        { name: 'ktp_file', maxCount: 1 },
        { name: 'foto_rumah', maxCount: 1 },
        { name: 'foto_modem', maxCount: 1 }
    ])(req, res, (err) => {
        if (err) {
            if (err.code === 'LIMIT_FILE_SIZE') {
                return res.status(400).json({ success: false, message: 'Ukuran foto terlalu besar. Maksimal 5MB per foto. Silakan kompres foto terlebih dahulu.' });
            }
            if (err.message === 'Hanya file gambar yang diperbolehkan') {
                return res.status(400).json({ success: false, message: 'Format file tidak didukung. Hanya file gambar (JPG, PNG, WEBP) yang diperbolehkan.' });
            }
            return res.status(400).json({ success: false, message: 'Gagal upload foto: ' + (err.message || 'Error tidak diketahui') });
        }
        next();
    });
}, async (req, res) => {
    try {
        const { ensureTechnicianPsbSchema, generateSubmissionNumber } = require('../migrations/technician_psb_schema');
        await ensureTechnicianPsbSchema(getDb());

        const {
            name, phone, username: requestedUsername, email, address, latitude, longitude, package_id,
            coverage_area_id, router_id, odp_id, port_number, ktp_temp_filename, nik,
            cable_type, cable_length, billing_day, pppoe_username, pppoe_password, static_ip,
            olt_id, onu_sn, onu_type, onu_type_custom, pon_port, olt_rack, olt_shelf, olt_slot, olt_pon, onu_index,
            cable_notes, installation_notes
        } = req.body;

        const uploadedKtp = (req.files && req.files['ktp_photo'] && req.files['ktp_photo'][0])
            || (req.files && req.files['ktp_file'] && req.files['ktp_file'][0])
            || null;
        const ktp_filename = uploadedKtp ? uploadedKtp.filename : null;
        const foto_rumah = (req.files && req.files['foto_rumah']) ? req.files['foto_rumah'][0].filename : null;
        const foto_modem = (req.files && req.files['foto_modem']) ? req.files['foto_modem'][0].filename : null;

        if (!name || !String(name).trim()) {
            return res.status(400).json({ success: false, message: 'Nama lengkap pelanggan wajib diisi.' });
        }
        if (!phone || !String(phone).trim()) {
            return res.status(400).json({ success: false, message: 'Nomor WhatsApp pelanggan wajib diisi.' });
        }
        if (nik && !/^\d{16}$/.test(String(nik).trim())) {
            return res.status(400).json({ success: false, message: 'NIK KTP harus terdiri dari 16 digit angka.' });
        }
        if (!package_id || isNaN(parseInt(package_id, 10))) {
            return res.status(400).json({ success: false, message: 'Paket layanan wajib dipilih.' });
        }
        if (!coverage_area_id || isNaN(parseInt(coverage_area_id, 10))) {
            return res.status(400).json({ success: false, message: 'Wilayah / Coverage Area wajib dipilih.' });
        }

        // Preserve international E.164 phone numbers cleanly while normalizing Indonesian 08xx -> 628xx
        const rawPhoneTrimmed = String(phone).trim();
        let normalizedPhone = rawPhoneTrimmed.replace(/[^0-9]/g, '');
        if (rawPhoneTrimmed.startsWith('+')) {
            normalizedPhone = rawPhoneTrimmed.slice(1).replace(/[^0-9]/g, '');
        } else if (normalizedPhone.startsWith('0')) {
            normalizedPhone = '62' + normalizedPhone.slice(1);
        } else if (normalizedPhone.startsWith('8')) {
            normalizedPhone = '62' + normalizedPhone;
        }

        if (normalizedPhone.length < 8 || normalizedPhone.length > 16) {
            return res.status(400).json({ success: false, message: `Format nomor WhatsApp tidak valid (${normalizedPhone.length} digit terdeteksi). Pastikan nomor antara 8–15 digit.` });
        }

        const phoneVariants = [normalizedPhone, '+' + normalizedPhone];
        if (normalizedPhone.startsWith('62')) {
            phoneVariants.push('0' + normalizedPhone.slice(2));
        }
        const phonePlaceholders = phoneVariants.map(() => '?').join(', ');
        const existingByPhone = await dbService.dbGet(
            `SELECT id, name, status FROM customers WHERE phone IN (${phonePlaceholders}) LIMIT 1`,
            phoneVariants
        );
        if (existingByPhone) {
            const statusLabel = existingByPhone.status === 'pending_approval'
                ? ' (sedang menunggu persetujuan admin)'
                : existingByPhone.status === 'active'
                ? ' (sudah aktif sebagai pelanggan)'
                : ` (status: ${existingByPhone.status})`;
            return res.status(400).json({
                success: false,
                message: `Nomor WhatsApp ini sudah terdaftar atas nama "${existingByPhone.name}"${statusLabel}.`
            });
        }

        let cleanUsername = String(requestedUsername || '').trim().replace(/[^a-zA-Z0-9_-]/g, '');
        if (cleanUsername) {
            const existingUser = await dbService.dbGet('SELECT id FROM customers WHERE LOWER(username) = LOWER(?) LIMIT 1', [cleanUsername]);
            if (existingUser) {
                cleanUsername = `${cleanUsername}_${Math.floor(100 + Math.random() * 900)}`;
            }
        } else {
            cleanUsername = `psb_${normalizedPhone.slice(-8)}_${Math.floor(100 + Math.random() * 900)}`;
        }

        // Parse PON port string (e.g. "1/1/2/3" or "1/2/3") if provided
        let finalRack = olt_rack || null;
        let finalShelf = olt_shelf || null;
        let finalSlot = olt_slot || null;
        let finalPon = olt_pon || null;
        if (pon_port && String(pon_port).includes('/')) {
            const parts = String(pon_port).trim().split('/').map(s => s.trim()).filter(Boolean);
            if (parts.length === 4) {
                [finalRack, finalShelf, finalSlot, finalPon] = parts;
            } else if (parts.length === 3) {
                finalRack = finalRack || 1;
                [finalShelf, finalSlot, finalPon] = parts;
            }
        }

        const resolvedOnuType = (onu_type === 'custom' && onu_type_custom)
            ? String(onu_type_custom).trim()
            : (onu_type || null);
        const resolvedNotes = String(installation_notes || cable_notes || '').trim() || null;
        const resolvedBillingDay = billing_day ? Math.min(28, Math.max(1, parseInt(billing_day, 10) || 1)) : null;

        let finalKtpFilename = ktp_filename;
        let ktpPhotoPath = ktp_filename ? '/uploads/ktp/' + ktp_filename : null;

        if (!ktp_filename && ktp_temp_filename) {
            const { safePathResolve } = require('../utils/securityConfig');
            const cleanTempName = path.basename(String(ktp_temp_filename)).replace(/[^a-zA-Z0-9._-]/g, '_');
            const privTempDir = path.resolve(__dirname, '../private_uploads/ktp_temp');
            const pubTempDir = path.resolve(__dirname, '../public/uploads/ktp_temp');
            const tempPath = [safePathResolve(privTempDir, cleanTempName), safePathResolve(pubTempDir, cleanTempName)]
                .find(p => p && fs.existsSync(p));
            const permFilename = 'ktp-tech-' + Date.now() + '-' + cleanTempName;
            const ktpTargetDir = path.resolve(__dirname, '../private_uploads/ktp');
            if (!fs.existsSync(ktpTargetDir)) fs.mkdirSync(ktpTargetDir, { recursive: true });
            const permPath = safePathResolve(ktpTargetDir, permFilename);

            if (tempPath && permPath) {
                try {
                    fs.copyFileSync(tempPath, permPath);
                    finalKtpFilename = permFilename;
                    ktpPhotoPath = '/uploads/ktp/' + permFilename;
                } catch (err) {
                    logger.error('[TECH-REG] Error moving OCR temp file:', err);
                }
            }
        }

        const pkgRow = await dbService.dbGet('SELECT name FROM packages WHERE id = ?', [parseInt(package_id, 10)]).catch(() => null);
        const areaRow = await dbService.dbGet('SELECT name FROM coverage_areas WHERE id = ?', [parseInt(coverage_area_id, 10)]).catch(() => null);
        const odpRow = odp_id ? await dbService.dbGet('SELECT name FROM odps WHERE id = ?', [odp_id]).catch(() => null) : null;

        let submissionNumber = null;
        const result = await dbService.dbTransaction(async (dbTx) => {
            const insertSql = `
                INSERT INTO customers (
                    name, phone, username, email, address,
                    latitude, longitude, package_id, coverage_area_id, router_id, odp_id, port_number,
                    cable_type, cable_length, billing_day, pppoe_username, pppoe_password, static_ip, cable_notes,
                    ktp_filename, foto_rumah, foto_modem, ktp_photo_path, status, registration_source, join_date, nik, created_by_technician_id,
                    olt_id, onu_sn, onu_type, olt_rack, olt_shelf, olt_slot, olt_pon, onu_index
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending_approval', 'technician', datetime('now', '+7 hours'), ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            `;

            const resInsert = await dbTx.run(insertSql, [
                String(name).trim(), normalizedPhone, cleanUsername, email || null, address || '',
                latitude || 0, longitude || 0, parseInt(package_id, 10), parseInt(coverage_area_id, 10),
                router_id ? parseInt(router_id, 10) : null,
                odp_id || null, port_number ? parseInt(port_number, 10) : null,
                cable_type || 'Fiber Optic', cable_length ? parseInt(cable_length, 10) : null, resolvedBillingDay,
                pppoe_username ? String(pppoe_username).trim() : null,
                pppoe_password ? String(pppoe_password).trim() : null,
                static_ip ? String(static_ip).trim() : null,
                resolvedNotes,
                finalKtpFilename, foto_rumah, foto_modem, ktpPhotoPath, nik ? String(nik).trim() : null,
                req.technician.id, olt_id || null, onu_sn ? String(onu_sn).trim().toUpperCase() : null, resolvedOnuType,
                finalRack, finalShelf, finalSlot, finalPon, onu_index || null
            ]);

            if (resInsert && resInsert.lastID) {
                submissionNumber = generateSubmissionNumber(resInsert.lastID);
                await dbTx.run(
                    `INSERT INTO technician_psb_submissions (
                        submission_number, customer_id, technician_id, technician_name,
                        customer_name, customer_phone, customer_nik, customer_username,
                        customer_email, customer_address, latitude, longitude,
                        package_id, package_name, coverage_area_id, area_name,
                        router_id, odp_id, odp_name, port_number, olt_id, onu_sn, onu_type,
                        pon_port, onu_index, cable_type, cable_length, billing_day,
                        pppoe_username, static_ip, ktp_filename, foto_rumah, foto_modem,
                        installation_notes, status
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'PENDING_APPROVAL')`,
                    [
                        submissionNumber, resInsert.lastID, req.technician.id, req.technician.name || 'Teknisi',
                        String(name).trim(), normalizedPhone, nik ? String(nik).trim() : null, cleanUsername,
                        email || null, address || '', String(latitude || ''), String(longitude || ''),
                        parseInt(package_id, 10), pkgRow ? pkgRow.name : null,
                        parseInt(coverage_area_id, 10), areaRow ? areaRow.name : null,
                        router_id ? parseInt(router_id, 10) : null,
                        odp_id || null, odpRow ? odpRow.name : null, port_number ? parseInt(port_number, 10) : null,
                        olt_id || null, onu_sn ? String(onu_sn).trim().toUpperCase() : null, resolvedOnuType,
                        pon_port || (finalShelf !== null ? `${finalRack || 1}/${finalShelf}/${finalSlot}/${finalPon}` : null),
                        onu_index || null, cable_type || 'Fiber Optic', cable_length ? parseInt(cable_length, 10) : null,
                        resolvedBillingDay, pppoe_username || null, static_ip || null,
                        finalKtpFilename, foto_rumah, foto_modem, resolvedNotes
                    ]
                );
            }

            return resInsert;
        });

        if (result && result.lastID) {
            res.json({
                success: true,
                message: 'Pengajuan registrasi PSB berhasil dikirim dan menunggu persetujuan Admin.',
                customerId: result.lastID,
                submissionNumber
            });

            // === NOTIFIKASI BACKGROUND (fire-and-forget) ===
            // Dijalankan SETELAH response dikirim, sehingga tidak menahan client.
            setImmediate(async () => {
                try {
                    // 1. Internal Dashboard Notification
                    await adminNotificationService.addNotification(
                        'registration',
                        `Registrasi PSB: ${name}`,
                        `Teknisi ${req.technician.name} mendaftarkan pelanggan baru ${name} (${normalizedPhone}). Menunggu persetujuan.`
                    );
                } catch (notifErr) {
                    logger.error('Error sending internal registration notification:', notifErr);
                }

                try {
                    // 2. Push Notification to all Admins
                    const userNotificationService = require('../services/userNotificationService');
                    await userNotificationService.sendSystemNotification(
                        null, // All Admins
                        'Admin',
                        'system_new_registration',
                        { name: name }
                    );
                } catch (pushErr) {
                    logger.error('Error sending push notification for registration:', pushErr);
                }

                try {
                    // 3. WhatsApp Notification (bisa lambat, jalankan terakhir)
                    logger.info(`[BG] Sending WhatsApp notification for new registration: ${name}`);
                    const pkg = await billingManager.getPackageById(package_id);
                    const packageName = pkg ? pkg.name : '-';

                    const odpName = odp_id ? await new Promise((resolve) => {
                        db.get('SELECT name FROM odps WHERE id = ?', [odp_id], (err, row) => {
                            resolve(row ? row.name : '-');
                        });
                    }) : '-';

                    const newCustomerForNotif = {
                        id: result.lastID,
                        name: name,
                        phone: normalizedPhone,
                        address: address
                    };

                    await whatsappNotifications.sendTechnicianRegistrationNotification(
                        req.technician,
                        newCustomerForNotif,
                        packageName,
                        odpName
                    );
                } catch (waErr) {
                    logger.error('Error sending WhatsApp registration notification:', waErr);
                }

                // 4. Log Activity
                try {
                    const dbInstance = getDb();
                    await new Promise((resolve) => {
                        dbInstance.run(`
                            INSERT INTO technician_activities (technician_id, activity_type, description, metadata) 
                            VALUES (?, 'customer_registration', ?, ?)
                        `, [
                            req.technician.id,
                            `Mendaftarkan pelanggan baru: ${name}`,
                            JSON.stringify({ customer_id: result.lastID, name: name, phone: normalizedPhone })
                        ], (err) => {
                            if (err) logger.error('Error logging technician activity for registration:', err);
                            resolve();
                        });
                    });
                } catch (logErr) {
                    logger.error('Error logging activity:', logErr);
                }
            });
        } else {
            throw new Error('Gagal menyimpan data pelanggan ke database');
        }

    } catch (error) {
        logger.error('Error processing technician registration:', error);

        // [D] Terjemahkan error teknis ke pesan yang ramah pengguna
        let userMessage = 'Terjadi kesalahan sistem. Silakan coba lagi atau hubungi admin.';
        const errMsg = error.message || '';

        if (errMsg.includes('UNIQUE constraint failed')) {
            if (errMsg.includes('.phone')) {
                userMessage = 'Nomor WhatsApp ini sudah terdaftar di sistem. Gunakan nomor lain.';
            } else if (errMsg.includes('.username')) {
                userMessage = 'Terjadi konflik data internal. Silakan coba submit sekali lagi.';
            } else if (errMsg.includes('.nik')) {
                userMessage = 'NIK (nomor KTP) ini sudah terdaftar di sistem. Periksa kembali data KTP pelanggan.';
            } else {
                userMessage = 'Data duplikat terdeteksi. Periksa kembali nomor WhatsApp atau NIK pelanggan.';
            }
        } else if (errMsg.includes('FOREIGN KEY constraint failed')) {
            userMessage = 'Area layanan atau paket yang dipilih tidak valid. Silakan muat ulang halaman dan coba lagi.';
        } else if (errMsg.includes('NOT NULL constraint failed')) {
            const fieldMatch = errMsg.match(/NOT NULL constraint failed: customers\.(\w+)/);
            const fieldName = fieldMatch ? fieldMatch[1] : null;
            const fieldLabels = { name: 'Nama', phone: 'Nomor WhatsApp', username: 'Username', address: 'Alamat', package_id: 'Paket', coverage_area_id: 'Area Layanan' };
            userMessage = fieldName && fieldLabels[fieldName]
                ? `Field "${fieldLabels[fieldName]}" wajib diisi dan tidak boleh kosong.`
                : 'Ada field wajib yang belum diisi. Periksa kembali form pendaftaran.';
        } else if (errMsg.includes('no such column')) {
            userMessage = 'Terjadi kesalahan struktur data. Hubungi administrator sistem.';
        } else if (errMsg.includes('database is locked')) {
            userMessage = 'Database sedang sibuk. Tunggu beberapa saat lalu coba lagi.';
        } else if (errMsg.includes('Gagal menyimpan')) {
            userMessage = errMsg;
        }

        res.status(500).json({ success: false, message: userMessage });
    }
});

/**
 * Proxy API untuk Scan OLT ZTE
 */
router.post('/api/olt/scan', technicianAuth, async (req, res) => {
    try {
        const { oltId } = req.body;
        if (!oltId) return res.status(400).json({ success: false, message: 'OLT ID wajib diisi.' });

        // Ambil data OLT dari DB
        const oltService = require('../services/oltService');
        const olt = await oltService.getOltById(oltId);
        if (!olt) return res.status(404).json({ success: false, message: 'OLT tidak ditemukan.' });

        // Ambil config ZTE Manager dari settings.json
        const { getSettingsWithCache } = require('../config/settingsManager');
        const settings = getSettingsWithCache();
        
        let zteBaseUrl = (settings.zte_provisioning_url || 'http://localhost:3003').replace('/provision', '');
        const zteApiKey = settings.zte_provisioning_key;

        if (!zteApiKey) return res.status(500).json({ success: false, message: 'ZTE Manager API Key belum dikonfigurasi di Billing.' });

        console.log(`[SCAN-PROXY] Meminta scan ke ZTE Manager: ${zteBaseUrl}/olt/onu/unconfigured untuk OLT IP: ${olt.ip_address}`);

        const response = await axios.get(`${zteBaseUrl}/olt/onu/unconfigured`, {
            headers: { 'x-api-key': zteApiKey },
            params: {
                host: olt.ip_address,
                port: olt.web_port || 23,
                user: olt.username,
                pass: olt.password
            },
            timeout: 30000 // 30 detik timeout karena telnet bisa lambat
        });

        if (response.data && response.data.success) {
            const onus = response.data.onus || [];
            console.log(`[SCAN-PROXY] Sukses. Ditemukan ${onus.length} ONU unconfigured.`);
            res.json({ success: true, onus: onus });
        } else {
            const errorMsg = response.data?.error || 'Gagal melakukan scan pada OLT.';
            console.warn(`[SCAN-PROXY] ZTE Manager melaporkan error: ${errorMsg}`);
            res.json({ success: false, message: errorMsg });
        }

    } catch (error) {
        console.error('[SCAN-PROXY] Error:', error.message);
        res.status(500).json({ success: false, message: 'Koneksi ke ZTE Manager bermasalah: ' + error.message });
    }
});

/**
 * API: Get ODP Port Status
 */
router.get('/api/odp/:id/ports', technicianAuth, async (req, res) => {
    try {
        const odpId = req.params.id;
        
        // 1. Get ODP Capacity
        const odp = await dbService.dbGet('SELECT capacity, name FROM odps WHERE id = ?', [odpId]);
        if (!odp) {
            return res.status(404).json({ success: false, message: 'ODP tidak ditemukan' });
        }

        // 2. Get Used Ports from customers table
        // We consider port used if a customer is linked to this ODP and has a port_number
        const usedPortsRows = await dbService.dbAll(
            'SELECT port_number FROM customers WHERE odp_id = ? AND port_number IS NOT NULL AND status != "cancelled"',
            [odpId]
        );
        
        const usedPorts = usedPortsRows.map(row => row.port_number);

        res.json({
            success: true,
            capacity: odp.capacity || 8,
            name: odp.name,
            used_ports: usedPorts
        });
    } catch (error) {
        logger.error('Error fetching ODP port status:', error);
        res.status(500).json({ success: false, message: 'Internal Server Error' });
    }
});

/**
 * Riwayat Registrasi Teknisi
 */
router.get('/registrations', technicianAuth, async (req, res) => {
    try {
        const { ensureTechnicianPsbSchema } = require('../migrations/technician_psb_schema');
        await ensureTechnicianPsbSchema(getDb());

        const isSupervisor = req.technician && (req.technician.role === 'supervisor' || req.technician.role === 'admin');
        const params = [];
        let whereSql = '';
        if (!isSupervisor) {
            whereSql = 'WHERE s.technician_id = ?';
            params.push(req.technician.id);
        }

        const sql = `
            SELECT
                s.id AS submission_id,
                s.submission_number,
                s.customer_id,
                s.technician_id,
                COALESCE(t.name, s.technician_name, 'Teknisi') AS technician_name,
                COALESCE(c.name, s.customer_name) AS name,
                COALESCE(c.phone, s.customer_phone) AS phone,
                COALESCE(c.nik, s.customer_nik) AS nik,
                COALESCE(c.username, s.customer_username) AS username,
                COALESCE(c.email, s.customer_email) AS email,
                COALESCE(c.address, s.customer_address) AS address,
                COALESCE(p.name, s.package_name) AS package_name,
                COALESCE(ca.name, s.area_name) AS area_name,
                COALESCE(od.name, s.odp_name) AS odp_name,
                COALESCE(c.port_number, s.port_number) AS port_number,
                COALESCE(c.onu_sn, s.onu_sn) AS onu_sn,
                c.pppoe_username,
                c.pppoe_password,
                c.password AS portal_password,
                s.status AS approval_status,
                CASE
                    WHEN s.status = 'REJECTED' THEN 'rejected'
                    WHEN s.status = 'APPROVED' OR (c.id IS NOT NULL AND c.status NOT IN ('pending_approval', 'pending_verification', 'rejected')) THEN 'active'
                    ELSE 'pending_approval'
                END AS status,
                s.rejection_reason,
                s.reviewed_by,
                COALESCE(s.reviewed_at, c.approval_date) AS reviewed_at,
                s.created_at AS join_date
            FROM technician_psb_submissions s
            LEFT JOIN customers c ON s.customer_id = c.id
            LEFT JOIN packages p ON COALESCE(c.package_id, s.package_id) = p.id
            LEFT JOIN coverage_areas ca ON COALESCE(c.coverage_area_id, s.coverage_area_id) = ca.id
            LEFT JOIN odps od ON COALESCE(c.odp_id, s.odp_id) = od.id
            LEFT JOIN technicians t ON s.technician_id = t.id
            ${whereSql}
            ORDER BY s.id DESC
        `;

        const registrations = await dbService.dbAll(sql, params);

        res.render('technician/registration/history', {
            title: 'Riwayat Registrasi PSB',
            registrations,
            technician: req.technician,
            activePage: 'registration-history',
            unreadNotifCount: await userNotificationService.countUnread(req.technician.id, 'Technician'),
            versionInfo: getVersionInfo(),
            versionBadge: getVersionBadge(),
            settings: {
                company_header: getSetting('company_header', 'MEDIATECH DIGITAL'),
                footer_info: getSetting('footer_info', 'Portal Teknisi'),
                acs_url: getSetting('genieacs_url', 'http://192.168.1.1:7557').replace('7557', '7547'),
                acs_username: getSetting('genieacs_username', 'admin'),
                acs_password: getSetting('genieacs_password', 'admin')
            }
        });
    } catch (error) {
        logger.error('Error fetching registration history:', error);
        res.status(500).send('Internal Server Error');
    }
});


/**
 * Global ONU List for Technician
 */
router.get('/olt/all-onus', technicianAuth, async (req, res) => {
    try {
        const oltService = require('../services/oltService');
        const allOnus = await oltService.getAllOnusGlobal();
        const olts = await oltService.getAllOlts();

        res.render('technician/network/all-onus', {
            title: 'Daftar Semua ONU',
            allOnus,
            olts,
            technician: req.technician,
            versionInfo: getVersionInfo(),
            versionBadge: getVersionBadge()
        });
    } catch (error) {
        logger.error('Error loading technician global ONU list:', error);
        res.status(500).send('Internal Server Error');
    }
});

/**
 * GET /technician/network/unconfigured - Dedicated Page for Technicians
 */
router.get('/network/unconfigured', technicianAuth, async (req, res) => {
    try {
        const oltService = require('../services/oltService');
        const zteService = require('../services/zteService');
        
        const olts = await oltService.getAllOlts();
        const zteOlts = olts.filter(o => o.brand && o.brand.toLowerCase() === 'zte');
        const allOnus = await Promise.all(zteOlts.map(olt => zteService.findUnconfiguredOnus(olt)));
        const flattenedOnus = allOnus.flat();

        const dbService = require('../services/dbService');
        for (const onu of flattenedOnus) {
            const portPath = `${onu.shelf}/${onu.slot}/${onu.port}`; // e.g. 1/2/11
            
            const registeredOnus = await dbService.dbAll(
                `SELECT onu_index FROM olt_onus WHERE olt_id = ? AND onu_index LIKE ?`,
                [onu.olt_id, `%${portPath}%`]
            );
            
            const usedIds = [];
            const escapedPortPath = portPath.replace(/\//g, '\\/');
            const regex = new RegExp(`^(?:gpon-onu_)?${escapedPortPath}:(\\d+)$`);
            
            for (const o of registeredOnus) {
                const match = o.onu_index.match(regex);
                if (match) {
                    usedIds.push(parseInt(match[1]));
                }
            }
            
            let freeOnuId = 1;
            if (usedIds.length > 0) {
                freeOnuId = Math.max(...usedIds) + 1;
            }
            
            onu.free_onu_id = freeOnuId;
            onu.port_path = portPath;
        }

        res.render('technician/network/unconfigured', {
            title: 'Penemuan Modem',
            onus: flattenedOnus,
            activePage: 'modem_discovery',
            technician: req.technician,
            isTechnician: true
        });
    } catch (error) {
        logger.error('[OLT] Error discovery unconfigured ONUs for technician:', error);
        res.render('technician/network/unconfigured', {
            title: 'Penemuan Modem',
            onus: [],
            activePage: 'modem_discovery',
            technician: req.technician,
            isTechnician: true,
            error: 'Gagal melakukan scan OLT'
        });
    }
});

/**
 * POST /technician/network/olt/api/provision-onu - Provisioning endpoint for Technicians with Token check
 */
router.post('/network/olt/api/provision-onu', technicianAuth, async (req, res) => {
    try {
        const { 
            oltId, 
            portPath, 
            onuId, 
            sn, 
            name, 
            vlan, 
            onuType = 'XPON', 
            tcontProfile = '1G', 
            trafficLimit = 'default', 
            pppoeUser, 
            pppoePass,
            token
        } = req.body;
        
        if (!oltId || !portPath || !onuId || !sn || !name) {
            return res.status(400).json({ success: false, message: 'Missing required parameters' });
        }

        // Validate Token
        if (!token) {
            return res.status(400).json({ success: false, message: 'Token registrasi diperlukan' });
        }
        
        const dbService = require('../services/dbService');
        const validToken = await dbService.dbGet(
            `SELECT * FROM provisioning_tokens WHERE token = ? AND used = 0 AND expires_at > datetime('now', '+7 hours')`,
            [token.trim().toUpperCase()]
        );
        
        if (!validToken) {
            return res.status(400).json({ success: false, message: 'Token registrasi tidak valid, expired, atau sudah digunakan.' });
        }
        
        // Mark token as used
        await dbService.dbRun(
            `UPDATE provisioning_tokens SET used = 1 WHERE id = ?`,
            [validToken.id]
        );

        const oltService = require('../services/oltService');
        const zteService = require('../services/zteService');

        const olt = await oltService.getOltById(oltId);
        if (!olt) return res.status(404).json({ success: false, message: 'OLT not found' });

        if (!olt.brand || olt.brand.toLowerCase() !== 'zte') {
            return res.status(400).json({ success: false, message: 'Provisioning hanya didukung untuk OLT ZTE saat ini' });
        }

        logger.info(`[PROVISION-TECH] Starting OLT ZTE Provisioning for ONU SN: ${sn} at portPath ${portPath} with ONU ID ${onuId} by Technician ${req.technician.name}`);
        const result = await zteService.registerOnuHardware(olt, {
            portPath, 
            onuId, 
            sn, 
            name, 
            vlan: parseInt(vlan) || 200, 
            onuType, 
            tcontProfile, 
            trafficLimit, 
            pppoeUser, 
            pppoePass
        });

        if (result.success) {
            // Save newly registered ONU to local SQLite cache
            const finalOnuIndex = `gpon-onu_${portPath}:${onuId}`;
            const existing = await dbService.dbGet(
                'SELECT id FROM olt_onus WHERE olt_id = ? AND sn = ?',
                [oltId, sn]
            );

            if (existing) {
                await dbService.dbRun(
                    'UPDATE olt_onus SET onu_index = ?, name = ?, status = ?, customer_id = NULL WHERE id = ?',
                    [finalOnuIndex, name, 'online', existing.id]
                );
            } else {
                await dbService.dbRun(
                    'INSERT INTO olt_onus (olt_id, onu_index, onu_id, name, sn, status, customer_id, tx_power, rx_power) VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?)',
                    [oltId, finalOnuIndex, onuId, name, sn, 'online', 'N/A', 'N/A']
                );
            }

            // Log activity
            await authManager.logActivity(
                req.technician.id,
                'provision_onu',
                `Provisioning ONU baru ${name} (SN: ${sn}) di OLT ${olt.name} Port ${portPath}`,
                { oltId, sn, portPath, onuId }
            );
        }

        res.json(result);
    } catch (error) {
        logger.error('[OLT API TECH] Error provisioning ONU:', error);
        res.status(500).json({ success: false, message: error.message });
    }
});

module.exports = router;

