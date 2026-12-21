const express = require('express');
const router = express.Router();
const logger = require('../config/logger');
const { adminAuth } = require('./adminAuth');
const nocConfig = require('../services/nocAiConfig');
const store = require('../services/nocAiStore');

const clip = (v, n) => String(v == null ? '' : v).slice(0, n);
const fail = (res, error, message = 'Terjadi kesalahan pada server') => {
    logger.error(`[NOC-AI] ${error && error.message ? error.message : error}`);
    return res.status(500).json({ success: false, message });
};

router.get('/network/noc-ai', adminAuth, (req, res) => {
    res.render('admin/network/noc-ai', { title: 'NOC AI Assistant', page: 'noc_ai' });
});

router.get('/network/noc-ai/api/config', adminAuth, (req, res) => {
    const spec = {};
    for (const [k, v] of Object.entries(nocConfig.SPEC)) spec[k] = { type: v.type, min: v.min, max: v.max, def: v.def, belum_tersedia: nocConfig.NOT_YET.has(k) };
    res.json({ success: true, config: nocConfig.get(), spec });
});

router.post('/network/noc-ai/api/config', adminAuth, (req, res) => {
    try {
        const patch = req.body && typeof req.body.patch === 'object' && req.body.patch ? req.body.patch : null;
        if (!patch || Array.isArray(patch) || !Object.keys(patch).length) return res.status(400).json({ success: false, message: 'Tidak ada perubahan untuk disimpan' });
        const result = nocConfig.save(patch);
        if (!result.ok) return res.status(400).json({ success: false, message: result.errors.join('; '), errors: result.errors });
        logger.info(`[NOC-AI] pengaturan diubah: ${Object.keys(patch).join(', ')}`);
        res.json({ success: true, config: result.config });
    } catch (error) { fail(res, error); }
});

router.get('/network/noc-ai/api/readiness', adminAuth, async (req, res) => {
    try { res.json({ success: true, ...(await require('../services/nocAiReadiness').readiness()) }); } catch (error) { fail(res, error, 'Gagal memuat kesiapan data'); }
});

router.get('/network/noc-ai/api/customers', adminAuth, async (req, res) => {
    try {
        const term = clip(req.query.q, 60).trim();
        if (term.length < 2) return res.json({ success: true, customers: [] });
        const rows = await require('../config/billing').searchCustomers(term);
        res.json({ success: true, customers: rows.slice(0, 15).map((c) => ({ id: c.id, name: c.name, pppoe_username: c.pppoe_username || '', phone: c.phone || '', status: c.status })) });
    } catch (error) { fail(res, error, 'Gagal mencari pelanggan'); }
});

/** Dry-run: tidak mengirim WA, tidak membuat tiket, tidak menyentuh perangkat (pemeriksaan jaringan hanya membaca). */
router.post('/network/noc-ai/api/simulate', adminAuth, async (req, res) => {
    try {
        const id = Number(req.body && req.body.customer_id);
        const message = clip(req.body && req.body.message, 500).trim();
        if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ success: false, message: 'Pilih pelanggan terlebih dahulu' });
        if (!message) return res.status(400).json({ success: false, message: 'Isi contoh pesan pelanggan' });
        const sim = await require('../services/nocAiSimulator').simulate({ customerId: id, message, withReply: !!(req.body && req.body.with_reply) });
        if (!sim) return res.status(404).json({ success: false, message: 'Pelanggan tidak ditemukan' });
        res.json({ success: true, ...sim });
    } catch (error) { fail(res, error, 'Simulasi gagal dijalankan'); }
});

router.get('/network/noc-ai/api/watchers', adminAuth, async (req, res) => {
    try { res.json({ success: true, watchers: await store.listWatchers({ limit: 200 }) }); } catch (error) { fail(res, error); }
});

router.post('/network/noc-ai/api/watchers/:id/status', adminAuth, async (req, res) => {
    try {
        const id = Number(req.params.id);
        const status = String((req.body && req.body.status) || '');
        if (!Number.isInteger(id) || id <= 0 || !['recovered', 'dismissed'].includes(status)) return res.status(400).json({ success: false, message: 'Permintaan tidak valid' });
        await store.setWatcherStatus(id, status);
        res.json({ success: true });
    } catch (error) { fail(res, error); }
});

router.get('/network/noc-ai/api/incidents', adminAuth, async (req, res) => {
    try { res.json({ success: true, incidents: await store.listIncidents({ limit: 50 }) }); } catch (error) { fail(res, error); }
});

router.get('/network/noc-ai/api/decisions', adminAuth, async (req, res) => {
    try { res.json({ success: true, decisions: await store.listDecisions(100) }); } catch (error) { fail(res, error); }
});

module.exports = router;
