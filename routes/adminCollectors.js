/**
 * Admin Collectors Management Routes
 * Routes untuk admin mengelola tukang tagih
 */

const express = require('express');
const router = express.Router();
const sqlite3 = require('sqlite3').verbose();
const path = require('path');
const bcrypt = require('bcrypt');
const { getSetting } = require('../config/settingsManager');
const { getVersionInfo, getVersionBadge } = require('../config/version-utils');
const { adminAuth } = require('./adminAuth');
const { normalizePhone, validatePhone, generatePhoneVariants } = require('../utils/phone');

// List collectors (standardized Light-Theme User Management view)
router.get('/', adminAuth, async (req, res) => {
    try {
        const userManagementService = require('../services/userManagementService');
        const [initialData, coverageAreas, appSettings] = await Promise.all([
            userManagementService.listUsers({ role: 'collector', page: 1, limit: 15 }),
            userManagementService.getCoverageAreas(),
            getAppSettings()
        ]);

        res.render('admin/billing/collectors', {
            title: 'Manajemen Akun Kolektor',
            page: 'collectors',
            appSettings,
            initialData,
            coverageAreas,
            currentAdminId: req.session?.adminId || null,
            versionInfo: getVersionInfo(),
            versionBadge: getVersionBadge()
        });
    } catch (error) {
        console.error('Error loading collectors:', error);
        res.status(500).render('error', {
            message: 'Error loading collectors',
            error: process.env.NODE_ENV === 'development' ? error : {}
        });
    }
});

// Reminders page
router.get('/reminders', adminAuth, async (req, res) => {
    try {
        const dbPath = path.join(__dirname, '../data/billing.db');
        const db = new sqlite3.Database(dbPath);
        
        // Dapatkan data jatuh tempo HARI INI & LEWAT JATUH TEMPO (Agregat)
        const query = `
            SELECT col.id as collector_id, col.name as collector_name, col.phone as collector_phone,
                   COUNT(i.id) as customer_count,
                   COALESCE(SUM(i.amount), 0) as total_amount
            FROM invoices i
            JOIN customers c ON i.customer_id = c.id
            JOIN collector_coverage_areas cca ON c.coverage_area_id = cca.coverage_area_id
            JOIN collectors col ON cca.collector_id = col.id
            WHERE i.status = 'unpaid' 
            AND date(i.due_date) <= date('now', 'localtime')
            GROUP BY col.id
            ORDER BY col.name ASC
        `;
        
        const reminders = await new Promise((resolve, reject) => {
            db.all(query, (err, rows) => {
                if (err) reject(err);
                else resolve(rows || []);
            });
        });
        
        const appSettings = await getAppSettings();
        db.close();
        
        res.render('admin/billing/collector-reminders', {
            title: 'Pengingat Penagihan Kolektor',
            appSettings,
            groupedReminders: reminders,
            versionInfo: getVersionInfo(),
            versionBadge: getVersionBadge(),
            user: req.session.user || { name: 'Admin', role: 'admin' },
            page: 'collector-reminders' // For sidebar
        });
        
    } catch (error) {
        console.error('Error loading reminders:', error);
        res.status(500).render('error', { 
            message: 'Error loading reminders',
            error: process.env.NODE_ENV === 'development' ? error : {}
        });
    }
});

// Detail Reminders Page
router.get('/reminders/:collector_id', adminAuth, async (req, res) => {
    try {
        const { collector_id } = req.params;
        const dbPath = path.join(__dirname, '../data/billing.db');
        const db = new sqlite3.Database(dbPath);
        
        const collectorQuery = `SELECT * FROM collectors WHERE id = ?`;
        const collector = await new Promise((resolve, reject) => {
            db.get(collectorQuery, [collector_id], (err, row) => {
                if (err) reject(err);
                else resolve(row);
            });
        });

        if (!collector) {
            db.close();
            return res.status(404).send('Kolektor tidak ditemukan');
        }

        const query = `
            SELECT i.id as invoice_id, i.amount as invoice_amount, i.due_date, 
                   c.name as customer_name, c.address as customer_address, c.phone as customer_phone
            FROM invoices i
            JOIN customers c ON i.customer_id = c.id
            JOIN collector_coverage_areas cca ON c.coverage_area_id = cca.coverage_area_id
            WHERE i.status = 'unpaid' 
            AND cca.collector_id = ?
            AND date(i.due_date) <= date('now', 'localtime')
            ORDER BY c.name ASC
        `;
        
        const dueInvoices = await new Promise((resolve, reject) => {
            db.all(query, [collector_id], (err, rows) => {
                if (err) reject(err);
                else resolve(rows || []);
            });
        });
        
        const appSettings = await getAppSettings();
        db.close();
        
        res.render('admin/billing/collector-reminders-detail', {
            title: 'Detail Pengingat: ' + collector.name,
            appSettings,
            collector: collector,
            customers: dueInvoices,
            versionInfo: getVersionInfo(),
            versionBadge: getVersionBadge(),
            user: req.session.user || { name: 'Admin', role: 'admin' },
            page: 'collector-reminders'
        });
        
    } catch (error) {
        console.error('Error loading detail reminders:', error);
        res.status(500).render('error', { 
            message: 'Error loading details',
            error: process.env.NODE_ENV === 'development' ? error : {}
        });
    }
});

// API Send WhatsApp Reminder
router.post('/reminders/send', adminAuth, async (req, res) => {
    try {
        const { collector_id } = req.body;
        if (!collector_id) {
            return res.status(400).json({ success: false, message: 'Collector ID required' });
        }

        const dbPath = path.join(__dirname, '../data/billing.db');
        const db = new sqlite3.Database(dbPath);
        
        const query = `
            SELECT i.amount as invoice_amount, i.due_date, 
                   c.name as customer_name, c.address as customer_address,
                   col.name as collector_name, col.phone as collector_phone
            FROM invoices i
            JOIN customers c ON i.customer_id = c.id
            JOIN collector_coverage_areas cca ON c.coverage_area_id = cca.coverage_area_id
            JOIN collectors col ON cca.collector_id = col.id
            WHERE i.status = 'unpaid' 
            AND col.id = ? 
            AND date(i.due_date) <= date('now', 'localtime')
            ORDER BY c.name ASC
        `;
        
        const dueInvoices = await new Promise((resolve, reject) => {
            db.all(query, [collector_id], (err, rows) => {
                if (err) reject(err);
                else resolve(rows || []);
            });
        });
        
        db.close();

        if (dueInvoices.length === 0) {
            return res.status(404).json({ success: false, message: 'Tidak ada tagihan yang jatuh tempo untuk kolektor ini.' });
        }

        const collector = {
            name: dueInvoices[0].collector_name,
            phone: dueInvoices[0].collector_phone
        };

        if (!collector.phone) {
            return res.status(400).json({ success: false, message: 'Nomor WhatsApp kolektor tidak ditemukan.' });
        }

        let message = `Halo *${collector.name}*,\n\nBerikut adalah daftar pelanggan di blok/area Anda yang tagihannya sedang jatuh tempo hari ini/tunggakan:\n\n`;
        
        dueInvoices.forEach((inv, index) => {
            let num = index + 1;
            let addr = inv.customer_address || '-';
            let amt = parseFloat(inv.invoice_amount).toLocaleString('id-ID');
            let isOverdue = new Date(inv.due_date) < new Date(new Date().setHours(0,0,0,0));
            let marker = isOverdue ? ' [OVERDUE]' : '';
            message += `${num}. *${inv.customer_name}*${marker}\n   🏠 ${addr}\n   💰 Rp ${amt}\n\n`;
        });

        message += `Mohon segera ditindaklanjuti untuk proses penagihan.\nTerima kasih! 🙏`;

        // Send WhatsApp using whatsapp-notifications
        const whatsappNotifications = require('../config/whatsapp-notifications');
        const sendResult = await whatsappNotifications.sendText(collector.phone, message);
        
        if (sendResult) {
            res.json({ success: true, message: 'Notifikasi berhasil dikirim ke WhatsApp kolektor!' });
        } else {
            res.status(500).json({ success: false, message: 'Gagal mengirim pesan via WhatsApp API. Pastikan service WA (Baileys) menyala.' });
        }
        
    } catch (error) {
        console.error('Error sending reminder:', error);
        res.status(500).json({ success: false, message: 'Internal server error: ' + error.message });
    }
});

// Legacy separate Add/Edit pages redirected to Centralized Modal Popup Flow
router.get('/add', adminAuth, (req, res) => {
    return res.redirect('/admin/users?role=collector&action=add');
});

router.get('/:id/edit', adminAuth, (req, res) => {
    return res.redirect(`/admin/users?role=collector&action=edit&id=${encodeURIComponent(req.params.id)}`);
});

// Create collector
router.post('/', adminAuth, async (req, res) => {
    try {
        const { name, phone, phone_country_code, email, address, commission_rate, status, password } = req.body;
        const phoneCheck = validatePhone(phone, phone_country_code || 'ID');
        if (!name || !phoneCheck.valid) {
            return res.status(400).json({
                success: false,
                message: !name ? 'Nama dan nomor telepon harus diisi' : phoneCheck.message
            });
        }
        const normalizedPhone = phoneCheck.e164;
        
        if (!password || password.length < 6) {
            return res.status(400).json({
                success: false,
                message: 'Password minimal 6 karakter'
            });
        }
        
        const dbPath = path.join(__dirname, '../data/billing.db');
        const db = new sqlite3.Database(dbPath);
        
        // Check if phone already exists
        const variants = generatePhoneVariants(normalizedPhone);
        const existingCollector = await new Promise((resolve, reject) => {
            db.get(`SELECT id FROM collectors WHERE phone IN (${variants.map(() => '?').join(',')})`, variants, (err, row) => {
                if (err) reject(err);
                else resolve(row);
            });
        });
        
        if (existingCollector) {
            db.close();
            return res.status(400).json({
                success: false,
                message: 'Nomor telepon sudah digunakan'
            });
        }
        
        // Hash password
        const hashedPassword = bcrypt.hashSync(password, 10);
        
        // Insert new collector
        const collectorId = await new Promise((resolve, reject) => {
            db.run(`
                INSERT INTO collectors (name, phone, email, address, commission_rate, status, password)
                VALUES (?, ?, ?, ?, ?, ?, ?)
            `, [name, normalizedPhone, email, address, (commission_rate !== undefined && commission_rate !== "") ? commission_rate : 5, status || 'active', hashedPassword], function(err) {
                if (err) reject(err);
                else resolve(this.lastID);
            });
        });

        // Save coverage area assignments
        const { areaIds } = req.body;
        if (areaIds && Array.isArray(areaIds)) {
            const billingManager = require('../config/billing');
            // Check if it's already an instance or needs to be required as class
            // usually it's exported as a class or an instance. Let's check imports
            // Actually config/billing.js exports 'new BillingManager()' at the end of file usually, let me check.
            // Oh, I viewed it and it didn't show the export at line 800. Let me check the end of that file.
            await billingManager.setCollectorCoverageAreas(collectorId, areaIds.map(id => parseInt(id)));
        }
        
        db.close();
        
        res.json({
            success: true,
            message: 'Tukang tagih berhasil ditambahkan',
            collector_id: collectorId
        });
        
    } catch (error) {
        console.error('Error creating collector:', error);
        res.status(500).json({
            success: false,
            message: 'Error creating collector: ' + error.message
        });
    }
});

// Update collector
router.put('/:id', adminAuth, async (req, res) => {
    try {
        const { id } = req.params;
        const { name, phone, phone_country_code, email, address, commission_rate, status, password } = req.body;
        const phoneCheck = validatePhone(phone, phone_country_code || 'ID');
        if (!name || !phoneCheck.valid) {
            return res.status(400).json({
                success: false,
                message: !name ? 'Nama dan nomor telepon harus diisi' : phoneCheck.message
            });
        }
        const normalizedPhone = phoneCheck.e164;
        
        if (password && password.length < 6) {
            return res.status(400).json({
                success: false,
                message: 'Password minimal 6 karakter'
            });
        }
        
        const dbPath = path.join(__dirname, '../data/billing.db');
        const db = new sqlite3.Database(dbPath);
        
        // Check if phone already exists (excluding current collector)
        const variants = generatePhoneVariants(normalizedPhone);
        const existingCollector = await new Promise((resolve, reject) => {
            db.get(`SELECT id FROM collectors WHERE phone IN (${variants.map(() => '?').join(',')}) AND id != ?`, [...variants, id], (err, row) => {
                if (err) reject(err);
                else resolve(row);
            });
        });
        
        if (existingCollector) {
            db.close();
            return res.status(400).json({
                success: false,
                message: 'Nomor telepon sudah digunakan'
            });
        }
        
        // Prepare update data
        let updateQuery, updateParams;
        
        if (password) {
            // Update with password
            const hashedPassword = bcrypt.hashSync(password, 10);
            updateQuery = `
                UPDATE collectors 
                SET name = ?, phone = ?, email = ?, address = ?, commission_rate = ?, status = ?, password = ?, updated_at = CURRENT_TIMESTAMP
                WHERE id = ?
            `;
            updateParams = [name, normalizedPhone, email, address, commission_rate, status, hashedPassword, id];
        } else {
            // Update without password
            updateQuery = `
                UPDATE collectors 
                SET name = ?, phone = ?, email = ?, address = ?, commission_rate = ?, status = ?, updated_at = CURRENT_TIMESTAMP
                WHERE id = ?
            `;
            updateParams = [name, normalizedPhone, email, address, commission_rate, status, id];
        }
        
        // Update collector
        await new Promise((resolve, reject) => {
            db.run(updateQuery, updateParams, (err) => {
                if (err) reject(err);
                else resolve();
            });
        });

        // Update coverage area assignments
        const { areaIds } = req.body;
        if (areaIds && Array.isArray(areaIds)) {
            const billingManager = require('../config/billing');
            await billingManager.setCollectorCoverageAreas(id, areaIds.map(val => parseInt(val)));
        }
        
        db.close();
        
        res.json({
            success: true,
            message: 'Tukang tagih berhasil diperbarui'
        });
        
    } catch (error) {
        console.error('Error updating collector:', error);
        res.status(500).json({
            success: false,
            message: 'Error updating collector: ' + error.message
        });
    }
});

// Delete collector
router.delete('/:id', adminAuth, async (req, res) => {
    try {
        const { id } = req.params;
        const dbPath = path.join(__dirname, '../data/billing.db');
        const db = new sqlite3.Database(dbPath);
        
        // Check if collector has payments
        const paymentCount = await new Promise((resolve, reject) => {
            db.get('SELECT COUNT(*) as count FROM collector_payments WHERE collector_id = ?', [id], (err, row) => {
                if (err) reject(err);
                else resolve(row ? row.count : 0);
            });
        });
        
        if (paymentCount > 0) {
            db.close();
            return res.status(400).json({
                success: false,
                message: 'Tidak dapat menghapus tukang tagih yang sudah memiliki riwayat pembayaran'
            });
        }
        
        // Delete collector
        await new Promise((resolve, reject) => {
            db.run('DELETE FROM collectors WHERE id = ?', [id], (err) => {
                if (err) reject(err);
                else resolve();
            });
        });
        
        db.close();
        
        res.json({
            success: true,
            message: 'Tukang tagih berhasil dihapus'
        });
        
    } catch (error) {
        console.error('Error deleting collector:', error);
        res.status(500).json({
            success: false,
            message: 'Error deleting collector: ' + error.message
        });
    }
});

// Helper function to get app settings
async function getAppSettings() {
    try {
        return {
            companyHeader: getSetting('company_header', 'Sistem Billing'),
            companyName: getSetting('company_name', 'Sistem Billing'),
            footerInfo: getSetting('footer_info', ''),
            logoFilename: getSetting('logo_filename', 'logo.png'),
            company_slogan: getSetting('company_slogan', ''),
            company_website: getSetting('company_website', ''),
            invoice_notes: getSetting('invoice_notes', ''),
            contact_phone: getSetting('contact_phone', ''),
            contact_email: getSetting('contact_email', ''),
            contact_address: getSetting('contact_address', ''),
            contact_whatsapp: getSetting('contact_whatsapp', '')
        };
    } catch (error) {
        console.error('Error getting app settings:', error);
        return {
            companyHeader: 'Sistem Billing',
            companyName: 'Sistem Billing'
        };
    }
}

module.exports = router;
