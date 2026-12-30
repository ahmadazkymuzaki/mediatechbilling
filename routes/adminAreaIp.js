/**
 * IP per Wilayah: blok IP dan antrean (global, wilayah, pelanggan) setiap wilayah, pratinjau,
 * penerapan ke MikroTik, dan pengembalian.
 * Dipasang di /admin dengan blockTechnicianAccess + adminAuth (lihat app.js).
 */
const express = require('express');
const router = express.Router();
const logger = require('../config/logger');
const { adminAuth } = require('./adminAuth');
const areaIp = require('../services/areaIpService');
const auditService = require('../services/auditService');

const adminName = (req) => req.session?.admin?.username || req.session?.admin?.name || req.session?.adminUser || null;
const validId = (v) => /^\d{1,9}$/.test(String(v || ''));
const validBatch = (v) => /^area-\d{1,9}-\d{10,16}$/.test(String(v || ''));
const fail = (res, e) => {
    const status = e.status || 500;
    if (status >= 500) logger.error(`[IP-WILAYAH] ${e.message}`);
    res.status(status).json({ success: false, message: e.message || 'Terjadi kesalahan' });
};
const audit = (req, target, details, afterData) =>
    auditService.logAdminAction(req, 'UPDATE', 'NETWORK', target, details, { afterData }).catch((e) => logger.warn(`[IP-WILAYAH] audit: ${e.message}`));

router.get('/network/ip-wilayah', adminAuth, (req, res) => {
    res.render('admin/network/ip-wilayah', { title: 'IP per Wilayah', page: 'ip_wilayah' });
});

router.get('/api/ip-wilayah/areas', adminAuth, async (req, res) => {
    try {
        res.json({ success: true, data: await areaIp.listAreas(), job: areaIp.jobStatus() });
    } catch (e) { fail(res, e); }
});

router.put('/api/ip-wilayah/areas/:id/block', adminAuth, async (req, res) => {
    try {
        if (!validId(req.params.id)) return res.status(400).json({ success: false, message: 'ID wilayah tidak valid' });
        const data = await areaIp.setAreaBlock(Number(req.params.id), req.body?.ip_block);
        await audit(req, `AREA_${data.id}`, `Ubah blok IP wilayah ${data.name} menjadi ${data.block}`, data);
        res.json({ success: true, data });
    } catch (e) { fail(res, e); }
});

router.put('/api/ip-wilayah/areas/:id/queue-limit', adminAuth, async (req, res) => {
    try {
        if (!validId(req.params.id)) return res.status(400).json({ success: false, message: 'ID wilayah tidak valid' });
        const data = await areaIp.setAreaQueueLimit(Number(req.params.id), req.body?.limit);
        await audit(req, `AREA_QUEUE_${data.id}`, `Ubah batas antrean wilayah ${data.name} menjadi ${data.limit}`, data);
        res.json({ success: true, data });
    } catch (e) { fail(res, e); }
});

router.get('/api/ip-wilayah/packages', adminAuth, async (req, res) => {
    try {
        res.json({ success: true, data: await areaIp.listPackages() });
    } catch (e) { fail(res, e); }
});

router.put('/api/ip-wilayah/packages/:id/limit', adminAuth, async (req, res) => {
    try {
        if (!validId(req.params.id)) return res.status(400).json({ success: false, message: 'ID paket tidak valid' });
        const data = await areaIp.setPackageLimit(Number(req.params.id), req.body?.limit);
        await audit(req, `PACKAGE_QUEUE_${data.id}`, `Ubah batas antrean paket ${data.name} menjadi ${data.limit || '-'}`, data);
        res.json({ success: true, data });
    } catch (e) { fail(res, e); }
});

router.get('/api/ip-wilayah/global-queue', adminAuth, async (req, res) => {
    try {
        // tanpa router_id: daftar antrean global setiap router yang dipakai
        const routerId = req.query.router_id;
        if (routerId !== undefined && !validId(routerId)) return res.status(400).json({ success: false, message: 'ID router tidak valid' });
        res.json({ success: true, data: routerId !== undefined ? await areaIp.globalQueue(Number(routerId)) : await areaIp.globalQueues() });
    } catch (e) { fail(res, e); }
});

router.put('/api/ip-wilayah/global-queue', adminAuth, async (req, res) => {
    try {
        const routerId = req.body?.router_id;
        if (routerId !== undefined && routerId !== null && routerId !== '' && !validId(routerId)) return res.status(400).json({ success: false, message: 'ID router tidak valid' });
        const data = await areaIp.setGlobalLimit(req.body?.limit, routerId ? Number(routerId) : null);
        await audit(req, 'GLOBAL_QUEUE', `Ubah batas antrean global ${data.name}${data.router ? ` (${data.router})` : ''} menjadi ${data.limit}`, data);
        res.json({ success: true, data });
    } catch (e) { fail(res, e); }
});

router.get('/api/ip-wilayah/areas/:id/preview', adminAuth, async (req, res) => {
    try {
        if (!validId(req.params.id)) return res.status(400).json({ success: false, message: 'ID wilayah tidak valid' });
        res.json({ success: true, data: await areaIp.buildPlan(Number(req.params.id)) });
    } catch (e) { fail(res, e); }
});

router.post('/api/ip-wilayah/areas/:id/apply', adminAuth, async (req, res) => {
    try {
        if (!validId(req.params.id)) return res.status(400).json({ success: false, message: 'ID wilayah tidak valid' });
        if (req.body?.confirm !== true && req.body?.confirm !== 'true') return res.status(400).json({ success: false, message: 'Konfirmasi diperlukan' });
        const raw = req.body?.customer_ids;
        const ids = Array.isArray(raw) ? raw : (raw ? String(raw).split(',') : null);
        if (ids && !ids.every(validId)) return res.status(400).json({ success: false, message: 'Daftar pelanggan tidak valid' });
        const admin = adminName(req);
        const data = await areaIp.startApply(Number(req.params.id), { customerIds: ids, admin });
        await audit(req, data.batchId, `Terapkan IP per wilayah #${req.params.id}: ${data.total} pelanggan`, { areaId: Number(req.params.id), ...data, customer_ids: ids });
        res.json({ success: true, data });
    } catch (e) { fail(res, e); }
});

router.get('/api/ip-wilayah/job', adminAuth, (req, res) => {
    res.json({ success: true, data: areaIp.jobStatus() });
});

router.get('/api/ip-wilayah/batches', adminAuth, async (req, res) => {
    try {
        res.json({ success: true, data: await areaIp.listBatches() });
    } catch (e) { fail(res, e); }
});

router.get('/api/ip-wilayah/batches/:batchId', adminAuth, async (req, res) => {
    try {
        if (!validBatch(req.params.batchId)) return res.status(400).json({ success: false, message: 'ID penerapan tidak valid' });
        res.json({ success: true, data: await areaIp.batchRows(req.params.batchId) });
    } catch (e) { fail(res, e); }
});

router.post('/api/ip-wilayah/batches/:batchId/revert', adminAuth, async (req, res) => {
    try {
        if (!validBatch(req.params.batchId)) return res.status(400).json({ success: false, message: 'ID penerapan tidak valid' });
        if (req.body?.confirm !== true && req.body?.confirm !== 'true') return res.status(400).json({ success: false, message: 'Konfirmasi diperlukan' });
        const data = await areaIp.startRevert(req.params.batchId, { admin: adminName(req) });
        await audit(req, data.batchId, `Kembalikan IP per wilayah ${data.batchId}: ${data.total} pelanggan`, data);
        res.json({ success: true, data });
    } catch (e) { fail(res, e); }
});

module.exports = router;
