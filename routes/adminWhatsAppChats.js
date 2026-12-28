const express = require('express');
const router = express.Router();
const billingManager = require('../config/billing');
const logger = require('../config/logger');
const { adminAuth } = require('./adminAuth');

// Render Admin WhatsApp Inbox Page
router.get('/network/whatsapp-chats', adminAuth, async (req, res) => {
    try {
        res.render('admin/network/whatsapp-chats', {
            title: 'Smart Inbox & Bot Monitor',
            page: 'whatsapp_chats'
        });
    } catch (error) {
        logger.error('[WA-CHAT] Error rendering inbox:', error);
        res.status(500).send('Terjadi kesalahan pada server');
    }
});

// Render Admin WhatsApp Settings Page
router.get('/network/whatsapp-settings', adminAuth, async (req, res) => {
    try {
        const { getMaskedSettingsForFrontend, parseStrictBoolean } = require('../config/settingsManager');
        const webSettings = await billingManager.getWebSettings();
        const appSettings = getMaskedSettingsForFrontend();
        
        res.render('admin/network/whatsapp-settings', {
            title: 'Pusat Kendali Bot & SOP AI',
            page: 'whatsapp_settings',
            settings: {
                ...webSettings,
                is_bot_active: parseStrictBoolean(webSettings.is_bot_active, true),
                bot_admin_reply: parseStrictBoolean(require('../config/settingsManager').getSetting('bot_admin_reply', true), true),
                payment_proof_group_id: String(require('../config/settingsManager').getSetting('payment_proof_group_id', '') || ''),
                bot_ai: appSettings.bot_ai || {}
            }
        });
    } catch (error) {
        logger.error('[WA-SETTINGS] Error rendering settings:', error);
        res.status(500).send('Terjadi kesalahan pada server');
    }
});

// Kesehatan koneksi, pesan masuk, dan log WhatsApp terbaru (dibaca dari memori, tanpa akses server)
router.get('/api/whatsapp/health', adminAuth, (req, res) => {
    try {
        const { getSetting } = require('../config/settingsManager');
        const st = global.whatsappStatus || {};
        const health = require('../services/waInboundHealth');
        res.json({
            success: true,
            connected: !!st.connected,
            status: st.status || 'disconnected',
            lastError: st.lastError || null,
            lastHeartbeatAt: st.lastHeartbeatAt || null,
            inbound: health.snapshot(),
            logLevel: String(getSetting('whatsapp_log_level', 'warn') || 'warn'),
            lines: require('../services/waLogBuffer').recent(Math.min(Number(req.query.limit) || 100, 200))
        });
    } catch (error) {
        logger.error('[WA-HEALTH] Error:', error);
        res.status(500).json({ success: false, message: 'Gagal membaca kesehatan WhatsApp' });
    }
});

// Log WhatsApp permanen (pesan masuk/keluar, keputusan bot, koneksi, peringatan) dengan filter dan pencarian
router.get('/api/whatsapp/logs', adminAuth, async (req, res) => {
    try {
        const waLog = require('../services/waEventLog');
        const [rows, stats] = await Promise.all([
            waLog.query({ kind: String(req.query.kind || ''), q: String(req.query.q || ''), limit: req.query.limit, beforeId: req.query.before_id }),
            waLog.stats()
        ]);
        res.json({ success: true, rows, stats });
    } catch (error) {
        logger.error('[WA-LOGS] Error:', error);
        res.status(500).json({ success: false, message: 'Gagal membaca log WhatsApp' });
    }
});

// Level log Baileys; berlaku pada sambungan berikutnya
router.post('/api/whatsapp/log-level', adminAuth, (req, res) => {
    const level = String((req.body || {}).level || '').toLowerCase();
    if (!['silent', 'error', 'warn', 'info'].includes(level)) {
        return res.status(400).json({ success: false, message: 'Level log tidak valid' });
    }
    try {
        require('../config/settingsManager').setSetting('whatsapp_log_level', level);
        res.json({ success: true, logLevel: level, message: 'Tersimpan. Berlaku setelah WhatsApp tersambung ulang.' });
    } catch (error) {
        logger.error('[WA-HEALTH] Gagal menyimpan level log:', error);
        res.status(500).json({ success: false, message: 'Gagal menyimpan level log' });
    }
});

// API: Get recent chat sessions
router.get('/api/whatsapp/sessions', adminAuth, async (req, res) => {
    try {
        const sessions = await billingManager.getRecentChatSessions();
        res.json({ success: true, data: sessions });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

// API: Get chat history for a customer
router.get('/api/whatsapp/history/:customerId', adminAuth, async (req, res) => {
    try {
        const logs = await billingManager.getChatbotLogs(req.params.customerId);
        res.json({ success: true, data: logs });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

// API: Toggle Bot Status (Takeover)
router.post('/api/whatsapp/toggle-bot', adminAuth, async (req, res) => {
    const { customerId, status } = req.body;
    try {
        const result = await billingManager.setBotStatus(customerId, status);
        res.json({ success: true, data: result });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

// API: Send manual message from Admin
router.post('/api/whatsapp/send-message', adminAuth, async (req, res) => {
    const { customerId, message } = req.body;
    try {
        const customer = await billingManager.getCustomerById(customerId);
        if (!customer) throw new Error('Customer not found');

        const phone = customer.whatsapp_lid || customer.phone;
        if (!phone) throw new Error('Customer has no phone or LID');

        // Access global whatsapp socket
        const sock = typeof global.getWhatsAppSocket === 'function' ? global.getWhatsAppSocket() : global.whatsappSocket;
        
        if (!sock) {
            throw new Error('WhatsApp is not connected');
        }

        // Send message via Baileys (global socket)
        const jid = phone.includes('@') ? phone : `${phone}@s.whatsapp.net`;
        await sock.sendMessage(jid, { text: message });

        // Log to database
        await billingManager.logChatbotMessage(customerId, phone, 'admin', message);

        res.json({ success: true, message: 'Message sent and logged' });
    } catch (error) {
        logger.error('[WA-CHAT] Error sending manual message:', error);
        res.status(500).json({ success: false, message: error.message });
    }
});

// API: simpan sakelar bot langsung saat diklik (tanpa menyentuh isian lain di halaman)
router.post('/api/whatsapp/switch', adminAuth, async (req, res) => {
    try {
        const { setSetting, parseStrictBoolean, clearSettingsCache } = require('../config/settingsManager');
        const { is_bot_active, bot_admin_reply, payment_proof_group_id } = req.body || {};
        if (is_bot_active === undefined && bot_admin_reply === undefined && payment_proof_group_id === undefined) {
            return res.status(400).json({ success: false, message: 'Tidak ada sakelar yang dikirim.' });
        }
        if (payment_proof_group_id !== undefined) {
            const group = String(payment_proof_group_id || '').trim();
            if (group && !require('../services/paymentProof').GROUP_RE.test(group)) {
                return res.status(400).json({ success: false, message: 'ID grup tidak valid. Contoh: 120363012345678901@g.us' });
            }
            await setSetting('payment_proof_group_id', group);
        }
        const current = await billingManager.getWebSettings();
        if (is_bot_active !== undefined) {
            await billingManager.updateWebSettings({ ...current, is_bot_active: parseStrictBoolean(is_bot_active, false) ? 1 : 0 });
        }
        if (bot_admin_reply !== undefined) await setSetting('bot_admin_reply', parseStrictBoolean(bot_admin_reply, true));
        clearSettingsCache();
        const saved = await billingManager.getWebSettings();
        res.json({
            success: true,
            is_bot_active: parseStrictBoolean(saved.is_bot_active, true),
            bot_admin_reply: parseStrictBoolean(require('../config/settingsManager').getSetting('bot_admin_reply', true), true),
            payment_proof_group_id: String(require('../config/settingsManager').getSetting('payment_proof_group_id', '') || '')
        });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

// API: daftar grup WhatsApp yang diikuti bot (untuk memilih grup finance)
router.get('/api/whatsapp/groups', adminAuth, async (req, res) => {
    try {
        const sock = require('../config/whatsapp').getSock();
        if (!sock || typeof sock.groupFetchAllParticipating !== 'function') {
            return res.status(503).json({ success: false, message: 'WhatsApp belum terhubung.' });
        }
        const all = await sock.groupFetchAllParticipating();
        const groups = Object.values(all || {}).map((g) => ({ id: g.id, name: g.subject || g.id, size: (g.participants || []).length }))
            .sort((a, b) => a.name.localeCompare(b.name));
        res.json({ success: true, groups });
    } catch (error) {
        res.status(500).json({ success: false, message: 'Gagal memuat grup: ' + error.message });
    }
});

// API: Update WhatsApp Settings
router.post('/api/whatsapp/settings', adminAuth, async (req, res) => {
    const { 
        is_bot_active, 
        bot_admin_reply, 
        ai_sop_prompt, 
        bot_ai_name, 
        bot_ai_signature,
        bot_ai_provider, 
        bot_ai_gemini_key, 
        bot_ai_claude_key, 
        bot_ai_openai_key, 
        bot_ai_persona_ceo, 
        bot_ai_persona_cs 
    } = req.body;
    try {
        const { setSetting, getSettingsWithCache, parseStrictBoolean, clearSettingsCache } = require('../config/settingsManager');
        
        // 1. Update legacy web settings in database (for WhatsApp bot)
        const currentSettings = await billingManager.getWebSettings();
        const resolvedBotActive = is_bot_active !== undefined
            ? (parseStrictBoolean(is_bot_active, false) ? 1 : 0)
            : (parseStrictBoolean(currentSettings.is_bot_active, true) ? 1 : 0);
        const updatedWebData = { 
            ...currentSettings, 
            is_bot_active: resolvedBotActive, 
            ai_sop_prompt 
        };
        await billingManager.updateWebSettings(updatedWebData);

        // 2. Update new bot_ai settings in settingsManager (for Gemini/Claude service)
        const { isMaskedSecretValue } = require('../config/secretManager');
        const appSettings = getSettingsWithCache();
        const prevAi = appSettings.bot_ai || {};
        const pickKey = (incoming, prev) => {
            if (incoming === undefined) return prev || '';
            if (isMaskedSecretValue(String(incoming))) return prev || '';
            return incoming;
        };
        const updatedBotAi = {
            ...prevAi,
            name: bot_ai_name,
            signature: bot_ai_signature !== undefined ? String(bot_ai_signature).trim() : prevAi.signature,
            provider: ['gemini', 'claude', 'openai'].includes(bot_ai_provider) ? bot_ai_provider : 'gemini',
            gemini_key: pickKey(bot_ai_gemini_key, prevAi.gemini_key),
            claude_key: pickKey(bot_ai_claude_key, prevAi.claude_key),
            openai_key: pickKey(bot_ai_openai_key, prevAi.openai_key),
            persona_ceo: bot_ai_persona_ceo,
            persona_cs: bot_ai_persona_cs
        };
        
        await setSetting('bot_ai', updatedBotAi);
        if (bot_admin_reply !== undefined) await setSetting('bot_admin_reply', parseStrictBoolean(bot_admin_reply, true));
        clearSettingsCache();

        res.json({ success: true, is_bot_active: Boolean(resolvedBotActive), message: 'Settings updated successfully' });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

module.exports = router;
