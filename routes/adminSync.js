const express = require('express');
const router = express.Router();
const { adminAuth } = require('./adminAuth');
const mikrotikSync = require('../services/mikrotikSync');
const { dbAll } = require('../services/dbService');
const billingManager = require('../config/billing');
const logger = require('../config/logger');
const { getSetting } = require('../config/settingsManager');
const auditService = require('../services/auditService');

/**
 * GET /admin/sync
 * Render the PPPoE Sync & Audit dashboard
 */
router.get('/', adminAuth, async (req, res) => {
    try {
        const routers = await dbAll('SELECT id, name, ip_address FROM routers WHERE is_active = 1');
        res.render('admin/network/sync', {
            title: 'Audit & Sinkronisasi PPPoE',
            currentPath: req.path,
            admin: req.session.admin,
            page: 'mikrotik-sync',
            routers: routers || []
        });
    } catch (error) {
        res.status(500).render('error', { message: error.message, appSettings: req.appSettings });
    }
});

/**
 * POST /admin/sync/scan
 * Run the comparison engine
 */
router.post('/scan', adminAuth, async (req, res) => {
    try {
        const { routerId } = req.body;
        const results = await mikrotikSync.scanPppoe(routerId);
        res.json({ success: true, data: results });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

/**
 * POST /admin/sync/fix-mismatch
 * Synchronize password/profile from DB to MikroTik
 */
router.post('/fix-mismatch', adminAuth, async (req, res) => {
    try {
        const { mismatches, routerId } = req.body;
        if (!mismatches || !Array.isArray(mismatches)) {
            return res.status(400).json({ success: false, message: 'Data tidak valid' });
        }
        const results = await mikrotikSync.fixMismatches(mismatches, routerId);
        res.json({ success: true, results });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

/**
 * POST /admin/sync/disable-illegal
 * Disable (not delete) secrets found on MT but not in DB
 */
router.post('/disable-illegal', adminAuth, async (req, res) => {
    try {
        const { illegal, routerId } = req.body;
        if (!illegal || !Array.isArray(illegal)) {
            return res.status(400).json({ success: false, message: 'Data tidak valid' });
        }
        const results = await mikrotikSync.disableIllegal(illegal, routerId);
        res.json({ success: true, results });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

/**
 * POST /admin/sync/create-missing
 * Create secrets in MT for customers existing in DB
 */
router.post('/create-missing', adminAuth, async (req, res) => {
    try {
        const { missing, routerId } = req.body;
        if (!missing || !Array.isArray(missing)) {
            return res.status(400).json({ success: false, message: 'Data tidak valid' });
        }
        const results = await mikrotikSync.createMissing(missing, routerId);
        res.json({ success: true, results });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

/**
 * POST /admin/sync/passwords-from-router
 * Salin password PPPoE dari router ke billing (router tidak diubah).
 * apply=false: pratinjau saja. Respons tidak memuat nilai password.
 */
router.post('/passwords-from-router', adminAuth, async (req, res) => {
    try {
        const { routerId } = req.body;
        const apply = req.body.apply === true || req.body.apply === 'true';
        const result = await mikrotikSync.syncPasswordsFromRouter(routerId, { apply });
        if (apply) {
            logger.info(`[SYNC] Password PPPoE disalin dari router ke billing: ${result.summary.diperbarui} diperbarui, ${result.summary.gagal} gagal`);
            await auditService.logAdminAction(req, 'UPDATE', 'CUSTOMER', 'PPPOE_PASSWORD_SYNC',
                `Salin password PPPoE dari router ke billing: ${result.summary.diperbarui} pelanggan`, {
                    afterData: {
                        routerId: routerId || 'all',
                        summary: result.summary,
                        before: result.before,
                        customer_ids: result.items.filter(i => i.updated).map(i => i.id)
                    }
                });
        }
        res.json({ success: true, data: result });
    } catch (error) {
        logger.error(`[SYNC] Gagal menyalin password PPPoE dari router: ${error.message}`);
        res.status(500).json({ success: false, message: error.message });
    }
});

/**
 * GET /admin/sync/config
 * Get configuration needed by the register modal (email domain, routers)
 */
router.get('/config', adminAuth, async (req, res) => {
    try {
        const routers = await dbAll('SELECT id, name, ip_address FROM routers WHERE is_active = 1');
        const coverageAreas = await dbAll('SELECT id, name FROM coverage_areas ORDER BY name ASC').catch(() => []);
        // Read email domain from settings, strip leading @ if present
        let emailDomain = getSetting('default_email_domain', 'isp.local').replace(/^@/, '');
        res.json({ success: true, emailDomain, routers: routers || [], coverageAreas: coverageAreas || [] });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

/**
 * GET /admin/sync/packages
 * Get active packages list for modal dropdown
 */
router.get('/packages', adminAuth, async (req, res) => {
    try {
        const packages = await billingManager.getPackages();
        res.json({ success: true, packages });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});


/**
 * POST /admin/sync/register-from-pppoe
 * Register a new customer using data from PPPoE active (illegal/orphaned account)
 */
router.post('/register-from-pppoe', adminAuth, async (req, res) => {
    try {
        const {
            pppoe_username, pppoe_password, pppoe_profile,
            name, username, phone, email, address, package_id, router_id,
            nik, billing_day, coverage_area_id
        } = req.body;

        // Validasi wajib
        if (!pppoe_username || !name || !phone || !package_id || !username) {
            return res.status(400).json({ success: false, message: 'Username PPPoE, nama lengkap, username login, nomor HP, dan paket wajib diisi.' });
        }

        // Normalisasi nomor HP
        let normalizedPhone = String(phone).replace(/[^0-9]/g, '');
        if (normalizedPhone.startsWith('0')) normalizedPhone = '62' + normalizedPhone.slice(1);
        if (!normalizedPhone.startsWith('62')) normalizedPhone = '62' + normalizedPhone;

        // Cek apakah pppoe_username sudah ada di DB
        const existingPppoe = await new Promise((resolve, reject) => {
            billingManager.db.get(
                "SELECT id FROM customers WHERE pppoe_username = ? AND status != 'deleted'",
                [pppoe_username],
                (err, row) => { if (err) reject(err); else resolve(row); }
            );
        });
        if (existingPppoe) {
            return res.status(409).json({ success: false, message: `Username PPPoE "${pppoe_username}" sudah terdaftar sebagai pelanggan.` });
        }

        // Cek apakah nomor HP sudah ada
        const existingPhone = await billingManager.getCustomerByPhone(normalizedPhone);
        if (existingPhone) {
            return res.status(409).json({ success: false, message: `Nomor HP ${normalizedPhone} sudah terdaftar.` });
        }

        // Cek apakah username login sudah terdaftar
        const existingUsername = await new Promise((resolve, reject) => {
            billingManager.db.get(
                "SELECT id FROM customers WHERE username = ? AND status != 'deleted'",
                [username],
                (err, row) => { if (err) reject(err); else resolve(row); }
            );
        });
        if (existingUsername) {
            return res.status(409).json({ success: false, message: `Username login "${username}" sudah digunakan.` });
        }

        // Ambil info paket untuk mendapatkan pppoe_profile dari paket jika tidak ada
        const pkg = await billingManager.getPackageById(package_id);
        if (!pkg) {
            return res.status(404).json({ success: false, message: 'Paket tidak ditemukan.' });
        }

        const finalProfile = pppoe_profile || pkg.pppoe_profile || 'default';
        const adminId = req.session.admin?.id || null;
        const finalBillingDay = parseInt(billing_day) > 0 && parseInt(billing_day) <= 28
            ? parseInt(billing_day) : 20;

        // Buat pelanggan baru
        const newCustomer = await billingManager.createCustomer({
            name,
            username,
            phone: normalizedPhone,
            email: email || null,
            address: address || '-',
            nik: nik || null,
            pppoe_username,
            pppoe_password: pppoe_password || pppoe_username,
            package_id,
            pppoe_profile: finalProfile,
            billing_day: finalBillingDay,
            coverage_area_id: coverage_area_id || null,
            status: 'active',
            registration_source: 'sync_pppoe',
            router_id: router_id || null,
            approved_by_admin_id: adminId,
            approval_date: new Date().toISOString()
        });

        logger.info(`[SYNC] Admin ${req.session.admin?.name || 'Unknown'} mendaftarkan pelanggan baru dari PPPoE: ${pppoe_username} -> Customer ID: ${newCustomer.id}`);

        res.json({
            success: true,
            message: `Pelanggan "${name}" berhasil didaftarkan dari akun PPPoE ${pppoe_username}.`,
            customerId: newCustomer.id
        });

    } catch (error) {
        logger.error(`[SYNC] Error register-from-pppoe: ${error.message}`);
        res.status(500).json({ success: false, message: error.message });
    }
});


/**
 * POST /admin/sync/bulk-import/preview
 * Daftar akun ilegal yang bisa dimasukkan ke billing (tanpa password) beserta tebakan paket & wilayah
 */
router.post('/bulk-import/preview', adminAuth, async (req, res) => {
    try {
        const data = await require('../services/pppoeBulkImport').preview(req.body?.routerId);
        res.json({ success: true, data });
    } catch (error) {
        res.status(error.status || 500).json({ success: false, message: error.message });
    }
});

/**
 * POST /admin/sync/bulk-import
 * Masukkan akun PPPoE pilihan ke billing dengan data minimal (bawaan: gratis, tanpa tagihan)
 */
router.post('/bulk-import', adminAuth, async (req, res) => {
    try {
        const { routerId, items } = req.body || {};
        const free = !(req.body?.free === false || req.body?.free === 'false');
        if (req.body?.confirm !== true && req.body?.confirm !== 'true') {
            return res.status(400).json({ success: false, message: 'Konfirmasi diperlukan' });
        }
        const data = await require('../services/pppoeBulkImport').importAccounts(routerId, items, { free, adminId: req.session?.admin?.id || null });
        auditService.logAdminAction(req, 'CREATE', 'CUSTOMER', 'PPPOE_BULK_IMPORT',
            `Impor ${data.created.length} akun PPPoE ke billing${free ? ' sebagai pelanggan gratis' : ''} (${data.skipped.length} dilewati)`,
            { afterData: { routerId, free, customer_ids: data.created.map((c) => c.id), skipped: data.skipped.length } })
            .catch((e) => logger.warn(`[SYNC] audit impor massal: ${e.message}`));
        res.json({ success: true, data });
    } catch (error) {
        logger.error(`[SYNC] Error bulk-import: ${error.message}`);
        res.status(error.status || 500).json({ success: false, message: error.message });
    }
});


module.exports = router;
