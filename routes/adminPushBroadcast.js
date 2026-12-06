const express = require('express');
const router = express.Router();
const db = require('../services/database');
const { adminAuth } = require('./adminAuth');
const userNotificationService = require('../services/userNotificationService');
const { getSettingsWithCache, updateSetting, parseStrictBoolean, clearSettingsCache } = require('../config/settingsManager');

// GET: Render Billing Broadcast Dashboard for Push
router.get('/', adminAuth, async (req, res) => {
    try {
        const appSettings = getSettingsWithCache();
        
        // Month and Year filtering
        const today = new Date();
        const selectedMonth = req.query.month || (today.getMonth() + 1).toString().padStart(2, '0');
        const selectedYear = req.query.year || today.getFullYear().toString();
        const monthFilter = `${selectedYear}-${selectedMonth}`;

        // Fetch data for the 5 categories
        // 1. Invoice Terbit (Unpaid invoices for selected month)
        const newInvoices = await new Promise((resolve) => {
            const sql = `
                SELECT i.*, c.name as customer_name, c.phone, c.push_subscription, c.fcm_token
                FROM invoices i 
                JOIN customers c ON i.customer_id = c.id 
                WHERE i.status = 'unpaid' 
                  AND strftime('%Y-%m', i.due_date) = ?
                ORDER BY i.created_at DESC`;
            db.all(sql, [monthFilter], (err, rows) => resolve(rows || []));
        });

        // 2. Pengingat Belum Bayar (Past due date but for selected month)
        const unpaidReminders = await new Promise((resolve) => {
            const sql = `
                SELECT i.*, c.name as customer_name, c.phone, c.push_subscription, c.fcm_token
                FROM invoices i 
                JOIN customers c ON i.customer_id = c.id 
                WHERE i.status = 'unpaid' 
                  AND i.due_date < date('now', '+7 hours')
                  AND strftime('%Y-%m', i.due_date) = ?
                ORDER BY i.due_date ASC`;
            db.all(sql, [monthFilter], (err, rows) => resolve(rows || []));
        });

        // 3. Pengingat H-3 (Due in exactly 3 days)
        const h3Reminders = await new Promise((resolve) => {
            const sql = `
                SELECT i.*, c.name as customer_name, c.phone, c.push_subscription, c.fcm_token
                FROM invoices i 
                JOIN customers c ON i.customer_id = c.id 
                WHERE i.status = 'unpaid' 
                  AND i.due_date = date('now', '+7 hours', '+3 days')
                  AND strftime('%Y-%m', i.due_date) = ?
                ORDER BY i.due_date ASC`;
            db.all(sql, [monthFilter], (err, rows) => resolve(rows || []));
        });

        // 4. Pengingat Jatuh Tempo (Due today)
        const todayReminders = await new Promise((resolve) => {
            const sql = `
                SELECT i.*, c.name as customer_name, c.phone, c.push_subscription, c.fcm_token
                FROM invoices i 
                JOIN customers c ON i.customer_id = c.id 
                WHERE i.status = 'unpaid' 
                  AND i.due_date = date('now', '+7 hours')
                  AND strftime('%Y-%m', i.due_date) = ?
                ORDER BY i.due_date ASC`;
            db.all(sql, [monthFilter], (err, rows) => resolve(rows || []));
        });

        // 5. Broadcast Isolir (Suspended customers)
        const isolatedCustomers = await new Promise((resolve) => {
            const sql = `
                SELECT id, name, phone, status, last_broadcast_at, push_subscription, fcm_token
                FROM customers 
                WHERE status = 'suspended' OR status = 'inactive'
                ORDER BY name ASC`;
            db.all(sql, [], (err, rows) => resolve(rows || []));
        });

        // Fetch Push Templates
        const templates = await new Promise((resolve) => {
            db.all("SELECT id, title, body FROM push_templates WHERE id LIKE 'broadcast_%'", [], (err, rows) => {
                const templateMap = {};
                (rows || []).forEach(r => { templateMap[r.id] = { title: r.title, body: r.body }; });
                resolve(templateMap);
            });
        });

        const { getQuickPayDirectLink } = require('../config/message-templates');

        res.render('admin/push/billing-broadcast', {
            title: 'Broadcast Penagihan Push Notification',
            page: 'push-billing-broadcast',
            categories: {
                newInvoices,
                unpaidReminders,
                h3Reminders,
                todayReminders,
                isolatedCustomers
            },
            templates,
            selectedMonth,
            selectedYear,
            appSettings,
            getQuickPayDirectLink
        });
    } catch (error) {
        console.error('Error rendering push broadcast page:', error);
        res.status(500).send('Internal Server Error');
    }
});

// GET: Render System Templates Management
router.get('/templates', adminAuth, async (req, res) => {
    try {
        const templates = await new Promise((resolve) => {
            db.all("SELECT * FROM push_templates ORDER BY id ASC", [], (err, rows) => resolve(rows || []));
        });

        res.render('admin/push/templates', {
            title: 'Template Push Notification',
            page: 'push-templates',
            templates
        });
    } catch (error) {
        console.error('Error rendering push templates page:', error);
        res.status(500).send('Internal Server Error');
    }
});

// POST: Save Template (supports both /save-template and /billing-broadcast/save-template)
router.post(['/save-template', '/billing-broadcast/save-template'], adminAuth, async (req, res) => {
    const { id, title, body, is_active } = req.body;
    if (!id || !title || !body) return res.status(400).json({ success: false, message: 'ID, Judul, dan Isi Pesan harus diisi.' });

    try {
        const hasActiveField = is_active !== undefined && is_active !== null && is_active !== '';
        let activeInt = 1;
        if (hasActiveField) {
            activeInt = parseStrictBoolean(is_active, true) ? 1 : 0;
        } else {
            const existing = await new Promise((resolve) => {
                db.get('SELECT is_active FROM push_templates WHERE id = ?', [id], (err, r) => resolve(!err && r ? r : null));
            });
            activeInt = existing && existing.is_active !== null && existing.is_active !== undefined ? (Number(existing.is_active) ? 1 : 0) : 1;
        }

        await new Promise((resolve, reject) => {
            const sql = `INSERT INTO push_templates (id, title, body, is_active, updated_at) VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP)
                        ON CONFLICT(id) DO UPDATE SET title = excluded.title, body = excluded.body, is_active = excluded.is_active, updated_at = CURRENT_TIMESTAMP`;
            db.run(sql, [id, title, body, activeInt], (err) => err ? reject(err) : resolve());
        });
        res.json({ success: true, is_active: Boolean(activeInt), message: 'Template Push berhasil disimpan.' });
    } catch (error) {
        console.error('Error saving push template:', error);
        res.status(500).json({ success: false, message: error.message });
    }
});

// POST: Test Template (Send to self)
// POST: Test Template (Send to sample user of the role)
router.post('/test-template', adminAuth, async (req, res) => {
    const { id, title, body } = req.body;
    const currentAdminId = req.session.adminId || 1;

    try {
        // 1. Get template info to know the target role
        const template = await new Promise((resolve, reject) => {
            db.get("SELECT target_role FROM push_templates WHERE id = ?", [id], (err, row) => {
                if (err) reject(err); else resolve(row);
            });
        });

        const targetRole = template ? template.target_role : 'Admin';
        let targetUserId = null;
        let targetName = '';

        // 2. Find a sample user for this role who HAS an fcm_token
        if (targetRole === 'Admin') {
            targetUserId = currentAdminId;
            targetName = 'Admin (Anda)';
        } else {
            const tableMap = {
                'Customer': 'customers',
                'Technician': 'technicians',
                'Collector': 'collectors',
                'Admin': 'admins'
            };
            const normTargetRole = targetRole.toLowerCase() === 'kolektor' ? 'collector' : targetRole.toLowerCase();
            const tableName = tableMap[targetRole] || 'customers';

            const sampleUser = await new Promise((resolve, reject) => {
                db.get(
                    `SELECT u.id, u.name
                     FROM ${tableName} u
                     WHERE EXISTS (
                         SELECT 1 FROM fcm_devices d
                         WHERE d.role = ? AND d.user_id = u.id AND d.token_status = 'active'
                     )
                     LIMIT 1`,
                    [normTargetRole],
                    (err, row) => (err ? reject(err) : resolve(row))
                );
            });

            if (sampleUser) {
                targetUserId = sampleUser.id;
                targetName = `${targetRole}: ${sampleUser.name}`;
            } else {
                // Fallback to admin if no sample user found with token
                targetUserId = currentAdminId;
                targetName = `Admin (Fallback, tidak ada ${targetRole} dengan token)`;
            }
        }

        // Context variables for preview
        const testVariables = {
            name: 'Test Name',
            customerName: 'Test Customer',
            technician: 'Test Technician',
            ticketId: 'TR999',
            jobNumber: 'INS-2024-001',
            date: '20-05-2024',
            time: '10:00',
            inv: 'INV/2024/0001',
            amount: '150.000',
            commission: '5.000',
            category: 'Internet Lambat',
            location: 'Jl. Merdeka No. 123',
            status: 'Sedang Ditangani',
            notes: 'Teknisi sedang meluncur ke lokasi.'
        };

        let processedTitle = title;
        let processedBody = body;

        Object.keys(testVariables).forEach(key => {
            const regex = new RegExp(`{${key}}`, 'g');
            processedTitle = processedTitle.replace(regex, testVariables[key]);
            processedBody = processedBody.replace(regex, testVariables[key]);
        });

        // Send push to the target user
        const result = await userNotificationService.addNotification(
            targetUserId,
            targetRole,
            `[TEST] ${processedTitle}`,
            processedBody
        );

        if (result) {
            res.json({ 
                success: true, 
                message: `Notifikasi test terkirim ke ${targetName}.`,
                target: targetName
            });
        } else {
            res.json({ 
                success: false, 
                message: `Gagal mengirim ke ${targetName}. Pastikan perangkat sudah terdaftar FCM.` 
            });
        }
    } catch (error) {
        console.error('Error sending test push:', error);
        res.status(500).json({ success: false, message: 'Gagal mengirim test: ' + error.message });
    }
});

// POST: Save Scheduler Settings (persists to settings.json + reloads scheduler)
router.post(['/save-scheduler', '/billing-broadcast/save-scheduler'], adminAuth, async (req, res) => {
    try {
        if (req.body.enabled !== undefined) {
            updateSetting('broadcast_auto_enabled', parseStrictBoolean(req.body.enabled, false));
        }

        const boolKeys = new Set(['sch_on_new', 'sch_on_unpaid', 'sch_on_h3', 'sch_on_today', 'sch_on_iso']);
        const keys = [
            'sch_on_new', 'sch_day_new', 'sch_time_new',
            'sch_on_unpaid', 'sch_day_unpaid', 'sch_time_unpaid',
            'sch_on_h3', 'sch_offset_h3', 'sch_time_h3',
            'sch_on_today', 'sch_time_today',
            'sch_on_iso', 'sch_day_iso', 'sch_time_iso',
            'sch_interval', 'sch_batch_size', 'sch_batch_delay'
        ];
        keys.forEach((key) => {
            if (!Object.prototype.hasOwnProperty.call(req.body, key)) return;
            const val = boolKeys.has(key) ? parseStrictBoolean(req.body[key], false) : req.body[key];
            updateSetting(key, val);
        });
        clearSettingsCache();

        try {
            const scheduler = require('../config/scheduler');
            scheduler.reloadDynamicSchedules();
        } catch (_) {}

        res.json({ success: true, message: 'Pengaturan jadwal granular berhasil disimpan.' });
    } catch (error) {
        console.error('Error saving push scheduler settings:', error);
        res.status(500).json({ success: false, message: error.message });
    }
});

// POST: Send Broadcast
router.post('/send', adminAuth, async (req, res) => {
    const { recipients } = req.body;
    
    if (!recipients || !Array.isArray(recipients) || recipients.length === 0) {
        return res.status(400).json({ success: false, message: 'Tidak ada penerima yang dipilih.' });
    }

    try {
        let sentCount = 0;
        let failCount = 0;

        for (const recipient of recipients) {
            const { customer_id, invoice_id, title, text } = recipient;
            
            // userNotificationService.addNotification triggers BOTH FCM and Web Push!
            try {
                await userNotificationService.addNotification(
                    customer_id, 
                    'Customer', 
                    title || 'Notifikasi Tagihan', 
                    text,
                    false,
                    { notificationType: 'broadcast_billing', triggeredBy: `admin:${req.session?.adminUser || 'admin'}` }
                );
                
                // Update last_broadcast_at
                if (invoice_id) {
                    await new Promise((resolve) => {
                        db.run("UPDATE invoices SET last_broadcast_at = (datetime('now', '+7 hours')) WHERE id = ?", [invoice_id], () => resolve());
                    });
                } else if (customer_id) {
                    await new Promise((resolve) => {
                        db.run("UPDATE customers SET last_broadcast_at = (datetime('now', '+7 hours')) WHERE id = ?", [customer_id], () => resolve());
                    });
                }
                
                sentCount++;
            } catch (err) {
                console.error(`Error sending push to customer ${customer_id}:`, err);
                failCount++;
            }
        }
        
        if (sentCount > 0) {
            res.json({ success: true, message: `Pesan Push terkirim ke ${sentCount} perangkat. ${failCount > 0 ? `(${failCount} gagal)` : ''}` });
        } else {
            res.status(500).json({ success: false, message: 'Gagal mengirim pesan Push Notification.' });
        }
    } catch (error) {
        console.error('Error sending push broadcast:', error);
        res.status(500).json({ success: false, message: error.message });
    }
});

module.exports = router;
