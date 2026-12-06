const express = require('express');
const router = express.Router();
const path = require('path');
const billingManager = require('../config/billing');
const { getSettingsWithCache } = require('../config/settingsManager');
const logger = require('../config/logger');
const { signQrHubToken, verifyQrHubToken } = require('../utils/securityConfig');
const { publicApiRateLimit } = require('../middleware/security');

async function isQrCustomerAuthorized(req, customerId, token) {
    if (req.session?.isAdmin || req.session?.technicianSessionId || req.session?.collectorToken) return true;
    if (token && verifyQrHubToken(customerId, token)) return true;
    if (req.session?.phone) {
        const cust = await billingManager.getCustomerByPhone(req.session.phone);
        if (cust && Number(cust.id) === Number(customerId)) return true;
    }
    return false;
}

/**
 * GET /qr-portal
 * QR Hub Landing Page for Customers
 */
router.get('/qr-portal', publicApiRateLimit, async (req, res) => {
    try {
        const customerId = parseInt(req.query.id, 10);
        const token = req.query.token;
        
        if (!Number.isInteger(customerId) || customerId <= 0) {
            return res.render('error', { 
                message: 'ID Pelangan tidak ditemukan dalam QR Code.',
                error: { status: 400, stack: '' }
            });
        }

        const customer = await billingManager.getCustomerById(customerId);
        
        if (!customer) {
            return res.render('error', { 
                message: 'QR Code Tidak Valid atau Pelanggan tidak ditemukan.',
                error: { status: 404, stack: '' }
            });
        }

        const authorized = await isQrCustomerAuthorized(req, customer.id, token);
        const qrToken = authorized ? signQrHubToken(customer.id) : '';

        // Mask Name: "Budi Santoso" -> "Budi S***"
        const nameParts = String(customer.name || 'Pelanggan').split(' ');
        let maskedName = nameParts[0];
        if (nameParts.length > 1 && nameParts[1]) {
            maskedName += ' ' + nameParts[1][0] + '***';
        }

        const settings = getSettingsWithCache();
        const csNumber = settings.contact_whatsapp || '085161110211';
        
        res.render('public/qr-hub', {
            title: 'Customer QR Hub | MediaTech Digital',
            customer: {
                id: customer.id,
                name: maskedName
            },
            qrToken,
            chatAuthorized: authorized,
            csNumber,
            settings
        });

    } catch (error) {
        logger.error('Error loading QR Portal:', error);
        res.status(500).render('error', { 
            message: 'Terjadi kesalahan saat memproses QR Portal.',
            error: { status: 500, stack: '' }
        });
    }
});

/**
 * POST /api/qr-portal/update-location
 * Update customer location via QR Hub (requires valid HMAC token or staff/owner session)
 */
router.post('/api/qr-portal/update-location', publicApiRateLimit, async (req, res) => {
    try {
        const { id, latitude, longitude, token } = req.body;
        const customerId = parseInt(id, 10);

        if (!Number.isInteger(customerId) || customerId <= 0 || latitude === undefined || longitude === undefined) {
            return res.status(400).json({ success: false, message: 'Data lokasi tidak lengkap.' });
        }

        if (!(await isQrCustomerAuthorized(req, customerId, token))) {
            return res.status(403).json({ success: false, message: 'Akses ditolak: token QR tidak valid.' });
        }

        const lat = Number(latitude);
        const lng = Number(longitude);
        if (!Number.isFinite(lat) || !Number.isFinite(lng) || lat < -90 || lat > 90 || lng < -180 || lng > 180) {
            return res.status(400).json({ success: false, message: 'Koordinat lokasi tidak valid.' });
        }

        const result = await billingManager.updateCustomerCoordinates(customerId, { latitude: lat, longitude: lng });
        
        if (result) {
            res.json({ success: true, message: 'Lokasi pemasangan berhasil diperbarui.' });
        } else {
            res.status(500).json({ success: false, message: 'Gagal memperbarui lokasi.' });
        }
    } catch (error) {
        logger.error('Error updating public location:', error);
        res.status(500).json({ success: false, message: 'Gagal memperbarui lokasi.' });
    }
});

/**
 * Chat APIs
 */
const chatService = require('../services/chatService');

router.get('/api/chat/history', publicApiRateLimit, async (req, res) => {
    try {
        const customerId = parseInt(req.query.customerId, 10);
        const token = req.query.token;
        if (!Number.isInteger(customerId) || customerId <= 0) return res.status(400).json({ error: 'ID Pelanggan diperlukan' });
        if (!(await isQrCustomerAuthorized(req, customerId, token))) {
            return res.status(403).json({ success: false, message: 'Akses ditolak' });
        }
        
        const history = await chatService.getChatHistory(customerId);
        res.json({ success: true, history });
    } catch (error) {
        res.status(500).json({ success: false, message: 'Gagal memuat riwayat chat' });
    }
});

router.post('/api/chat/send', publicApiRateLimit, async (req, res) => {
    try {
        const { customerId: rawCustomerId, message, token } = req.body;
        const customerId = parseInt(rawCustomerId, 10);
        if (!Number.isInteger(customerId) || customerId <= 0 || !message) return res.status(400).json({ error: 'Data tidak lengkap' });
        if (!(await isQrCustomerAuthorized(req, customerId, token))) {
            return res.status(403).json({ success: false, message: 'Akses ditolak' });
        }

        const customer = await billingManager.getCustomerById(customerId);
        if (!customer) return res.status(404).json({ error: 'Pelanggan tidak ditemukan' });

        // Save to DB
        const savedMsg = await chatService.saveMessage(customerId, String(message).slice(0, 2000), 'customer');

        // Forward to WhatsApp
        const sendMessageModule = require('../config/sendMessage');
        
        // Format for technician: [LIVE CHAT] #CUST-ID Name: Message
        const waMsg = `*💬 LIVE CHAT BARU*\n\n` +
                      `ID: *CUST-${customer.id}*\n` +
                      `Nama: *${customer.name}*\n` +
                      `Pesan: _"${String(message).slice(0, 1000)}"_\n\n` +
                      `Balas dengan format:\n` +
                      `*#chat ${customer.id} [Pesan Anda]*`;
        
        // Send to all active technicians
        await sendMessageModule.sendTechnicianMessage(waMsg, 'high');

        res.json({ success: true, message: savedMsg });
    } catch (error) {
        logger.error('Error sending chat msg:', error);
        res.status(500).json({ success: false, message: 'Gagal mengirim pesan' });
    }
});

router.get('/api/chat/poll', publicApiRateLimit, async (req, res) => {
    try {
        const customerId = parseInt(req.query.customerId, 10);
        const lastId = parseInt(req.query.lastId, 10);
        const token = req.query.token;
        if (!Number.isInteger(customerId) || customerId <= 0 || isNaN(lastId)) return res.status(400).json({ error: 'Parameter tidak lengkap' });
        if (!(await isQrCustomerAuthorized(req, customerId, token))) {
            return res.status(403).json({ success: false, message: 'Akses ditolak' });
        }

        const newMessages = await chatService.getNewMessages(customerId, lastId);
        res.json({ success: true, messages: newMessages });
    } catch (error) {
        res.status(500).json({ success: false, message: 'Gagal memuat pesan baru' });
    }
});

module.exports = router;
