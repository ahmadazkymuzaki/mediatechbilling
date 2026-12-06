/**
 * Rute unduh Formulir Pendaftaran Pelanggan (PDF).
 *
 * - Admin:    GET /admin/billing/customers/:id/registration-form.pdf
 *             (dilindungi noCache + blockTechnicianAccess + adminAuth di app.js)
 *             ?new=1      => buat versi baru dari data terkini (versi lama tetap diarsipkan)
 *             ?version=N  => unduh versi arsip tertentu
 *             ?inline=1   => tampilkan di browser (untuk cetak), default: unduh
 *             GET .../registration-form/versions => daftar versi (JSON)
 * - Customer: GET /customer/registration-form.pdf
 *             Hanya dokumen milik pelanggan yang sedang login (identitas dari session, bukan dari URL).
 *
 * Tidak ada pembatasan status: pending / belum diverifikasi / belum disetujui tetap bisa diunduh.
 */
const express = require('express');
const billingManager = require('../config/billing');
const registrationForm = require('../services/registrationFormService');

function sendPdf(res, result, { inline = false } = {}) {
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Length', result.buffer.length);
    res.setHeader('Content-Disposition', `${inline ? 'inline' : 'attachment'}; filename="${result.filename}"; filename*=UTF-8''${encodeURIComponent(result.filename)}`);
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Form-Version', String(result.version));
    res.setHeader('X-Form-Stale', result.stale ? '1' : '0');
    res.setHeader('Access-Control-Expose-Headers', 'X-Form-Version, X-Form-Stale, Content-Disposition');
    return res.send(result.buffer);
}

function resolveRequestOrigin(req) {
    try {
        const host = req.get && req.get('host');
        if (!host) return '';
        const proto = String(req.headers['x-forwarded-proto'] || req.protocol || 'http').split(',')[0].trim();
        return `${proto}://${host}`;
    } catch (_) {
        return '';
    }
}

/* ----------------------------- Admin ------------------------------ */
const adminRouter = express.Router();

adminRouter.get('/customers/:id/registration-form.pdf', async (req, res) => {
    try {
        const actor = (req.session && (req.session.adminUser || req.session.admin_username)) || 'admin';
        const result = await registrationForm.getRegistrationForm(req.params.id, {
            actor: `admin:${actor}`,
            forceNew: req.query.new === '1' || req.query.new === 'true',
            version: req.query.version ? parseInt(req.query.version, 10) : undefined,
            baseUrl: resolveRequestOrigin(req)
        });
        if (!result) return res.status(404).type('text').send('Pelanggan/registrasi tidak ditemukan.');
        if (result.notFoundVersion) return res.status(404).type('text').send('Versi formulir tidak ditemukan.');
        return sendPdf(res, result, { inline: req.query.inline === '1' });
    } catch (err) {
        console.error('[REG_FORM] Admin download error:', err);
        return res.status(500).type('text').send('Gagal membuat formulir PDF.');
    }
});

adminRouter.get('/customers/:id/registration-form/versions', async (req, res) => {
    try {
        const customerId = await registrationForm.resolveCustomerId(req.params.id);
        if (!customerId) return res.status(404).json({ success: false, message: 'Pelanggan tidak ditemukan.' });
        const data = await registrationForm.loadFormData(customerId);
        const versions = await registrationForm.listVersions(customerId);
        const currentHash = registrationForm.computeDataHash(data);
        res.json({
            success: true,
            regNumber: data.regNumber,
            status: data.status,
            versions: versions.map((v) => ({
                version: v.version,
                generatedAt: v.generated_at,
                generatedBy: v.generated_by,
                matchesCurrentData: v.data_hash === currentHash
            }))
        });
    } catch (err) {
        console.error('[REG_FORM] Version list error:', err);
        res.status(500).json({ success: false, message: 'Gagal memuat daftar versi.' });
    }
});

/* ---------------------------- Customer ---------------------------- */
const customerRouter = express.Router();

async function resolveSessionCustomerId(req) {
    const sess = req.session || {};
    const username = sess.customer_username;
    const phone = sess.phone || sess.customer_phone;
    if (!username && !phone) return null;
    let customer = null;
    if (phone) {
        try { customer = await billingManager.getCustomerByPhone(phone); } catch (_) { customer = null; }
    }
    if (!customer && username) {
        customer = await new Promise((resolve) =>
            billingManager.db.get('SELECT id, username FROM customers WHERE username = ?', [username], (e, row) => resolve(row || null)));
    }
    if (customer && username && customer.username && customer.username !== username) {
        // Session tidak konsisten: tolak demi keamanan
        return null;
    }
    return customer ? customer.id : null;
}

customerRouter.get('/registration-form.pdf', async (req, res) => {
    try {
        const customerId = await resolveSessionCustomerId(req);
        if (!customerId) {
            const wantsHtml = (req.headers.accept || '').includes('text/html');
            return wantsHtml ? res.redirect('/customer/login') : res.status(401).type('text').send('Silakan login terlebih dahulu.');
        }
        const result = await registrationForm.getRegistrationForm(customerId, {
            actor: `customer:${req.session.customer_username || customerId}`,
            autoRefresh: true,
            baseUrl: resolveRequestOrigin(req)
        });
        if (!result) return res.status(404).type('text').send('Formulir pendaftaran tidak ditemukan.');
        return sendPdf(res, result, { inline: req.query.inline === '1' });
    } catch (err) {
        console.error('[REG_FORM] Customer download error:', err);
        return res.status(500).type('text').send('Gagal membuat formulir PDF.');
    }
});

module.exports = { adminRouter, customerRouter };
