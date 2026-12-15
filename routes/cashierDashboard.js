/**
 * Cashier Dashboard Routes
 * Routes untuk portal kasir - pembayaran walk-in & cetak nota thermal
 */

const express = require('express');
const router = express.Router();
const sqlite3 = require('sqlite3').verbose();
const path = require('path');
const bcrypt = require('bcrypt');
const { getSetting } = require('../config/settingsManager');
const { cashierAuth } = require('./cashierAuth');
const billingManager = require('../config/billing');
const serviceSuspension = require('../config/serviceSuspension');
const auditService = require('../services/auditService');
const { validatePhone } = require('../utils/phone');

// No-cache middleware
const noCache = (req, res, next) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');
    next();
};
router.use(noCache);

// Helper: get app settings
async function getAppSettings() {
    try {
        return {
            companyHeader: getSetting('company_header', 'Sistem Billing'),
            companyName: getSetting('company_name', 'Sistem Billing'),
            footerInfo: getSetting('footer_info', ''),
            logoFilename: getSetting('logo_filename', 'logo.png'),
            company_slogan: getSetting('company_slogan', ''),
            contact_phone: getSetting('contact_phone', ''),
            contact_email: getSetting('contact_email', ''),
            contact_address: getSetting('contact_address', ''),
            contact_whatsapp: getSetting('contact_whatsapp', ''),
            invoice_notes: getSetting('invoice_notes', '')
        };
    } catch (e) {
        return { companyHeader: 'Sistem Billing', companyName: 'Sistem Billing' };
    }
}

// Helper: open DB
function openDb() {
    return new sqlite3.Database(path.join(__dirname, '../data/billing.db'));
}

// Helper: db.get as promise
function dbGet(db, sql, params = []) {
    return new Promise((resolve, reject) => {
        db.get(sql, params, (err, row) => err ? reject(err) : resolve(row));
    });
}

// Helper: db.all as promise
function dbAll(db, sql, params = []) {
    return new Promise((resolve, reject) => {
        db.all(sql, params, (err, rows) => err ? reject(err) : resolve(rows || []));
    });
}

// Helper: db.run as promise
function dbRun(db, sql, params = []) {
    return new Promise((resolve, reject) => {
        db.run(sql, params, function (err) {
            if (err) reject(err);
            else resolve({ lastID: this.lastID, changes: this.changes });
        });
    });
}

// =====================================================================
// GET /cashier/dashboard — Dashboard utama
// =====================================================================
router.get('/dashboard', cashierAuth, async (req, res) => {
    try {
        const cashierId = req.cashier.id;
        const db = openDb();

        const cashier = await dbGet(db, 'SELECT * FROM cashiers WHERE id = ?', [cashierId]);
        if (!cashier) {
            db.close();
            return res.status(404).render('error', { message: 'Kasir tidak ditemukan', error: {} });
        }

        const today = new Date();
        const todayStart = new Date(today.getFullYear(), today.getMonth(), today.getDate()).toISOString();
        const todayEnd = new Date(today.getFullYear(), today.getMonth(), today.getDate() + 1).toISOString();
        const monthStart = new Date(today.getFullYear(), today.getMonth(), 1).toISOString();
        const monthEnd = new Date(today.getFullYear(), today.getMonth() + 1, 0, 23, 59, 59).toISOString();

        const [todayStats, monthStats, recentTx] = await Promise.all([
            dbGet(db, `
                SELECT COUNT(id) as count, COALESCE(SUM(amount), 0) as total
                FROM payments WHERE cashier_id = ?
                AND payment_date >= ? AND payment_date < ?
            `, [cashierId, todayStart, todayEnd]),
            dbGet(db, `
                SELECT COUNT(id) as count, COALESCE(SUM(amount), 0) as total
                FROM payments WHERE cashier_id = ?
                AND payment_date >= ? AND payment_date <= ?
            `, [cashierId, monthStart, monthEnd]),
            dbAll(db, `
                SELECT p.*, c.name as customer_name, i.invoice_number
                FROM payments p
                LEFT JOIN invoices i ON p.invoice_id = i.id
                LEFT JOIN customers c ON i.customer_id = c.id
                WHERE p.cashier_id = ?
                ORDER BY p.payment_date DESC LIMIT 8
            `, [cashierId])
        ]);

        db.close();
        const appSettings = await getAppSettings();

        res.render('cashier/dashboard', {
            title: 'Dashboard Kasir',
            appSettings,
            cashier,
            statistics: {
                todayCount: todayStats?.count || 0,
                todayTotal: todayStats?.total || 0,
                monthCount: monthStats?.count || 0,
                monthTotal: monthStats?.total || 0
            },
            recentTransactions: recentTx
        });
    } catch (error) {
        console.error('Error loading cashier dashboard:', error);
        res.status(500).render('error', { message: 'Error loading dashboard', error: {} });
    }
});

// =====================================================================
// GET /cashier/payment — Halaman form input pembayaran
// =====================================================================
router.get('/payment', cashierAuth, async (req, res) => {
    try {
        const appSettings = await getAppSettings();
        res.render('cashier/payment', {
            title: 'Input Pembayaran',
            appSettings,
            cashier: req.cashier
        });
    } catch (error) {
        console.error('Error loading cashier payment page:', error);
        res.status(500).render('error', { message: 'Error loading payment page', error: {} });
    }
});

// =====================================================================
// GET /cashier/api/customer-search — Cari pelanggan (semua area)
// =====================================================================
router.get('/api/customer-search', cashierAuth, async (req, res) => {
    try {
        const q = (req.query.q || '').toLowerCase().trim();
        if (q.length < 2) return res.json({ success: true, data: [] });

        const db = openDb();
        const customers = await dbAll(db, `
            SELECT c.id, c.name, c.phone, c.address, c.status,
                   p.name as package_name, p.price as package_price
            FROM customers c
            LEFT JOIN packages p ON c.package_id = p.id
            WHERE (c.status = 'active' OR c.status = 'suspended')
            AND (
                LOWER(c.name) LIKE ? OR
                c.phone LIKE ? OR
                CAST(c.id AS TEXT) = ?
            )
            ORDER BY c.name LIMIT 15
        `, [`%${q}%`, `%${q}%`, q]);
        db.close();

        res.json({ success: true, data: customers });
    } catch (error) {
        console.error('Error searching customers:', error);
        res.status(500).json({ success: false, message: 'Error searching customers' });
    }
});

// =====================================================================
// GET /cashier/api/customer-invoices/:id — Tagihan pelanggan
// =====================================================================
router.get('/api/customer-invoices/:customerId', cashierAuth, async (req, res) => {
    try {
        const { customerId } = req.params;
        const db = openDb();

        const [customer, invoices] = await Promise.all([
            dbGet(db, `
                SELECT c.*, p.name as package_name, p.price as package_price
                FROM customers c LEFT JOIN packages p ON c.package_id = p.id
                WHERE c.id = ?
            `, [customerId]),
            dbAll(db, `
                SELECT i.*, p.name as package_name,
                       CAST(strftime('%m', COALESCE(i.due_date, i.created_at)) AS INTEGER) as month,
                       CAST(strftime('%Y', COALESCE(i.due_date, i.created_at)) AS INTEGER) as year
                FROM invoices i
                LEFT JOIN packages p ON i.package_id = p.id
                WHERE i.customer_id = ? AND i.status IN ('unpaid', 'partial', 'partially_paid')
                ORDER BY COALESCE(i.due_date, i.created_at) ASC
            `, [customerId])
        ]);
        db.close();

        if (!customer) return res.json({ success: false, message: 'Pelanggan tidak ditemukan' });

        const formattedInvoices = invoices.map(inv => {
            const effectiveAmount = Math.max(0, (Number(inv.amount) || 0) - (Number(inv.discount) || 0));
            const paidAmount = Number(inv.amount_paid) || 0;
            const remainingAmount = Math.max(0, effectiveAmount - paidAmount);
            const isPartial = paidAmount > 0 || inv.status === 'partial' || inv.status === 'partially_paid';
            return {
                ...inv,
                amount: effectiveAmount,
                original_amount: Number(inv.amount) || 0,
                discount: Number(inv.discount) || 0,
                amount_paid: paidAmount,
                remaining_amount: remainingAmount,
                status: isPartial ? 'partial' : 'unpaid'
            };
        });

        res.json({ success: true, customer, invoices: formattedInvoices });
    } catch (error) {
        console.error('Error getting customer invoices:', error);
        res.status(500).json({ success: false, message: 'Error getting invoices: ' + error.message });
    }
});

// =====================================================================
// POST /cashier/api/payment — Proses pembayaran (direct approve)
// =====================================================================
router.post('/api/payment', cashierAuth, async (req, res) => {
    try {
        const cashierId = req.cashier.id;
        const { customer_id, invoice_ids, payment_amount, payment_method, notes } = req.body;

        if (!customer_id || !invoice_ids || !payment_amount || !payment_method) {
            return res.status(400).json({ success: false, message: 'Data tidak lengkap' });
        }

        const invoiceIdArray = Array.isArray(invoice_ids) ? invoice_ids.map(Number) : [Number(invoice_ids)];
        const paymentAmountNum = Number(payment_amount);

        if (isNaN(paymentAmountNum) || paymentAmountNum <= 0) {
            return res.status(400).json({ success: false, message: 'Jumlah pembayaran tidak valid' });
        }

        const db = openDb();

        // Get selected unpaid/partial invoices belonging strictly to this customer
        const placeholders = invoiceIdArray.map(() => '?').join(',');
        const invoices = await dbAll(db, `
            SELECT * FROM invoices WHERE id IN (${placeholders}) AND customer_id = ? AND status IN ('unpaid', 'partial', 'partially_paid')
            ORDER BY COALESCE(due_date, created_at) ASC, id ASC
        `, [...invoiceIdArray, customer_id]);

        if (invoices.length === 0) {
            db.close();
            return res.status(400).json({ success: false, message: 'Tagihan yang belum lunas tidak ditemukan' });
        }

        const totalRemaining = invoices.reduce((sum, inv) => {
            const effectiveAmount = Math.max(0, (Number(inv.amount) || 0) - (Number(inv.discount) || 0));
            const remaining = Math.max(0, effectiveAmount - Number(inv.amount_paid || 0));
            return sum + remaining;
        }, 0);

        if (totalRemaining <= 0) {
            db.close();
            return res.status(400).json({ success: false, message: 'Seluruh tagihan terpilih sudah lunas' });
        }

        const now = new Date().toISOString();
        const paymentMethod = payment_method;
        const receiptNum = `KSR-${cashierId}-${Date.now()}`;

        let lastPaymentId = null;
        let amountLeft = paymentAmountNum;

        // Atomic database transaction
        await dbRun(db, 'BEGIN IMMEDIATE TRANSACTION');
        try {
            for (const inv of invoices) {
                if (amountLeft <= 0) break;

                const freshInv = await dbGet(db, 'SELECT * FROM invoices WHERE id = ? AND customer_id = ?', [inv.id, customer_id]);
                if (!freshInv || freshInv.status === 'paid') continue;

                const effectiveAmount = Math.max(0, (Number(freshInv.amount) || 0) - (Number(freshInv.discount) || 0));
                const remaining = Math.max(0, effectiveAmount - Number(freshInv.amount_paid || 0));
                if (remaining <= 0) continue;

                const payForThis = Math.min(remaining, amountLeft);
                if (payForThis <= 0) continue;
                amountLeft -= payForThis;

                const newPaid = Number(freshInv.amount_paid || 0) + payForThis;
                const isFullyPaid = newPaid >= effectiveAmount;
                const newStatus = isFullyPaid ? 'paid' : 'partially_paid';

                await dbRun(db, `
                    UPDATE invoices SET
                        status = ?,
                        amount_paid = ?,
                        payment_date = ?,
                        payment_method = ?,
                        cashier_id = ?,
                        updated_at = datetime('now', '+7 hours')
                    WHERE id = ? AND customer_id = ?
                `, [newStatus, newPaid, now, paymentMethod, cashierId, freshInv.id, customer_id]);

                const payResult = await dbRun(db, `
                    INSERT INTO payments (invoice_id, amount, payment_date, payment_method, payment_type, cashier_id, remittance_status)
                    VALUES (?, ?, ?, ?, 'direct', ?, 'remitted')
                `, [freshInv.id, payForThis, now, paymentMethod, cashierId]);

                lastPaymentId = payResult.lastID;

                await dbRun(db, `
                    INSERT INTO transactions (invoice_id, customer_id, payment_id, type, category, amount, payment_method, cashier_id, status, timestamp)
                    VALUES (?, ?, ?, 'Income', 'subscription', ?, ?, ?, 'Verified', datetime('now', '+7 hours'))
                `, [freshInv.id, customer_id, lastPaymentId, payForThis, paymentMethod, cashierId]);
            }
            await dbRun(db, 'COMMIT');
        } catch (txErr) {
            await dbRun(db, 'ROLLBACK').catch(() => {});
            db.close();
            throw txErr;
        }

        db.close();

        if (!lastPaymentId) {
            return res.status(400).json({ success: false, message: 'Tidak ada pembayaran yang diproses' });
        }

        // Try to unsuspend if all invoices cleared (best effort)
        try {
            const dbCheck = openDb();
            const unpaidCheck = await dbAll(dbCheck, `
                SELECT id FROM invoices WHERE customer_id = ? AND status IN ('unpaid', 'partial', 'partially_paid')
            `, [customer_id]);
            dbCheck.close();

            if (unpaidCheck.length === 0) {
                await serviceSuspension.unsuspendCustomer(customer_id).catch(() => {});
            }
        } catch (e) { /* ignore */ }

        await auditService.logActivity({
            req,
            action: 'CASHIER_PAYMENT',
            module: 'PAYMENT',
            resourceType: 'PAYMENT',
            resourceId: String(lastPaymentId || receiptNum),
            description: `Kasir ${req.cashier.name} memproses pembayaran Rp ${paymentAmountNum.toLocaleString('id-ID')} (${paymentMethod}) untuk pelanggan #${customer_id}`,
            afterData: { paymentId: lastPaymentId, receiptNumber: receiptNum, customer_id, totalPaid: paymentAmountNum, invoice_ids: invoiceIdArray }
        }).catch(() => {});

        res.json({
            success: true,
            message: 'Pembayaran berhasil diproses',
            paymentId: lastPaymentId,
            receiptNumber: receiptNum,
            totalPaid: paymentAmountNum,
            totalBilled: totalRemaining,
            change: Math.max(0, paymentAmountNum - totalRemaining)
        });

    } catch (error) {
        console.error('Error processing cashier payment:', error);
        res.status(500).json({ success: false, message: 'Error processing payment: ' + error.message });
    }
});

// =====================================================================
// GET /cashier/receipt/:paymentId — Halaman nota / struk thermal
// =====================================================================
router.get('/receipt/:paymentId', cashierAuth, async (req, res) => {
    try {
        const { paymentId } = req.params;
        const cashierId = req.cashier.id;
        const db = openDb();

        const payment = await dbGet(db, `
            SELECT p.*, i.invoice_number, i.amount as invoice_amount,
                   CAST(strftime('%m', COALESCE(i.due_date, i.created_at)) AS INTEGER) as month,
                   CAST(strftime('%Y', COALESCE(i.due_date, i.created_at)) AS INTEGER) as year,
                   i.customer_id, c.name as customer_name, c.phone as customer_phone,
                   c.address as customer_address, c.id as cust_id,
                   pk.name as package_name,
                   cs.name as cashier_name
            FROM payments p
            LEFT JOIN invoices i ON p.invoice_id = i.id
            LEFT JOIN customers c ON i.customer_id = c.id
            LEFT JOIN packages pk ON i.package_id = pk.id
            LEFT JOIN cashiers cs ON p.cashier_id = cs.id
            WHERE p.id = ? AND p.cashier_id = ?
        `, [paymentId, cashierId]);
        db.close();

        if (!payment) {
            return res.status(404).render('error', { message: 'Struk tidak ditemukan', error: {} });
        }

        const appSettings = await getAppSettings();

        res.render('cashier/receipt', {
            title: 'Struk Pembayaran',
            appSettings,
            cashier: req.cashier,
            payment,
            receiptNumber: `KSR-${cashierId}-${paymentId}`
        });
    } catch (error) {
        console.error('Error loading receipt:', error);
        res.status(500).render('error', { message: 'Error loading receipt', error: {} });
    }
});

// =====================================================================
// GET /cashier/history — Riwayat transaksi kasir
// =====================================================================
// Pembeli dan transaksi voucher (hanya baca, tanpa kredensial voucher)
router.get('/voucher', cashierAuth, require('../utils/voucherStaffPage')({
    heading: 'Voucher Hotspot', home: '/cashier/dashboard', tabs: ['transactions', 'buyers'], view: 'cashier/voucher'
}));

router.get('/history', cashierAuth, async (req, res) => {
    try {
        const cashierId = req.cashier.id;
        const { date_from, date_to } = req.query;
        const db = openDb();

        let sql = `
            SELECT p.*, c.name as customer_name, c.phone as customer_phone,
                   i.invoice_number,
                   CAST(strftime('%m', COALESCE(i.due_date, i.created_at)) AS INTEGER) as month,
                   CAST(strftime('%Y', COALESCE(i.due_date, i.created_at)) AS INTEGER) as year
            FROM payments p
            LEFT JOIN invoices i ON p.invoice_id = i.id
            LEFT JOIN customers c ON i.customer_id = c.id
            WHERE p.cashier_id = ?
        `;
        const params = [cashierId];

        if (date_from) { sql += ` AND DATE(p.payment_date) >= ?`; params.push(date_from); }
        if (date_to)   { sql += ` AND DATE(p.payment_date) <= ?`; params.push(date_to); }

        sql += ` ORDER BY p.payment_date DESC LIMIT 500`;

        const transactions = await dbAll(db, sql, params);

        const totalAmount = transactions.reduce((s, t) => s + Number(t.amount || 0), 0);

        db.close();
        const appSettings = await getAppSettings();

        res.render('cashier/history', {
            title: 'Riwayat Transaksi',
            appSettings,
            cashier: req.cashier,
            transactions,
            totalAmount,
            filters: { date_from: date_from || '', date_to: date_to || '' }
        });
    } catch (error) {
        console.error('Error loading cashier history:', error);
        res.status(500).render('error', { message: 'Error loading history', error: {} });
    }
});

// =====================================================================
// GET /cashier/profile — Profil kasir
// =====================================================================
router.get('/profile', cashierAuth, async (req, res) => {
    try {
        const cashierId = req.cashier.id;
        const db = openDb();

        const cashier = await dbGet(db, 'SELECT id, name, username, phone, email, status, created_at FROM cashiers WHERE id = ?', [cashierId]);
        const stats = await dbGet(db, `
            SELECT COUNT(id) as total_tx, COALESCE(SUM(amount), 0) as total_amount
            FROM payments WHERE cashier_id = ?
        `, [cashierId]);
        db.close();

        const appSettings = await getAppSettings();
        res.render('cashier/profile', {
            title: 'Profil Kasir',
            appSettings,
            cashier,
            stats
        });
    } catch (error) {
        console.error('Error loading cashier profile:', error);
        res.status(500).render('error', { message: 'Error loading profile', error: {} });
    }
});

// =====================================================================
// POST /cashier/api/profile/update — Update profil
// =====================================================================
router.post('/api/profile/update', cashierAuth, async (req, res) => {
    try {
        const cashierId = req.cashier.id;
        const { name, phone, phone_country_code, email } = req.body;

        if (!name || !name.trim()) return res.status(400).json({ success: false, message: 'Nama tidak boleh kosong' });
        let normalizedCashierPhone = null;
        if (phone && String(phone).trim()) {
            const pCheck = validatePhone(phone, phone_country_code || 'ID');
            if (!pCheck.valid) return res.status(400).json({ success: false, message: pCheck.message });
            normalizedCashierPhone = pCheck.e164;
        }

        const db = openDb();
        await dbRun(db, `
            UPDATE cashiers SET name = ?, phone = ?, email = ?, updated_at = datetime('now', '+7 hours')
            WHERE id = ?
        `, [name.trim(), normalizedCashierPhone, email?.trim() || null, cashierId]);
        db.close();

        res.json({ success: true, message: 'Profil berhasil diperbarui' });
    } catch (error) {
        console.error('Error updating cashier profile:', error);
        res.status(500).json({ success: false, message: 'Error: ' + error.message });
    }
});

// =====================================================================
// POST /cashier/api/profile/update-password — Ganti password
// =====================================================================
router.post('/api/profile/update-password', cashierAuth, async (req, res) => {
    try {
        const cashierId = req.cashier.id;
        const { currentPassword, newPassword } = req.body;

        if (!currentPassword || !newPassword) return res.status(400).json({ success: false, message: 'Password lama dan baru wajib diisi' });
        if (newPassword.length < 6) return res.status(400).json({ success: false, message: 'Password baru minimal 6 karakter' });

        const db = openDb();
        const cashier = await dbGet(db, 'SELECT password FROM cashiers WHERE id = ?', [cashierId]);

        if (!cashier) { db.close(); return res.status(404).json({ success: false, message: 'Kasir tidak ditemukan' }); }

        const valid = await bcrypt.compare(currentPassword, cashier.password);
        if (!valid) { db.close(); return res.status(400).json({ success: false, message: 'Password lama tidak benar' }); }

        const hashed = await bcrypt.hash(newPassword, 10);
        await dbRun(db, `UPDATE cashiers SET password = ?, updated_at = datetime('now', '+7 hours') WHERE id = ?`, [hashed, cashierId]);
        db.close();

        await auditService.logActivity({
            req,
            action: 'PASSWORD_CHANGE',
            module: 'AUTH',
            resourceType: 'CASHIER',
            resourceId: String(cashierId),
            description: `Kasir ${req.cashier.username || cashierId} memperbarui password akun`
        }).catch(() => {});

        res.json({ success: true, message: 'Password berhasil diperbarui' });
    } catch (error) {
        console.error('Error updating cashier password:', error);
        res.status(500).json({ success: false, message: 'Error: ' + error.message });
    }
});

module.exports = router;
