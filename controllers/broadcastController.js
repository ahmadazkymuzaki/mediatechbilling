const dbService = require('../services/dbService');
const webpush = require('web-push');
const logger = require('../config/logger');
const userNotificationService = require('../services/userNotificationService');
const fcmService = require('../services/fcmService');

// Setup web-push
if (process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY) {
    webpush.setVapidDetails(
        'mailto:admin@mediatechdigital.net',
        process.env.VAPID_PUBLIC_KEY,
        process.env.VAPID_PRIVATE_KEY
    );
}

/**
 * Render halaman Broadcast
 */
exports.renderBroadcastPage = async (req, res) => {
    try {
        res.render('admin/tools/broadcast-push', {
            title: 'Broadcast Notifikasi'
        });
    } catch (error) {
        logger.error('[BROADCAST] Render error:', error);
        res.status(500).send('Terjadi kesalahan saat memuat halaman.');
    }
};

/**
 * Handle pengiriman broadcast
 */
exports.sendBroadcast = async (req, res) => {
    const { target_role, title, message } = req.body;

    if (!target_role || !title || !message) {
        return res.status(400).json({ success: false, message: 'Semua field wajib diisi.' });
    }

    try {
        let pushSubscriptions = [];
        let fcmTokens = [];
        let allUsers = [];

        if (target_role === 'Customer' || target_role === 'all') {
            const customers = await dbService.dbAll("SELECT id, 'Customer' as role, push_subscription, fcm_token FROM customers", []);
            allUsers = allUsers.concat(customers.map(c => ({ id: c.id, role: 'Customer' })));
            
            customers.forEach(c => {
                if (c.push_subscription) pushSubscriptions.push({ id: c.id, type: 'Customer', push_subscription: c.push_subscription });
                if (c.fcm_token) fcmTokens.push(c.fcm_token);
            });
        }

        // 2. Fetch Admin
        if (target_role === 'Admin' || target_role === 'all') {
            const admins = await dbService.dbAll("SELECT id, 'Admin' as role, push_subscription, fcm_token FROM admins", []);
            allUsers = allUsers.concat(admins.map(a => ({ id: a.id, role: 'Admin' })));
            admins.forEach(a => {
                if (a.push_subscription) pushSubscriptions.push({ id: a.id, type: 'Admin', push_subscription: a.push_subscription });
                if (a.fcm_token) fcmTokens.push(a.fcm_token);
            });
        }

        // 3. Fetch Teknisi
        if (target_role === 'Teknisi' || target_role === 'all') {
            const technicians = await dbService.dbAll("SELECT id, 'Teknisi' as role, push_subscription, fcm_token FROM technicians WHERE role IN ('technician', 'field_officer')", []);
            allUsers = allUsers.concat(technicians.map(t => ({ id: t.id, role: 'Teknisi' })));
            technicians.forEach(t => {
                if (t.push_subscription) pushSubscriptions.push({ id: t.id, type: 'Teknisi', push_subscription: t.push_subscription });
                if (t.fcm_token) fcmTokens.push(t.fcm_token);
            });
        }

        // 4. Fetch Kolektor (dari tabel technicians dengan role collector DAN dari tabel collectors)
        if (target_role === 'Kolektor' || target_role === 'all') {
            // Cek di tabel technicians
            const techCollectors = await dbService.dbAll("SELECT id, 'Collector' as role, push_subscription, fcm_token FROM technicians WHERE role = 'collector'", []);
            allUsers = allUsers.concat(techCollectors.map(c => ({ id: c.id, role: 'Collector' })));
            techCollectors.forEach(c => {
                if (c.push_subscription) pushSubscriptions.push({ id: c.id, type: 'Collector', push_subscription: c.push_subscription });
                if (c.fcm_token) fcmTokens.push(c.fcm_token);
            });

            // Cek di tabel collectors (jika ada)
            try {
                const collectors = await dbService.dbAll("SELECT id, 'Collector' as role, push_subscription, fcm_token FROM collectors WHERE status = 'active'", []);
                allUsers = allUsers.concat(collectors.map(c => ({ id: c.id, role: 'Collector' })));
                collectors.forEach(c => {
                    if (c.push_subscription) pushSubscriptions.push({ id: c.id, type: 'Collector', push_subscription: c.push_subscription });
                    if (c.fcm_token) fcmTokens.push(c.fcm_token);
                });
            } catch (e) {
                // Tabel collectors mungkin tidak ada atau error
                logger.warn('Table collectors not found or error:', e.message);
            }
        }

        // 5. Fetch Agent
        if (target_role === 'Agent' || target_role === 'all') {
            const agents = await dbService.dbAll("SELECT id, 'Agent' as role, push_subscription, fcm_token FROM agents", []);
            allUsers = allUsers.concat(agents.map(a => ({ id: a.id, role: 'Agent' })));
            agents.forEach(a => {
                if (a.push_subscription) pushSubscriptions.push({ id: a.id, type: 'Agent', push_subscription: a.push_subscription });
                if (a.fcm_token) fcmTokens.push(a.fcm_token);
            });
        }

        console.log(`📣 [BROADCAST] Starting for role: ${target_role}. Found ${allUsers.length} total users.`);
        console.log(`🔍 [BROADCAST] Web Push Subs: ${pushSubscriptions.length}, FCM Tokens: ${fcmTokens.length}`);

        if (allUsers.length === 0) {
            console.log('⚠️ [BROADCAST] No users found for this role.');
            return res.json({ success: false, message: 'Tidak ada pengguna ditemukan untuk target ini.' });
        }

        // 2. Save persistent notifications for ALL matched users (skip individual push)
        const savePromises = allUsers.map(user => 
            userNotificationService.addNotification(user.id, user.role, title, message, true)
        );
        await Promise.all(savePromises);

        // 3. Execute Web Push Notifications
        let successCount = 0;
        let failCount = 0;

        // Deduplicate Web Push subscriptions
        pushSubscriptions = Array.from(new Map(pushSubscriptions.map(s => [s.push_subscription, s])).values());

        if (pushSubscriptions.length > 0) {
            const payload = JSON.stringify({ 
                title: title, 
                body: message,
                icon: '/img/logo.png',
                badge: '/img/logo.png',
                data: { url: '/customer/dashboard' }
            });

            const broadcastPromises = pushSubscriptions.map(async (sub) => {
                try {
                    const pushConfig = JSON.parse(sub.push_subscription);
                    await webpush.sendNotification(pushConfig, payload);
                    successCount++;
                } catch (error) {
                    failCount++;
                    if (error.statusCode === 410 || error.statusCode === 404) {
                        const tableName = sub.type === 'Customer' ? 'customers' : 'users';
                        await dbService.dbRun(`UPDATE ${tableName} SET push_subscription = NULL WHERE id = ?`, [sub.id]);
                    }
                }
            });

            await Promise.all(broadcastPromises);
        }

        // 4. Execute FCM Push Notifications
        let fcmSuccessCount = 0;

        // Deduplicate FCM Tokens
        fcmTokens = [...new Set(fcmTokens)];

        if (fcmTokens.length > 0) {
            try {
                // Send in chunks of 500 (Firebase limit)
                const chunks = [];
                for (let i = 0; i < fcmTokens.length; i += 500) {
                    chunks.push(fcmTokens.slice(i, i + 500));
                }

                for (const chunk of chunks) {
                    const result = await fcmService.sendToMultiple(chunk, {
                        title: title,
                        body: message,
                        icon: 'logo_notif'
                    });
                    if (result.success) {
                        fcmSuccessCount += result.successCount;
                    } else {
                        console.error('❌ [BROADCAST-FCM] Error:', result.message || result.error);
                    }
                }
            } catch (fcmError) {
                logger.error('[BROADCAST] FCM error:', fcmError);
            }
        }

        res.json({ 
            success: true, 
            message: `Berhasil! Notifikasi tersimpan untuk ${allUsers.length} pengguna. Terkirim via Web Push ke ${successCount} dan via FCM ke ${fcmSuccessCount} perangkat.` 
        });


    } catch (error) {
        logger.error('[BROADCAST] Processing error:', error);
        res.status(500).json({ success: false, message: 'Terjadi kesalahan sistem saat mengirim broadcast.' });
    }
};

/**
 * Helper untuk menentukan tabel asli dari view 'users' berdasarkan ID dan Role
 * Karena 'users' adalah VIEW, kita tidak bisa langsung UPDATE.
 */
async function getRealTableNameForStaff(id, roleInView) {
    // Jika role tidak diketahui dari view, kita cari satu per satu (pilihan terakhir)
    if (roleInView === 'Teknisi') return 'technicians';
    if (roleInView === 'Kolektor') return 'collectors';
    if (roleInView === 'Agent') return 'agents';
    if (roleInView === 'Admin') return 'admins';

    // Jika dipanggil dari 'all', kita harus cek isinya
    const roles = [
        { table: 'technicians', role: 'Teknisi' },
        { table: 'collectors', role: 'Kolektor' },
        { table: 'agents', role: 'Agent' },
        { table: 'admins', role: 'Admin' }
    ];

    for (const r of roles) {
        const check = await dbService.dbGet(`SELECT id FROM ${r.table} WHERE id = ?`, [id]);
        if (check) return r.table;
    }

    return null;
}
