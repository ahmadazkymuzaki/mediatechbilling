const express = require('express');
const router = express.Router();
const AgentManager = require('../config/agentManager');
const AgentWhatsAppManager = require('../config/agentWhatsApp');
const { getSettingsWithCache, getSetting } = require('../config/settingsManager');
const logger = require('../config/logger');
const agentService = require('../services/agentService');
const { normalizePhone, toWhatsAppJid, validatePhone } = require('../utils/phone');
const { regenerateSession } = require('../middleware/security');
const { authGate, actionLimiter, loginFailed, loginSucceeded } = require('../middleware/authGuard');
const { resolveTrustedClientIp } = require('../utils/ipSecurityUtils');
const auditService = require('../services/auditService');

// Middleware to prevent caching of agent pages
const noCache = (req, res, next) => {
  res.header('Cache-Control', 'private, no-cache, no-store, must-revalidate');
  res.header('Expires', '-1');
  res.header('Pragma', 'no-cache');
  next();
};

// Helper function to format phone number for WhatsApp
function formatPhoneNumberForWhatsApp(phoneNumber) {
    return toWhatsAppJid(phoneNumber);
}

// Initialize AgentManager
const agentManager = new AgentManager();
// Initialize WhatsApp Manager
const whatsappManager = new AgentWhatsAppManager();

// Set WhatsApp socket when available
if (global.whatsappStatus && global.whatsappStatus.connected) {
    // Try to get socket from various sources
    let sock = null;
    
    // Check if there's a global whatsapp socket
    if (typeof global.getWhatsAppSocket === 'function') {
        sock = global.getWhatsAppSocket();
    } else if (global.whatsappSocket) {
        sock = global.whatsappSocket;
    } else if (global.whatsapp && typeof global.whatsapp.getSock === 'function') {
        sock = global.whatsapp.getSock();
    }
    
    if (sock) {
        whatsappManager.setSocket(sock);
        logger.info('WhatsApp socket set for AgentWhatsAppManager in agentAuth');
    } else {
        logger.warn('WhatsApp socket not available for AgentWhatsAppManager in agentAuth');
    }
}

// Middleware untuk check agent session
const requireAgentAuth = (req, res, next) => {
    if (req.session && req.session.agentId) {
        res.locals.currentAgent = {
            id: req.session.agentId,
            name: req.session.agentName || 'Agent',
            username: req.session.agentUsername || ''
        };
        return next();
    } else {
        return res.redirect('/agent/login');
    }
};

// GET: Login page
router.get('/login', (req, res) => {
    try {
        const settings = getSettingsWithCache();
        res.render('agent/login', {
            error: null,
            success: null,
            appSettings: settings
        });
    } catch (error) {
        logger.error('Error rendering agent login:', error);
        res.status(500).send('Error loading login page');
    }
});

// POST: Agent registration
router.post('/register', actionLimiter({ actionType: 'REGISTRATION', portal: 'agent', targetField: 'phone', maxPerTarget: 3, policyKeys: { ip: 'registrationMaxPerIp' }, windowMinutes: 30 }), async (req, res) => {
    try {
        const { name, username, phone, email, password, confirmPassword, address } = req.body;
        
        // Validation
        if (!name || !username || !phone || !password || !confirmPassword || !address) {
            return res.json({ 
                success: false, 
                message: 'Semua field wajib diisi' 
            });
        }
        
        if (password !== confirmPassword) {
            return res.json({ 
                success: false, 
                message: 'Password dan konfirmasi password tidak sama' 
            });
        }
        
        if (password.length < 6) {
            return res.json({ 
                success: false, 
                message: 'Password minimal 6 karakter' 
            });
        }
        
        // Phone number validation
        const phoneRegex = /^\+?[0-9]{8,15}$/;
        const pCheck = validatePhone(phone, req.body.phone_country_code || 'ID');
        if (!pCheck.valid) {
            return res.json({ 
                success: false, 
                message: pCheck.message || 'Format nomor HP internasional tidak valid.' 
            });
        }
        
        const cleanPhone = pCheck.e164;
        
        // Check if username already exists
        const existingAgent = await agentManager.getAgentByUsername(username);
        if (existingAgent) {
            return res.json({ 
                success: false, 
                message: 'Username sudah digunakan' 
            });
        }
        
        // Check if phone already exists
        const existingPhone = await agentManager.getAgentByPhone(cleanPhone);
        if (existingPhone) {
            return res.json({ 
                success: false, 
                message: 'Nomor HP sudah terdaftar' 
            });
        }
        
        // Create agent with pending status (requires admin approval)
        const agentData = {
            username: username,
            name: name,
            phone: cleanPhone,
            email: email || null,
            password: password,
            address: address,
            status: 'pending'
        };
        
        const result = await agentManager.createAgent(agentData);
        
        if (result.success) {
            // Notifikasi ke admin
            await agentManager.createAdminNotification(
                'agent_registration',
                'Pendaftaran Agent Baru (Menunggu Persetujuan)',
                `Agent baru mendaftar: ${name} (${username}) - ${phone}`,
                result.agentId
            );
            // Notifikasi ke agent
            await agentManager.createNotification(
                result.agentId,
                'registration_success',
                'Pendaftaran Berhasil',
                'Pendaftaran Anda berhasil dan sedang menunggu persetujuan admin.'
            );
            // WhatsApp ke admin
            const adminNumbers = [];
            let i = 0;
            while (true) {
                const adminNum = getSetting(`admins.${i}`);
                if (!adminNum) break;
                adminNumbers.push(adminNum);
                i++;
            }
            const adminWAmsg = `*PENDAFTARAN AGENT BARU*
Nama: ${name}
Username: ${username}
HP: ${phone}
Email: ${email || '-'}
Alamat: ${address}`;
            
            // Log for debugging
            logger.info(`Sending admin notifications to ${adminNumbers.length} admins`);
            
            for (const adminNum of adminNumbers) {
                try {
                    // Format phone number properly for WhatsApp
                    const formattedAdminNum = formatPhoneNumberForWhatsApp(adminNum);
                    if (whatsappManager.sock) {
                        await whatsappManager.sock.sendMessage(formattedAdminNum, { text: adminWAmsg });
                        logger.info(`Admin notification sent to ${formattedAdminNum}`);
                    } else {
                        logger.warn('WhatsApp socket not available for admin notification');
                    }
                } catch (e) { 
                    logger.error(`WA admin notif error for ${adminNum}:`, e); 
                }
            }
            
            // WhatsApp ke agent
            const serverHost = getSetting('server_host', 'localhost');
            const serverPort = getSetting('server_port', '3001');
            const portalUrl = getSetting('portal_url', `http://${serverHost}:${serverPort}/agent/login`);
            const adminContact = getSetting('contact_whatsapp', getSetting('contact_phone', '-'));
            const agentWAmsg = `*PENDAFTARAN BERHASIL*

Selamat datang di Portal Agent!

Akun Anda sudah aktif dan siap digunakan.

*Username:* ${username}
*Login Portal:* ${portalUrl}

Untuk mulai transaksi, silakan lakukan deposit terlebih dahulu melalui menu "Deposit" di portal agent.

Jika butuh bantuan, hubungi admin di WhatsApp: ${adminContact}

Terima kasih telah bergabung!`;
            
            try {
                // Format phone number properly for WhatsApp
                const formattedAgentPhone = formatPhoneNumberForWhatsApp(phone);
                if (whatsappManager.sock) {
                    await whatsappManager.sock.sendMessage(formattedAgentPhone, { text: agentWAmsg });
                    logger.info(`Agent notification sent to ${formattedAgentPhone}`);
                } else {
                    logger.warn('WhatsApp socket not available for agent notification');
                }
            } catch (e) { 
                logger.error(`WA agent notif error for ${phone}:`, e); 
            }
            
            logger.info(`New agent registration: ${name} (${username}) - ${phone}`);
            
            res.json({ 
                success: true, 
                message: 'Pendaftaran berhasil! Akun Anda menunggu verifikasi dan aktivasi oleh admin.' 
            });
        } else {
            res.json({ 
                success: false, 
                message: 'Gagal mendaftar. Silakan coba lagi.' 
            });
        }
        
    } catch (error) {
        logger.error('Agent registration error:', error);
        res.json({ 
            success: false, 
            message: 'Terjadi kesalahan saat mendaftar' 
        });
    }
});

const authHistoryService = require('../services/authHistoryService');

// POST: Login process
router.post('/login', authGate('agent', {
    renderHtml: (res, gate) => res.status(gate.httpStatus || 429).render('agent/login', {
        error: gate.message, success: null, appSettings: getSettingsWithCache()
    })
}), async (req, res) => {
    const ip_address = resolveTrustedClientIp(req);
    const user_agent = req.headers['user-agent'];

    try {
        const { username, password } = req.body;

        if (!username || !password) {
            await authHistoryService.logLogin({
                user_type: 'agent',
                username: username || 'unknown',
                ip_address,
                user_agent,
                status: 'failed',
                message: 'Username dan password kosong'
            });
            return res.render('agent/login', {
                error: 'Username dan password harus diisi',
                success: null,
                appSettings: getSettingsWithCache()
            });
        }

        const result = await agentManager.authenticateAgent(username, password);
        
        if (result.success) {
            await regenerateSession(req);
            req.session.agentId = result.agent.id;
            req.session.agentName = result.agent.name;
            req.session.agentUsername = result.agent.username;
            
            // Log success
            await authHistoryService.logLogin({
                user_id: result.agent.id,
                user_type: 'agent',
                username: result.agent.username,
                ip_address,
                user_agent,
                status: 'success'
            });

            logger.info(`Agent ${result.agent.username} logged in successfully`);
            await loginSucceeded(req, { portal: 'agent', rawUsername: username, method: 'password' });
            res.redirect('/agent/dashboard');
        } else {
            // Log failure
            await authHistoryService.logLogin({
                user_id: username,
                user_type: 'agent',
                username: username,
                ip_address,
                user_agent,
                status: 'failed',
                message: result.message
            });

            const fl = await loginFailed(req, { portal: 'agent', rawUsername: username, reason: 'Kredensial agen tidak valid' });
            res.render('agent/login', {
                error: 'Username atau password salah.' + (fl.captchaRequired ? ' Verifikasi CAPTCHA diperlukan pada percobaan berikutnya.' : ''),
                success: null,
                appSettings: getSettingsWithCache()
            });
        }
    } catch (error) {
        logger.error('Agent login error:', error);
        await authHistoryService.logLogin({
            user_id: req.body.username,
            user_type: 'agent',
            username: req.body.username,
            ip_address,
            user_agent,
            status: 'failed',
            message: 'System error: ' + error.message
        });
        res.render('agent/login', {
            error: 'Terjadi kesalahan saat login',
            success: null,
            appSettings: getSettingsWithCache()
        });
    }
});

// GET: Logout
router.get('/logout', (req, res) => {
    if (req.session && req.session.agentId) {
        auditService.logActivity({
            req,
            actor: { actorType: 'human', actorRole: 'Agent', actorId: String(req.session.agentId), actorName: String(req.session.agentName || req.session.agentUsername || 'Agent') },
            action: 'LOGOUT',
            module: 'AUTH',
            resourceType: 'SESSION',
            description: `Agent logout (${req.session.agentUsername || req.session.agentId})`
        }).catch(() => {});
    }
    req.session.destroy((err) => {
        if (err) {
            logger.error('Session destroy error:', err);
        }
        res.redirect('/agent/login');
    });
});

// GET: Dashboard
router.get('/dashboard', requireAgentAuth, noCache, async (req, res) => {
    try {
        const agentId = req.session.agentId;
        
        // Get agent info and balance
        const agent = await agentManager.getAgentById(agentId);
        const balance = await agentManager.getAgentBalance(agentId);
        const stats = await agentManager.getAgentStats(agentId);
        const notifications = await agentManager.getAgentNotifications(agentId, 10);
        
        // Get recent transactions
        const recentTransactionsResult = await agentManager.getAgentTransactions(agentId, 1, 10, 'all');
        const recentTransactions = recentTransactionsResult.data || [];
        
        res.render('agent/dashboard', {
            agent,
            balance,
            stats,
            notifications,
            recentTransactions,
            appSettings: getSettingsWithCache()
        });
    } catch (error) {
        logger.error('Agent dashboard error:', error);
        res.status(500).send('Error loading dashboard');
    }
});

// GET: Mobile Dashboard
router.get('/mobile', requireAgentAuth, noCache, async (req, res) => {
    try {
        const agentId = req.session.agentId;
        
        // Get agent info and balance
        const agent = await agentManager.getAgentById(agentId);
        const balance = await agentManager.getAgentBalance(agentId);
        const stats = await agentManager.getAgentStats(agentId);
        const notifications = await agentManager.getAgentNotifications(agentId, 10);
        
        // Get recent transactions
        const recentTransactionsResult = await agentManager.getAgentTransactions(agentId, 1, 10, 'all');
        const recentTransactions = recentTransactionsResult.data || [];
        
        res.render('agent/mobile-dashboard', {
            agent,
            balance,
            stats,
            notifications,
            recentTransactions,
            appSettings: getSettingsWithCache()
        });
    } catch (error) {
        logger.error('Agent mobile dashboard error:', error);
        res.status(500).send('Error loading mobile dashboard');
    }
});

// GET: Profile
router.get('/profile', requireAgentAuth, noCache, async (req, res) => {
    try {
        const agentId = req.session.agentId;
        const agent = await agentManager.getAgentById(agentId);
        
        res.render('agent/profile', {
            agent,
            appSettings: getSettingsWithCache()
        });
    } catch (error) {
        logger.error('Agent profile error:', error);
        res.status(500).send('Error loading profile');
    }
});

// POST: Update profile
router.post('/profile', requireAgentAuth, async (req, res) => {
    try {
        const agentId = req.session.agentId;
        const { name, email, address, phone } = req.body;
        
        const result = await agentService.updateProfile(agentId, { name, email, address, phone });
        res.json(result);
    } catch (error) {
        logger.error('Profile update error:', error);
        res.json({ success: false, message: 'Terjadi kesalahan saat mengupdate profil' });
    }
});

// GET: Change password page
router.get('/change-password', requireAgentAuth, noCache, (req, res) => {
    res.render('agent/change-password', {
        appSettings: getSettingsWithCache()
    });
});

// POST: Change password
router.post('/change-password', requireAgentAuth, async (req, res) => {
    try {
        const agentId = req.session.agentId;
        const { currentPassword, newPassword, confirmPassword } = req.body;
        
        if (newPassword !== confirmPassword) {
            return res.json({ success: false, message: 'Password baru dan konfirmasi tidak sama' });
        }
        
        if (newPassword.length < 6) {
            return res.json({ success: false, message: 'Password minimal 6 karakter' });
        }
        
        const result = await agentService.changePassword(agentId, currentPassword, newPassword);
        await auditService.logActivity({
            req,
            actor: { actorType: 'human', actorRole: 'Agent', actorId: String(agentId), actorName: String(req.session.agentUsername || agentId) },
            action: 'PASSWORD_CHANGE',
            module: 'AUTH',
            resourceType: 'AGENT',
            resourceId: String(agentId),
            description: result?.success ? 'Agent mengubah password akun' : 'Agent gagal mengubah password akun',
            status: result?.success ? 'SUCCESS' : 'FAILED',
            severity: result?.success ? 'INFO' : 'WARNING'
        }).catch(() => {});
        res.json(result);
    } catch (error) {
        logger.error('Change password error:', error);
        res.json({ success: false, message: 'Terjadi kesalahan saat mengubah password' });
    }
});

module.exports = { router, requireAgentAuth };

