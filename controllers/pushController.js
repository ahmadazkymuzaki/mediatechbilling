const webpush = require('web-push');
const db = require('../services/database');

/**
 * Normalisasi nomor telepon ke format 62...
 */
function normalizePhone(input) {
    if (!input) return '';
    let s = String(input).replace(/[^0-9+]/g, '');
    if (s.startsWith('+')) s = s.slice(1);
    if (s.startsWith('0')) return '62' + s.slice(1);
    if (s.startsWith('62')) return s;
    if (/^8[0-9]{7,13}$/.test(s)) return '62' + s;
    return s;
}

/**
 * Generate varian nomor telepon (08..., 62..., +62...)
 */
function generatePhoneVariants(input) {
    const norm = normalizePhone(input);
    if (!norm) return [];
    const local = '0' + norm.slice(2);
    const plus = '+' + norm;
    return [...new Set([input, norm, local, plus])].filter(Boolean);
}

// Configure VAPID keys
if (process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY) {
    webpush.setVapidDetails(
        'mailto:admin@sibango.net',
        process.env.VAPID_PUBLIC_KEY,
        process.env.VAPID_PRIVATE_KEY
    );
}

/**
 * POST /client/api/subscribe
 * Simpan subscription ke database berdasarkan user yang sedang login
 */
exports.subscribe = (req, res) => {
    const subscription = req.body;
    const subscriptionJson = JSON.stringify(subscription);

    // Deteksi tipe user dari session
    let targetTable = '';
    let targetField = 'id';
    let targetValue = null;
    let variants = [];
    let usernameField = 'username';

    if (req.session.adminUser) {
        // Admin
        targetTable = 'admins';
        targetField = 'username';
        targetValue = req.session.adminUser;
    } else if (req.session.agentId) {
        // Agent
        targetTable = 'agents';
        targetField = 'id';
        targetValue = req.session.agentId;
    } else if (req.session.phone) {
        // Customer
        targetTable = 'customers';
        variants = generatePhoneVariants(req.session.phone);
        targetValue = req.session.customer_username; // Bisa null
    } else if (req.session.technicianSessionId) {
        // Teknisi (Cek session dari technician_sessions)
        db.get("SELECT technician_id FROM technician_sessions WHERE session_id = ? AND is_active = 1", [req.session.technicianSessionId], (err, row) => {
            if (row) {
                db.run("UPDATE technicians SET push_subscription = ? WHERE id = ?", [subscriptionJson, row.technician_id]);
            }
        });
        return res.status(201).json({ success: true, message: 'Subscription sedang diproses' });
    } else if (req.session.collectorToken) {
        // Kolektor (Gunakan JWT decode manual atau skip)
        // Untuk Kolektor sementara skip atau cari cara lain
        return res.status(201).json({ success: true, message: 'Subscription kolektor belum didukung penuh' });
    } else {
        return res.status(401).json({ success: false, message: 'Session tidak valid' });
    }

    // Eksekusi Update
    if (targetTable === 'customers') {
        const placeholders = variants.map(() => '?').join(',');
        const sql = `UPDATE customers SET push_subscription = ? WHERE phone IN (${placeholders}) OR username = ?`;
        console.log(`[PUSH] Attempting to subscribe customer. Variants: ${variants}, Username: ${targetValue}`);
        
        db.run(sql, [subscriptionJson, ...variants, targetValue], function(err) {
            if (err) {
                console.error('Error saving customer push subscription:', err);
                return res.status(500).json({ success: false, message: 'Gagal secara sistem' });
            }
            console.log(`[PUSH] Subscription success for customer. Database changes: ${this.changes}`);
            res.status(201).json({ success: true, message: 'Subscription customer berhasil', updated: this.changes });
        });
    } else if (targetTable && targetValue) {
        const sql = `UPDATE ${targetTable} SET push_subscription = ? WHERE ${targetField} = ?`;
        console.log(`[PUSH] Attempting to subscribe ${targetTable}. Target: ${targetValue}`);
        
        db.run(sql, [subscriptionJson, targetValue], function(err) {
            if (err) {
                console.error(`Error saving ${targetTable} push subscription:`, err);
                return res.status(500).json({ success: false, message: 'Gagal secara sistem' });
            }
            console.log(`[PUSH] Subscription success for ${targetTable}. Database changes: ${this.changes}`);
            res.status(201).json({ success: true, message: `Subscription ${targetTable} berhasil`, updated: this.changes });
        });
    }
};

/**
 * POST /admin/settings/test-push
 * Uji coba push notifikasi ke user yang sedang login
 */
exports.testPush = (req, res) => {
    let targetTable = '';
    let targetField = 'id';
    let targetValue = null;
    let variants = [];

    if (req.session.adminUser) {
        targetTable = 'admins';
        targetField = 'username';
        targetValue = req.session.adminUser;
    } else if (req.session.phone) {
        targetTable = 'customers';
        variants = generatePhoneVariants(req.session.phone);
        targetValue = req.session.customer_username;
    } else {
        return res.status(401).json({ success: false, message: 'Login diperlukan untuk tes push.' });
    }

    let sql = `SELECT push_subscription FROM ${targetTable} WHERE ${targetField} = ?`;
    let params = [targetValue];

    if (targetTable === 'customers') {
        const placeholders = variants.map(() => '?').join(',');
        sql = `SELECT push_subscription FROM customers WHERE phone IN (${placeholders}) OR username = ?`;
        params = [...variants, targetValue];
    }

    db.get(sql, params, (err, row) => {
        if (err || !row || !row.push_subscription) {
            return res.status(404).json({ success: false, message: 'Subscription tidak ditemukan. Aktifkan notifikasi terlebih dahulu.' });
        }

        try {
            const subscription = JSON.parse(row.push_subscription);
            const payload = JSON.stringify({
                title: 'Sibango Net',
                body: 'Sistem Push Notifikasi Berhasil Terhubung!',
                icon: '/img/logo.png',
                badge: '/img/logo.png',
                data: { url: '/admin/dashboard' }
            });

            webpush.sendNotification(subscription, payload)
                .then(() => res.json({ success: true, message: 'Notifikasi uji coba terkirim!' }))
                .catch(error => {
                    console.error('Error sending test push:', error);
                    res.status(500).json({ success: false, message: 'Gagal: ' + error.message });
                });
        } catch (e) {
            res.status(500).json({ success: false, message: 'Data subscription tidak valid.' });
        }
    });
};
