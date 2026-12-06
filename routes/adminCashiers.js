/**
 * Admin Cashiers Management Routes
 * CRUD untuk data kasir (petugas kasir kantor)
 */

const express = require('express');
const router = express.Router();
const sqlite3 = require('sqlite3').verbose();
const path = require('path');
const bcrypt = require('bcrypt');
const { adminAuth } = require('./adminAuth');

function openDb() {
    return new sqlite3.Database(process.env.DB_PATH || path.join(__dirname, '../data/billing.db'));
}
function dbGet(db, sql, params = []) {
    return new Promise((resolve, reject) => db.get(sql, params, (e, r) => e ? reject(e) : resolve(r)));
}
function dbAll(db, sql, params = []) {
    return new Promise((resolve, reject) => db.all(sql, params, (e, r) => e ? reject(e) : resolve(r || [])));
}
function dbRun(db, sql, params = []) {
    return new Promise((resolve, reject) => db.run(sql, params, function(e) { e ? reject(e) : resolve({ lastID: this.lastID, changes: this.changes }); }));
}

// GET /admin/cashiers — Daftar kasir (Standardized Light-Theme User Management View)
router.get('/', adminAuth, async (req, res) => {
    try {
        const userManagementService = require('../services/userManagementService');
        const initialData = await userManagementService.listUsers({ role: 'cashier', page: 1, limit: 15 });
        const { getSetting } = require('../config/settingsManager');
        const appSettings = {
            companyHeader: getSetting('company_header', 'Sistem Billing'),
            companyName: getSetting('company_name', 'Sistem Billing'),
        };

        res.render('admin/cashiers', {
            title: 'Manajemen Akun Kasir',
            initialData,
            appSettings,
            currentAdminId: req.session?.adminId || null,
            page: 'cashiers'
        });
    } catch (error) {
        console.error('Error loading cashiers:', error);
        res.status(500).render('error', { message: 'Error loading cashiers', error: {} });
    }
});

// POST /admin/cashiers/create — Tambah kasir baru
router.post('/create', adminAuth, async (req, res) => {
    try {
        const { name, username, password, phone, email } = req.body;
        if (!name || !username || !password) {
            return res.status(400).json({ success: false, message: 'Nama, username, dan password wajib diisi' });
        }
        if (password.length < 6) {
            return res.status(400).json({ success: false, message: 'Password minimal 6 karakter' });
        }

        const db = openDb();
        const existing = await dbGet(db, 'SELECT id FROM cashiers WHERE username = ?', [username]);
        if (existing) {
            db.close();
            return res.status(400).json({ success: false, message: 'Username sudah digunakan' });
        }

        const hashed = await bcrypt.hash(password, 10);
        await dbRun(db, `
            INSERT INTO cashiers (name, username, password, phone, email, status, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, 'active', datetime('now','+7 hours'), datetime('now','+7 hours'))
        `, [name.trim(), username.trim(), hashed, phone?.trim() || null, email?.trim() || null]);
        db.close();

        res.json({ success: true, message: 'Kasir berhasil ditambahkan' });
    } catch (error) {
        console.error('Error creating cashier:', error);
        res.status(500).json({ success: false, message: 'Error: ' + error.message });
    }
});

// PUT /admin/cashiers/:id/edit — Update kasir
router.put('/:id/edit', adminAuth, async (req, res) => {
    try {
        const { id } = req.params;
        const { name, username, phone, email, password } = req.body;

        if (!name || !username) return res.status(400).json({ success: false, message: 'Nama dan username wajib diisi' });

        const db = openDb();
        const existing = await dbGet(db, 'SELECT id FROM cashiers WHERE username = ? AND id != ?', [username, id]);
        if (existing) { db.close(); return res.status(400).json({ success: false, message: 'Username sudah digunakan kasir lain' }); }

        if (password && password.trim().length > 0) {
            if (password.length < 6) { db.close(); return res.status(400).json({ success: false, message: 'Password minimal 6 karakter' }); }
            const hashed = await bcrypt.hash(password, 10);
            await dbRun(db, `UPDATE cashiers SET name=?,username=?,password=?,phone=?,email=?,updated_at=datetime('now','+7 hours') WHERE id=?`,
                [name.trim(), username.trim(), hashed, phone?.trim()||null, email?.trim()||null, id]);
        } else {
            await dbRun(db, `UPDATE cashiers SET name=?,username=?,phone=?,email=?,updated_at=datetime('now','+7 hours') WHERE id=?`,
                [name.trim(), username.trim(), phone?.trim()||null, email?.trim()||null, id]);
        }
        db.close();
        res.json({ success: true, message: 'Data kasir berhasil diperbarui' });
    } catch (error) {
        console.error('Error editing cashier:', error);
        res.status(500).json({ success: false, message: 'Error: ' + error.message });
    }
});

// PUT /admin/cashiers/:id/toggle-status — Aktif/nonaktif kasir
router.put('/:id/toggle-status', adminAuth, async (req, res) => {
    try {
        const { id } = req.params;
        const db = openDb();
        const cashier = await dbGet(db, 'SELECT status FROM cashiers WHERE id = ?', [id]);
        if (!cashier) { db.close(); return res.status(404).json({ success: false, message: 'Kasir tidak ditemukan' }); }

        const newStatus = cashier.status === 'active' ? 'inactive' : 'active';
        await dbRun(db, `UPDATE cashiers SET status=?,updated_at=datetime('now','+7 hours') WHERE id=?`, [newStatus, id]);
        db.close();
        res.json({ success: true, message: `Kasir berhasil di${newStatus === 'active' ? 'aktifkan' : 'nonaktifkan'}`, newStatus });
    } catch (error) {
        console.error('Error toggling cashier status:', error);
        res.status(500).json({ success: false, message: 'Error: ' + error.message });
    }
});

// DELETE /admin/cashiers/:id — Hapus kasir
router.delete('/:id', adminAuth, async (req, res) => {
    try {
        const { id } = req.params;
        const db = openDb();
        const txCount = await dbGet(db, 'SELECT COUNT(*) as cnt FROM payments WHERE cashier_id = ?', [id]);
        if (txCount && txCount.cnt > 0) {
            db.close();
            return res.status(400).json({ success: false, message: `Tidak dapat dihapus — kasir memiliki ${txCount.cnt} transaksi terkait.` });
        }
        await dbRun(db, 'DELETE FROM cashiers WHERE id = ?', [id]);
        db.close();
        res.json({ success: true, message: 'Kasir berhasil dihapus' });
    } catch (error) {
        console.error('Error deleting cashier:', error);
        res.status(500).json({ success: false, message: 'Error: ' + error.message });
    }
});

// GET /admin/cashiers/:id/history — History transaksi kasir tertentu (atau 'all')
router.get('/:id/history', adminAuth, async (req, res) => {
    try {
        const { id } = req.params;
        const db = openDb();

        let sql = `
            SELECT p.*, c.name as customer_name, c.phone as customer_phone,
                   i.invoice_number, cs.name as cashier_name
            FROM payments p
            LEFT JOIN invoices i ON p.invoice_id = i.id
            LEFT JOIN customers c ON i.customer_id = c.id
            LEFT JOIN cashiers cs ON p.cashier_id = cs.id
        `;
        const params = [];

        if (id !== 'all') {
            sql += ` WHERE p.cashier_id = ?`;
            params.push(id);
        }

        sql += ` ORDER BY p.payment_date DESC LIMIT 500`;

        const transactions = await dbAll(db, sql, params);
        db.close();

        res.json({ success: true, data: transactions });
    } catch (error) {
        console.error('Error fetching cashier history:', error);
        res.status(500).json({ success: false, message: error.message });
    }
});

// GET /admin/cashiers/api/list — API daftar kasir (JSON)
router.get('/api/list', adminAuth, async (req, res) => {
    try {
        const db = openDb();
        const cashiers = await dbAll(db, 'SELECT id, name, username, phone, email, status, created_at, updated_at FROM cashiers ORDER BY name');
        db.close();
        res.json({ success: true, data: cashiers });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

module.exports = router;
