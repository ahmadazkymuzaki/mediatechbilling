const express = require('express');
const router = express.Router();
const billingManager = require('../config/billing');
const mikrotik = require('../config/mikrotik');
const logger = require('../config/logger');
const { adminAuth } = require('./adminAuth');

// Halaman utama monitoring mutasi
router.get('/mutasi', adminAuth, async (req, res) => {
    try {
        const { dbGet, dbAll } = require('../services/dbService');

        // 1. Fetch Pending & Recent Requests (service_requests)
        const requests = await dbAll(`
            SELECT sr.*, c.name as customer_name, c.pppoe_username,
                   p_old.name as old_package_name, p_old.price as old_package_price,
                   p_new.name as new_package_name, p_new.price as new_package_price
            FROM service_requests sr
            JOIN customers c ON sr.customer_id = c.id
            LEFT JOIN packages p_old ON sr.old_package_id = p_old.id
            LEFT JOIN packages p_new ON sr.new_package_id = p_new.id
            WHERE sr.status = 'pending'
            ORDER BY sr.created_at DESC
        `);

        const mutationHistory = await dbAll(`
            SELECT * FROM (
                -- From service_requests (portal)
                SELECT 
                    'Portal' as source, sr.id, sr.customer_id, c.name as customer_name, c.pppoe_username,
                    p_old.name as old_pkg, p_new.name as new_pkg,
                    p_old.price as old_price, p_new.price as new_price,
                    sr.status, sr.admin_notes as reason, sr.created_at
                FROM service_requests sr
                JOIN customers c ON sr.customer_id = c.id
                LEFT JOIN packages p_old ON sr.old_package_id = p_old.id
                LEFT JOIN packages p_new ON sr.new_package_id = p_new.id
                WHERE sr.status != 'pending'

                UNION ALL

                -- From package_mutations (admin direct)
                SELECT 
                    'Admin' as source, pm.id, pm.customer_id, c.name as customer_name, c.pppoe_username,
                    p_old.name as old_pkg, p_new.name as new_pkg,
                    pm.old_price, pm.new_price,
                    'approved' as status, pm.reason, pm.created_at
                FROM package_mutations pm
                JOIN customers c ON pm.customer_id = c.id
                LEFT JOIN packages p_old ON pm.old_package_id = p_old.id
                LEFT JOIN packages p_new ON pm.new_package_id = p_new.id
            ) h
            ORDER BY h.created_at DESC
            LIMIT 500
        `);

        // 3. Summary stats (Monthly)
        const stats = await dbAll(`
            SELECT 
                (SELECT COUNT(*) FROM service_requests WHERE status = 'pending') as pendingCount,
                COUNT(*) as totalThisMonth,
                SUM(CASE WHEN new_price > old_price THEN 1 ELSE 0 END) as upgradeCount,
                SUM(CASE WHEN new_price < old_price THEN 1 ELSE 0 END) as downgradeCount
            FROM (
                SELECT p_new.price as new_price, p_old.price as old_price, sr.created_at
                FROM service_requests sr
                LEFT JOIN packages p_old ON sr.old_package_id = p_old.id
                LEFT JOIN packages p_new ON sr.new_package_id = p_new.id
                WHERE sr.status = 'approved' AND strftime('%Y-%m', sr.created_at, '+7 hours') = strftime('%Y-%m', 'now', '+7 hours')
                UNION ALL
                SELECT pm.new_price, pm.old_price, pm.created_at
                FROM package_mutations pm
                WHERE strftime('%Y-%m', pm.created_at, '+7 hours') = strftime('%Y-%m', 'now', '+7 hours')
            )
        `).then(rows => rows[0]);

        res.render('admin/layanan/mutasi', {
            title: 'Mutasi Layanan',
            page: 'mutasi',
            requests,
            mutationHistory,
            stats: stats || { pendingCount: 0, totalThisMonth: 0, upgradeCount: 0, downgradeCount: 0 },
            adminUser: req.session.adminUser
        });
    } catch (error) {
        logger.error('Error fetching mutation data:', error);
        res.status(500).send('Internal Server Error');
    }
});

// Approve mutasi
router.post('/mutasi/approve/:id', adminAuth, async (req, res) => {
    const { id } = req.params;
    const { admin_notes } = req.body;
    
    try {
        // 1. Ambil data request
        const requestSql = `
            SELECT sr.*, c.pppoe_username, c.phone, p.pppoe_profile, p.name as package_name, 
                   c.name as customer_name, c.router_id as current_customer_router_id, p.router_id as new_package_router_id
            FROM service_requests sr 
            JOIN customers c ON sr.customer_id = c.id 
            JOIN packages p ON sr.new_package_id = p.id 
            WHERE sr.id = ?
        `;
        const { dbGet, dbTransaction } = require('../services/dbService');
        const request = await dbGet(requestSql, [id]);

        if (!request) return res.status(404).json({ success: false, message: 'Request tidak ditemukan' });
        if (request.status !== 'pending') return res.status(400).json({ success: false, message: 'Request sudah diproses sebelumnya' });

        // 2. Eksekusi MikroTik
        if (request.pppoe_username && request.pppoe_profile) {
            try {
                // Get Router Config
                const targetRouterId = request.new_package_router_id || request.current_customer_router_id;
                let routerConfig = null;
                if (targetRouterId) {
                    routerConfig = await dbGet("SELECT * FROM routers WHERE id = ?", [targetRouterId]);
                }

                const mikrotikResult = await mikrotik.setPPPoEProfile(request.pppoe_username, request.pppoe_profile, routerConfig);
                if (!mikrotikResult.success) {
                    logger.warn(`MikroTik Sync Warning: ${mikrotikResult.message}`);
                    // Tetap lanjut ke DB update, karena mungkin MikroTik manual
                }
            } catch (mikrotikError) {
                logger.error(`MikroTik Sync Error: ${mikrotikError.message}`);
                // Tetap lanjut
            }
        }

        // 3. Update status request & customer package
        await dbTransaction(async (db) => {
            await db.run("UPDATE service_requests SET status = 'approved', admin_notes = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?", [admin_notes || 'Approved by system', id]);
            
            // Update customer package and router_id (if package has one)
            const newRouterId = request.new_package_router_id || request.current_customer_router_id;
            await db.run("UPDATE customers SET package_id = ?, pppoe_profile = ?, router_id = ? WHERE id = ?", 
                [request.new_package_id, request.pppoe_profile, newRouterId, request.customer_id]);
        });

        // Antrean buatan billing (IP per wilayah) ikut batas paket baru
        require('../services/areaIpService').syncCustomerQueue(Number(request.customer_id))
            .catch((qErr) => logger.warn(`Antrean pelanggan ${request.customer_id} gagal diperbarui setelah mutasi: ${qErr.message}`));

        // 4. Kirim notifikasi WA ke pelanggan
        if (request.phone) {
            try {
                const sendMessage = require('../config/sendMessage');
                const msg = `✅ *MUTASI LAYANAN BERHASIL*\n\n` +
                            `Halo *${request.customer_name}*,\n` +
                            `Permintaan ganti paket Anda ke *" ${request.package_name} "* telah disetujui dan aktif.\n\n` +
                            `Silakan restart router Anda jika diperlukan untuk merasakan kecepatan baru.\n` +
                            `Terima kasih telah menggunakan layanan kami.`;
                await sendMessage.sendMessage(request.phone, msg);
            } catch (waErr) {
                logger.error('Failed to send approval WA:', waErr);
            }
        }

        res.json({ success: true, message: 'Mutasi layanan berhasil disetujui dan dieksekusi' });
    } catch (error) {
        logger.error('Error approving mutation:', error);
        res.status(500).json({ success: false, message: error.message });
    }
});

// Reject mutasi
router.post('/mutasi/reject/:id', adminAuth, async (req, res) => {
    const { id } = req.params;
    const { admin_notes } = req.body;

    try {
        // Ambil info pelanggan untuk notifikasi
        const request = await new Promise((resolve, reject) => {
            const sql = `
                SELECT sr.*, c.phone, c.name as customer_name, p.name as package_name
                FROM service_requests sr
                JOIN customers c ON sr.customer_id = c.id
                JOIN packages p ON sr.new_package_id = p.id
                WHERE sr.id = ?
            `;
            billingManager.db.get(sql, [id], (err, row) => {
                if (err) reject(err); else resolve(row);
            });
        });

        if (!request) return res.status(404).json({ success: false, message: 'Request tidak ditemukan' });

        await new Promise((resolve, reject) => {
            billingManager.db.run("UPDATE service_requests SET status = 'rejected', admin_notes = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?", [admin_notes || 'Rejected by admin', id], function(err) {
                if (err) reject(err); else resolve();
            });
        });

        // Kirim notifikasi WA ke pelanggan
        if (request && request.phone) {
            try {
                const sendMessage = require('../config/sendMessage');
                const msg = `❌ *REQUEST MUTASI DITOLAK*\n\n` +
                            `Halo *${request.customer_name}*,\n` +
                            `Maaf, permintaan ganti paket Anda ke *" ${request.package_name} "* belum dapat disetujui.\n\n` +
                            `*Alasan:* ${admin_notes || '-'}\n\n` +
                            `Silakan hubungi admin untuk informasi lebih lanjut.`;
                await sendMessage.sendMessage(request.phone, msg);
            } catch (waErr) {
                logger.error('Failed to send rejection WA:', waErr);
            }
        }

        res.json({ success: true, message: 'Request mutasi telah ditolak' });
    } catch (error) {
        logger.error('Error rejecting mutation:', error);
        res.status(500).json({ success: false, message: error.message });
    }
});

module.exports = router;
