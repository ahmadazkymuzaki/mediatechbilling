// Modem/akun PPPoE tambahan di detail pelanggan. Dipasang di /admin/billing/customers/:id/modems.
const express = require('express');
const billingManager = require('../config/billing');
const logger = require('../config/logger');
const { dbAll, dbGet } = require('../services/dbService');
const connections = require('../services/customerConnections');
const serviceSuspension = require('../config/serviceSuspension');

const router = express.Router({ mergeParams: true });
const ensureProfile = (routerConfig) => serviceSuspension.ensureIsolirProfile(routerConfig);

const handle = (task) => async (req, res) => {
    try {
        const customer = await billingManager.getCustomerById(req.params.id);
        if (!customer) return res.status(404).json({ success: false, message: 'Pelanggan tidak ditemukan.' });
        res.json({ success: true, ...(await task(req, customer)) });
    } catch (e) {
        if (!e.status) logger.error(`[MODEM TAMBAHAN] ${e.message}`);
        res.status(e.status || 500).json({ success: false, message: e.status ? e.message : 'Terjadi kesalahan.' });
    }
};

const audit = (req, customer, action, details) => require('../services/auditService')
    .logAdminAction(req, action, 'CUSTOMER', customer.id, details).catch(() => {});

router.get('/', handle(async (req, customer) => ({
    items: await connections.list(customer.id),
    routers: await dbAll('SELECT id, name FROM routers ORDER BY name').catch(() => []),
    defaultRouterId: customer.router_id || null,
})));

// Daftar akun di router untuk membantu pengisian; hanya nama, tanpa password.
router.get('/secrets', handle(async (req, customer) => {
    const routerId = Number(req.query.routerId) || customer.router_id || null;
    try {
        const routerConfig = routerId ? await dbGet('SELECT * FROM routers WHERE id = ?', [routerId]) : null;
        const conn = await require('../config/mikrotik').getMikrotikConnection(routerConfig);
        const secrets = await conn.write('/ppp/secret/print');
        return { names: (secrets || []).map((s) => s.name).filter(Boolean).sort() };
    } catch (e) {
        logger.warn(`[MODEM TAMBAHAN] daftar akun router gagal: ${e.message}`);
        return { names: [] };
    }
}));

router.post('/', handle(async (req, customer) => {
    const result = await connections.add({ customer, username: req.body.username, label: req.body.label, routerId: req.body.routerId, ensureProfile });
    await audit(req, customer, 'MODEM_ADD', `Tambah modem ${req.body.username} untuk ${customer.name}`);
    const failed = result.applied && !result.applied.ok;
    return { message: failed ? `Ditambahkan, tetapi status belum diterapkan: ${result.applied.error}` : 'Modem tambahan disimpan.' };
}));

router.post('/sync', handle(async (req, customer) => {
    const results = await connections.syncStatus(customer, { ensureProfile });
    const failed = results.filter((r) => !r.ok).length;
    await audit(req, customer, 'MODEM_SYNC', `Samakan status modem ${customer.name}: ${results.length - failed} berhasil, ${failed} gagal`);
    return { message: failed ? `${failed} modem gagal diubah. Lihat keterangannya di tabel.` : `${results.length} modem sudah sesuai status pelanggan.` };
}));

router.post('/:modemId/delete', handle(async (req, customer) => {
    await connections.remove(customer.id, req.params.modemId);
    await audit(req, customer, 'MODEM_REMOVE', `Lepas modem tambahan dari ${customer.name}`);
    return { message: 'Dilepas dari pelanggan. Akun di MikroTik tidak diubah.' };
}));

module.exports = router;
