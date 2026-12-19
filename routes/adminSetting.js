const express = require('express');
const fs = require('fs');
const path = require('path');
const router = express.Router();
const multer = require('multer');
const {
    getSettingsWithCache,
    getMaskedSettingsForFrontend,
    clearSettingsCache,
    parseStrictBoolean,
    normalizeSettingsStructure,
    shouldStayFlatKey,
    writeSettingsFileAtomicSync
} = require('../config/settingsManager');
const secretManager = require('../config/secretManager');
const auditService = require('../services/auditService');
const { getVersionInfo, getVersionBadge } = require('../config/version-utils');
const logger = require('../config/logger');
const helpMessages = require('../config/help-messages');

// Konfigurasi penyimpanan file
const storage = multer.diskStorage({
    destination: function (req, file, cb) {
        cb(null, path.join(__dirname, '../public/img'));
    },
    filename: function (req, file, cb) {
        // Selalu gunakan nama 'logo' dengan ekstensi file asli
        const ext = path.extname(file.originalname).toLowerCase();
        cb(null, 'logo' + ext);
    }
});

const upload = multer({
    storage: storage,
    limits: {
        fileSize: 2 * 1024 * 1024 // 2MB
    },
    fileFilter: function (req, file, cb) {
        // Hanya izinkan gambar raster (tolak SVG untuk mencegah Stored XSS)
        const ext = path.extname(String(file.originalname || '')).toLowerCase();
        const allowedExt = ['.png', '.jpg', '.jpeg', '.webp', '.ico'];
        const allowedMime = /^image\/(png|jpeg|jpg|webp|x-icon|vnd\.microsoft\.icon)$/i.test(String(file.mimetype || ''));
        if (allowedExt.includes(ext) && allowedMime) {
            cb(null, true);
        } else {
            cb(new Error('Hanya file gambar PNG, JPG, WEBP, atau ICO yang diizinkan'), false);
        }
    }
});

// Konfigurasi khusus untuk Logo Sidebar (ikon persegi 1:1)
const sidebarLogoStorage = multer.diskStorage({
    destination: function (req, file, cb) {
        cb(null, path.join(__dirname, '../public/img'));
    },
    filename: function (req, file, cb) {
        const ext = path.extname(file.originalname).toLowerCase();
        cb(null, 'sidebar-logo' + ext);
    }
});

const uploadSidebarLogo = multer({
    storage: sidebarLogoStorage,
    limits: {
        fileSize: 2 * 1024 * 1024 // 2MB
    },
    fileFilter: function (req, file, cb) {
        const ext = path.extname(String(file.originalname || '')).toLowerCase();
        const allowedExt = ['.png', '.jpg', '.jpeg', '.webp', '.ico'];
        const allowedMime = /^image\/(png|jpeg|jpg|webp|x-icon|vnd\.microsoft\.icon)$/i.test(String(file.mimetype || ''));
        if (allowedExt.includes(ext) && allowedMime) {
            cb(null, true);
        } else {
            cb(new Error('Hanya file gambar PNG, JPG, WEBP, atau ICO yang diizinkan'), false);
        }
    }
});

// Konfigurasi khusus untuk restore database
const dbStorage = multer.diskStorage({
    destination: function (req, file, cb) {
        const backupDir = path.join(__dirname, '../data/backup');
        if (!fs.existsSync(backupDir)) {
            fs.mkdirSync(backupDir, { recursive: true });
        }
        cb(null, backupDir);
    },
    filename: function (req, file, cb) {
        cb(null, 'temp_restore_' + Date.now() + path.extname(file.originalname));
    }
});

const uploadDatabase = multer({
    storage: dbStorage,
    limits: {
        fileSize: 50 * 1024 * 1024 // 50MB untuk database
    },
    fileFilter: function (req, file, cb) {
        const ext = path.extname(file.originalname).toLowerCase();
        if (ext === '.sqlite' || ext === '.db' || ext === '.sql') {
            cb(null, true);
        } else {
            cb(new Error('Hanya file database (.sqlite, .db) yang diizinkan'), false);
        }
    }
});

// Konfigurasi upload FCM JSON: gunakan memoryStorage agar validasi & test SDK
// berjalan SEBELUM menulis ke disk (mencegah credential aktif tertimpa file rusak)
const uploadFcm = multer({
    storage: multer.memoryStorage(),
    limits: {
        fileSize: 1 * 1024 * 1024 // 1MB
    },
    fileFilter: function (req, file, cb) {
        if (path.extname(file.originalname).toLowerCase() === '.json') {
            cb(null, true);
        } else {
            cb(new Error('Hanya file JSON yang diizinkan'), false);
        }
    }
});

const settingsPath = path.join(__dirname, '../settings.json');

// GET: Render halaman Setting
router.get('/', (req, res) => {
    const runtimeSettings = getSettingsWithCache();
    let activeSection = req.query.section || 'umum';
    // Validate section name to match tab IDs (simplified)
    const validSections = ['umum', 'whatsapp', 'notifikasi', 'otomasi', 'metro', 'trouble', 'telegram', 'pembayaran', 'database', 'sidebar'];
    if (!validSections.includes(activeSection)) activeSection = 'umum';

    // Seed default sidebar visibility if it does not exist
    if (!runtimeSettings.sidebar_visibility) {
        const { setSetting } = require('../config/settingsManager');
        const defaultVisibility = {
            customer_management: true,
            invoice_management: true,
            finance: true,
            network_mikrotik: true,
            inventory_network: true,
            ai_automation: true,
            settings_layanan: true
        };
        setSetting('sidebar_visibility', defaultVisibility);
    }

    const maskedSettings = getMaskedSettingsForFrontend();

    res.render('admin/settings/adminSetting', {
        settings: maskedSettings,
        activeSection,
        versionInfo: getVersionInfo(),
        versionBadge: getVersionBadge()
    });
});

// GET: Panduan Command Bot WhatsApp
router.get('/whatsapp-help', (req, res) => {
    try {
        const settings = getSettingsWithCache();
        
        res.render('admin/settings/whatsapp-help', {
            title: 'Panduan Command Bot WhatsApp',
            page: 'whatsapp-help',
            settings,
            adminHelp: helpMessages.getAdminHelpMessage(),
            technicianHelp: helpMessages.getTechnicianHelpMessage(),
            customerHelp: helpMessages.getCustomerHelpMessage(),
            generalHelp: helpMessages.getGeneralHelpMessage(),
            billingHelp: helpMessages.getBillingHelpMessage(),
            collectorHelp: helpMessages.getCollectorHelpMessage(),
            agentHelp: helpMessages.getAgentHelpMessage()
        });
    } catch (err) {
        logger.error('[SETTINGS] Error loading WhatsApp help page:', err);
        res.status(500).send('Internal Server Error');
    }
});

async function buildFrontendSettingsSnapshot() {
    const { redactSensitiveObject } = require('../utils/securityConfig');
    const db = require('../services/database');
    const json = getMaskedSettingsForFrontend();

    const row = await new Promise((resolve) => {
        db.get("SELECT push_on_new_invoice, push_on_payment_success, push_on_ticket_update FROM web_settings LIMIT 1", (err, r) => {
            resolve(!err && r ? r : null);
        });
    });

    if (row) {
        if (row.push_on_new_invoice !== null && row.push_on_new_invoice !== undefined) {
            json.push_on_new_invoice = parseStrictBoolean(row.push_on_new_invoice, true);
        }
        if (row.push_on_payment_success !== null && row.push_on_payment_success !== undefined) {
            json.push_on_payment_success = parseStrictBoolean(row.push_on_payment_success, true);
        }
        if (row.push_on_ticket_update !== null && row.push_on_ticket_update !== undefined) {
            json.push_on_ticket_update = parseStrictBoolean(row.push_on_ticket_update, true);
        }
    }

    try {
        json.payment_gateway = json.payment_gateway || {};
        json.payment_gateway.tripay = json.payment_gateway.tripay || {};
        if (typeof json.payment_gateway.tripay.base_url === 'undefined') {
            json.payment_gateway.tripay.base_url = '';
        }
    } catch (_) { }

    if (typeof json.technicianPortalOtp === 'undefined') {
        json.technicianPortalOtp = true;
    }

    delete json.admin_username;
    delete json.admin_password;
    delete json.admin_phone_number;
    delete json.customer_otp_enabled;

    const redacted = redactSensitiveObject(json);
    return secretManager.maskSettingsForFrontend(redacted);
}

// GET: Ambil semua setting (ter-redact untuk rahasia/API key/password)
router.get('/data', async (req, res) => {
    try {
        res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate, max-age=0');
        res.setHeader('Pragma', 'no-cache');
        res.setHeader('Expires', '0');
        const snapshot = await buildFrontendSettingsSnapshot();
        res.json(snapshot);
    } catch (e) {
        res.status(500).json({ error: 'Format settings.json tidak valid' });
    }
});

// GET: Securely serve Donation QR image from config with fallback to public
router.get('/donation-qr', (req, res) => {
    try {
        const configPath = path.join(__dirname, '../config/qr-donasi.jpg');
        const publicPath = path.join(__dirname, '../public/img/qr-donasi.jpg');
        const filePath = fs.existsSync(configPath) ? configPath : publicPath;

        if (!fs.existsSync(filePath)) {
            return res.status(404).send('QR image not found');
        }

        // Simple content-type based on extension (jpg)
        res.setHeader('Cache-Control', 'no-cache');
        res.type('jpg');
        fs.createReadStream(filePath).pipe(res);
    } catch (e) {
        logger.error('Error serving donation QR:', e);
        res.status(500).send('Failed to load QR image');
    }
});

// POST: Simpan perubahan setting
router.post('/save', async (req, res) => {
    try {
        res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate, max-age=0');
        const newSettings = req.body;

        // Validasi input
        if (!newSettings || typeof newSettings !== 'object' || Array.isArray(newSettings)) {
            return res.status(400).json({
                success: false,
                error: 'Data pengaturan tidak valid'
            });
        }

        // Baca settings lama dari sumber kanonik
        clearSettingsCache();
        let oldSettings = {};
        try {
            oldSettings = getSettingsWithCache();
        } catch (e) {
            console.warn('Gagal membaca settings.json lama, menggunakan default:', e.message);
            oldSettings = {
                user_auth_mode: 'mikrotik',
                logo_filename: 'logo.png'
            };
        }

        // Merge: field baru overwrite field lama, field lama yang tidak ada di form tetap dipertahankan
        const mergedSettings = JSON.parse(JSON.stringify(oldSettings));

        console.log(`[SETTINGS] Saving ${Object.keys(newSettings).length} settings. Keys:`, Object.keys(newSettings));

        const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype', 'admin_username', 'admin_password', 'admin_phone_number']);
        const updatedKeys = [];
        const updatedSecretKeys = [];

        for (const [rawKey, value] of Object.entries(newSettings)) {
            const key = rawKey === 'customer_otp_enabled' ? 'customerPortalOtp' : rawKey;
            if (!key || FORBIDDEN_KEYS.has(key) || secretManager.isMaskedSecretValue(value)) {
                continue;
            }
            updatedKeys.push(key);
            if (secretManager.isManagedSecretKey(key)) {
                updatedSecretKeys.push(key);
                if (value === '') {
                    secretManager.updateManagedSecret(key, '');
                }
            }

            if (key.includes('.')) {
                const parts = key.split('.');
                if (parts.some(p => !p || FORBIDDEN_KEYS.has(p))) {
                    continue;
                }
                if (shouldStayFlatKey(key)) {
                    mergedSettings[key] = value;
                } else {
                    let current = mergedSettings;
                    if (Object.prototype.hasOwnProperty.call(mergedSettings, key)) {
                        delete mergedSettings[key];
                    }
                    for (let i = 0; i < parts.length - 1; i++) {
                        const part = parts[i];
                        if (!Object.prototype.hasOwnProperty.call(current, part) || !current[part] || typeof current[part] !== 'object' || Array.isArray(current[part])) {
                            current[part] = {};
                        }
                        current = current[part];
                    }
                    current[parts[parts.length - 1]] = value;
                }
            } else {
                mergedSettings[key] = value;
            }
        }

        // Pastikan user_auth_mode selalu ada
        if (!('user_auth_mode' in mergedSettings)) {
            mergedSettings.user_auth_mode = 'mikrotik';
        }

        // Normalisasi rekursif seluruh boolean (termasuk nested objek) dan hapus duplikasi flat/nested
        const sanitizedSettings = normalizeSettingsStructure(mergedSettings);

        // Handle Web Push settings in database HANYA jika field terkait dikirim pada payload ini
        const PUSH_KEYS = ['push_on_new_invoice', 'push_on_payment_success', 'push_on_ticket_update'];
        const submittedPushKeys = PUSH_KEYS.filter((k) => Object.prototype.hasOwnProperty.call(newSettings, k));
        if (submittedPushKeys.length > 0) {
            const db = require('../services/database');
            const existingRow = await new Promise((resolve) => {
                db.get('SELECT id, push_on_new_invoice, push_on_payment_success, push_on_ticket_update FROM web_settings LIMIT 1', (err, r) => resolve(!err && r ? r : null));
            });

            const resolvedPush = {};
            for (const pk of PUSH_KEYS) {
                if (Object.prototype.hasOwnProperty.call(newSettings, pk)) {
                    resolvedPush[pk] = parseStrictBoolean(newSettings[pk], false);
                } else if (existingRow && existingRow[pk] !== null && existingRow[pk] !== undefined) {
                    resolvedPush[pk] = parseStrictBoolean(existingRow[pk], true);
                } else {
                    resolvedPush[pk] = parseStrictBoolean(sanitizedSettings[pk], true);
                }
                sanitizedSettings[pk] = resolvedPush[pk];
            }

            if (existingRow) {
                await new Promise((resolve, reject) => {
                    db.run(
                        `UPDATE web_settings SET push_on_new_invoice = ?, push_on_payment_success = ?, push_on_ticket_update = ? WHERE id = ?`,
                        [resolvedPush.push_on_new_invoice ? 1 : 0, resolvedPush.push_on_payment_success ? 1 : 0, resolvedPush.push_on_ticket_update ? 1 : 0, existingRow.id],
                        (err) => (err ? reject(err) : resolve())
                    );
                });
            } else {
                await new Promise((resolve, reject) => {
                    db.run(
                        `INSERT INTO web_settings (id, push_on_new_invoice, push_on_payment_success, push_on_ticket_update) VALUES (1, ?, ?, ?)`,
                        [resolvedPush.push_on_new_invoice ? 1 : 0, resolvedPush.push_on_payment_success ? 1 : 0, resolvedPush.push_on_ticket_update ? 1 : 0],
                        (err) => (err ? reject(err) : resolve())
                    );
                });
            }
        }

        // Pisahkan secret ke managed store/.env sebelum menulis non-secret ke settings.json secara atomik
        const diskSafeSettings = secretManager.extractAndSanitizeSettingsForDisk(sanitizedSettings);
        writeSettingsFileAtomicSync(diskSafeSettings);
        clearSettingsCache();

        // Reload scheduler otomatis jika field penjadwalan/otomasi berubah
        const hasScheduleChange = updatedKeys.some((k) =>
            k.startsWith('auto_suspension') ||
            k.startsWith('auto_restoration') ||
            k.startsWith('billing_') ||
            k.startsWith('sch_') ||
            k === 'broadcast_auto_enabled'
        );
        if (hasScheduleChange) {
            try {
                const invoiceScheduler = require('../config/scheduler');
                invoiceScheduler.reloadStaticSchedules();
                invoiceScheduler.reloadDynamicSchedules();
            } catch (schedErr) {
                logger.warn('Gagal reload scheduler setelah simpan settings:', schedErr.message);
            }
        }

        // Audit log perubahan konfigurasi & secret tanpa membocorkan nilai secret
        try {
            await auditService.logAdminAction(
                req,
                'UPDATE',
                'CONFIGURATION',
                'GENERAL_SETTINGS',
                `Menyimpan pengaturan sistem (${newSettings.active_section_identifier || 'umum'})`,
                {
                    afterData: {
                        section: newSettings.active_section_identifier || 'umum',
                        updatedKeysCount: updatedKeys.length,
                        updatedSecretKeys
                    }
                }
            );
        } catch (_) { }

        const missing = [];
        if (!diskSafeSettings.server_port) missing.push('server_port');
        if (!diskSafeSettings.server_host) missing.push('server_host');

        // --- RECONNECT WHATSAPP IF PROVIDER/CONNECTION KEY CHANGED ---
        const waConnectionKeys = [
            'whatsapp_provider',
            'whatsapp_session_path',
            'whatsapp_phone_number_id',
            'whatsapp_meta_api_key',
            'whatsapp_meta_webhook_url',
            'whatsapp_meta_verify_token',
            'whatsapp_dual_mode',
            'wablas',
            'meta_api'
        ];
        const hasWhatsAppChange = Object.keys(newSettings).some(k =>
            waConnectionKeys.some(targetKey => k === targetKey || k.startsWith(`${targetKey}.`))
        );

        if (hasWhatsAppChange) {
            try {
                const { reconnectWhatsApp } = require('../config/whatsapp');
                reconnectWhatsApp().catch(err => console.error('[WHATSAPP] Reconnect error:', err));
            } catch (e) {
                console.error('[WHATSAPP] Could not trigger reconnect:', e);
            }
        }

        // Hot-reload payment gateways so changes apply without restart
        try {
            const billingManager = require('../config/billing');
            billingManager.reloadPaymentGateway();
        } catch (e) {
            logger.warn('Gagal reload payment gateway setelah simpan settings:', e.message);
        }

        // Clear hasil validasi konfigurasi lama dari session
        if (req.session && req.session.configValidation) {
            delete req.session.configValidation;
        }

        const confirmedSettings = await buildFrontendSettingsSnapshot();

        res.json({
            success: true,
            message: 'Pengaturan berhasil disimpan! Hasil validasi konfigurasi akan di-update saat kembali ke dashboard.',
            missingFields: missing,
            settings: confirmedSettings
        });

    } catch (error) {
        console.error('Error dalam route /save:', error);
        res.status(500).json({
            success: false,
            error: 'Terjadi kesalahan saat menyimpan pengaturan: ' + error.message
        });
    }
});

// GET: Download Database Backup
router.get('/database/backup', async (req, res) => {
    try {
        const backupManager = require('../config/backupManager');
        const result = await backupManager.generateBackup();

        res.download(result.path, result.filename, (err) => {
            if (err) {
                logger.error('Error sending backup file:', err);
                if (!res.headersSent) res.status(500).send('Gagal download file');
            }
        });
    } catch (error) {
        logger.error('Database backup error:', error);
        res.status(500).send('Gagal membuat backup: ' + error.message);
    }
});

// GET: Download Separate Logs Database Backup (logs.db)
router.get('/database/backup-logs', async (req, res) => {
    try {
        const rawDb = require('../services/database');
        const logsDbPath = rawDb.logsDbPath || path.resolve(__dirname, '../data/logs.db');
        if (!fs.existsSync(logsDbPath)) {
            return res.status(404).send('File logs.db belum tersedia.');
        }

        await new Promise((resolve) => rawDb.run('PRAGMA logs_db.wal_checkpoint(TRUNCATE)', () => resolve()));

        const tmpDir = path.resolve(__dirname, '../tmp/backups');
        if (!fs.existsSync(tmpDir)) fs.mkdirSync(tmpDir, { recursive: true });
        const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
        const filename = `logs-backup-${stamp}.db`;
        const snapshotPath = path.join(tmpDir, filename);
        fs.copyFileSync(logsDbPath, snapshotPath);

        res.download(snapshotPath, filename, (err) => {
            try { if (fs.existsSync(snapshotPath)) fs.unlinkSync(snapshotPath); } catch (_) {}
            if (err) {
                logger.error('Error sending logs.db backup file:', err);
                if (!res.headersSent) res.status(500).send('Gagal download file logs.db');
            }
        });
    } catch (error) {
        logger.error('Logs database backup error:', error);
        res.status(500).send('Gagal membuat backup logs.db: ' + error.message);
    }
});

// POST: Restore Database
router.post('/database/restore', uploadDatabase.single('backup'), async (req, res) => {
    try {
        if (!req.file) {
            return res.status(400).json({ error: 'Tidak ada file yang diunggah' });
        }

        const backupManager = require('../config/backupManager');
        await backupManager.restoreBackup(req.file.path);

        // Clean up temp file
        try {
            const fs = require('fs');
            fs.unlinkSync(req.file.path);
        } catch (e) { }

        res.json({ success: true, message: 'Database restored successfully' });
    } catch (error) {
        logger.error('Database restore error:', error);
        res.status(500).json({ error: 'Gagal restore database: ' + error.message });
    }
});

// POST: Test Telegram Message
router.post('/telegram/test', async (req, res) => {
    try {
        const { chatId, token } = req.body;
        if (!chatId) return res.status(400).json({ error: 'Chat ID diperlukan' });

        const telegramBot = require('../config/telegramBot');
        const { Telegraf } = require('telegraf');
        const { getSetting } = require('../config/settingsManager');

        // Try using the running bot first
        if (telegramBot.bot && telegramBot.isRunning) {
            await telegramBot.bot.telegram.sendMessage(chatId, '✅ Ini adalah pesan test dari sistem MEDIATECH DIGITAL-BILLING.');
            return res.json({ success: true });
        }

        // Bot not running — try sending directly with token from request (if not masked) or saved settings
        const botToken = (token && !secretManager.isMaskedSecretValue(token)) ? token : getSetting('telegram_bot.bot_token', '');
        if (!botToken || botToken === 'YOUR_BOT_TOKEN_HERE') {
            return res.status(500).json({ error: 'Bot belum aktif dan token tidak ditemukan. Simpan dulu pengaturan bot, lalu coba lagi.' });
        }

        // Create a temporary Telegraf instance just for sending the test message
        const tempBot = new Telegraf(botToken);
        await tempBot.telegram.sendMessage(chatId, '✅ Ini adalah pesan test dari sistem MEDIATECH DIGITAL-BILLING.');
        res.json({ success: true });
    } catch (error) {
        logger.error('Error sending test telegram message:', error);
        res.status(500).json({ error: error.message });
    }
});

// POST: Save Interval Settings
router.post('/save-intervals', (req, res) => {
    try {
        const intervalData = req.body;

        // Validasi input
        if (!intervalData || typeof intervalData !== 'object') {
            return res.status(400).json({
                success: false,
                error: 'Data interval tidak valid'
            });
        }

        // Validasi field yang diperlukan
        const requiredFields = [
            'rx_power_warning_interval_hours',
            'rxpower_recap_interval_hours',
            'offline_notification_interval_hours'
        ];

        for (const field of requiredFields) {
            if (!intervalData[field]) {
                return res.status(400).json({
                    success: false,
                    error: `Field ${field} harus diisi`
                });
            }
        }

        // Validasi nilai jam
        const hoursFields = [
            'rx_power_warning_interval_hours',
            'rxpower_recap_interval_hours',
            'offline_notification_interval_hours'
        ];

        for (const field of hoursFields) {
            const value = parseInt(intervalData[field]);
            if (isNaN(value) || value < 1 || value > 168) { // 1 jam - 7 hari
                return res.status(400).json({
                    success: false,
                    error: `${field} harus berupa nilai jam valid (1-168 jam)`
                });
            }
        }

        // Konversi jam ke millisecond
        const rxPowerWarningMs = parseInt(intervalData.rx_power_warning_interval_hours) * 60 * 60 * 1000;
        const rxPowerRecapMs = parseInt(intervalData.rxpower_recap_interval_hours) * 60 * 60 * 1000;
        const offlineNotifMs = parseInt(intervalData.offline_notification_interval_hours) * 60 * 60 * 1000;

        // Update intervalData dengan nilai millisecond
        intervalData.rx_power_warning_interval = rxPowerWarningMs.toString();
        intervalData.rxpower_recap_interval = rxPowerRecapMs.toString();
        intervalData.offline_notification_interval = offlineNotifMs.toString();

        // Baca settings lama
        let oldSettings = {};
        try {
            oldSettings = getSettingsWithCache();
        } catch (e) {
            console.warn('Gagal membaca settings.json lama, menggunakan default:', e.message);
            oldSettings = {};
        }

        // Merge dengan settings lama & tulis versi aman ke disk
        const mergedSettings = secretManager.extractAndSanitizeSettingsForDisk({ ...oldSettings, ...intervalData });

        // Tulis ke file
        fs.writeFileSync(settingsPath, JSON.stringify(mergedSettings, null, 2));
        clearSettingsCache();

        // Log perubahan
        logger.info('Interval settings updated via web interface', {
            rx_power_warning_interval_hours: intervalData.rx_power_warning_interval_hours,
            rxpower_recap_interval_hours: intervalData.rxpower_recap_interval_hours,
            offline_notification_interval_hours: intervalData.offline_notification_interval_hours
        });

        // Restart interval monitoring dengan pengaturan baru
        try {
            const intervalManager = require('../config/intervalManager');
            intervalManager.restartAll();
            logger.info('All monitoring intervals restarted with new settings');
        } catch (error) {
            logger.error('Error restarting intervals:', error.message);
            // Tidak menghentikan response karena settings sudah tersimpan
        }

        res.json({
            success: true,
            message: 'Pengaturan interval berhasil disimpan dan diterapkan tanpa restart aplikasi',
            data: {
                rx_power_warning_interval_hours: intervalData.rx_power_warning_interval_hours,
                rxpower_recap_interval_hours: intervalData.rxpower_recap_interval_hours,
                offline_notification_interval_hours: intervalData.offline_notification_interval_hours
            }
        });

    } catch (error) {
        console.error('Error dalam route /save-intervals:', error);
        res.status(500).json({
            success: false,
            error: 'Terjadi kesalahan saat menyimpan pengaturan interval: ' + error.message
        });
    }
});

// GET: Get interval status
router.get('/interval-status', (req, res) => {
    try {
        const intervalManager = require('../config/intervalManager');
        const status = intervalManager.getStatus();
        const settings = intervalManager.getCurrentSettings();

        res.json({
            success: true,
            status: status,
            settings: settings
        });
    } catch (error) {
        res.status(500).json({
            success: false,
            error: 'Error getting interval status: ' + error.message
        });
    }
});

// POST: Upload Logo
router.post('/upload-logo', upload.single('logo'), (req, res) => {
    try {
        if (!req.file) {
            return res.status(400).json({
                success: false,
                error: 'Tidak ada file yang diupload'
            });
        }

        // Dapatkan nama file yang sudah disimpan (akan selalu 'logo' + ekstensi)
        const filename = req.file.filename;
        const filePath = req.file.path;

        // Verifikasi file berhasil disimpan
        if (!fs.existsSync(filePath)) {
            return res.status(500).json({
                success: false,
                error: 'File gagal disimpan'
            });
        }

        // Baca settings.json
        let settings = {};

        try {
            settings = getSettingsWithCache();
        } catch (err) {
            console.error('Gagal membaca settings.json:', err);
            return res.status(500).json({
                success: false,
                error: 'Gagal membaca pengaturan'
            });
        }

        // Hapus file logo lama jika ada (aman terhadap traversal)
        if (settings.logo_filename && settings.logo_filename !== filename) {
            const { safePathResolve } = require('../utils/securityConfig');
            const imgDir = path.resolve(__dirname, '../public/img');
            const oldLogoPath = safePathResolve(imgDir, path.basename(String(settings.logo_filename)));
            if (oldLogoPath && fs.existsSync(oldLogoPath)) {
                try {
                    fs.unlinkSync(oldLogoPath);
                    console.log('Logo lama dihapus:', oldLogoPath);
                } catch (err) {
                    console.error('Gagal menghapus logo lama:', err);
                }
            }
        }

        // Update settings.json (disk-safe, tanpa membocorkan secret runtime)
        settings.logo_filename = filename;
        const diskSafeLogoSettings = secretManager.extractAndSanitizeSettingsForDisk(settings);

        try {
            fs.writeFileSync(settingsPath, JSON.stringify(diskSafeLogoSettings, null, 2));
            clearSettingsCache();
            console.log('Settings.json berhasil diupdate dengan logo baru:', filename);
        } catch (err) {
            console.error('Gagal menyimpan settings.json:', err);
            return res.status(500).json({
                success: false,
                error: 'Gagal menyimpan pengaturan'
            });
        }

        res.json({
            success: true,
            filename: filename,
            message: 'Logo berhasil diupload dan disimpan'
        });

    } catch (error) {
        console.error('Error saat upload logo:', error);
        res.status(500).json({
            success: false,
            error: 'Terjadi kesalahan saat mengupload logo: ' + error.message
        });
    }
});

// POST: Upload Logo Sidebar (ikon persegi 1:1 khusus header sidebar)
router.post('/upload-sidebar-logo', uploadSidebarLogo.single('sidebar_logo'), (req, res) => {
    try {
        if (!req.file) {
            return res.status(400).json({
                success: false,
                error: 'Tidak ada file yang diupload'
            });
        }

        const filename = req.file.filename;
        const filePath = req.file.path;

        if (!fs.existsSync(filePath)) {
            return res.status(500).json({
                success: false,
                error: 'File gagal disimpan'
            });
        }

        let settings = {};
        try {
            settings = getSettingsWithCache();
        } catch (err) {
            console.error('Gagal membaca settings.json:', err);
            return res.status(500).json({
                success: false,
                error: 'Gagal membaca pengaturan'
            });
        }

        // Hapus logo sidebar lama jika beda nama dan bukan logo utama
        if (settings.sidebar_logo_filename && settings.sidebar_logo_filename !== filename && settings.sidebar_logo_filename !== settings.logo_filename) {
            const { safePathResolve } = require('../utils/securityConfig');
            const imgDir = path.resolve(__dirname, '../public/img');
            const oldLogoPath = safePathResolve(imgDir, path.basename(String(settings.sidebar_logo_filename)));
            if (oldLogoPath && fs.existsSync(oldLogoPath)) {
                try {
                    fs.unlinkSync(oldLogoPath);
                } catch (err) {
                    console.error('Gagal menghapus logo sidebar lama:', err);
                }
            }
        }

        settings.sidebar_logo_filename = filename;
        const diskSafeSettings = secretManager.extractAndSanitizeSettingsForDisk(settings);

        try {
            fs.writeFileSync(settingsPath, JSON.stringify(diskSafeSettings, null, 2));
            clearSettingsCache();
        } catch (err) {
            console.error('Gagal menyimpan settings.json:', err);
            return res.status(500).json({
                success: false,
                error: 'Gagal menyimpan pengaturan'
            });
        }

        res.json({
            success: true,
            filename: filename,
            message: 'Logo sidebar berhasil diupload dan disimpan'
        });
    } catch (error) {
        console.error('Error saat upload logo sidebar:', error);
        res.status(500).json({
            success: false,
            error: 'Terjadi kesalahan saat mengupload logo sidebar: ' + error.message
        });
    }
});

// POST: Reset Logo Sidebar ke ikon default
router.post('/reset-sidebar-logo', (req, res) => {
    try {
        let settings = getSettingsWithCache() || {};
        if (settings.sidebar_logo_filename && settings.sidebar_logo_filename !== settings.logo_filename) {
            const { safePathResolve } = require('../utils/securityConfig');
            const imgDir = path.resolve(__dirname, '../public/img');
            const oldLogoPath = safePathResolve(imgDir, path.basename(String(settings.sidebar_logo_filename)));
            if (oldLogoPath && fs.existsSync(oldLogoPath)) {
                try { fs.unlinkSync(oldLogoPath); } catch (_) {}
            }
        }
        settings.sidebar_logo_filename = '';
        const diskSafeSettings = secretManager.extractAndSanitizeSettingsForDisk(settings);
        fs.writeFileSync(settingsPath, JSON.stringify(diskSafeSettings, null, 2));
        clearSettingsCache();
        res.json({ success: true, message: 'Logo sidebar dikembalikan ke ikon default' });
    } catch (error) {
        console.error('Error saat reset logo sidebar:', error);
        res.status(500).json({ success: false, error: 'Gagal mereset logo sidebar: ' + error.message });
    }
});

// Error handler untuk multer
router.use((error, req, res, next) => {
    if (error instanceof multer.MulterError) {
        if (error.code === 'LIMIT_FILE_SIZE') {
            return res.status(400).json({
                success: false,
                error: 'Ukuran file terlalu besar. Maksimal 2MB.'
            });
        }
        return res.status(400).json({
            success: false,
            error: 'Error upload file: ' + error.message
        });
    }

    if (error) {
        return res.status(400).json({
            success: false,
            error: error.message
        });
    }

    next();
});

// GET: Status WhatsApp (lengkap dengan state kanonik, heartbeat, antrean, worker & riwayat reconnect)
router.get('/wa-status', async (req, res) => {
    try {
        const { getWhatsAppStatus } = require('../config/whatsapp');
        const waQueue = require('../services/whatsappOutboundQueue');
        const status = getWhatsAppStatus();
        const [queue, reconnectHistory] = await Promise.all([
            waQueue.getQueueStats().catch(() => ({ pending: 0, processing: 0, retrying: 0, total: 0, worker: { id: '-', running: false } })),
            waQueue.getSessionEvents(12).catch(() => [])
        ]);

        // Pastikan QR code dalam format yang benar
        let qrCode = null;
        if (status.qrCode) {
            qrCode = status.qrCode;
        } else if (status.qr) {
            qrCode = status.qr;
        }

        res.json({
            connected: status.connected || false,
            state: status.state || (status.connected ? 'CONNECTED' : 'DISCONNECTED'),
            qr: qrCode,
            qrDataUrl: status.qrDataUrl || null,
            phoneNumber: status.phoneNumber || null,
            status: status.status || 'disconnected',
            provider: status.provider || 'baileys',
            connectedSince: status.connectedSince || null,
            lastConnectedAt: status.lastConnectedAt || status.connectedSince || null,
            lastDisconnectAt: status.lastDisconnectAt || null,
            lastHeartbeatAt: status.lastHeartbeatAt || null,
            heartbeatOk: status.heartbeatOk ?? null,
            socketOpen: status.socketOpen ?? status.connected ?? false,
            lastError: status.lastError || null,
            lastStatusCode: status.lastStatusCode ?? null,
            reconnectAttempt: status.reconnectAttempt || 0,
            nextRetryInMs: status.nextRetryInMs ?? null,
            queue,
            worker: queue.worker,
            reconnectHistory
        });
    } catch (e) {
        console.error('Error getting WhatsApp status:', e);
        res.status(500).json({
            connected: false,
            qr: null,
            qrDataUrl: null,
            error: e.message
        });
    }
});

// POST: Refresh koneksi / QR WhatsApp TANPA menghapus sesi valid
router.post('/wa-refresh', async (req, res) => {
    try {
        const { reconnectWhatsApp } = require('../config/whatsapp');
        const result = await reconnectWhatsApp();

        setTimeout(() => {
            res.json({
                success: result?.success !== false,
                message: 'Memperbarui koneksi dan QR WhatsApp (sesi yang ada tetap dipertahankan).'
            });
        }, 500);
    } catch (e) {
        console.error('Error refreshing WhatsApp connection:', e);
        res.status(500).json({
            success: false,
            error: e.message
        });
    }
});

// POST: Hubungkan WhatsApp (tanpa menghapus sesi)
router.post('/wa-connect', async (req, res) => {
    try {
        const { reconnectWhatsApp } = require('../config/whatsapp');
        const result = await reconnectWhatsApp();
        res.json(result);
    } catch (e) {
        console.error('Error connecting WhatsApp:', e);
        res.status(500).json({
            success: false,
            error: e.message
        });
    }
});

// POST: Putuskan koneksi WhatsApp sementara (tanpa menghapus sesi)
router.post('/wa-disconnect', async (req, res) => {
    try {
        const { disconnectWhatsApp } = require('../config/whatsapp');
        const result = await disconnectWhatsApp();
        res.json(result);
    } catch (e) {
        console.error('Error disconnecting WhatsApp:', e);
        res.status(500).json({
            success: false,
            error: e.message
        });
    }
});

// POST: Hapus sesi WhatsApp
router.post('/wa-delete', async (req, res) => {
    try {
        const { deleteWhatsAppSession } = require('../config/whatsapp');
        await deleteWhatsAppSession();
        res.json({
            success: true,
            message: 'Sesi WhatsApp telah dihapus. Silakan pindai QR code baru untuk terhubung kembali.'
        });
    } catch (e) {
        console.error('Error deleting WhatsApp session:', e);
        res.status(500).json({
            success: false,
            error: e.message
        });
    }
});

// Backup database - Create 3 files: .db, .db-wal, .db-shm
router.post('/backup', async (req, res) => {
    const sqlite3 = require('sqlite3').verbose();

    try {
        const dbPath = path.join(__dirname, '../data/billing.db');
        const backupPath = path.join(__dirname, '../data/backup');

        // Buat direktori backup jika belum ada
        if (!fs.existsSync(backupPath)) {
            fs.mkdirSync(backupPath, { recursive: true });
        }

        const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
        const backupBaseName = `billing_backup_${timestamp}`;
        const backupFile = path.join(backupPath, `${backupBaseName}.db`);
        const backupWalFile = path.join(backupPath, `${backupBaseName}.db-wal`);
        const backupShmFile = path.join(backupPath, `${backupBaseName}.db-shm`);

        // Open database connection
        const db = new sqlite3.Database(dbPath);

        try {
            // 1. WAL Checkpoint untuk memastikan data konsisten sebelum backup
            logger.info('Performing WAL checkpoint before backup...');
            await new Promise((resolve, reject) => {
                db.run('PRAGMA wal_checkpoint(FULL)', (err) => {
                    if (err) {
                        logger.warn('WAL checkpoint warning:', err.message);
                        // Don't reject, continue with backup
                        resolve();
                    } else {
                        resolve();
                    }
                });
            });

            // 2. Close database connection
            await new Promise((resolve, reject) => {
                db.close((err) => {
                    if (err) reject(err);
                    else resolve();
                });
            });

            // 3. Copy database file (.db)
            logger.info(`Copying database file: ${backupFile}`);
            fs.copyFileSync(dbPath, backupFile);

            // 4. Copy WAL file (.db-wal) jika ada
            const walFile = dbPath + '-wal';
            if (fs.existsSync(walFile)) {
                logger.info(`Copying WAL file: ${backupWalFile}`);
                fs.copyFileSync(walFile, backupWalFile);
            }

            // 5. Copy SHM file (.db-shm) jika ada
            const shmFile = dbPath + '-shm';
            if (fs.existsSync(shmFile)) {
                logger.info(`Copying SHM file: ${backupShmFile}`);
                fs.copyFileSync(shmFile, backupShmFile);
            }

            // 6. Hitung total size
            let totalSize = fs.statSync(backupFile).size;
            if (fs.existsSync(backupWalFile)) {
                totalSize += fs.statSync(backupWalFile).size;
            }
            if (fs.existsSync(backupShmFile)) {
                totalSize += fs.statSync(backupShmFile).size;
            }

            const backupFiles = [path.basename(backupFile)];
            if (fs.existsSync(backupWalFile)) backupFiles.push(path.basename(backupWalFile));
            if (fs.existsSync(backupShmFile)) backupFiles.push(path.basename(backupShmFile));

            logger.info(`Database backup created successfully: ${backupBaseName} (${backupFiles.length} files)`);

            res.json({
                success: true,
                message: `Database backup berhasil dibuat (${backupFiles.length} files: .db, .db-wal, .db-shm)`,
                backup_file: path.basename(backupFile),
                backup_base: backupBaseName,
                backup_files: backupFiles,
                total_size: totalSize
            });

        } catch (dbError) {
            // Ensure database is closed even on error
            try {
                db.close();
            } catch (closeErr) {
                logger.error('Error closing database:', closeErr);
            }
            throw dbError;
        }

    } catch (error) {
        logger.error('Error creating backup:', error);
        res.status(500).json({
            success: false,
            message: 'Error creating backup: ' + error.message,
            error: error.message
        });
    }
});

// Restore database - Restore hanya data pelanggan, paket billing, dan ODP management
router.post('/restore', async (req, res) => {
    const sqlite3 = require('sqlite3').verbose();

    try {
        const { backup_file: backupFilename } = req.body;
        const { safePathResolve } = require('../utils/securityConfig');
        const safeName = typeof backupFilename === 'string' ? path.basename(backupFilename) : '';

        if (!safeName || safeName !== backupFilename || !/^[a-zA-Z0-9._-]+\.(db|sqlite)$/i.test(safeName)) {
            return res.status(400).json({
                success: false,
                message: 'Nama file backup tidak valid'
            });
        }

        const backupDir = path.resolve(__dirname, '../data/backup');
        const dbPath = path.join(__dirname, '../data/billing.db');
        const backupPath = safePathResolve(backupDir, safeName);

        // Validasi file backup exists
        if (!backupPath || !fs.existsSync(backupPath)) {
            return res.status(400).json({
                success: false,
                message: 'File backup tidak ditemukan'
            });
        }

        // Backup database saat ini sebelum restore
        const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
        const currentBackup = path.join(backupDir, `pre_restore_${timestamp}.db`);
        fs.copyFileSync(dbPath, currentBackup);

        logger.info(`Starting selective restore from: ${safeName}`);

        // Cek apakah ada file WAL dan SHM untuk backup
        const backupBaseName = safeName.replace(/\.(db|sqlite)$/i, '');
        const backupWalPath = safePathResolve(backupDir, `${backupBaseName}.db-wal`);
        const backupShmPath = safePathResolve(backupDir, `${backupBaseName}.db-shm`);

        // Buat temporary database untuk merge WAL jika ada
        const tempDbPath = path.join(__dirname, '../data/backup', `temp_restore_${timestamp}.db`);
        const tempWalPath = tempDbPath + '-wal';
        const tempShmPath = tempDbPath + '-shm';

        // Copy backup database ke temporary location
        fs.copyFileSync(backupPath, tempDbPath);

        // Copy WAL dan SHM files jika ada
        if (fs.existsSync(backupWalPath)) {
            logger.info('WAL file ditemukan, akan di-merge ke database');
            fs.copyFileSync(backupWalPath, tempWalPath);
        }
        if (fs.existsSync(backupShmPath)) {
            fs.copyFileSync(backupShmPath, tempShmPath);
        }

        // Buka temporary database untuk merge WAL
        const tempDb = new sqlite3.Database(tempDbPath);

        try {
            // Lakukan WAL checkpoint untuk merge data dari WAL ke database utama
            if (fs.existsSync(tempWalPath)) {
                logger.info('Melakukan WAL checkpoint untuk merge data...');
                await new Promise((resolve, reject) => {
                    tempDb.run('PRAGMA wal_checkpoint(FULL)', (err) => {
                        if (err) {
                            logger.warn('WAL checkpoint warning:', err.message);
                            // Continue even if checkpoint fails
                            resolve();
                        } else {
                            resolve();
                        }
                    });
                });
            }

            // Tutup temporary database
            await new Promise((resolve, reject) => {
                tempDb.close((err) => {
                    if (err) reject(err);
                    else resolve();
                });
            });

            // Buka database backup yang sudah di-merge (gunakan temporary database)
            const backupDb = new sqlite3.Database(tempDbPath);
            const activeDb = new sqlite3.Database(dbPath);

            // Daftar tabel yang akan di-restore
            const tablesToRestore = [
                'packages',      // Paket billing
                'customers',     // Pelanggan
                'odps',          // ODP management
                'cable_routes',  // ODP management - cable routes
                'network_segments' // ODP management - network segments
            ];

            const restoreResults = {};

            // Restore setiap tabel
            for (const tableName of tablesToRestore) {
                try {
                    // Cek apakah tabel ada di backup database
                    const tableExists = await new Promise((resolve, reject) => {
                        backupDb.get(
                            "SELECT name FROM sqlite_master WHERE type='table' AND name=?",
                            [tableName],
                            (err, row) => {
                                if (err) reject(err);
                                else resolve(!!row);
                            }
                        );
                    });

                    if (!tableExists) {
                        logger.warn(`Table ${tableName} tidak ditemukan di backup database, dilewati`);
                        restoreResults[tableName] = { success: false, message: 'Tabel tidak ditemukan di backup' };
                        continue;
                    }

                    // Hapus data lama dari tabel aktif
                    await new Promise((resolve, reject) => {
                        activeDb.run(`DELETE FROM ${tableName}`, (err) => {
                            if (err) reject(err);
                            else resolve();
                        });
                    });

                    // Ambil semua data dari backup database
                    const backupData = await new Promise((resolve, reject) => {
                        backupDb.all(`SELECT * FROM ${tableName}`, [], (err, rows) => {
                            if (err) reject(err);
                            else resolve(rows || []);
                        });
                    });

                    if (backupData.length === 0) {
                        restoreResults[tableName] = { success: true, count: 0, message: 'Tidak ada data untuk di-restore' };
                        continue;
                    }

                    // Dapatkan kolom dari backup database
                    const backupColumns = await new Promise((resolve, reject) => {
                        backupDb.all(`PRAGMA table_info(${tableName})`, [], (err, rows) => {
                            if (err) reject(err);
                            else resolve(rows || []);
                        });
                    });

                    // Dapatkan kolom dari database aktif
                    const activeColumns = await new Promise((resolve, reject) => {
                        activeDb.all(`PRAGMA table_info(${tableName})`, [], (err, rows) => {
                            if (err) reject(err);
                            else resolve(rows || []);
                        });
                    });

                    // Buat set nama kolom dari database aktif untuk fast lookup
                    const activeColumnNames = new Set(activeColumns.map(col => col.name.toLowerCase()));

                    // Filter kolom: hanya gunakan kolom yang ada di kedua database
                    const commonColumns = backupColumns.filter(col =>
                        activeColumnNames.has(col.name.toLowerCase())
                    );

                    if (commonColumns.length === 0) {
                        logger.warn(`Tidak ada kolom yang sama antara backup dan database aktif untuk tabel ${tableName}`);
                        restoreResults[tableName] = {
                            success: false,
                            count: 0,
                            message: 'Tidak ada kolom yang kompatibel antara backup dan database aktif'
                        };
                        continue;
                    }

                    // Log kolom yang akan di-restore dan yang di-skip
                    const skippedColumns = backupColumns.filter(col =>
                        !activeColumnNames.has(col.name.toLowerCase())
                    );
                    if (skippedColumns.length > 0) {
                        logger.info(`Table ${tableName}: Skipping ${skippedColumns.length} columns not in active DB: ${skippedColumns.map(c => c.name).join(', ')}`);
                    }
                    logger.info(`Table ${tableName}: Restoring ${commonColumns.length} common columns: ${commonColumns.map(c => c.name).join(', ')}`);

                    const columnNames = commonColumns.map(col => col.name).join(', ');
                    const placeholders = commonColumns.map(() => '?').join(', ');

                    // Insert data ke database aktif
                    let insertedCount = 0;
                    let skippedCount = 0;

                    for (const row of backupData) {
                        try {
                            const values = commonColumns.map(col => {
                                // Handle NULL values
                                if (row[col.name] === null || row[col.name] === undefined) {
                                    return null;
                                }
                                return row[col.name];
                            });

                            await new Promise((resolve, reject) => {
                                activeDb.run(
                                    `INSERT OR REPLACE INTO ${tableName} (${columnNames}) VALUES (${placeholders})`,
                                    values,
                                    function (err) {
                                        if (err) reject(err);
                                        else {
                                            insertedCount++;
                                            resolve();
                                        }
                                    }
                                );
                            });
                        } catch (insertError) {
                            skippedCount++;
                            logger.warn(`Error inserting row into ${tableName}: ${insertError.message}`);
                            // Continue with next row
                        }
                    }

                    if (skippedCount > 0) {
                        logger.warn(`Table ${tableName}: Skipped ${skippedCount} rows due to errors`);
                    }

                    restoreResults[tableName] = {
                        success: true,
                        count: insertedCount,
                        message: `Berhasil restore ${insertedCount} data`
                    };

                    logger.info(`Table ${tableName}: Restored ${insertedCount} records`);

                } catch (tableError) {
                    logger.error(`Error restoring table ${tableName}:`, tableError);
                    restoreResults[tableName] = {
                        success: false,
                        message: tableError.message
                    };
                }
            }

            // Tutup koneksi database
            backupDb.close();
            activeDb.close();

            // Hapus temporary database files
            try {
                if (fs.existsSync(tempDbPath)) {
                    fs.unlinkSync(tempDbPath);
                }
                if (fs.existsSync(tempWalPath)) {
                    fs.unlinkSync(tempWalPath);
                }
                if (fs.existsSync(tempShmPath)) {
                    fs.unlinkSync(tempShmPath);
                }
            } catch (cleanupError) {
                logger.warn('Error cleaning up temporary files:', cleanupError.message);
            }

            const totalRestored = Object.values(restoreResults)
                .filter(r => r.success)
                .reduce((sum, r) => sum + (r.count || 0), 0);

            logger.info(`Database restore completed. Total records restored: ${totalRestored}`);

            // Log detail hasil restore
            Object.keys(restoreResults).forEach(tableName => {
                const result = restoreResults[tableName];
                logger.info(`Table ${tableName}: ${result.success ? 'SUCCESS' : 'FAILED'} - ${result.count || 0} records - ${result.message}`);
            });

            res.json({
                success: true,
                message: `Database berhasil di-restore. Total ${totalRestored} data telah di-restore dari tabel: packages, customers, odps, cable_routes, network_segments`,
                restored_file: backupFilename,
                results: restoreResults,
                total_restored: totalRestored
            });

        } catch (tempDbError) {
            // Ensure temp database is closed
            try {
                tempDb.close();
            } catch (e) {
                // Ignore
            }
            throw tempDbError;
        }

    } catch (error) {
        logger.error('Error restoring database:', error);
        res.status(500).json({
            success: false,
            message: 'Error restoring database: ' + error.message,
            error: error.message
        });
    }
});

// Get backup files list - Group 3 files (.db, .db-wal, .db-shm) as one backup set
router.get('/backups', async (req, res) => {
    try {
        const backupPath = path.join(__dirname, '../data/backup');

        if (!fs.existsSync(backupPath)) {
            return res.json({
                success: true,
                backups: []
            });
        }

        const allFiles = fs.readdirSync(backupPath);

        // Group files by base name (without extension)
        const backupGroups = {};

        for (const file of allFiles) {
            // Extract base name from files like:
            // billing_backup_TIMESTAMP.db -> billing_backup_TIMESTAMP
            // billing_backup_TIMESTAMP.db-wal -> billing_backup_TIMESTAMP
            // billing_backup_TIMESTAMP.db-shm -> billing_backup_TIMESTAMP
            let baseName = null;
            let fileType = null;

            if (file.endsWith('.db')) {
                baseName = file.replace(/\.db$/, '');
                fileType = 'db';
            } else if (file.endsWith('.db-wal')) {
                baseName = file.replace(/\.db-wal$/, '');
                fileType = 'wal';
            } else if (file.endsWith('.db-shm')) {
                baseName = file.replace(/\.db-shm$/, '');
                fileType = 'shm';
            }

            // Skip files that don't match backup pattern
            if (!baseName || !fileType) {
                continue;
            }

            // Initialize group if not exists
            if (!backupGroups[baseName]) {
                backupGroups[baseName] = {
                    base_name: baseName,
                    files: [],
                    total_size: 0,
                    created: null
                };
            }

            // Add file to group
            const filePath = path.join(backupPath, file);
            const stats = fs.statSync(filePath);
            backupGroups[baseName].files.push({
                filename: file,
                size: stats.size,
                type: fileType
            });
            backupGroups[baseName].total_size += stats.size;

            // Update created time (use oldest file time as backup creation time)
            if (!backupGroups[baseName].created || stats.birthtime < backupGroups[baseName].created) {
                backupGroups[baseName].created = stats.birthtime;
            }
        }

        // Convert to array and format
        const backups = Object.values(backupGroups)
            .filter(group => group.files.length > 0)
            .map(group => {
                // Find main .db file
                const dbFile = group.files.find(f => f.type === 'db');
                return {
                    filename: dbFile ? dbFile.filename : `${group.base_name}.db`,
                    base_name: group.base_name,
                    size: group.total_size,
                    created: group.created,
                    file_count: group.files.length,
                    files: group.files.map(f => ({
                        filename: f.filename,
                        size: f.size,
                        type: f.type
                    }))
                };
            })
            .sort((a, b) => new Date(b.created) - new Date(a.created));

        res.json({
            success: true,
            backups: backups
        });
    } catch (error) {
        res.status(500).json({
            success: false,
            message: 'Error getting backup files',
            error: error.message
        });
    }
});

// Get activity logs - Read from log files
router.get('/activity-logs', async (req, res) => {
    try {
        const page = Math.max(1, parseInt(req.query.page, 10) || 1);
        const limit = Math.min(200, Math.max(1, parseInt(req.query.limit, 10) || 50));
        const ALLOWED_LOG_TYPES = new Set(['info', 'error', 'warn', 'combined', 'exceptions', 'rejections', 'access']);
        const requestedTypes = req.query.types ? String(req.query.types).split(',').map(t => t.trim()) : ['info', 'error', 'warn'];
        const logTypes = requestedTypes.filter(t => ALLOWED_LOG_TYPES.has(t));
        if (logTypes.length === 0) {
            return res.status(400).json({ success: false, message: 'Tipe log tidak valid' });
        }

        const logsDir = path.resolve(__dirname, '../logs');
        const allLogs = [];

        // Baca dari setiap file log yang diizinkan
        for (const logType of logTypes) {
            const logFile = path.join(logsDir, `${logType}.log`);

            if (fs.existsSync(logFile)) {
                try {
                    // Read file content
                    const fileContent = fs.readFileSync(logFile, 'utf8');
                    let lines = fileContent.split('\n').filter(line => line.trim());

                    // Limit to last 5000 lines per file to avoid memory issues
                    if (lines.length > 5000) {
                        lines = lines.slice(-5000);
                        logger.warn(`Log file ${logFile} has ${lines.length} lines, limiting to last 5000`);
                    }

                    // Process lines - each line is a separate log entry
                    for (const line of lines) {
                        // Parse log format: [timestamp] [LEVEL] message
                        // Example: [2025-08-19T08:41:29.101Z] [INFO] Invoice scheduler initialized
                        const match = line.match(/^\[([^\]]+)\] \[([^\]]+)\] (.+)$/);

                        if (match) {
                            const [, timestamp, level, message] = match;

                            // Try to extract JSON data from message if present
                            let cleanMessage = message;
                            let data = null;

                            // Check if message contains JSON object
                            const jsonMatch = message.match(/\n(\{[\s\S]*\})$/);
                            if (jsonMatch) {
                                try {
                                    data = JSON.parse(jsonMatch[1]);
                                    // Remove JSON from message
                                    cleanMessage = message.replace(/\n\{[\s\S]*\}$/, '').trim();
                                } catch (e) {
                                    // Not valid JSON, keep original message
                                }
                            }

                            allLogs.push({
                                timestamp: timestamp,
                                level: level.toLowerCase(),
                                message: cleanMessage,
                                data: data,
                                type: logType,
                                created_at: timestamp
                            });
                        }
                    }
                } catch (fileError) {
                    logger.error(`Error reading log file ${logFile}:`, fileError);
                }
            }
        }

        // Sort by timestamp (newest first)
        allLogs.sort((a, b) => {
            const dateA = new Date(a.timestamp);
            const dateB = new Date(b.timestamp);
            return dateB - dateA;
        });

        // Paginate
        const startIndex = (page - 1) * limit;
        const endIndex = startIndex + limit;
        const paginatedLogs = allLogs.slice(startIndex, endIndex);

        // Format logs for display
        const formattedLogs = paginatedLogs.map(log => ({
            id: `${log.timestamp}-${log.type}-${Math.random()}`,
            created_at: log.timestamp,
            level: log.level,
            message: log.message,
            type: log.type,
            data: log.data
        }));

        res.json({
            success: true,
            logs: formattedLogs,
            total: allLogs.length,
            page: page,
            limit: limit,
            total_pages: Math.ceil(allLogs.length / limit)
        });

    } catch (error) {
        logger.error('Error getting activity logs:', error);
        res.status(500).json({
            success: false,
            message: 'Error getting activity logs: ' + error.message,
            logs: []
        });
    }
});

// Clear old activity logs
router.post('/clear-logs', async (req, res) => {
    try {
        const { days = 30 } = req.body;
        const logsDir = path.join(__dirname, '../logs');
        const cutoffDate = new Date();
        cutoffDate.setDate(cutoffDate.getDate() - days);

        const logTypes = ['info', 'error', 'warn', 'debug'];
        let clearedCount = 0;

        for (const logType of logTypes) {
            const logFile = path.join(logsDir, `${logType}.log`);

            if (fs.existsSync(logFile)) {
                try {
                    const fileContent = fs.readFileSync(logFile, 'utf8');
                    const lines = fileContent.split('\n');

                    // Filter logs that are newer than cutoff date
                    const filteredLines = lines.filter(line => {
                        if (!line.trim()) return false;

                        const match = line.match(/\[([^\]]+)\]/);
                        if (match) {
                            const logDate = new Date(match[1]);
                            return logDate >= cutoffDate;
                        }
                        return true; // Keep lines that don't match format
                    });

                    // Write filtered content back
                    fs.writeFileSync(logFile, filteredLines.join('\n'));
                    clearedCount += (lines.length - filteredLines.length);

                } catch (fileError) {
                    logger.error(`Error clearing log file ${logFile}:`, fileError);
                }
            }
        }

        logger.info(`Cleared ${clearedCount} old log entries (older than ${days} days)`);

        res.json({
            success: true,
            message: `Berhasil menghapus ${clearedCount} log entries yang lebih dari ${days} hari`,
            cleared_count: clearedCount
        });

    } catch (error) {
        logger.error('Error clearing logs:', error);
        res.status(500).json({
            success: false,
            message: 'Error clearing logs: ' + error.message
        });
    }
});

// GET: Test endpoint untuk upload logo (tanpa auth)
router.get('/test-upload', (req, res) => {
    res.send(`
        <!DOCTYPE html>
        <html>
        <head>
            <title>Test Upload Logo</title>
            <style>
                body { font-family: Arial, sans-serif; margin: 20px; }
                .form-group { margin: 10px 0; }
                input[type="file"] { margin: 10px 0; }
                button { padding: 10px 20px; background: #007bff; color: white; border: none; cursor: pointer; }
                .result { margin: 10px 0; padding: 10px; border-radius: 5px; }
                .success { background: #d4edda; color: #155724; }
                .error { background: #f8d7da; color: #721c24; }
            </style>
        </head>
        <body>
            <h2>Test Upload Logo</h2>
            <form id="uploadForm" enctype="multipart/form-data">
                <div class="form-group">
                    <label>Pilih file logo:</label><br>
                    <input type="file" name="logo" accept="image/*,.svg" required>
                </div>
                <button type="submit">Upload Logo</button>
            </form>
            <div id="result"></div>
            
            <script>
                document.getElementById('uploadForm').addEventListener('submit', function(e) {
                    e.preventDefault();
                    
                    const formData = new FormData(this);
                    const resultDiv = document.getElementById('result');
                    
                    fetch('/admin/settings/upload-logo', {
                        method: 'POST',
                        body: formData
                    })
                    .then(response => response.json())
                    .then(data => {
                        if (data.success) {
                            resultDiv.innerHTML = '<div class="result success">✓ ' + data.message + '</div>';
                        } else {
                            resultDiv.innerHTML = '<div class="result error">✗ ' + data.error + '</div>';
                        }
                    })
                    .catch(error => {
                        resultDiv.innerHTML = '<div class="result error">✗ Error: ' + error.message + '</div>';
                    });
                });
            </script>
        </body>
        </html>
    `);
});

// GET: Test endpoint untuk upload SVG (tanpa auth)
router.get('/test-svg', (req, res) => {
    const fs = require('fs');
    const path = require('path');
    const testHtmlPath = path.join(__dirname, '../test-svg-upload.html');

    if (fs.existsSync(testHtmlPath)) {
        res.sendFile(testHtmlPath);
    } else {
        res.send(`
            <!DOCTYPE html>
            <html>
            <head>
                <title>Test SVG Upload</title>
                <style>
                    body { font-family: Arial, sans-serif; margin: 20px; }
                    .form-group { margin: 10px 0; }
                    input[type="file"] { margin: 10px 0; }
                    button { padding: 10px 20px; background: #007bff; color: white; border: none; cursor: pointer; }
                    .result { margin: 10px 0; padding: 10px; border-radius: 5px; }
                    .success { background: #d4edda; color: #155724; }
                    .error { background: #f8d7da; color: #721c24; }
                </style>
            </head>
            <body>
                <h2>Test SVG Upload</h2>
                <form id="uploadForm" enctype="multipart/form-data">
                    <div class="form-group">
                        <label>Pilih file SVG:</label><br>
                        <input type="file" name="logo" accept=".svg" required>
                    </div>
                    <button type="submit">Upload SVG Logo</button>
                </form>
                <div id="result"></div>
                
                <script>
                    document.getElementById('uploadForm').addEventListener('submit', function(e) {
                        e.preventDefault();
                        
                        const formData = new FormData(this);
                        const resultDiv = document.getElementById('result');
                        
                        fetch('/admin/settings/upload-logo', {
                            method: 'POST',
                            body: formData
                        })
                        .then(response => response.json())
                        .then(data => {
                            if (data.success) {
                                resultDiv.innerHTML = '<div class="result success">✓ ' + data.message + '</div>';
                            } else {
                                resultDiv.innerHTML = '<div class="result error">✗ ' + data.error + '</div>';
                            }
                        })
                        .catch(error => {
                            resultDiv.innerHTML = '<div class="result error">✗ Error: ' + error.message + '</div>';
                        });
                    });
                </script>
            </body>
            </html>
        `);
    }
});

// GET: Halaman test notifikasi pembayaran
router.get('/test-payment-notification', (req, res) => {
    res.send(`
        <!DOCTYPE html>
        <html>
        <head>
            <title>Test Notifikasi Pembayaran</title>
            <style>
                body { font-family: Arial, sans-serif; margin: 20px; background: #f5f5f5; }
                .container { max-width: 600px; margin: 0 auto; background: white; padding: 30px; border-radius: 10px; box-shadow: 0 2px 10px rgba(0,0,0,0.1); }
                h2 { color: #333; text-align: center; margin-bottom: 30px; }
                .form-group { margin: 20px 0; }
                label { display: block; margin-bottom: 5px; font-weight: bold; color: #555; }
                input[type="text"], input[type="number"] { width: 100%; padding: 12px; border: 1px solid #ddd; border-radius: 5px; font-size: 16px; box-sizing: border-box; }
                button { width: 100%; padding: 15px; background: #007bff; color: white; border: none; border-radius: 5px; font-size: 16px; cursor: pointer; margin-top: 20px; }
                button:hover { background: #0056b3; }
                .result { margin: 20px 0; padding: 15px; border-radius: 5px; font-weight: bold; }
                .success { background: #d4edda; color: #155724; border: 1px solid #c3e6cb; }
                .error { background: #f8d7da; color: #721c24; border: 1px solid #f5c6cb; }
                .info { background: #d1ecf1; color: #0c5460; border: 1px solid #bee5eb; }
            </style>
        </head>
        <body>
            <div class="container">
                <h2>🧪 Test Notifikasi Pembayaran WhatsApp</h2>
                <div class="info">
                    <strong>Info:</strong> Halaman ini untuk testing apakah notifikasi pembayaran berhasil dikirim ke pelanggan via WhatsApp.
                </div>
                
                <form id="testForm">
                    <div class="form-group">
                        <label>Nomor WhatsApp Pelanggan:</label>
                        <input type="text" name="customer_phone" placeholder="6281234567890" required>
                    </div>
                    
                    <div class="form-group">
                        <label>Nama Pelanggan:</label>
                        <input type="text" name="customer_name" placeholder="Nama Lengkap" required>
                    </div>
                    
                    <div class="form-group">
                        <label>Nomor Tagihan:</label>
                        <input type="text" name="invoice_number" placeholder="INV-2024-001" required>
                    </div>
                    
                    <div class="form-group">
                        <label>Jumlah Pembayaran:</label>
                        <input type="number" name="amount" placeholder="50000" required>
                    </div>
                    
                    <button type="submit">📱 Kirim Test Notifikasi</button>
                </form>
                
                <div id="result"></div>
            </div>
            
            <script>
                document.getElementById('testForm').addEventListener('submit', function(e) {
                    e.preventDefault();
                    
                    const formData = new FormData(this);
                    const resultDiv = document.getElementById('result');
                    const submitBtn = document.querySelector('button[type="submit"]');
                    
                    // Disable button dan show loading
                    submitBtn.disabled = true;
                    submitBtn.textContent = '⏳ Mengirim...';
                    resultDiv.innerHTML = '<div class="info">⏳ Mengirim notifikasi test...</div>';
                    
                    // Convert FormData to JSON
                    const data = {};
                    formData.forEach((value, key) => data[key] = value);
                    
                    fetch('/admin/settings/test-payment-notification', {
                        method: 'POST',
                        headers: {
                            'Content-Type': 'application/json'
                        },
                        body: JSON.stringify(data)
                    })
                    .then(response => response.json())
                    .then(data => {
                        if (data.success) {
                            resultDiv.innerHTML = '<div class="success">✅ ' + data.message + '</div>';
                        } else {
                            resultDiv.innerHTML = '<div class="error">❌ ' + data.message + '</div>';
                        }
                    })
                    .catch(error => {
                        resultDiv.innerHTML = '<div class="error">❌ Error: ' + error.message + '</div>';
                    })
                    .finally(() => {
                        // Re-enable button
                        submitBtn.disabled = false;
                        submitBtn.textContent = '📱 Kirim Test Notifikasi';
                    });
                });
            </script>
        </body>
        </html>
    `);
});

// POST: Test notifikasi pembayaran
router.post('/test-payment-notification', async (req, res) => {
    try {
        const { customer_phone, customer_name, invoice_number, amount } = req.body;

        if (!customer_phone || !customer_name || !invoice_number || !amount) {
            return res.status(400).json({
                success: false,
                message: 'Semua field harus diisi: customer_phone, customer_name, invoice_number, amount'
            });
        }

        // Simulasi data customer dan invoice untuk testing
        const mockCustomer = {
            name: customer_name,
            phone: customer_phone
        };

        const mockInvoice = {
            invoice_number: invoice_number,
            amount: parseFloat(amount)
        };

        // Import billing manager untuk testing notifikasi
        const billingManager = require('../config/billing');

        // Test kirim notifikasi
        await billingManager.sendPaymentSuccessNotification(mockCustomer, mockInvoice);

        res.json({
            success: true,
            message: `Notifikasi pembayaran berhasil dikirim ke ${customer_phone}`,
            data: {
                customer: mockCustomer,
                invoice: mockInvoice
            }
        });

    } catch (error) {
        logger.error('Error testing payment notification:', error);
        res.status(500).json({
            success: false,
            message: 'Gagal mengirim notifikasi test',
            error: error.message
        });
    }
});





// GET: Ambil daftar grup WhatsApp yang sudah terkoneksi
router.get('/whatsapp-groups', async (req, res) => {
    // Set content type header untuk memastikan response selalu JSON
    res.setHeader('Content-Type', 'application/json');

    try {
        console.log('🔍 Getting WhatsApp groups...');

        // Import WhatsApp untuk mendapatkan koneksi
        const whatsapp = require('../config/whatsapp');

        if (!whatsapp || !whatsapp.getSock()) {
            console.log('❌ WhatsApp not connected');
            return res.status(400).json({
                success: false,
                message: 'WhatsApp belum terkoneksi. Silakan scan QR code terlebih dahulu.',
                groups: [],
                status: 'disconnected',
                timestamp: new Date().toISOString()
            });
        }

        const sock = whatsapp.getSock();
        console.log('✅ WhatsApp connected, fetching groups...');

        // Dapatkan semua grup dengan timeout
        const groups = await Promise.race([
            sock.groupFetchAllParticipating(),
            new Promise((_, reject) =>
                setTimeout(() => reject(new Error('Timeout: Gagal mengambil grup WhatsApp')), 10000)
            )
        ]);

        const groupList = Object.values(groups || {});
        console.log(`📊 Found ${groupList.length} groups`);

        // Format data grup
        const formattedGroups = groupList.map(group => ({
            id: group.id || '',
            name: group.subject || 'Tidak ada nama',
            description: group.desc || 'Tidak ada deskripsi',
            owner: group.owner || 'Tidak diketahui',
            participants: group.participants ? group.participants.length : 0,
            created: group.creation ? new Date(group.creation * 1000).toLocaleString('id-ID') : 'Tidak diketahui',
            isAdmin: group.participants ? group.participants.some(p => p.id === sock.user.id && p.admin) : false
        }));

        console.log('✅ Groups formatted successfully');

        res.json({
            success: true,
            message: `Berhasil mendapatkan ${formattedGroups.length} grup WhatsApp`,
            groups: formattedGroups,
            status: 'connected',
            total: formattedGroups.length,
            timestamp: new Date().toISOString()
        });

    } catch (error) {
        console.error('❌ Error getting WhatsApp groups:', error);
        logger.error('Error getting WhatsApp groups:', error);

        // Pastikan selalu return JSON response
        res.status(500).json({
            success: false,
            message: error.message.includes('Timeout')
                ? 'Timeout: Gagal mengambil grup WhatsApp'
                : 'Gagal mengambil daftar grup WhatsApp',
            error: error.message,
            groups: [],
            status: 'error',
            timestamp: new Date().toISOString()
        });
    }
});

// POST: Refresh daftar grup WhatsApp
router.post('/whatsapp-groups/refresh', async (req, res) => {
    res.setHeader('Content-Type', 'application/json');

    try {
        console.log('🔄 Refreshing WhatsApp groups...');

        // Import WhatsApp untuk mendapatkan koneksi
        const whatsapp = require('../config/whatsapp');

        if (!whatsapp || !whatsapp.getSock()) {
            console.log('❌ WhatsApp not connected');
            return res.status(400).json({
                success: false,
                message: 'WhatsApp belum terkoneksi. Silakan scan QR code terlebih dahulu.',
                timestamp: new Date().toISOString()
            });
        }

        const sock = whatsapp.getSock();

        // Refresh data grup dengan timeout
        await Promise.race([
            sock.groupFetchAllParticipating(),
            new Promise((_, reject) =>
                setTimeout(() => reject(new Error('Timeout: Gagal refresh grup WhatsApp')), 5000)
            )
        ]);

        console.log('✅ WhatsApp groups refreshed successfully');

        res.json({
            success: true,
            message: 'Daftar grup WhatsApp berhasil direfresh',
            timestamp: new Date().toISOString()
        });

    } catch (error) {
        console.error('❌ Error refreshing WhatsApp groups:', error);
        logger.error('Error refreshing WhatsApp groups:', error);

        res.status(500).json({
            success: false,
            message: error.message.includes('Timeout')
                ? 'Timeout: Gagal refresh grup WhatsApp'
                : 'Gagal refresh daftar grup WhatsApp',
            error: error.message,
            timestamp: new Date().toISOString()
        });
    }
});

// GET: Detail grup WhatsApp tertentu
router.get('/whatsapp-groups/:groupId', async (req, res) => {
    res.setHeader('Content-Type', 'application/json');

    try {
        const { groupId } = req.params;
        console.log(`🔍 Getting details for group: ${groupId}`);

        // Import WhatsApp untuk mendapatkan koneksi
        const whatsapp = require('../config/whatsapp');

        if (!whatsapp || !whatsapp.getSock()) {
            console.log('❌ WhatsApp not connected');
            return res.status(400).json({
                success: false,
                message: 'WhatsApp belum terkoneksi.',
                timestamp: new Date().toISOString()
            });
        }

        const sock = whatsapp.getSock();

        // Dapatkan detail grup dengan timeout
        const group = await Promise.race([
            sock.groupMetadata(groupId),
            new Promise((_, reject) =>
                setTimeout(() => reject(new Error('Timeout: Gagal mengambil detail grup')), 8000)
            )
        ]);

        if (!group) {
            console.log('❌ Group not found');
            return res.status(404).json({
                success: false,
                message: 'Grup tidak ditemukan',
                timestamp: new Date().toISOString()
            });
        }

        // Dapatkan informasi partisipan
        const participants = group.participants.map(p => ({
            id: p.id,
            isAdmin: p.admin === 'admin' || p.admin === 'superadmin',
            isSuperAdmin: p.admin === 'superadmin'
        }));

        console.log(`✅ Group details retrieved: ${group.subject}`);

        res.json({
            success: true,
            group: {
                id: group.id,
                name: group.subject || 'Tidak ada nama',
                description: group.desc || 'Tidak ada deskripsi',
                owner: group.owner || 'Tidak diketahui',
                participants: participants,
                totalParticipants: participants.length,
                created: group.creation ? new Date(group.creation * 1000).toLocaleString('id-ID') : 'Tidak diketahui',
                isAdmin: participants.some(p => p.id === sock.user.id && p.isAdmin)
            },
            timestamp: new Date().toISOString()
        });

    } catch (error) {
        console.error('❌ Error getting WhatsApp group detail:', error);
        logger.error('Error getting WhatsApp group detail:', error);

        res.status(500).json({
            success: false,
            message: error.message.includes('Timeout')
                ? 'Timeout: Gagal mengambil detail grup WhatsApp'
                : 'Gagal mengambil detail grup WhatsApp',
            error: error.message,
            timestamp: new Date().toISOString()
        });
    }
});

// POST: Generate Mikrotik Isolation Script
router.post('/generate-isolation-script', (req, res) => {
    try {
        const {
            method = 'address_list',
            bandwidthLimit = '1k/1k',
            networkRange = '192.168.1.0/24',
            dnsServers = '8.8.8.8,8.8.4.4'
        } = req.body;

        // Generate script berdasarkan metode yang dipilih
        let script = generateIsolationScript(method, bandwidthLimit, networkRange, dnsServers);

        res.json({
            success: true,
            script: script,
            method: method,
            timestamp: new Date().toISOString()
        });

    } catch (error) {
        logger.error('Error generating isolation script:', error);
        res.status(500).json({
            success: false,
            message: 'Gagal generate script isolir',
            error: error.message
        });
    }
});

// Fungsi untuk generate script isolir
function generateIsolationScript(method, bandwidthLimit, networkRange, dnsServers) {
    const timestamp = new Date().toISOString();
    const dnsArray = dnsServers.split(',').map(dns => dns.trim());

    let script = `# ========================================
# MIKROTIK ISOLATION SYSTEM SCRIPT
# Generated by MediaTech Digital System
# Date: ${timestamp}
# Method: ${method.toUpperCase()}
# ========================================

# Script ini berisi konfigurasi untuk isolir pelanggan IP statik
# Jalankan script ini di Mikrotik RouterOS

`;

    // Setup Address List (selalu diperlukan)
    script += `# ========================================
# 1. SETUP ADDRESS LIST
# ========================================

# Buat address list untuk blocked customers
/ip firewall address-list add list=blocked_customers address=0.0.0.0 comment="Placeholder - Auto managed by MediaTech Digital"

# WALLED GARDEN / WHITELIST (Payment Gateway)
# Tambahkan domain payment gateway ke address list untuk akses saat isolir
/ip firewall address-list add list=payment_gateways address=tripay.co.id comment="TriPay Gateway"
/ip firewall address-list add list=payment_gateways address=api.tripay.co.id comment="TriPay API"
/ip firewall address-list add list=payment_gateways address=static.tripay.co.id comment="TriPay Static"
/ip firewall address-list add list=payment_gateways address=checkout.tripay.co.id comment="TriPay Checkout"
/ip firewall address-list add list=payment_gateways address=cdnjs.cloudflare.com comment="CDN Cloudflare Assets"
/ip firewall address-list add list=payment_gateways address=fonts.googleapis.com comment="Google Fonts API"
/ip firewall address-list add list=payment_gateways address=fonts.gstatic.com comment="Google Fonts Static"
/ip firewall address-list add list=payment_gateways address=cdn.jsdelivr.net comment="JSDelivr CDN"

# Gunakan domain server billing sendiri (jika ada)
# /ip firewall address-list add list=payment_gateways address=billing.anda.com comment="Billing Portal"

`;

    // Firewall Rules
    script += `# ========================================
# 2. FIREWALL RULES
# ========================================

# Rule 1: Allow traffic ke Payment Gateway (Walled Garden)
/ip firewall filter add chain=forward dst-address-list=payment_gateways action=accept comment="Allow payment gateway access for isolated customers" place-before=0

# Rule 2: Block traffic dari blocked customers (FORWARD chain)
/ip firewall filter add chain=forward src-address-list=blocked_customers action=drop comment="Block suspended customers (static IP) - MediaTech Digital"

# Rule 3: Block access to router dari blocked customers (INPUT chain)
/ip firewall filter add chain=input src-address-list=blocked_customers action=drop comment="Block suspended customers from accessing router (static IP) - MediaTech Digital"

`;

    // Metode spesifik
    switch (method) {
        case 'dhcp_block':
            script += `# ========================================
# 3. DHCP SERVER CONFIGURATION
# ========================================

# Setup DHCP server untuk block method
/ip dhcp-server setup
/ip dhcp-server network add address=${networkRange} gateway=${networkRange.split('/')[0].replace(/\d+$/, '1')} dns=${dnsArray.join(',')}

`;
            break;

        case 'bandwidth_limit':
            script += `# ========================================
# 3. QUEUE CONFIGURATION
# ========================================

# Buat queue parent untuk suspended customers
/queue simple add name="suspended_customers" target=${networkRange} max-limit=${bandwidthLimit} comment="Suspended customers queue"

`;
            break;

        case 'firewall_rule':
            script += `# ========================================
# 3. INDIVIDUAL FIREWALL RULES
# ========================================

# Individual firewall rules akan dibuat per IP saat isolir
# Gunakan commands di bagian manual untuk membuat rule individual

`;
            break;
    }

    // Monitoring Commands
    script += `# ========================================
# 4. MONITORING COMMANDS
# ========================================

# Cek address list blocked customers:
# /ip firewall address-list print where list=blocked_customers

# Cek firewall rules:
# /ip firewall filter print where comment~"Block suspended customers"

`;

    if (method === 'dhcp_block') {
        script += `# Cek DHCP leases yang diblokir:
# /ip dhcp-server lease print where blocked=yes

`;
    }

    if (method === 'bandwidth_limit') {
        script += `# Cek queue suspended:
# /queue simple print where name~"suspended"

`;
    }

    // Manual Commands
    script += `# ========================================
# 5. MANUAL ISOLATION COMMANDS
# ========================================

# Isolir pelanggan (ganti IP_ADDRESS dengan IP pelanggan):
# /ip firewall address-list add list=blocked_customers address=IP_ADDRESS comment="SUSPENDED - [ALASAN] - [TANGGAL]"

# Contoh:
# /ip firewall address-list add list=blocked_customers address=192.168.1.100 comment="SUSPENDED - Telat bayar - 2024-01-15"

# Restore pelanggan (hapus dari address list):
# /ip firewall address-list remove [find where address=IP_ADDRESS and list=blocked_customers]

# Contoh:
# /ip firewall address-list remove [find where address=192.168.1.100 and list=blocked_customers]

`;

    // Bulk Operations
    script += `# ========================================
# 6. BULK OPERATIONS
# ========================================

# Isolir multiple IP sekaligus:
# :foreach i in={192.168.1.100;192.168.1.101;192.168.1.102} do={/ip firewall address-list add list=blocked_customers address=$i comment="BULK SUSPEND - [TANGGAL]"}

# Restore semua pelanggan yang diisolir:
# /ip firewall address-list remove [find where list=blocked_customers and comment~"SUSPENDED"]

`;

    // Troubleshooting
    script += `# ========================================
# 7. TROUBLESHOOTING
# ========================================

# Cek apakah rule firewall aktif:
# /ip firewall filter print where disabled=no and comment~"Block suspended customers"

# Cek address list entries:
# /ip firewall address-list print where list=blocked_customers

# Test connectivity dari IP yang diisolir:
# /ping 8.8.8.8 src-address=IP_YANG_DIISOLIR

# Cek log firewall:
# /log print where topics~"firewall"

`;

    // End
    script += `# ========================================
# END OF SCRIPT
# ========================================

# Catatan:
# 1. Pastikan script ini dijalankan dengan akses admin penuh
# 2. Sesuaikan IP range dengan konfigurasi network Anda
# 3. Test konfigurasi di environment non-production terlebih dahulu
# 4. Backup konfigurasi Mikrotik sebelum menjalankan script
# 5. Monitor log setelah implementasi untuk memastikan berfungsi dengan baik
`;

    return script;
}

// Test endpoint tanpa authentication
router.post('/test-generate-isolation-script', (req, res) => {
    try {
        const {
            method = 'address_list',
            bandwidthLimit = '1k/1k',
            networkRange = '192.168.1.0/24',
            dnsServers = '8.8.8.8,8.8.4.4'
        } = req.body;

        // Generate script berdasarkan metode yang dipilih
        let script = generateIsolationScript(method, bandwidthLimit, networkRange, dnsServers);

        res.json({
            success: true,
            script: script,
            method: method,
            timestamp: new Date().toISOString()
        });

    } catch (error) {
        logger.error('Error generating isolation script:', error);
        res.status(500).json({
            success: false,
            message: 'Gagal generate script isolir',
            error: error.message
        });
    }
});

// ===== TELEGRAM BOT API ENDPOINTS =====

// GET: Status Telegram Bot
router.get('/tg-status', async (req, res) => {
    try {
        const telegramBot = require('../config/telegramBot');
        const isActive = telegramBot.isActive();
        const stats = await telegramBot.getStatistics();

        const settings = getSettingsWithCache();
        const botToken = settings.telegram_bot ? settings.telegram_bot.bot_token : null;
        const isConfigured = botToken && botToken !== 'YOUR_BOT_TOKEN_HERE';

        res.json({
            success: true,
            active: isActive,
            isConfigured: !!isConfigured,
            statistics: stats,
            timestamp: new Date().toISOString()
        });
    } catch (error) {
        console.error('Error getting Telegram status:', error);
        res.status(500).json({
            success: false,
            error: error.message
        });
    }
});

// POST: Test Push Notification
router.post('/test-push', async (req, res) => {
    try {
        const pushController = require('../controllers/pushController');
        // We reuse the pushController logic but we might need to adapt it for admin context
        // Actually, the user requested it in pushController.js
        return pushController.testPush(req, res);
    } catch (error) {
        console.error('Error in test-push route:', error);
        res.status(500).json({ success: false, message: error.message });
    }
});

// POST: Restart Telegram Bot
router.post('/tg-restart', async (req, res) => {
    try {
        const telegramBot = require('../config/telegramBot');

        // Log activity
        logger.info(`Telegram bot restart requested by admin: ${req.session.adminUsername}`);

        await telegramBot.restart();

        res.json({
            success: true,
            message: 'Telegram bot berhasil di-restart'
        });
    } catch (error) {
        console.error('Error restarting Telegram bot:', error);
        res.status(500).json({
            success: false,
            error: error.message
        });
    }
});

// POST: Test Connection to ZTE Manager
router.post('/zte-test-connection', async (req, res) => {
    try {
        const { url, key } = req.body;
        if (!url || typeof url !== 'string') return res.status(400).json({ error: 'URL ZTE tidak boleh kosong' });

        let parsedUrl;
        try {
            parsedUrl = new URL(url.replace('/provision', '/test-connection'));
        } catch (_) {
            return res.status(400).json({ success: false, error: 'Format URL tidak valid' });
        }
        if (!['http:', 'https:'].includes(parsedUrl.protocol)) {
            return res.status(400).json({ success: false, error: 'Protokol URL tidak diizinkan' });
        }
        const host = parsedUrl.hostname.toLowerCase();
        if (
            host === 'localhost' ||
            host === '::1' ||
            host === '0.0.0.0' ||
            host.startsWith('127.') ||
            host.startsWith('169.254.')
        ) {
            return res.status(403).json({ success: false, error: 'Host internal/metadata tidak diizinkan' });
        }

        const axios = require('axios');
        const response = await axios.get(parsedUrl.toString(), {
            headers: { 'x-api-key': key },
            timeout: 5000,
            maxRedirects: 0
        });

        res.json(response.data);
    } catch (error) {
        logger.error('ZTE Test Connection error:', error.message);
        res.status(error.response?.status || 500).json({ 
            success: false, 
            error: 'Gagal terhubung ke ZTE Manager' 
        });
    }
});

// POST: Upload & Validate FCM Service Account JSON (staged in memory -> SDK test -> atomic write -> hot reload)
router.post('/upload-fcm-json', (req, res) => {
    uploadFcm.single('fcmJson')(req, res, async (uploadErr) => {
        if (uploadErr) {
            return res.status(400).json({
                success: false,
                code: 'INVALID_JSON',
                message: uploadErr.message || 'Gagal menerima file JSON.'
            });
        }

        try {
            if (!req.file || !req.file.buffer) {
                return res.status(400).json({
                    success: false,
                    code: 'INVALID_JSON',
                    message: 'Tidak ada file yang diunggah.'
                });
            }

            const fcmService = require('../services/fcmService');
            const result = await fcmService.uploadAndActivateServiceAccount(req.file.buffer, {
                strictProjectMatch: false
            });

            // Audit log (NEVER logs private_key or credential body)
            try {
                const auditService = require('../services/auditService');
                await auditService.logAdminAction(req, 'UPDATE', 'CONFIGURATION', 'FIREBASE_FCM', `Memperbarui Firebase Service Account (project: ${result.projectId})`, {
                    afterData: { project_id: result.projectId, client_email: result.clientEmail }
                });
            } catch (_) {}

            return res.json({
                success: true,
                message: `Firebase Service Account berhasil diaktifkan untuk project "${result.projectId}".`,
                project_id: result.projectId,
                client_email: result.clientEmail,
                warning: result.warning || null
            });
        } catch (error) {
            const errorCode = error.code || 'FIREBASE_INITIALIZATION_FAILED';
            logger.error(`[SETTINGS] FCM upload/init failed (${errorCode}): ${error.message}`);
            const httpStatus = ['INVALID_JSON', 'INVALID_SERVICE_ACCOUNT', 'PRIVATE_KEY_INVALID', 'FIREBASE_PROJECT_MISMATCH'].includes(errorCode) ? 400 : 500;
            return res.status(httpStatus).json({
                success: false,
                code: errorCode,
                message: error.message
            });
        }
    });
});

// GET: Safe non-secret Firebase FCM status for Settings -> Notifikasi panel
router.get('/fcm-status', async (req, res) => {
    try {
        const fcmService = require('../services/fcmService');
        const st = fcmService.getStatus();
        let registeredDevices = 0;
        try {
            const { dbGet } = require('../services/dbService');
            const row = await dbGet("SELECT COUNT(*) as cnt FROM customers WHERE fcm_token IS NOT NULL AND fcm_token != ''");
            registeredDevices = row ? row.cnt : 0;
        } catch (_) {}
        return res.json({
            success: true,
            status: {
                initialized: Boolean(st.initialized),
                configured: Boolean(st.configured),
                projectId: st.projectId || null,
                clientEmail: st.clientEmail || null,
                initializedAt: st.initializedAt || null,
                lastError: st.lastError || null,
                registeredDevices
            }
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message });
    }
});

// GET: Live Database info & latest backup metadata for Settings -> Database panel
router.get('/database/info', async (req, res) => {
    try {
        const dbPath = process.env.DB_PATH
            ? path.resolve(process.env.DB_PATH)
            : path.resolve(__dirname, '../data/billing.db');
        let sizeBytes = 0;
        let lastModified = null;
        if (fs.existsSync(dbPath)) {
            const stat = fs.statSync(dbPath);
            sizeBytes = stat.size;
            lastModified = stat.mtime.toISOString();
        }
        let customersCount = 0;
        let invoicesCount = 0;
        let walMode = 'unknown';
        try {
            const { dbGet } = require('../services/dbService');
            const c = await dbGet('SELECT COUNT(*) as cnt FROM customers');
            const i = await dbGet('SELECT COUNT(*) as cnt FROM invoices');
            const w = await dbGet('PRAGMA journal_mode');
            customersCount = c?.cnt || 0;
            invoicesCount = i?.cnt || 0;
            walMode = w?.journal_mode || 'unknown';
        } catch (_) {}

        let latestBackup = null;
        const backupDir = path.resolve(__dirname, '../backups');
        if (fs.existsSync(backupDir)) {
            const files = fs.readdirSync(backupDir)
                .filter((f) => f.endsWith('.db') || f.endsWith('.sqlite'))
                .map((f) => {
                    const st = fs.statSync(path.join(backupDir, f));
                    return { name: f, sizeBytes: st.size, createdAt: st.mtime.toISOString(), mtimeMs: st.mtimeMs };
                })
                .sort((a, b) => b.mtimeMs - a.mtimeMs);
            if (files.length > 0) latestBackup = files[0];
        }

        let logsDb = null;
        try {
            const logDatabaseService = require('../services/logDatabaseService');
            logsDb = await logDatabaseService.getLogDbStats();
        } catch (_) {}

        return res.json({
            success: true,
            info: {
                filename: path.basename(dbPath),
                sizeBytes,
                lastModified,
                walMode,
                customersCount,
                invoicesCount,
                latestBackup,
                logsDb
            }
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message });
    }
});

// ============================================================================
// METRO & BACKUP MONITOR SETTINGS (MikroTik Interface Selector + Alert Admin/AI)
// ============================================================================
router.get('/metro-monitor/config', async (req, res) => {
    try {
        const metroMonitor = require('../services/metroMonitor');
        const { dbAll } = require('../services/dbService');
        const routers = await dbAll('SELECT id, name, ip_address AS host, api_port AS port FROM routers WHERE is_active = 1 ORDER BY id ASC');
        return res.json({
            success: true,
            config: metroMonitor.config(),
            runtime: metroMonitor.getState(),
            routers: routers || []
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message });
    }
});

router.get('/metro-monitor/interfaces', async (req, res) => {
    try {
        const { dbGet, dbAll } = require('../services/dbService');
        const { getMikrotikConnection } = require('../config/mikrotik');
        const routerId = String(req.query.router_id || '').trim();
        let routerRow = routerId
            ? await dbGet('SELECT * FROM routers WHERE id = ? AND is_active = 1', [routerId])
            : (await dbAll('SELECT * FROM routers WHERE is_active = 1 ORDER BY id ASC LIMIT 1'))[0];
        if (!routerRow) {
            return res.status(404).json({ success: false, message: 'Router MikroTik aktif tidak ditemukan.' });
        }
        const conn = await getMikrotikConnection(routerRow);
        if (!conn) {
            return res.status(502).json({ success: false, message: `Tidak dapat terhubung ke router ${routerRow.name}.` });
        }
        const rawIfaces = await conn.write('/interface/print');
        const interfaces = (Array.isArray(rawIfaces) ? rawIfaces : [])
            .filter((i) => i && i.name && !String(i.name).startsWith('<pppoe-'))
            .map((i) => ({
                name: String(i.name),
                type: String(i.type || ''),
                running: i.running === 'true',
                disabled: i.disabled === 'true',
                comment: String(i.comment || '')
            }))
            .sort((a, b) => a.name.localeCompare(b.name));

        let activeMainRoutes = [];
        try {
            const rawRoutes = await conn.write('/ip/route/print');
            activeMainRoutes = (Array.isArray(rawRoutes) ? rawRoutes : [])
                .filter((r) => r['dst-address'] === '0.0.0.0/0' && (r['routing-table'] || 'main') === 'main' && r.disabled !== 'true')
                .map((r) => ({
                    gateway: String(r['immediate-gw'] || r.gateway || ''),
                    distance: String(r.distance || '1'),
                    active: r.active === 'true',
                    comment: String(r.comment || '')
                }));
        } catch (_) {}

        return res.json({
            success: true,
            router: { id: routerRow.id, name: routerRow.name },
            interfaces,
            activeMainRoutes
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message });
    }
});

router.post('/metro-monitor/save', async (req, res) => {
    try {
        const metroMonitor = require('../services/metroMonitor');
        const saved = metroMonitor.saveConfig(req.body || {});
        let probe = null;
        if (saved.enabled) {
            try { probe = await metroMonitor.probeOnce(); } catch (_) {}
        }
        return res.json({
            success: true,
            message: 'Pengaturan Monitoring Metro & Backup berhasil disimpan.',
            config: saved,
            runtime: metroMonitor.getState(),
            probe
        });
    } catch (error) {
        return res.status(400).json({ success: false, message: error.message });
    }
});

router.post('/metro-monitor/check-now', async (req, res) => {
    try {
        const metroMonitor = require('../services/metroMonitor');
        const probe = await metroMonitor.probeOnce();
        return res.json({
            success: true,
            probe,
            runtime: metroMonitor.getState()
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message });
    }
});

// Export fungsi untuk testing
module.exports = {
    router,
    generateIsolationScript
};
