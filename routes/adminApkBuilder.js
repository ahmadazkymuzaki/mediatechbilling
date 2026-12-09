/**
 * MediaTech APK Builder — Admin Dashboard Router & Protected API
 * Mounted at: /admin/apk-builder
 *
 * Access Policy:
 *  - Accessible ONLY by interactive Super Admin or Admin explicitly granted 'apk_builder_manage'.
 *  - Signing Configuration (/api/portals/:portal/signing) strictly restricted to Super Admin.
 *  - NOC, Collector, Customer, Technician, Cashier, Agent, API Tokens, and Unauthenticated users are blocked.
 *  - Core Principle: 1 PORTAL = 1 BUILD = 1 FILE APK.
 */
const express = require('express');
const { getClientIp: resolveClientIp } = require('../utils/ipSecurityUtils');
const multer = require('multer');
const router = express.Router();
const db = require('../services/database');
const apkBuilderService = require('../services/apkBuilderService');
const auditService = require('../services/auditService');
const { getSetting } = require('../config/settingsManager');
const { verifyPortalJwt } = require('../utils/securityConfig');

const uploadJson = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 2 * 1024 * 1024 } // 2 MB max for google-services.json
});

const uploadAsset = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 5 * 1024 * 1024 } // 5 MB max for icon/logo/splash
});

const uploadKeystore = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 5 * 1024 * 1024 } // 5 MB max for .jks/.keystore
});

function readCookie(req, name) {
    if (req.cookies && req.cookies[name]) return req.cookies[name];
    const hdr = req.headers?.cookie || '';
    const match = hdr.split(';').map(s => s.trim()).find(s => s.startsWith(`${name}=`));
    return match ? decodeURIComponent(match.slice(name.length + 1)) : null;
}

function dbGet(sql, params = []) {
    return new Promise((resolve) => {
        db.get(sql, params, (err, row) => resolve(!err && row ? row : null));
    });
}

function getClientIp(req) {
    return resolveClientIp(req); // resolver terpusat (tidak mempercayai X-Forwarded-For dari klien)
}

function jsonSafe(data) {
    return JSON.stringify(data ?? null)
        .replace(/</g, '\\u003c')
        .replace(/>/g, '\\u003e')
        .replace(/&/g, '\\u0026')
        .replace(/\u2028/g, '\\u2028')
        .replace(/\u2029/g, '\\u2029');
}

/**
 * Strict RBAC Middleware for MediaTech APK Builder
 */
function requireApkBuilderAuth(options = { superAdminOnly: false }) {
    return async (req, res, next) => {
        const wantsJson = req.xhr || req.headers.accept?.includes('application/json') || req.path.startsWith('/api/');

        // Restore Admin session from signed JWT cookie if session not hydrated yet
        if (!req.session?.isAdmin && !req.session?.isNoc) {
            const adminToken = readCookie(req, 'admin_token');
            if (adminToken) {
                try {
                    const dec = verifyPortalJwt(adminToken, 'admin');
                    if (dec?.adminId && String(dec.adminRole || '').toLowerCase() !== 'noc') {
                        req.session.isAdmin = true;
                        req.session.adminId = dec.adminId;
                        req.session.adminUser = dec.adminUser;
                        req.session.adminRole = dec.adminRole || 'admin';
                    }
                } catch (_) {}
            }
        }

        // 1. Block unauthenticated requests or non-admin portals (Customer, Collector, Technician, NOC, Cashier, Agent)
        if (!req.session || !req.session.isAdmin || req.session.isNoc || String(req.session.adminRole || '').toLowerCase() === 'noc') {
            if (req.session && (req.session.isNoc || req.session.isCollector || req.session.customer || req.session.isTechnician || req.session.isCashier || req.session.agentId)) {
                await auditService.logSecurityIncident({
                    req,
                    eventType: 'UNAUTHORIZED_ACCESS',
                    severity: 'HIGH',
                    riskScore: 80,
                    targetResource: req.originalUrl,
                    description: 'Percobaan akses tidak sah ke MediaTech APK Builder dari portal non-Admin',
                    status: 'BLOCKED'
                }).catch(() => {});
                if (wantsJson) {
                    return res.status(403).json({ success: false, message: 'Akses ditolak (403): APK Builder hanya dapat diakses oleh Super Admin.' });
                }
                return res.status(403).render('error', { message: 'Akses ditolak: Anda tidak memiliki izin mengakses APK Builder.', error: { status: 403 } });
            }

            if (wantsJson) {
                return res.status(401).json({ success: false, message: 'Autentikasi Super Admin diperlukan untuk mengakses APK Builder.' });
            }
            return res.redirect('/admin/login');
        }

        // 2. Block static non-interactive API tokens
        if (req.session.isApiToken) {
            return res.status(403).json({ success: false, message: 'APK Builder hanya dapat diakses melalui sesi login interaktif.' });
        }

        // 3. Verify Super Admin vs explicit apk_builder_manage permission in admins table
        const adminId = req.session.adminId ? Number(req.session.adminId) : null;
        const dbAdmin = adminId ? await dbGet('SELECT id, username, role, permissions FROM admins WHERE id = ?', [adminId]) : null;
        const effectiveRole = String(dbAdmin?.role || req.session.adminRole || '').toLowerCase();
        const isSuperAdmin = ['super_admin', 'superadmin', 'owner'].includes(effectiveRole) || adminId === 1;

        if (options.superAdminOnly && !isSuperAdmin) {
            await auditService.logSecurityIncident({
                req,
                eventType: 'PRIVILEGE_ESCALATION_ATTEMPT',
                severity: 'HIGH',
                riskScore: 75,
                targetResource: req.originalUrl,
                description: `Admin non-Super (${req.session.adminUser || adminId}) mencoba mengubah APK Signing Keystore`,
                status: 'BLOCKED'
            }).catch(() => {});
            return res.status(403).json({
                success: false,
                message: 'Akses ditolak (403): Konfigurasi Signing Keystore hanya dapat diatur oleh Super Admin.'
            });
        }

        if (!isSuperAdmin) {
            let explicitPerms = [];
            if (dbAdmin && dbAdmin.permissions) {
                try {
                    const parsed = JSON.parse(dbAdmin.permissions);
                    if (Array.isArray(parsed)) explicitPerms = parsed;
                } catch (_) {}
            }
            if (!explicitPerms.includes('apk_builder_manage')) {
                await auditService.logSecurityIncident({
                    req,
                    eventType: 'UNAUTHORIZED_ACCESS',
                    severity: 'MEDIUM',
                    riskScore: 65,
                    targetResource: req.originalUrl,
                    description: `Admin ${req.session.adminUser || adminId} ditolak mengakses APK Builder (tanpa permission apk_builder_manage)`,
                    status: 'BLOCKED'
                }).catch(() => {});
                if (wantsJson) {
                    return res.status(403).json({
                        success: false,
                        message: 'Akses ditolak (403): Diperlukan role Super Admin atau permission khusus apk_builder_manage.'
                    });
                }
                return res.status(403).render('error', {
                    message: 'Akses ditolak: Diperlukan role Super Admin atau permission khusus apk_builder_manage.',
                    error: { status: 403 }
                });
            }
        }

        req.apkActor = {
            id: `admin:${adminId || 1}`,
            name: dbAdmin?.username || req.session.adminUser || 'Super Admin',
            role: isSuperAdmin ? 'super_admin' : 'admin',
            isSuperAdmin
        };
        return next();
    };
}

function handleMultipartUpload(mw) {
    return (req, res, next) => {
        mw(req, res, (err) => {
            if (err) {
                const msg = err.code === 'LIMIT_FILE_SIZE'
                    ? 'Ukuran file melebihi batas maksimum yang diizinkan.'
                    : `Gagal memproses unggahan file: ${err.message}`;
                return res.status(400).json({ success: false, message: msg });
            }
            next();
        });
    };
}

// =============================================================================
// 1. MAIN ADMIN DASHBOARD PAGE (/admin/apk-builder)
// =============================================================================
router.get('/', requireApkBuilderAuth(), async (req, res) => {
    try {
        const overview = await apkBuilderService.getAllPortalSummaries();
        const initialPortal = ['customer', 'admin', 'collector'].includes(String(req.query.portal || '').toLowerCase())
            ? String(req.query.portal).toLowerCase()
            : null;
        const initialDetail = initialPortal ? await apkBuilderService.getPortalDetail(initialPortal) : null;

        res.render('admin/system/apk-builder', {
            page: 'apk_builder',
            title: 'MediaTech APK Builder',
            companyName: getSetting('company_name', 'MediaTech Digital'),
            adminUser: req.apkActor.name,
            apkActor: req.apkActor,
            overview,
            initialPortal,
            initialDetail,
            jsonSafe
        });
    } catch (error) {
        res.status(500).render('error', {
            message: `Gagal memuat MediaTech APK Builder: ${error.message}`,
            error: { status: 500 }
        });
    }
});

// =============================================================================
// 2. PROTECTED JSON API ENDPOINTS
// =============================================================================

// Overview of all 3 portals + toolchain environment + audit logs
router.get('/api/overview', requireApkBuilderAuth(), async (req, res) => {
    try {
        const overview = await apkBuilderService.getAllPortalSummaries();
        res.json({
            success: true,
            ...overview,
            actor: req.apkActor
        });
    } catch (error) {
        res.status(error.statusCode || 500).json({ success: false, message: error.message });
    }
});

// Single portal full detail (config, firebase history, build history, artifacts)
router.get('/api/portals/:portal', requireApkBuilderAuth(), async (req, res) => {
    try {
        const detail = await apkBuilderService.getPortalDetail(req.params.portal);
        res.json({
            success: true,
            detail,
            actor: req.apkActor
        });
    } catch (error) {
        res.status(error.statusCode || 500).json({ success: false, message: error.message });
    }
});

// Update General / Branding Colors / Android Configuration for ONE portal
router.post('/api/portals/:portal/config', requireApkBuilderAuth(), async (req, res) => {
    try {
        const detail = await apkBuilderService.updatePortalConfig(
            req.params.portal,
            req.body || {},
            req.apkActor,
            getClientIp(req)
        );
        res.json({
            success: true,
            message: 'Konfigurasi portal berhasil diperbarui.',
            detail
        });
    } catch (error) {
        res.status(error.statusCode || 500).json({ success: false, message: error.message });
    }
});

// Upload & strictly validate google-services.json for ONE portal
router.post(
    '/api/portals/:portal/firebase',
    requireApkBuilderAuth(),
    handleMultipartUpload(uploadJson.single('firebase_file')),
    async (req, res) => {
        try {
            const rawPayload = req.file?.buffer || req.body?.json_content;
            if (!rawPayload) {
                return res.status(400).json({ success: false, message: 'Silakan pilih file google-services.json terlebih dahulu.' });
            }
            const result = await apkBuilderService.uploadPortalFirebaseConfig(
                req.params.portal,
                rawPayload,
                req.apkActor,
                getClientIp(req)
            );
            res.json({
                success: true,
                message: 'File google-services.json berhasil divalidasi dan disimpan khusus untuk portal ini.',
                warning: result.warning || null,
                detail: result
            });
        } catch (error) {
            res.status(error.statusCode || 500).json({ success: false, message: error.message });
        }
    }
);

// Upload Branding Image (icon | logo | splash) for ONE portal
router.post(
    '/api/portals/:portal/branding/:assetType',
    requireApkBuilderAuth(),
    handleMultipartUpload(uploadAsset.single('image_file')),
    async (req, res) => {
        try {
            if (!req.file || !req.file.buffer) {
                return res.status(400).json({ success: false, message: 'Silakan pilih file gambar (PNG/JPG/WEBP) terlebih dahulu.' });
            }
            await apkBuilderService.uploadBrandingImage(
                req.params.portal,
                req.params.assetType,
                req.file.buffer,
                req.apkActor,
                getClientIp(req)
            );
            const detail = await apkBuilderService.getPortalDetail(req.params.portal);
            res.json({
                success: true,
                message: `Aset visual (${req.params.assetType}) berhasil diperbarui.`,
                detail
            });
        } catch (error) {
            res.status(error.statusCode || 500).json({ success: false, message: error.message });
        }
    }
);

// Serve Branding Preview Image securely (authenticated only)
router.get('/api/portals/:portal/branding/:assetType', requireApkBuilderAuth(), async (req, res) => {
    try {
        const portal = String(req.params.portal || '').toLowerCase();
        const assetType = String(req.params.assetType || '').toLowerCase();
        if (!['customer', 'admin', 'collector'].includes(portal) || !['icon', 'logo', 'splash'].includes(assetType)) {
            return res.status(400).end();
        }
        const row = await dbGet('SELECT icon_path, logo_path, splash_path FROM apk_build_configs WHERE portal_type = ?', [portal]);
        const filePath = apkBuilderService.getBrandingAssetPath(row, assetType);
        if (!filePath) {
            return res.status(404).end();
        }
        res.setHeader('Cache-Control', 'private, no-store, max-age=0');
        res.sendFile(filePath);
    } catch (_) {
        res.status(404).end();
    }
});

// Upload & configure Signing Keystore — STRICTLY SUPER ADMIN ONLY!
router.post(
    '/api/portals/:portal/signing',
    requireApkBuilderAuth({ superAdminOnly: true }),
    handleMultipartUpload(uploadKeystore.single('keystore_file')),
    async (req, res) => {
        try {
            const detail = await apkBuilderService.savePortalSigningConfig(
                req.params.portal,
                {
                    keystoreBuffer: req.file?.buffer || null,
                    originalName: req.file?.originalname || '',
                    keyAlias: req.body?.key_alias,
                    storePassword: req.body?.store_password,
                    keyPassword: req.body?.key_password
                },
                req.apkActor,
                getClientIp(req)
            );
            res.json({
                success: true,
                message: 'Konfigurasi Signing Keystore berhasil diverifikasi dengan keytool dan disimpan terenkripsi.',
                detail
            });
        } catch (error) {
            res.status(error.statusCode || 500).json({ success: false, message: error.message });
        }
    }
);

// Trigger Single-Portal Isolated APK Build (1 PORTAL = 1 BUILD = 1 FILE APK)
router.post('/api/portals/:portal/build', requireApkBuilderAuth(), async (req, res) => {
    try {
        const job = await apkBuilderService.startPortalBuild(
            req.params.portal,
            req.body || {},
            req.apkActor,
            getClientIp(req)
        );
        res.status(202).json({
            success: true,
            message: `Proses build APK untuk portal ${req.params.portal.toUpperCase()} telah dimulai di background.`,
            job
        });
    } catch (error) {
        res.status(error.statusCode || 500).json({ success: false, message: error.message });
    }
});

// Live Build Job Status & Sanitized Log Summary Polling
router.get('/api/jobs/:buildId', requireApkBuilderAuth(), async (req, res) => {
    try {
        const job = await apkBuilderService.getBuildJobDetail(req.params.buildId);
        if (!job) {
            return res.status(404).json({ success: false, message: 'Build job tidak ditemukan.' });
        }
        res.json({
            success: true,
            job
        });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

// Protected Authenticated APK Download (Current & Previous Builds)
router.get('/download/:artifactId', requireApkBuilderAuth(), async (req, res) => {
    try {
        const artifact = await apkBuilderService.resolveArtifactForDownload(
            req.params.artifactId,
            req.apkActor,
            getClientIp(req)
        );
        res.setHeader('Content-Type', 'application/vnd.android.package-archive');
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('Cache-Control', 'private, no-store, max-age=0');
        if (artifact.checksum) {
            res.setHeader('X-APK-Checksum-SHA256', artifact.checksum);
        }
        return res.download(artifact.file_path, artifact.file_name);
    } catch (error) {
        const code = error.statusCode || 500;
        if (req.headers.accept?.includes('application/json')) {
            return res.status(code).json({ success: false, message: error.message });
        }
        return res.status(code).render('error', { message: error.message, error: { status: code } });
    }
});

module.exports = router;
