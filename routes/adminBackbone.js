const express = require('express');
const router = express.Router();
const logger = require('../config/logger');
const { adminAuth } = require('./adminAuth');
const backbone = require('../services/backboneTopologyService');

const fail = (res, err, status = 500) => {
    logger.error(`[BACKBONE-ROUTE] ${err && err.message ? err.message : err}`);
    return res.status(status).json({
        success: false,
        message: (err && err.message) || 'Terjadi kesalahan pada server'
    });
};

router.get('/network/backbone', adminAuth, (req, res) => {
    res.render('admin/network/backbone', {
        title: 'Topologi Backbone & Estafet OLT',
        page: 'backbone_topology'
    });
});

router.get('/network/backbone/api/state', adminAuth, async (req, res) => {
    try {
        const force = req.query.force === '1' || req.query.force === 'true';
        const [cfg, live] = await Promise.all([
            backbone.listConfig(),
            backbone.evaluateLiveTopology({ force })
        ]);
        return res.json({
            success: true,
            presets: cfg.presets,
            inventory: cfg.inventory,
            evaluated_at: live.evaluated_at,
            nodes: live.nodes,
            links: live.links,
            incidents: live.incidents,
            summary: live.summary
        });
    } catch (err) {
        return fail(res, err);
    }
});

router.post('/network/backbone/api/auto-seed', adminAuth, async (req, res) => {
    try {
        const out = await backbone.autoSeedFromInventory();
        const live = await backbone.evaluateLiveTopology({ force: true });
        return res.json({
            success: true,
            added: out.added,
            message: out.added > 0
                ? `${out.added} perangkat berhasil dimuat ke kanvas Topologi Backbone.`
                : 'Seluruh perangkat aktif sudah ada di kanvas.',
            ...live
        });
    } catch (err) {
        return fail(res, err, 400);
    }
});

router.get('/network/backbone/api/import-router-ports', adminAuth, async (req, res) => {
    try {
        const routerId = req.query.router_id ? Number(req.query.router_id) : null;
        const ports = await backbone.importPortsFromRouter(routerId);
        return res.json({ success: true, ports });
    } catch (err) {
        return fail(res, err, 400);
    }
});

router.post('/network/backbone/api/nodes', adminAuth, async (req, res) => {
    try {
        const saved = await backbone.saveNode(req.body || {});
        return res.json({ success: true, node: saved });
    } catch (err) {
        return fail(res, err, 400);
    }
});

router.post('/network/backbone/api/nodes/positions', adminAuth, async (req, res) => {
    try {
        const positions = req.body && Array.isArray(req.body.positions) ? req.body.positions : [];
        await backbone.updateNodePositions(positions);
        return res.json({ success: true });
    } catch (err) {
        return fail(res, err, 400);
    }
});

router.delete('/network/backbone/api/nodes/:id', adminAuth, async (req, res) => {
    try {
        const id = Number(req.params.id);
        if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ success: false, message: 'ID node tidak valid' });
        await backbone.deleteNode(id);
        return res.json({ success: true });
    } catch (err) {
        return fail(res, err, 400);
    }
});

router.post('/network/backbone/api/links', adminAuth, async (req, res) => {
    try {
        const saved = await backbone.saveLink(req.body || {});
        return res.json({ success: true, link: saved });
    } catch (err) {
        return fail(res, err, 400);
    }
});

router.delete('/network/backbone/api/links/:id', adminAuth, async (req, res) => {
    try {
        const id = Number(req.params.id);
        if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ success: false, message: 'ID kabel tidak valid' });
        await backbone.deleteLink(id);
        return res.json({ success: true });
    } catch (err) {
        return fail(res, err, 400);
    }
});

module.exports = router;
