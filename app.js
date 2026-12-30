// Forces server reload for MikroTik Mirror optimization - fix v3
require('dotenv').config();
const express = require('express');
const path = require('path');
const axios = require('axios');
const logger = require('./config/logger');
const whatsapp = require('./config/whatsapp');
const { monitorPPPoEConnections } = require('./config/mikrotik');
const fs = require('fs');
const session = require('express-session');
const { getSetting, getSettingsWithCache } = require('./config/settingsManager');
const billingManager = require('./config/billing');

// Auto-run migrations on startup
const runMigration = require('./database/migrate');
runMigration().catch(err => {
    console.error('❌ Critical: Database migration failed on startup:', err);
});

// Import invoice scheduler
const invoiceScheduler = require('./config/scheduler');
const mikrotikBackupService = require('./services/mikrotikBackupService');
const mikrotikProvisioningQueue = require('./services/mikrotikProvisioningQueue');
mikrotikProvisioningQueue.startProvisioningWorker();
const passport = require('./config/passport');

// Import responseFormatter and central errorHandler
const { responseFormatter, errorHandler } = require('./middleware/errorHandler');

// Import push controller
const pushController = require('./controllers/pushController');

// Import security utilities and middlewares
const helmet = require('helmet');
const bcrypt = require('bcrypt');
const { getSessionSecret } = require('./utils/securityConfig');
const { csrfOriginGuard } = require('./middleware/security');

// Import sensitive file protection middleware
const { protectSensitiveFiles } = require('./middleware/uploadAuth');

// Global middleware to disable caching for dynamic routes
const noCache = (req, res, next) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');
    res.setHeader('Surrogate-Control', 'no-store');
    next();
};


// Technicians are managed exclusively via User Management / DB (`technicians` table), not auto-seeded from settings.json.
// (`technician_numbers.*` in settings.json is only used for WhatsApp alert routing in config/whatsapp.js & pppoe-notifications.js.)

// Ensure all admin passwords in database use bcrypt (Admins are managed exclusively via User Management DB, not settings.json)
const adminSync = {
    start() {
        const db = billingManager.db;
        try {
            db.all('SELECT id, username, password FROM admins', [], async (err, rows) => {
                if (err || !Array.isArray(rows)) return;
                for (const row of rows) {
                    if (row.password && !row.password.startsWith('$2b$') && !row.password.startsWith('$2a$')) {
                        try {
                            const hashedPassword = await bcrypt.hash(String(row.password), 10);
                            db.run(
                                `UPDATE admins SET password = ?, updated_at = datetime('now', '+7 hours') WHERE id = ?`,
                                [hashedPassword, row.id]
                            );
                        } catch (hashErr) {
                            console.error('Admin hash migration error:', hashErr.message);
                        }
                    }
                }
            });
        } catch (e) {
            console.error('Admin hash verification error:', e.message);
        }
    }
};

// Start one-time admin hash check
adminSync.start();

// Inisialisasi aplikasi Express
const app = express();
app.disable('x-powered-by');

// Import route adminAuth
const { router: adminAuthRouter, adminAuth } = require('./routes/adminAuth');

// Direct Public IP infrastructure (aaPanel / Nginx on loopback): ONLY trust local loopback (or explicit TRUSTED_PROXY_IPS), NEVER arbitrary client X-Forwarded-For!
const explicitTrustedProxies = String(process.env.TRUSTED_PROXY_IPS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
app.set('trust proxy', explicitTrustedProxies.length > 0 ? ['loopback', ...explicitTrustedProxies] : 'loopback');

// IP client terpusat: seluruh modul memakai req.clientIp / getClientIp(req) (utils/ipSecurityUtils.js),
// bukan req.ip / X-Forwarded-For langsung. Lihat docs/CLIENT_IP_DETECTION_FIX.md
app.use(require('./utils/ipSecurityUtils').clientIpMiddleware);

// Security HTTP Headers (Helmet + Audited CSP & Permissions-Policy)
const { securityHeadersMiddleware, createCspReportRouter } = require('./middleware/securityHeaders');
app.use(helmet({
    contentSecurityPolicy: false,
    crossOriginEmbedderPolicy: false,
    hsts: {
        maxAge: 31536000,
        includeSubDomains: true
    },
    noSniff: true,
    frameguard: { action: 'sameorigin' },
    referrerPolicy: { policy: 'strict-origin-when-cross-origin' }
}));
app.use(securityHeadersMiddleware);

// Import middleware untuk access control (harus diimport sebelum digunakan)
const { blockTechnicianAccess } = require('./middleware/technicianAccessControl');
const { blockNocFromAdmin } = require('./middleware/nocAuth');

// Middleware dasar - Optimized (simpan rawBody untuk verifikasi webhook signature)
app.use(express.json({
    limit: '50mb',
    verify: (req, res, buf) => {
        req.rawBody = buf;
    }
}));
app.use(express.urlencoded({
    extended: true,
    limit: '50mb',
    parameterLimit: 50000,
    verify: (req, res, buf) => {
        req.rawBody = buf;
    }
}));

const sessionMiddleware = session({
    secret: getSessionSecret(),
    resave: false,
    saveUninitialized: false, // Optimized: tidak save session kosong
    cookie: {
        secure: 'auto',
        sameSite: 'lax',
        maxAge: 24 * 60 * 60 * 1000, // 24 jam
        httpOnly: true
    },
    name: 'admin_session' // Custom session name
});
app.use(sessionMiddleware);

// Multi-language middleware
const i18n = require('./middleware/i18n');
app.use(i18n);

app.use(passport.initialize());
app.use(passport.session());

// Scan Guard: deteksi scanning path (dirb/gobuster/bot) dan blokir IP sementara. Mode via SCAN_GUARD_MODE=off|log|block (default log).
// Blokir tampil & dapat dibuka di Admin > Security. Lihat docs/SCAN_GUARD.md
app.use(require('./services/scanGuard').createScanGuard({
    logger: require('./config/logger'),
    blocker: {
        getBlock: (ip) => require('./services/authSecurityService').authSecurityService.getScanBlock(ip),
        block: (args) => require('./services/authSecurityService').authSecurityService.autoBlockIpFromScan(args)
    }
}));


// Public Read-Only PKI Endpoints (AIA CA certs, X.509v2 CRLs, RFC 6960 OCSP Responder)
app.use('/public/pki', require('./routes/publicPki'));

// Request context tracking (request_id, IP, User-Agent, role correlation)
const { requestContextMiddleware } = require('./utils/requestContext');
app.use(requestContextMiddleware);

// CSP Violation Report collector (sebelum CSRF guard karena browser mengirim application/csp-report tanpa CSRF token)
app.use('/api/security', createCspReportRouter());

// CSRF protection untuk request berbasis cookie
app.use(csrfOriginGuard);

// Terapkan responseFormatter ke semua request API
app.use(responseFormatter);

// Protected Uploads - Restrict access to sensitive folders
// This must be placed BEFORE any express.static calls that could serve files
const sensitivePaths = [
    '/uploads/ktp', '/public/uploads/ktp',
    '/uploads/ktp_temp', '/public/uploads/ktp_temp',
    '/uploads/customer-docs', '/public/uploads/customer-docs',
    '/uploads/payments', '/public/uploads/payments',
    '/uploads/payment-proofs', '/public/uploads/payment-proofs',
    '/uploads/remittances', '/public/uploads/remittances',
    '/uploads/proofs', '/public/uploads/proofs',
    '/uploads/receipts', '/public/uploads/receipts',
    '/uploads/expenses', '/public/uploads/expenses',
    '/uploads/customers', '/public/uploads/customers',
    '/uploads/gold_assets', '/public/uploads/gold_assets'
];

// Apply protection to all sensitive paths
app.use(sensitivePaths, protectSensitiveFiles);

// Foto absensi lama masih berada di public/uploads; tidak boleh dibuka langsung (lihat utils/attendancePhoto)
app.use(['/uploads/attendances', '/public/uploads/attendances'], (req, res) => res.status(404).send('Tidak ditemukan'));

// Serve sensitive folders from private location (STRICTLY AFTER protection)
app.use('/uploads/ktp', express.static(path.join(__dirname, 'private_uploads/ktp')));
app.use('/uploads/ktp_temp', express.static(path.join(__dirname, 'private_uploads/ktp_temp')));
app.use('/uploads/customer-docs', express.static(path.join(__dirname, 'private_uploads/customer-docs')));
app.use('/uploads/payments', express.static(path.join(__dirname, 'private_uploads/payments')));
app.use('/uploads/payment-proofs', express.static(path.join(__dirname, 'private_uploads/payment-proofs')));
app.use('/uploads/remittances', express.static(path.join(__dirname, 'private_uploads/remittances')));
app.use('/uploads/proofs', express.static(path.join(__dirname, 'private_uploads/proofs')));
app.use('/uploads/receipts', express.static(path.join(__dirname, 'private_uploads/receipts')));
app.use('/uploads/expenses', express.static(path.join(__dirname, 'private_uploads/expenses')));
app.use('/uploads/customers', express.static(path.join(__dirname, 'private_uploads/customers')));
app.use('/uploads/gold_assets', express.static(path.join(__dirname, 'private_uploads/gold_assets')));

// Handle the /public/uploads variants
app.use('/public/uploads/ktp', express.static(path.join(__dirname, 'private_uploads/ktp')));
app.use('/public/uploads/ktp_temp', express.static(path.join(__dirname, 'private_uploads/ktp_temp')));
app.use('/public/uploads/customer-docs', express.static(path.join(__dirname, 'private_uploads/customer-docs')));
app.use('/public/uploads/payments', express.static(path.join(__dirname, 'private_uploads/payments')));
app.use('/public/uploads/payment-proofs', express.static(path.join(__dirname, 'private_uploads/payment-proofs')));
app.use('/public/uploads/proofs', express.static(path.join(__dirname, 'private_uploads/proofs')));
app.use('/public/uploads/receipts', express.static(path.join(__dirname, 'private_uploads/receipts')));
app.use('/public/uploads/remittances', express.static(path.join(__dirname, 'private_uploads/remittances')));
app.use('/public/uploads/expenses', express.static(path.join(__dirname, 'private_uploads/expenses')));

// Static files dengan cache
app.use('/public', express.static(path.join(__dirname, 'public'), {
    maxAge: '1h', // Cache static files untuk 1 jam
    etag: true
}));

// Serve safe upload folders statically
app.use('/uploads/products', express.static(path.join(__dirname, 'public/uploads/products'), { maxAge: '1h' }));

// For other generic uploads that are not sensitive
app.use('/uploads', express.static(path.join(__dirname, 'public/uploads'), {
    maxAge: '1h',
    etag: true
}));


// Middleware untuk menyediakan data global ke EJS
app.use(async (req, res, next) => {
    res.locals.pendingApprovalCount = 0;
    res.locals.adminUser = req.session?.adminUser || 'Admin';
    res.locals.vapidPublicKey = process.env.VAPID_PUBLIC_KEY || '';
    try {
        const brandSettings = getSettingsWithCache() || {};
        res.locals.sidebarBrandName = String(brandSettings.company_header || brandSettings.app_name || 'MediaTech').trim() || 'MediaTech';
        res.locals.sidebarBrandSubtitle = String(brandSettings.company_slogan || 'ISP Enterprise SaaS').trim() || 'ISP Enterprise SaaS';
        const rawSidebarLogo = String(brandSettings.sidebar_logo_filename || '').trim();
        res.locals.sidebarBrandLogo = rawSidebarLogo ? `/img/${encodeURIComponent(path.basename(rawSidebarLogo))}` : '';
    } catch (_) {
        res.locals.sidebarBrandName = 'MediaTech';
        res.locals.sidebarBrandSubtitle = 'ISP Enterprise SaaS';
        res.locals.sidebarBrandLogo = '';
    }
    try {
        const { authSecurityService } = require('./services/authSecurityService');
        res.locals.securityTurnstile = authSecurityService.getPublicTurnstileConfig();
    } catch (_) {
        res.locals.securityTurnstile = { configured: false, active: false, siteKey: '', threshold: 3 };
    }
    try {
        const mapCenterService = require('./services/mapCenterService');
        res.locals.mapCenter = await mapCenterService.resolveMapCenter();
    } catch (_) {
        res.locals.mapCenter = { lat: -7.547679, lng: 109.224926 };
    }

    if (req.path.startsWith('/admin') && req.session && (req.session.isAdmin || req.session.adminUser)) {
        try {
            const adminNotificationService = require('./services/adminNotificationService');
            const [approvalCount, verifyCount, mutasiCount, unreadNotifCount] = await Promise.all([
                new Promise((resolve, reject) => {
                    billingManager.db.get("SELECT COUNT(*) as count FROM customers WHERE status = 'pending_approval'", (err, row) => {
                        if (err) reject(err); else resolve(row ? row.count : 0);
                    });
                }),
                new Promise((resolve, reject) => {
                    billingManager.db.get("SELECT (SELECT COUNT(*) FROM invoices WHERE status = 'pending_verification') + (SELECT COUNT(*) FROM payment_confirmations WHERE status = 'pending') AS count", (err, row) => {
                        if (err) reject(err); else resolve(row ? row.count : 0);
                    });
                }),
                new Promise((resolve, reject) => {
                    billingManager.db.get("SELECT COUNT(*) as count FROM service_requests WHERE status = 'pending'", (err, row) => {
                        if (err) resolve(0); else resolve(row ? row.count : 0);
                    });
                }),
                adminNotificationService.getUnreadNotifications(100).then(notifs => notifs.length).catch(() => 0)
            ]);
            res.locals.pendingApprovalCount = approvalCount;
            res.locals.pendingVerificationCount = verifyCount;
            res.locals.pendingMutasiCount = mutasiCount;
            res.locals.unreadNotificationCount = unreadNotifCount;

            const aId = req.session?.adminId ? Number(req.session.adminId) : null;
            const sRole = String(req.session?.adminRole || '').toLowerCase();
            if (['super_admin', 'superadmin', 'owner'].includes(sRole) || aId === 1) {
                res.locals.canAccessApkBuilder = true;
                res.locals.canAccessBackupRestore = true;
                res.locals.canAccessOAuthManagement = true;
            } else if (aId) {
                const admFlags = await new Promise((r) => {
                    billingManager.db.get('SELECT role, permissions FROM admins WHERE id = ?', [aId], (e, row) => {
                        if (e || !row) return r({ apk: false, bkp: false, oauth: false });
                        if (['super_admin', 'superadmin', 'owner'].includes(String(row.role || '').toLowerCase())) {
                            return r({ apk: true, bkp: true, oauth: true });
                        }
                        try {
                            const p = JSON.parse(row.permissions || '[]');
                            return r({
                                apk: Array.isArray(p) && p.includes('apk_builder_manage'),
                                bkp: Array.isArray(p) && (p.includes('backup_manage') || p.includes('backup_restore')),
                                oauth: Array.isArray(p) && p.includes('oauth_manage')
                            });
                        } catch (_) {
                            return r({ apk: false, bkp: false, oauth: false });
                        }
                    });
                });
                res.locals.canAccessApkBuilder = admFlags.apk;
                res.locals.canAccessBackupRestore = admFlags.bkp;
                res.locals.canAccessOAuthManagement = admFlags.oauth;
            } else {
                res.locals.canAccessApkBuilder = false;
                res.locals.canAccessBackupRestore = false;
                res.locals.canAccessOAuthManagement = false;
            }
        } catch (error) {
            console.error('Error counting pending status:', error);
        }
    }
    next();
});

// Middleware otomatis untuk deteksi halaman aktif di Sidebar
app.use((req, res, next) => {
    if (req.path.startsWith('/admin')) {
        const path = req.path.replace(/\/$/, ''); // Remove trailing slash
        const pathMap = {
            '/admin/dashboard': 'dashboard',
            '/admin/billing/customers': 'customers',
            '/admin/billing/customers/register': 'registration',
            '/admin/billing/customers/approval': 'approval',
            '/admin/billing/service-suspension': 'service-suspension',
            '/admin/billing/invoices': 'invoices',
            '/admin/billing/auto-invoice': 'auto-invoice',
            '/admin/billing/invoices/manual-create': 'manual-create',
            '/admin/billing/invoice-list': 'invoice-list',
            '/admin/billing/invoices-by-type': 'invoices-by-type',
            '/admin/billing/confirmations': 'confirmations',
            '/admin/billing/payment-settings': 'payment-settings',
            '/admin/billing/whatsapp-settings': 'whatsapp-settings',
            '/admin/finance': 'finance_dashboard',
            '/admin/finance/cashflow': 'finance_cashflow',
            '/admin/finance/gold': 'finance_gold',
            '/admin/finance/collector-verifications': 'finance_verifications',
            '/admin/finance/invoices': 'finance_invoices',
            '/admin/finance/collector-reports': 'finance_collectors',
            '/admin/finance/expenses': 'finance_expenses',
            '/admin/finance/other-incomes': 'finance_other_incomes',
            '/admin/finance/transactions': 'finance_transactions',
            '/admin/finance/payment-habits': 'payment-habits',
            '/admin/finance/cash-book': 'finance_cash',
            '/admin/layanan/packages': 'packages',
            '/admin/layanan/coverage': 'coverage_area',
            '/admin/mutasi': 'mutasi',
            '/admin/routers': 'routers',
            '/admin/sync': 'mikrotik-sync',
            '/admin/mikrotik': 'mikrotik',
            '/admin/network/traffic': 'network_traffic',
            '/admin/mikrotik/profiles': 'mikrotik-profiles',
            '/admin/hotspot': 'hotspot',
            '/admin/mikrotik/hotspot-profiles': 'hotspot-profiles',
            '/admin/hotspot/voucher': 'voucher',
            '/admin/mikrotik/backup': 'mikrotik-backup',
            '/admin/cable-network/analytics': 'cable-network-analytics',
            '/admin/billing/mapping-new': 'mapping',
            '/admin/cable-network/odp': 'odp',
            '/admin/cable-network/cables': 'cables',
            '/admin/cable-network/fo-cables': 'fo-cables',
            '/admin/cable-network/fo-splicing': 'fo-splicing',
            '/admin/cable-network/fo-splitters': 'fo-splitters',
            '/admin/cable-network/fo-trace': 'fo-trace',
            '/admin/cable-network/fo-outages': 'fo-outages',
            '/admin/cable-network/odp-connections': 'odp-connections',
            '/admin/billing/poles': 'poles',
            '/admin/network/ap': 'ap_management',
            '/admin/network/backbone': 'backbone_topology',
            '/admin/network/noc-ai': 'noc_ai',
            '/admin/network/olt': 'olt_management',
            '/admin/network/olt/all-onus': 'olt_all_onus',
            '/admin/network/zte-center': 'zte_center',
            '/admin/acslite/audit': 'acslite_audit',
            '/admin/acslite': 'acslite',
            '/admin/hris/attendances': 'hris_attendances',
            '/admin/hris/schedules': 'hris_schedules',
            '/admin/hris/payrolls': 'hris_payrolls',
            '/admin/hris/settings': 'hris_settings',
            '/admin/technicians': 'technicians',
            '/admin/installations': 'installations',
            '/admin/collectors': 'collectors',
            '/admin/collectors/reminders': 'collector-reminders',
            '/admin/billing/collector-reports': 'collector-reports',
            '/admin/billing/collector-remittance': 'collector-remittance',
            '/admin/network/whatsapp-settings': 'whatsapp_settings',
            '/admin/network/whatsapp-chats': 'whatsapp_chats',
            '/admin/cms': 'cms',
            '/admin/cms/products': 'cms_products',
            '/admin/inventory': 'inventory',
            '/admin/broadcast': 'broadcast',
            '/admin/file-manager': 'file_manager',
            '/admin/trouble': 'trouble',
            '/admin/modem-proxy': 'modem_viewer',
            '/admin/settings': 'setting',
            '/admin/monitoring-center/fcm': 'mc_fcm_management',
            '/admin/fcm-management': 'mc_fcm_management',
            '/admin/monitoring-center/activities': 'mc_activities',
            '/admin/monitoring-center/system-logs': 'mc_system_logs',
            '/admin/monitoring-center/security-events': 'mc_security_events',
            '/admin/monitoring-center': 'monitoring_center',
            '/admin/monitoring': 'monitoring',
            '/admin/auth-history': 'auth_history',
            '/admin/users': 'users',
            '/admin/noc-accounts': 'noc_accounts',
            '/admin/cashiers': 'cashiers',
            '/admin/agents/registrations': 'agent_registrations',
            '/admin/agents': 'agents',
            '/admin/security/admins': 'admins',
            '/admin/security': 'security',
            '/admin/email': 'email',
            '/admin/cache': 'cache',
            '/admin/update': 'update',
            '/admin/apk-builder': 'apk_builder',
            '/admin/backup-restore': 'backup_restore',
            '/admin/oauth-management': 'oauth_management'
        };

        if (pathMap[path]) {
            res.locals.page = pathMap[path];
        } else {
            // Fallback: search for partial matches (e.g. detail pages)
            for (const key in pathMap) {
                if (path.startsWith(key) && key !== '/admin') {
                    res.locals.page = pathMap[key];
                    break;
                }
            }
        }
    }
    next();
});


// Test route untuk debugging (dilindungi adminAuth)
app.get('/admin/test', blockTechnicianAccess, adminAuth, (req, res) => {
    res.json({ message: 'Admin routes working!', timestamp: new Date().toISOString() });
});


// Import dan gunakan route Quick Payment Portal
const quickPayRouter = require('./routes/quickPay');
app.use(['/pay', '/quickpay'], quickPayRouter);

// Import dan gunakan route Centralized Google OAuth (OIDC) untuk seluruh portal
const googleOAuthRouter = require('./routes/googleOAuthRoutes');
app.use('/auth/google', noCache, googleOAuthRouter);

// Import dan gunakan route Admin File Manager
const adminFileManagerRouter = require('./routes/adminFileManager');
app.use('/admin/file-manager', noCache, blockTechnicianAccess, adminAuth, adminFileManagerRouter);

// Isolasi ketat: role NOC hanya boleh mengakses modul /noc (bukan Billing/Admin)
app.use('/admin', noCache, blockNocFromAdmin);

// Mount NOC (Network Operations Center) module + start lightweight background worker
const nocRouter = require('./routes/noc');
const adminNocAccountsRouter = require('./routes/adminNocAccounts');
const nocMonitoringWorker = require('./services/noc/nocMonitoringWorker');
app.use('/noc', noCache, nocRouter);
nocMonitoringWorker.startBackgroundWorker(60000);

// Gunakan route adminAuth untuk /admin
app.use('/admin', noCache, adminAuthRouter);

// Halaman khusus Administrasi -> Akun & Permission NOC (terpisah dari User Management)
app.use('/admin/noc-accounts', noCache, blockTechnicianAccess, adminAuth, adminNocAccountsRouter);

// Import dan gunakan route Modem Proxy Viewer SEBELUM app.use('/admin', blockTechnicianAccess, ...)
// agar Teknisi terautentikasi dapat membuka Modem Viewer tanpa di-redirect oleh blockTechnicianAccess.
// Autentikasi Admin/Teknisi ditangani langsung oleh adminOrTechnicianAuth di routes/adminModemProxy.js.
const adminModemProxyRouter = require('./routes/adminModemProxy');
app.use('/admin/modem-proxy', adminModemProxyRouter);

// Import dan gunakan route adminDashboard
const adminDashboardRouter = require('./routes/adminDashboard');
app.use('/admin', noCache, blockTechnicianAccess, adminDashboardRouter);

// Import dan gunakan route adminFinance
const adminFinanceRouter = require('./routes/adminFinance');
app.use('/admin/finance', noCache, blockTechnicianAccess, adminFinanceRouter);

// Integrasi ACS Lite; no-op kecuali ACSLITE_ENABLED=true
app.use('/admin', blockTechnicianAccess, require('./routes/adminAcsLite'));
require('./services/acslite/sync').start();
require('./services/subscriberVoucher').start();

// Import dan gunakan route adminMappingNew
const adminMappingNewRouter = require('./routes/adminMappingNew');
app.use('/admin', blockTechnicianAccess, adminMappingNewRouter);
app.use('/admin', blockTechnicianAccess, require('./routes/adminMapLayers'));
app.use('/admin', blockTechnicianAccess, require('./routes/adminGis'));

// GIS Bridge: halaman peta web bersama bertoken (publik, baca-saja)
app.use('/gis', require('./routes/gisMapPage').createGisMapPageRouter({
    limiter: require('./middleware/security').createRateLimiter({ windowMs: 60 * 1000, max: 60, keyPrefix: 'gis-map', message: 'Terlalu banyak permintaan.' })
}));

// GIS Bridge (M2): tautan NetworkLink Google Earth (publik, token baca-saja). Harus di atas router admin.
app.use('/api/gis/google-earth', require('./routes/gisPublic').createGisPublicRouter({
    limiter: require('./middleware/security').createRateLimiter({ windowMs: 60 * 1000, max: 60, keyPrefix: 'gis-earth', message: 'Terlalu banyak permintaan.' })
}));

// GIS Bridge (M1): impor/ekspor KML/KMZ/GeoJSON/CSV. Database terpisah (mediatech_gis.sqlite), hanya login admin.
app.use('/api/gis', blockTechnicianAccess, require('./routes/gisApi').createGisRouter({
    auth: require('./routes/adminAuth').adminAuth,
    limiter: require('./middleware/security').createRateLimiter({ windowMs: 60 * 1000, max: 120, keyPrefix: 'gis-api', message: 'Terlalu banyak permintaan GIS.' }),
    importLimiter: require('./middleware/security').createRateLimiter({ windowMs: 10 * 60 * 1000, max: 20, keyPrefix: 'gis-import', message: 'Terlalu banyak impor GIS.' })
}));

// Import dan gunakan route adminMikrotik
const adminMikrotikRouter = require('./routes/adminMikrotik');
const adminMikrotikBackupRouter = require('./routes/adminMikrotikBackup');

app.use('/admin', blockTechnicianAccess, adminMikrotikRouter);
app.use('/admin', blockTechnicianAccess, adminMikrotikBackupRouter);

// Import dan gunakan route adminHotspot
const adminHotspotRouter = require('./routes/adminHotspot');
app.use('/admin/hotspot', blockTechnicianAccess, adminHotspotRouter);

// Import dan gunakan route Enterprise Digital Signature & Settings (/admin/digital-signature & /admin/settings/digital-signature)
const adminDigitalSignatureRoutes = require('./routes/adminDigitalSignature');
app.get('/admin/settings/digital-signature', noCache, blockTechnicianAccess, adminAuth, adminDigitalSignatureRoutes.renderSettingsPage);
app.use('/admin/digital-signature', noCache, blockTechnicianAccess, adminAuth, adminDigitalSignatureRoutes.router);

// Import dan gunakan route adminSetting
const { router: adminSettingRouter } = require('./routes/adminSetting');
app.use('/admin/settings', noCache, blockTechnicianAccess, adminAuth, adminSettingRouter);

// Import dan gunakan route botReplies
const botRepliesRouter = require('./routes/admin/botReplies');
app.use('/admin/bot-replies', noCache, blockTechnicianAccess, adminAuth, botRepliesRouter);

// Import dan gunakan route mikrotikBackupReceiver
const mikrotikBackupReceiver = require('./routes/mikrotikBackupReceiver');
app.use('/api', mikrotikBackupReceiver);

// Import dan gunakan route adminUpdate, MediaTech APK Builder, Backup/DR & OAuth Management
const adminUpdateRouter = require('./routes/adminUpdate');
const adminApkBuilderRouter = require('./routes/adminApkBuilder');
const adminBackupRestoreRouter = require('./routes/adminBackupRestore');
const adminOAuthManagementRouter = require('./routes/adminOAuthManagement');
app.use('/admin/update', blockTechnicianAccess, adminAuth, adminUpdateRouter);
app.use('/admin/apk-builder', noCache, blockTechnicianAccess, adminApkBuilderRouter);
app.use('/admin/backup-restore', noCache, blockTechnicianAccess, adminBackupRestoreRouter);
app.use('/admin/oauth-management', noCache, blockTechnicianAccess, adminOAuthManagementRouter);

// Import dan gunakan route configValidation
const configValidationRouter = require('./routes/configValidation');
app.use('/admin/config', noCache, blockTechnicianAccess, configValidationRouter);

// Import dan gunakan route adminTroubleReport
const adminTroubleReportRouter = require('./routes/adminTroubleReport');
app.use('/admin/trouble', blockTechnicianAccess, adminAuth, adminTroubleReportRouter);

// Import dan gunakan route adminBilling (dipindah ke bawah agar tidak mengganggu route login)
const adminBillingRouter = require('./routes/adminBilling');
// Formulir Pendaftaran Pelanggan (PDF) - admin (harus sebelum adminBillingRouter)
const registrationFormRoutes = require('./routes/registrationForm');
app.use('/admin/billing', noCache, blockTechnicianAccess, adminAuth, registrationFormRoutes.adminRouter);
// Ringkasan 1 pelanggan (PDF/Excel) dari server
app.use('/admin/billing', noCache, blockTechnicianAccess, adminAuth, require('./routes/adminCustomerSummary'));
// Export Migrasi Pelanggan ke Megadata (terproteksi admin)
const megadataMigrationRouter = require('./routes/megadataMigration');
app.use('/admin/billing/megadata-migration', noCache, blockTechnicianAccess, adminAuth, megadataMigrationRouter);
app.use('/admin/billing', noCache, blockTechnicianAccess, adminAuth, adminBillingRouter);

// Import dan gunakan route adminInstallationJobs
const adminInstallationJobsRouter = require('./routes/adminInstallationJobs');
app.use('/admin/installations', blockTechnicianAccess, adminAuth, adminInstallationJobsRouter);

// Import dan gunakan route adminTechnicians
const adminTechniciansRouter = require('./routes/adminTechnicians');
app.use('/admin/technicians', blockTechnicianAccess, adminAuth, adminTechniciansRouter);

// Import dan gunakan route agentAuth
const { router: agentAuthRouter } = require('./routes/agentAuth');
app.use('/agent', agentAuthRouter);

// Import dan gunakan route agent
const agentRouter = require('./routes/agent');
app.use('/agent', noCache, agentRouter);

// Import dan gunakan route adminAgents
const adminAgentsRouter = require('./routes/adminAgents');
app.use('/admin', blockTechnicianAccess, adminAuth, adminAgentsRouter);

// Import dan gunakan route adminSync
const adminSyncRouter = require('./routes/adminSync');
app.use('/admin/sync', blockTechnicianAccess, adminSyncRouter);

// Import dan gunakan route adminVoucherPricing
// Penjualan voucher hotspot publik (terpisah dari pelanggan bulanan)
app.use('/admin/voucher', blockTechnicianAccess, adminAuth, require('./routes/adminVoucherSales'));
app.locals.voucherSalesEnabled = true;

const adminVoucherPricingRouter = require('./routes/adminVoucherPricing');
app.use('/admin/voucher-pricing', blockTechnicianAccess, adminAuth, adminVoucherPricingRouter);

// Import dan gunakan route adminCableNetwork
const adminCableNetworkRouter = require('./routes/adminCableNetwork');
const adminFnmsCablesRouter = require('./routes/adminFnmsCables');
const adminFnmsSplicingRouter = require('./routes/adminFnmsSplicing');
const adminFnmsSplittersRouter = require('./routes/adminFnmsSplitters');
const adminFnmsTraceRouter = require('./routes/adminFnmsTrace');
const adminFnmsOutagesRouter = require('./routes/adminFnmsOutages');
const adminFnmsGisRouter = require('./routes/adminFnmsGis');
const technicianFnmsRouter = require('./routes/technicianFnms');
app.use('/admin/cable-network', blockTechnicianAccess, adminAuth, adminCableNetworkRouter);
app.use('/admin/cable-network', blockTechnicianAccess, adminAuth, adminFnmsCablesRouter);
app.use('/admin/cable-network', blockTechnicianAccess, adminAuth, adminFnmsSplicingRouter);
app.use('/admin/cable-network', blockTechnicianAccess, adminAuth, adminFnmsSplittersRouter);
app.use('/admin/cable-network', blockTechnicianAccess, adminAuth, adminFnmsTraceRouter);
app.use('/admin/cable-network', blockTechnicianAccess, adminAuth, adminFnmsOutagesRouter);
app.use('/admin/cable-network', blockTechnicianAccess, adminAuth, adminFnmsGisRouter);
app.use('/technician/fnms', technicianFnmsRouter);

// Import dan gunakan route adminCollectors
const adminCollectorsRouter = require('./routes/adminCollectors');
app.use('/admin/collectors', noCache, blockTechnicianAccess, adminCollectorsRouter);

// Import dan gunakan route adminInventory
const adminInventoryRouter = require('./routes/adminInventory');
app.use('/admin/inventory', noCache, blockTechnicianAccess, adminInventoryRouter);

// Import dan gunakan route login history
const adminAuthHistoryRouter = require('./routes/adminAuthHistory');
app.use('/admin/auth-history', blockTechnicianAccess, adminAuth, adminAuthHistoryRouter);

// Import dan gunakan route OLT management
const adminOltRouter = require('./routes/adminOlt');
const adminWhatsAppChatsRouter = require('./routes/adminWhatsAppChats');
const adminWhatsAppBroadcastRouter = require('./routes/adminWhatsAppBroadcast');
const adminPushBroadcastRouter = require('./routes/adminPushBroadcast');
const adminTrafficRouter = require('./routes/adminTraffic');
app.use('/admin/network', blockTechnicianAccess, adminAuth, adminOltRouter);
app.use('/admin/network', blockTechnicianAccess, adminAuth, adminTrafficRouter);
app.use('/admin/network', blockTechnicianAccess, adminAuth, require('./routes/adminZteCenter'));
app.use('/admin/whatsapp/billing-broadcast', noCache, blockTechnicianAccess, adminAuth, adminWhatsAppBroadcastRouter);
app.use('/admin/push', noCache, blockTechnicianAccess, adminAuth, adminPushBroadcastRouter);
app.use('/admin', blockTechnicianAccess, adminAuth, adminWhatsAppChatsRouter);
app.use('/admin', blockTechnicianAccess, adminAuth, require('./routes/adminPppoeDowntime'));
// IP tetap per wilayah (blok IP per area cakupan, dikirim ke MikroTik)
app.use('/admin', blockTechnicianAccess, adminAuth, require('./routes/adminAreaIp'));
app.use('/admin', blockTechnicianAccess, adminAuth, require('./routes/adminNocAi'));
app.use('/admin', blockTechnicianAccess, adminAuth, require('./routes/adminBackbone'));

// Import dan gunakan route Access Point management
const adminAccessPointRouter = require('./routes/adminAccessPoint');
app.use('/admin/network/ap', blockTechnicianAccess, adminAuth, adminAccessPointRouter);

// Import dan gunakan route Coverage Area management
const adminCoverageAreaRouter = require('./routes/adminCoverageArea');
app.use('/admin/layanan/coverage', blockTechnicianAccess, adminAuth, adminCoverageAreaRouter);

// Import dan gunakan route Package management
const adminPackageRouter = require('./routes/adminPackage');
app.use('/admin/layanan/packages', blockTechnicianAccess, adminAuth, adminPackageRouter);

// Import dan gunakan route Admin CMS (Mini CMS)
const adminCMSRouter = require('./routes/adminCMS');
const adminHrisRouter = require('./routes/adminHris'); // NEW HRIS MOUNT
const adminCmsEditorRouter = require('./routes/adminCmsEditor');
const adminCmsProductsRouter = require('./routes/adminCmsProducts');
app.use('/admin', blockTechnicianAccess, adminCMSRouter);
app.use('/admin', blockTechnicianAccess, adminCmsEditorRouter);
app.use('/admin', blockTechnicianAccess, adminCmsProductsRouter);
app.use('/admin/hris', blockTechnicianAccess, adminAuth, adminHrisRouter); // ADD HRIS MIDDLEWARE




// Import dan gunakan route Public Landing Page
const publicRouter = require('./routes/public.js');
app.use('/', publicRouter);

// Public PDF Digital Signature (PAdES) Verifier Portal & API (/verify-pdf, /verifikasi, /api/public/verify-pdf)
const publicVerifyPdfRouter = require('./routes/publicVerifyPdf');
app.use('/', publicVerifyPdfRouter);

// Import dan gunakan route NMS API
const nmsApiRouter = require('./routes/api/nms');
app.use('/api/nms', blockTechnicianAccess, adminAuth, nmsApiRouter);

// Import dan gunakan route Mikrotik Webhook
const mikrotikWebhookRouter = require('./routes/mikrotikWebhook');
app.use('/api/webhook', mikrotikWebhookRouter);

// Import dan gunakan route Check Coverage API
const checkCoverageRouter = require('./routes/api/checkCoverage');
app.use('/api', checkCoverageRouter);

// Import dan gunakan route cache management
const cacheManagementRouter = require('./routes/cacheManagement');
app.use('/admin/cache', noCache, blockTechnicianAccess, cacheManagementRouter);

// Import dan gunakan route monitoring
const adminMonitoringRouter = require('./routes/adminMonitoring');
app.use('/admin/monitoring', blockTechnicianAccess, adminAuth, adminMonitoringRouter);

// Import dan gunakan route Centralized Multi-Device FCM Management & Client Registration
const fcmClientRoutes = require('./routes/fcmClientRoutes');
const adminFcmManagementRouter = require('./routes/adminFcmManagement');
app.use('/api/fcm', noCache, fcmClientRoutes.router);
app.use('/admin/fcm-management', noCache, blockTechnicianAccess, adminFcmManagementRouter);
app.use('/admin/monitoring-center/fcm', noCache, blockTechnicianAccess, adminFcmManagementRouter);

// Import dan gunakan route Monitoring Center
const adminMonitoringCenterRouter = require('./routes/adminMonitoringCenter');
app.use('/admin/monitoring-center', noCache, blockTechnicianAccess, adminAuth, adminMonitoringCenterRouter);

// (adminModemProxyRouter sudah didaftarkan di atas sebelum blockTechnicianAccess pada /admin)

// Import dan gunakan route adminNotifications
const adminNotificationsRouter = require('./routes/adminNotifications');
app.use('/admin/notifications', blockTechnicianAccess, adminAuth, adminNotificationsRouter);

// Import dan gunakan route broadcast
const adminBroadcastRouter = require('./routes/admin/broadcast');
app.use('/admin/broadcast', blockTechnicianAccess, adminAuth, adminBroadcastRouter);

// Import dan gunakan route router management
const adminRoutersRouter = require('./routes/admin/routers');
app.use('/admin/routers', blockTechnicianAccess, adminAuth, adminRoutersRouter);

// Import dan gunakan route Mutasi Layanan (Service Mutation)
const adminMutasiRouter = require('./routes/adminMutasi');
app.use('/admin', blockTechnicianAccess, adminAuth, adminMutasiRouter);

// Import dan gunakan route adminSecurity
const adminSecurityRouter = require('./routes/adminSecurity');
app.use('/admin/security', noCache, blockTechnicianAccess, adminAuth, adminSecurityRouter);
// System Management → Email & SMTP Settings
app.use('/admin/email', noCache, blockTechnicianAccess, adminAuth, require('./routes/adminEmail'));

// Import dan gunakan route Centralized User Management (/admin/users)
const adminUsersRouter = require('./routes/adminUsers');
app.use('/admin/users', noCache, blockTechnicianAccess, adminAuth, adminUsersRouter);

// Import dan gunakan route payment
const paymentRouter = require('./routes/payment');
app.use('/payment', paymentRouter);

// Import dan gunakan route testTroubleReport untuk debugging (hanya admin)
const testTroubleReportRouter = require('./routes/testTroubleReport');
app.use('/test/trouble', blockTechnicianAccess, adminAuth, testTroubleReportRouter);

// Import dan gunakan route trouble report untuk pelanggan
const troubleReportRouter = require('./routes/troubleReport');
app.use('/customer/trouble', troubleReportRouter);

// Import dan gunakan route voucher publik
const { router: publicVoucherRouter } = require('./routes/publicVoucher');
app.use('/voucher', publicVoucherRouter);

// Import dan gunakan route public tools
const publicToolsRouter = require('./routes/publicTools');
app.use('/tools', publicToolsRouter);

// Import dan gunakan route Speedtest (Ookla-style)
const speedtestRouter = require('./routes/speedtest');
app.use('/api/speedtest', speedtestRouter);
app.get('/speedtest', (req, res) => {
    res.render('public/speedtest');
});


// Import dan gunakan route public status
const publicStatusRouter = require('./routes/publicStatus');
app.use('/status', publicStatusRouter);

// Import dan gunakan route registrasi publik
const publicRegistrationRouter = require('./routes/publicRegistration');
app.use('/', publicRegistrationRouter);



// Import dan gunakan route Customer QR Hub
const publicHubRouter = require('./routes/publicHub');
app.use('/', publicHubRouter);

// Tambahkan webhook endpoint untuk voucher payment
app.use('/webhook/voucher', publicVoucherRouter);

// Import dan gunakan route API dashboard traffic
const apiDashboardRouter = require('./routes/apiDashboard');
app.use('/api', apiDashboardRouter);

// Import dan gunakan route API diagnostics (Troubleshoot)
const apiDiagnosticsRouter = require('./routes/apiDiagnostics');
app.use('/api/diagnostics', apiDiagnosticsRouter);

// Import dan gunakan route OCR
const ocrRoutes = require('./routes/ocrRoutes');
app.use('/api/customers', ocrRoutes);

// Konstanta
const VERSION = '1.0.0';

// Variabel global untuk menyimpan status koneksi WhatsApp
// (Tetap, karena status runtime)
global.whatsappStatus = {
    connected: false,
    qrCode: null,
    qrDataUrl: null,
    phoneNumber: null,
    connectedSince: null,
    status: 'disconnected',
    provider: getSetting('whatsapp_provider', 'baileys'),
    lastError: null,
    lastStatusCode: null,
    reconnectAttempt: 0,
    nextRetryInMs: null
};

// HAPUS global.appSettings
// Pastikan direktori sesi WhatsApp ada (gunakan path absolut yang konsisten)
const configuredSessionPath = getSetting('whatsapp_session_path', './whatsapp-session');
const sessionDir = path.isAbsolute(configuredSessionPath)
    ? configuredSessionPath
    : path.resolve(__dirname, configuredSessionPath);
if (!fs.existsSync(sessionDir)) {
    fs.mkdirSync(sessionDir, { recursive: true });
    logger.info(`Direktori sesi WhatsApp dibuat: ${sessionDir}`);
}

// Route untuk health check
app.get('/health', (req, res) => {
    res.json({
        status: 'ok',
        version: VERSION,
        whatsapp: global.whatsappStatus.status
    });
});

// Public adaptive CAPTCHA status check (never exposes secret key)
app.get('/api/security/captcha-status', noCache, async (req, res) => {
    try {
        const { authSecurityService } = require('./services/authSecurityService');
        const portal = String(req.query.portal || 'customer').toLowerCase().slice(0, 32);
        const status = await authSecurityService.isCaptchaRequiredForRequest(req, portal, '');
        res.json({
            success: true,
            configured: status.configured,
            active: status.active,
            required: status.required,
            siteKey: status.active ? status.siteKey : ''
        });
    } catch (_) {
        res.json({ success: true, configured: false, active: false, required: false, siteKey: '' });
    }
});

// Route untuk mendapatkan status WhatsApp (metadata sensitif hanya untuk admin)
app.get('/whatsapp/status', (req, res) => {
    const isAdmin = !!(req.session && req.session.isAdmin);
    res.json({
        status: global.whatsappStatus.status,
        connected: global.whatsappStatus.connected,
        ...(isAdmin ? {
            phoneNumber: global.whatsappStatus.phoneNumber,
            connectedSince: global.whatsappStatus.connectedSince,
            provider: global.whatsappStatus.provider || getSetting('whatsapp_provider', 'baileys'),
            lastError: global.whatsappStatus.lastError || null,
            hasQr: !!global.whatsappStatus.qrCode
        } : {})
    });
});

// Redirect root ke portal pelanggan (Moved to publicRouter in routes/public.js for dynamic landing)
// app.get('/', (req, res) => {
//     res.render('customer/dashboard/landing');
// });

// Import PPPoE monitoring modules
const pppoeMonitor = require('./config/pppoe-monitor');
const pppoeCommands = require('./config/pppoe-commands');

// Perintah modem lewat chat
const modemCommands = require('./services/modem').commands;

// Import MikroTik commands module
const mikrotikCommands = require('./config/mikrotik-commands');

// Import RX Power Monitor module

// Tambahkan view engine dan static
app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));

// Protect sensitive paths again before the broad static mount (belt and suspenders)
app.use((req, res, next) => {
    const sensitive = [
        '/uploads/ktp', '/uploads/customer-docs', '/uploads/payments',
        '/uploads/payment-proofs', '/uploads/remittances', '/uploads/ktp_temp',
        '/uploads/proofs', '/uploads/receipts', '/uploads/expenses',
        '/uploads/customers', '/uploads/gold_assets'
    ];
    const lowerPath = req.path.toLowerCase();
    if (sensitive.some(s => lowerPath.startsWith(s)) || sensitive.some(s => lowerPath.startsWith('/public' + s))) {
        return protectSensitiveFiles(req, res, next);
    }
    next();
});

app.use(express.static(path.join(__dirname, 'public')));
// Placeholder icons to avoid 404 before real assets are uploaded
try {
    const staticIcons = require('./routes/staticIcons');
    app.use('/', staticIcons);
} catch (e) {
    logger.warn('staticIcons route not loaded:', e.message);
}
// Mount customer portal
// Formulir Pendaftaran PDF milik pelanggan yang login (identitas dari session)
app.use('/customer', noCache, registrationFormRoutes.customerRouter);
const customerPortal = require('./routes/customerPortal');
app.use('/customer', noCache, customerPortal);

// Mount employee portal (HRIS Attendance)
const employeeRouter = require('./routes/employee');
app.use('/employee', employeeRouter);

// Mount customer Google auth routes
const customerAuthGoogle = require('./routes/customerAuthGoogle');
app.use('/customer/auth', customerAuthGoogle);

// Mount customer billing portal
const customerBillingRouter = require('./routes/customerBilling');
app.use('/customer/billing', customerBillingRouter);

// Push Notification Routes
app.post('/client/api/subscribe', pushController.subscribe);
app.post('/admin/settings/test-push', blockTechnicianAccess, adminAuth, pushController.testPush);

// Import dan gunakan route teknisi portal
const { router: technicianAuthRouter } = require('./routes/technicianAuth');
app.use('/technician', technicianAuthRouter);
// Alias Bahasa Indonesia untuk teknisi
app.use('/teknisi', technicianAuthRouter);

// Import dan gunakan route dashboard teknisi
const technicianDashboardRouter = require('./routes/technicianDashboard');
app.use('/technician', technicianDashboardRouter);
// Alias Bahasa Indonesia untuk dashboard teknisi
app.use('/teknisi', technicianDashboardRouter);

// Import dan gunakan route technician cable network
const technicianCableNetworkRouter = require('./routes/technicianCableNetwork');
app.use('/technician', technicianCableNetworkRouter);
// Alias Bahasa Indonesia untuk technician cable network
app.use('/teknisi', technicianCableNetworkRouter);

// =====================================================
// CASHIER PORTAL (Portal Kasir)
// =====================================================

// Import dan gunakan route Cashier Auth (login/logout)
const { router: cashierAuthRouter } = require('./routes/cashierAuth');
app.use('/cashier', noCache, cashierAuthRouter);

// Import dan gunakan route Cashier Dashboard
const cashierDashboardRouter = require('./routes/cashierDashboard');
app.use('/cashier', noCache, cashierDashboardRouter);

// Admin: Manajemen Kasir
const adminCashiersRouter = require('./routes/adminCashiers');
app.use('/admin/cashiers', noCache, blockTechnicianAccess, adminAuth, adminCashiersRouter);

// Halaman pengumuman gangguan upstream (publik, tanpa data pelanggan)
app.get('/pengumuman-gangguan', (req, res) => {
    const alert = require('./services/upstreamAlert').config();
    res.set({ 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex, nofollow' });
    res.render('customer/dashboard/gangguan', {
        active: !!alert.active, down: alert.reason === 'down', title: alert.title,
        text: alert.reason === 'down' ? alert.textDown : alert.textBackup, since: alert.since,
        companyHeader: getSetting('company_header', 'MediaTech Digital'), adminWA: String(getSetting('admins.0', '') || '').replace(/\D/g, '')
    });
});

// Admin: portal isolir PPPoE (aturan MikroTik)
app.use('/admin/isolir-portal', noCache, blockTechnicianAccess, adminAuth, require('./routes/adminIsolirPortal'));

// Halaman Isolir - menampilkan info dari settings.json dan auto-resolve nama
app.get('/isolir', async (req, res) => {
    try {
        const { getSettingsWithCache, getSetting } = require('./config/settingsManager');
        const billingManager = require('./config/billing');

        const settings = getSettingsWithCache();
        const companyHeader = getSetting('company_header', 'MEDIATECH DIGITAL');
        const adminWA = getSetting('admins.0', '6281234567890'); // format 62...
        const adminDisplay = adminWA && adminWA.startsWith('62') ? ('0' + adminWA.slice(2)) : (adminWA || '-');

        let customerId = (req.session ? req.session.detected_customer_id : 0) || 0;
        let customerName = (req.query.nama || req.query.name || '').toString().trim();

        // Jika customerId ada di session tapi nama kosong, ambil dari DB
        if (customerId !== 0 && !customerName) {
            try {
                const c = await billingManager.getCustomerById(customerId);
                if (c) customerName = c.name;
            } catch (e) { }
        }

        // 1. Deteksi otomatis via IP tepercaya (Seamless Detection — anti header spoofing)
        const { resolveTrustedClientIp } = require('./utils/ipSecurityUtils');
        const clientIp = resolveTrustedClientIp(req) || '';

        if (customerId === 0) {
            try {
                const mikrotik = require('./config/mikrotik');
                const activeConns = await mikrotik.getActivePPPoEConnections();
                if (activeConns && activeConns.success && Array.isArray(activeConns.data)) {
                    const match = activeConns.data.find(c => c.address === clientIp);
                    if (match) {
                        let c = await billingManager.getCustomerByPPPoE(match.name);
                        if (!c) c = await billingManager.getCustomerByUsername(match.name);

                        if (c) {
                            customerId = c.id;
                            customerName = c.name;
                            if (req.session) req.session.detected_customer_id = customerId;
                        }
                    }
                }
            } catch (e) {
                console.error('Seamless detection fail in /isolir:', e);
            }
        }

        // 2. Fallback: Deteksi via session
        if (!customerName || customerId === 0) {
            const sessionUsername = req.session && (req.session.customer_username || req.session.username);
            if (sessionUsername) {
                try {
                    const c = await billingManager.getCustomerByUsername(sessionUsername);
                    if (c && c.name) {
                        customerName = c.name;
                        customerId = c.id;
                    }
                } catch { }
            }
        }

        if (!customerName) customerName = 'Pelanggan';

        // Logo path dari settings.json
        const logoFile = settings.logo_filename || 'logo.png';
        const logoPath = `/public/img/${logoFile}`;

        // Payment accounts
        const paymentAccounts = settings.payment_accounts || {};

        // 4. Cari tagihan terakhir yang belum dibayar (untuk Quick Pay)
        let lastInvoiceNumber = null;
        let hasUnpaidInvoice = false;
        let qris = null;
        if (customerId !== 0) {
            try {
                const invoices = await billingManager.getInvoicesByCustomer(customerId);
                const unpaid = invoices.filter(inv => inv.status === 'unpaid')
                    .sort((a, b) => b.id - a.id); // Teranyar dulu
                if (unpaid.length > 0) {
                    lastInvoiceNumber = unpaid[0].invoice_number;
                    hasUnpaidInvoice = true;
                }
                // Satu tagihan: QRIS langsung tampil. Lebih dari satu: pelanggan memilih di Quick Pay.
                if (unpaid.length === 1) qris = await require('./services/isolirQris').qrisFor(unpaid[0]);
            } catch (e) {
                console.error('Error fetching invoices for isolir:', e);
            }
        }

        const isolirStage = await require('./services/isolirStage').status(customerId).catch(() => null);
        await require('./services/isolirViews').record(customerId).catch((e) => logger.warn(`[ISOLIR] catatan buka halaman gagal: ${e.message}`));
        const promo = require('./services/isolirPortal').promo();
        res.render('customer/dashboard/isolir', {
            promo: promo.enabled ? promo : null,
            isolirStage,
            reminderActive: !!require('./services/isolirPortal').config().reminder,
            qris,
            companyHeader,
            adminWA,
            adminDisplay,
            customerName: customerName.slice(0, 64),
            customerId,
            logoPath,
            paymentAccounts,
            lastInvoiceNumber,
            hasUnpaidInvoice,
            encodeURIComponent
        });
    } catch (error) {
        console.error('Error rendering isolir page:', error);
        res.status(500).send('Gagal memuat halaman isolir');
    }
});

// Import dan gunakan route tukang tagih (collector)
const { router: collectorAuthRouter } = require('./routes/collectorAuth');
app.use('/collector', collectorAuthRouter);

// Import dan gunakan route dashboard tukang tagih
const collectorDashboardRouter = require('./routes/collectorDashboard');
app.use('/collector', noCache, collectorDashboardRouter);

// Import dan gunakan route cek update
const versionCheckRouter = require('./routes/versionCheck');
app.use('/api/version', versionCheckRouter);

// Helper penentuan beranda sesuai portal yang diakses
function resolveErrorHome(reqPath) {
    const p = String(reqPath || '');
    if (p.startsWith('/admin')) return { homeUrl: '/admin/dashboard', homeLabel: 'Ke Dashboard Admin' };
    if (p.startsWith('/customer')) return { homeUrl: '/customer/dashboard', homeLabel: 'Ke Portal Pelanggan' };
    if (p.startsWith('/technician') || p.startsWith('/teknisi')) return { homeUrl: '/technician/dashboard', homeLabel: 'Ke Portal Teknisi' };
    if (p.startsWith('/collector')) return { homeUrl: '/collector/dashboard', homeLabel: 'Ke Portal Kolektor' };
    if (p.startsWith('/agent')) return { homeUrl: '/agent/dashboard', homeLabel: 'Ke Portal Agent' };
    if (p.startsWith('/cashier')) return { homeUrl: '/cashier/dashboard', homeLabel: 'Ke Portal Kasir' };
    return { homeUrl: '/', homeLabel: 'Ke Halaman Utama' };
}

function isJsonLikeRequest(req) {
    const p = String(req.path || '');
    const accept = String(req.headers.accept || '');
    return Boolean(
        req.xhr
        || p.startsWith('/api/')
        || (accept.includes('application/json') && !accept.includes('text/html'))
    );
}

// 404 Not Found Handler — ganti default "Cannot GET /..." Express dengan halaman error profesional
app.use((req, res) => {
    if (isJsonLikeRequest(req)) {
        return res.status(404).json({
            success: false,
            code: 'NOT_FOUND',
            message: 'Endpoint atau halaman tidak ditemukan.'
        });
    }
    const { homeUrl, homeLabel } = resolveErrorHome(req.path);
    const companyName = getSetting('company_header', 'MediaTech Digital');
    return res.status(404).render('http-error', {
        statusCode: 404,
        statusLabel: 'Not Found',
        title: 'Halaman Tidak Ditemukan',
        description: 'Halaman yang Anda cari tidak tersedia, telah dipindahkan, atau alamat URL yang dimasukkan salah.',
        requestPath: String(req.path || '/').slice(0, 140),
        companyName,
        homeUrl,
        homeLabel,
        requestId: req.requestId || ''
    });
});

// Global Express Error Handler — cegah kebocoran stack trace ke browser
app.use((err, req, res, next) => {
    if (res.headersSent) return next(err);
    const statusCode = Number(err && (err.status || err.statusCode)) || 500;
    const safeStatus = (statusCode >= 400 && statusCode < 600) ? statusCode : 500;
    logger.error(`[HTTP-${safeStatus}] ${req.method} ${req.originalUrl}: ${err && err.message ? err.message : err}`);

    if (isJsonLikeRequest(req)) {
        return res.status(safeStatus).json({
            success: false,
            code: safeStatus === 403 ? 'FORBIDDEN' : (safeStatus === 400 ? 'BAD_REQUEST' : 'INTERNAL_ERROR'),
            message: safeStatus < 500 && err && err.message
                ? err.message
                : 'Terjadi gangguan pada server. Silakan coba beberapa saat lagi.'
        });
    }

    const { homeUrl, homeLabel } = resolveErrorHome(req.path);
    const companyName = getSetting('company_header', 'MediaTech Digital');
    const isForbidden = safeStatus === 403;
    const isBadReq = safeStatus === 400;
    return res.status(safeStatus).render('http-error', {
        statusCode: safeStatus,
        statusLabel: isForbidden ? 'Forbidden' : (isBadReq ? 'Bad Request' : 'Server Error'),
        title: isForbidden
            ? 'Akses Ditolak'
            : (isBadReq ? 'Permintaan Tidak Valid' : 'Terjadi Gangguan Sistem'),
        description: isForbidden
            ? 'Anda tidak memiliki izin untuk mengakses halaman ini.'
            : (isBadReq
                ? 'Permintaan tidak dapat diproses. Periksa kembali data atau tautan yang Anda buka.'
                : 'Maaf, terjadi kendala sementara pada server kami. Silakan muat ulang halaman atau coba beberapa saat lagi.'),
        requestPath: String(req.path || '/').slice(0, 140),
        companyName,
        homeUrl,
        homeLabel,
        requestId: req.requestId || ''
    });
});

// Inisialisasi scheduled tasks
const scheduledTasks = require('./config/scheduledTasks');

// Inisialisasi WhatsApp dan PPPoE monitoring
try {
    whatsapp.connectToWhatsApp().then(sock => {
        if (sock) {
            // Set sock instance untuk whatsapp
            whatsapp.setSock(sock);

            // Make WhatsApp socket globally available (selalu ambil instance aktif terbaru)
            global.whatsappSocket = sock;
            global.getWhatsAppSocket = () => whatsapp.getSock();

            // Set sock instance untuk PPPoE monitoring
            pppoeMonitor.setSock(sock);

            // Initialize Agent WhatsApp Commands
            const AgentWhatsAppIntegration = require('./config/agentWhatsAppIntegration');
            const agentWhatsApp = new AgentWhatsAppIntegration(whatsapp);
            agentWhatsApp.initialize();

            console.log('ðŸ¤– Agent WhatsApp Commands initialized');
            pppoeCommands.setSock(sock);

            // Set sock instance untuk balasan perintah modem
            modemCommands.setSock(sock);

            // Set sock instance untuk MikroTik commands
            mikrotikCommands.setSock(sock);

            // Set sock instance untuk RX Power Monitor
            // Set sock instance untuk trouble report
            const troubleReport = require('./config/troubleReport');
            troubleReport.setSockInstance(sock);

            // Initialize scheduled tasks
            scheduledTasks.initialize();

            // Initialize database tables for legacy databases without agent feature
            const initAgentTables = () => {
                return new Promise((resolve, reject) => {
                    try {
                        // AgentManager sudah memiliki createTables() yang otomatis membuat semua tabel agent
                        const AgentManager = require('./config/agentManager');
                        const agentManager = new AgentManager();
                        console.log('âœ… Agent tables created/verified by AgentManager');
                        resolve();
                    } catch (error) {
                        console.error('Error initializing agent tables:', error);
                        reject(error);
                    }
                });
            };

            // Call init after database connected
            initAgentTables().then(() => {
                console.log('Database initialization completed successfully');
            }).catch((err) => {
                console.error('Database initialization failed:', err);
            });

            // Initialize PPPoE monitoring jika MikroTik dikonfigurasi
            if (getSetting('mikrotik_host') && getSetting('mikrotik_user') && getSetting('mikrotik_password')) {
                pppoeMonitor.initializePPPoEMonitoring().then(() => {
                    logger.info('PPPoE monitoring initialized');
                }).catch((err) => {
                    logger.error('Error initializing PPPoE monitoring:', err);
                });
            }

            // Initialize Monitoring Service
            try {
                // Start Monitoring & Usage Services
                const monitoringService = require('./services/monitoringService');
                monitoringService.start();

                const usageService = require('./services/usageService');
                usageService.start();
                logger.info('Monitoring Service initialized');
            } catch (err) {
                logger.error('Error initializing Monitoring Service:', err);
            }

            // Initialize Interval Manager (replaces individual monitoring systems)
            try {
                const intervalManager = require('./config/intervalManager');
                intervalManager.initialize();
                logger.info('Interval Manager initialized with all monitoring systems');
            } catch (err) {
                logger.error('Error initializing Interval Manager:', err);
            }

            // Initialize MikroTik Mirror Service for 2000+ user performance
            try {
                const mikrotikMirrorService = require('./services/mikrotikMirrorService');
                mikrotikMirrorService.start();
                logger.info('MikroTik Mirror Service initialized');
            } catch (err) {
                logger.error('Error initializing MikroTik Mirror Service:', err);
            }
        }
    }).catch(err => {
        logger.error('Error connecting to WhatsApp:', err);
    });

    // Mulai monitoring PPPoE lama jika dikonfigurasi (fallback)
    // HANYA jalankan jika auto-schedule diaktifkan dari UI (agar toggle UI dihormati)
    if (getSetting('mikrotik_host') && getSetting('mikrotik_user') && getSetting('mikrotik_password')) {
        const legacyAutoEnabled = getSetting('pppoe_monitor.auto_schedule_enabled', 'false') === 'true';
        if (legacyAutoEnabled) {
            monitorPPPoEConnections().catch(err => {
                logger.error('Error starting legacy PPPoE monitoring:', err);
            });
        } else {
            logger.info('[PPPoE Legacy] Auto-schedule nonaktif, monitoring lama tidak dijalankan.');
        }
    }
} catch (error) {
    logger.error('Error initializing services:', error);
}

// Initialize Telegram Bot
try {
    const telegramBot = require('./config/telegramBot');

    // Start bot if enabled
    telegramBot.start().then(() => {
        logger.info('Telegram bot initialization completed');
    }).catch(err => {
        logger.error('Error starting Telegram bot:', err);
    });
} catch (error) {
    logger.error('Error initializing Telegram bot:', error);
}

// Initialize Backup Cronjob
try {
    const backupService = require('./services/backupService');
    backupService.initBackupCron();
} catch (error) {
    logger.error('Error initializing Backup Cronjob:', error);
}

// Initialize Registration Draft Cleanup Cronjob (every hour + startup sweep)
try {
    const cron = require('node-cron');
    const registrationDraftService = require('./services/registrationDraftService');
    cron.schedule('15 * * * *', () => {
        registrationDraftService.cleanupExpiredDrafts().catch(() => {});
    });
    setTimeout(() => {
        registrationDraftService.cleanupExpiredDrafts().catch(() => {});
    }, 15000).unref();
    logger.info('✅ Registration Draft cleanup cronjob scheduled (hourly)');
} catch (error) {
    logger.error('Error initializing Registration Draft cleanup cronjob:', error);
}

// Tambahkan delay yang lebih lama untuk reconnect WhatsApp
const RECONNECT_DELAY = 30000; // 30 detik

// Fungsi untuk memulai server hanya pada port yang dikonfigurasi di settings.json
function startServer(portToUse) {
    // Pastikan port adalah number
    const port = parseInt(portToUse);
    if (isNaN(port) || port < 1 || port > 65535) {
        logger.error(`Port tidak valid: ${portToUse}`);
        process.exit(1);
    }

    logger.info(`Memulai server pada port yang dikonfigurasi: ${port}`);
    logger.info(`Port diambil dari settings.json - tidak ada fallback ke port alternatif`);

    // Hanya gunakan port dari settings.json, tidak ada fallback
    try {
        // Pengalih halaman isolir (hanya aktif bila portal isolir sudah dipasang)
        require('./services/isolirPortal').startRedirect().catch((error) => logger.error(`[ISOLIR] ${error.message}`));
        require('./services/isolirStage').start();
        require('./services/upstreamAlert').start();
        require('./services/metroMonitor').start();
        require('./services/pppoeDowntime').start();
        require('./services/aiOutageWatcherService').start();
        require('./services/pppoeAlertService').start();
        // Pisahkan tabel log/histori besar ke data/logs.db (zero-loss, idempotent) sebelum sampler mulai
        require('./services/logDatabaseService').migrateLogTablesToLogsDb()
            .catch((err) => logger.warn(`[LOGS-DB] ${err.message}`))
            .finally(() => {
                require('./services/oltTrafficStatsService').startBackgroundSampler();
                require('./services/mikrotikSnmpMonitorService').startSampler(60000);
                require('./services/apSnmpMonitorService').startSampler(60000);
            });
        const server = app.listen(port, () => {
            logger.info(`âœ… Server berhasil berjalan pada port ${port}`);
            logger.info(`ðŸŒ Web Portal tersedia di: http://localhost:${port}`);
            logger.info(`Environment: ${process.env.NODE_ENV || 'development'}`);
            // Update global.appSettings.port dengan port yang berhasil digunakan
            // global.appSettings.port = port.toString(); // Hapus ini
        }).on('error', (err) => {
            if (err.code === 'EADDRINUSE') {
                logger.error(`âŒ ERROR: Port ${port} sudah digunakan oleh aplikasi lain!`);
                logger.error(`ðŸ’¡ Solusi: Hentikan aplikasi yang menggunakan port ${port} atau ubah port di settings.json`);
                logger.error(`ðŸ” Cek aplikasi yang menggunakan port: netstat -ano | findstr :${port}`);
            } else {
                logger.error('âŒ Error starting server:', err.message);
            }
            process.exit(1);
        });
        if (typeof adminModemProxyRouter.attachModemProxyUpgrade === 'function') {
            adminModemProxyRouter.attachModemProxyUpgrade(server, sessionMiddleware);
        }

        // Non-blocking background warmup of FCM schema, APK Builder schema & persistent local KTP OCR workers
        setTimeout(() => {
            require('./migrations/fcm_schema').runFcmMigration().catch((err) => {
                logger.warn(`[FCM] Startup migration check warning: ${err.message}`);
            });
            require('./migrations/apk_builder_schema').runApkBuilderMigration().catch((err) => {
                logger.warn(`[APK-BUILDER] Startup migration check warning: ${err.message}`);
            });
            require('./migrations/backup_dr_schema').runBackupDrMigration()
                .then(() => require('./services/backupSchedulerService').reloadSchedules())
                .catch((err) => {
                    logger.warn(`[BACKUP-DR] Startup migration/scheduler check warning: ${err.message}`);
                });
            require('./migrations/google_oauth_schema').runGoogleOAuthMigration().catch((err) => {
                logger.warn(`[GOOGLE-OAUTH] Startup migration check warning: ${err.message}`);
            });
            require('./migrations/security_hardening_schema').runSecurityHardeningMigration()
                .then(() => require('./services/authSecurityService').authSecurityService.ensureInitialized())
                .catch((err) => {
                    logger.warn(`[AUTH-SECURITY] Startup migration check warning: ${err.message}`);
                });
            require('./services/digitalSignature/digitalSignatureService').ensureReady().catch((err) => {
                logger.warn(`[DIGITAL-SIGNATURE] Startup schema check warning: ${err.message}`);
            });
            const ocrService = require('./services/ocrService');
            ocrService.warmup().catch((err) => {
                logger.warn(`[OCR] Background warmup skipped: ${err.message}`);
            });
        }, 1200);
    } catch (error) {
        logger.error(`âŒ Terjadi kesalahan saat memulai server:`, error.message);
        process.exit(1);
    }
}

// Mulai server dengan port dari settings.json
const port = getSetting('server_port', 4555);
logger.info(`Attempting to start server on configured port: ${port}`);

// Mulai server dengan port dari konfigurasi
startServer(port);

mikrotikBackupService.initScheduler();

// Start Monitoring Center periodic live health checks & global process safety hooks
try {
    const healthCheckService = require('./services/healthCheckService');
    const auditService = require('./services/auditService');
    if (process.env.NODE_ENV !== 'test') {
        healthCheckService.startPeriodicHealthChecks(60000);
    }
    process.on('unhandledRejection', (reason) => {
        const msg = reason instanceof Error ? reason.message : String(reason);
        logger.error(`[PROCESS] Unhandled Rejection: ${msg}`);
        auditService.logSystemEvent({
            service: 'APPLICATION',
            category: 'APPLICATION',
            event: 'UNHANDLED_REJECTION',
            severity: 'CRITICAL',
            errorCode: reason?.code || 'UNHANDLED_REJECTION',
            status: 'FAILED',
            message: `Unhandled Promise Rejection: ${msg}`,
            stackTrace: reason instanceof Error ? reason : String(reason)
        }).catch(() => {});
    });
} catch (mcBootErr) {
    logger.error('Error initializing Monitoring Center runtime hooks:', mcBootErr);
}

// Gunakan Centralized Error Handler (harus ditempatkan sebagai middleware TERAKHIR setelah semua routes)
app.use(errorHandler);

// Export app untuk testing
module.exports = app;
