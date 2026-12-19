const express = require('express');
const router = express.Router();
const routerController = require('../../controllers/routerController');
const wireguardHubService = require('../../services/wireguardHubService');
const { adminAuth } = require('../adminAuth');

/**
 * Router Management Routes
 */

// GET: List all routers
router.get('/', adminAuth, (req, res) => routerController.getRouters(req, res));

// POST: Add a new router
router.post('/add', adminAuth, (req, res) => routerController.addRouter(req, res));

// POST: Edit an existing router
router.post('/edit/:id', adminAuth, (req, res) => routerController.editRouter(req, res));

// POST: Delete a router
router.post('/delete/:id', adminAuth, (req, res) => routerController.deleteRouter(req, res));

// POST: Test connection to a router (AJAX)
router.post('/test-connection', adminAuth, (req, res) => routerController.testConnection(req, res));

// ============================================================================
// AUTO WIREGUARD HUB & BRANCH ROUTER PROVISIONING (RouterOS v7+)
// (Ditempatkan SEBELUM /:id/status agar /wireguard/status tidak tertangkap :id)
// ============================================================================

// GET: Hub config + peer list + live handshake status from Central MikroTik
router.get('/wireguard/status', adminAuth, async (req, res) => {
    try {
        const data = await wireguardHubService.listPeersWithLiveStatus();
        res.json({ success: true, data });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

// POST: Initialize / verify WireGuard Hub interface on Central MikroTik
router.post('/wireguard/init-hub', adminAuth, async (req, res) => {
    try {
        const data = await wireguardHubService.ensureHubInterface(req.body || {});
        res.json({ success: true, message: 'WireGuard Hub berhasil disiapkan di MikroTik Pusat.', data });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

// POST: Auto-provision branch router peer + optional Netmap 1:1 + RouterOS script
router.post('/wireguard/provision', adminAuth, async (req, res) => {
    try {
        const data = await wireguardHubService.provisionBranchRouter(req.body || {});
        res.json({ success: true, message: `Tunnel WireGuard untuk ${data.branch_name} (${data.tunnel_ip}) berhasil dibuat.`, data });
    } catch (err) {
        res.status(400).json({ success: false, message: err.message });
    }
});

// POST: Auto-provision Mobile/Laptop WireGuard client (.conf + QR Code)
router.post('/wireguard/provision-client', adminAuth, async (req, res) => {
    try {
        const data = await wireguardHubService.provisionClientDevice(req.body || {});
        res.json({ success: true, message: `Client WireGuard "${data.client_name}" (${data.tunnel_ip}) berhasil dibuat.`, data });
    } catch (err) {
        res.status(400).json({ success: false, message: err.message });
    }
});

// POST: Add more Netmap remote subnets to an existing branch WireGuard peer
router.post('/wireguard/peers/:id/add-subnets', adminAuth, async (req, res) => {
    try {
        const rawSubnets = req.body && (req.body.subnets || req.body.remote_local_subnet);
        const data = await wireguardHubService.addSubnetsToPeer(req.params.id, rawSubnets);
        res.json({ success: true, message: `${data.added_pairs.length} subnet baru berhasil ditambahkan ke ${data.branch_name}.`, data });
    } catch (err) {
        res.status(400).json({ success: false, message: err.message });
    }
});

// DELETE: Remove WireGuard peer from Central MikroTik & DB
router.delete('/wireguard/peers/:id', adminAuth, async (req, res) => {
    try {
        await wireguardHubService.deletePeer(req.params.id);
        res.json({ success: true, message: 'Peer WireGuard berhasil dihapus dari MikroTik Pusat & database.' });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

// GET: Check router status (AJAX)
router.get('/:id/status', adminAuth, (req, res) => routerController.checkRouterStatus(req, res));

// POST: Save global router settings (user_auth_mode)
router.post('/settings', adminAuth, (req, res) => routerController.saveSettings(req, res));

module.exports = router;
