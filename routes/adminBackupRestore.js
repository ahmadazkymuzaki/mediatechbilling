/**
 * MediaTech Billing — Admin Dashboard Router: Backup & Disaster Recovery
 * Mounted at: /admin/backup-restore (System Management -> Backup & Restore)
 *
 * Access Policy (Section 14 & 15):
 *  - Accessible ONLY by interactive Super Admin or Admin explicitly granted 'backup_manage' / 'backup_restore'.
 *  - Disaster Recovery Restore & Drive Credential changes require Super Admin or explicit 'backup_restore'.
 *  - Never returns tokens, client secrets, service account private keys, or backup encryption keys!
 */
const express = require('express');
const { getClientIp: resolveClientIp } = require('../utils/ipSecurityUtils');
const router = express.Router();
const db = require('../services/database');
const googleDriveService = require('../services/googleDriveService');
const backupDrEngine = require('../services/backupDrEngine');
const disasterRecoveryService = require('../services/disasterRecoveryService');
const backupSchedulerService = require('../services/backupSchedulerService');
const auditService = require('../services/auditService');
const { getSetting } = require('../config/settingsManager');
const { verifyPortalJwt } = require('../utils/securityConfig');

function readCookie(req, name) {
    if (req.cookies && req.cookies[name]) return req.cookies[name];
    const hdr = req.headers?.cookie || '';
    const match = hdr.split(';').map((s) => s.trim()).find((s) => s.startsWith(`${name}=`));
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

function requireBackupPermission(level = 'manage') {
    return async (req, res, next) => {
        const wantsJson = req.xhr || req.headers.accept?.includes('application/json') || req.path.startsWith('/api/');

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

        if (!req.session || !req.session.isAdmin || req.session.isNoc || String(req.session.adminRole || '').toLowerCase() === 'noc') {
            if (req.session && (req.session.isNoc || req.session.isCollector || req.session.customer || req.session.isTechnician || req.session.isCashier || req.session.agentId)) {
                await auditService.logSecurityIncident({
                    req,
                    eventType: 'UNAUTHORIZED_ACCESS',
                    severity: 'HIGH',
                    riskScore: 85,
                    targetResource: req.originalUrl,
                    description: 'Percobaan akses tidak sah ke sistem Backup & Disaster Recovery dari portal non-Admin',
                    status: 'BLOCKED'
                }).catch(() => {});
                if (wantsJson) {
                    return res.status(403).json({ success: false, message: 'Akses ditolak (403): Modul Backup & Restore hanya untuk Super Admin.' });
                }
                return res.status(403).render('error', { message: 'Akses ditolak: Anda tidak memiliki izin mengakses Backup & Restore.', error: { status: 403 } });
            }
            if (wantsJson) {
                return res.status(401).json({ success: false, message: 'Autentikasi Admin diperlukan.' });
            }
            return res.redirect('/admin/login');
        }

        if (req.session.isApiToken) {
            return res.status(403).json({ success: false, message: 'Backup & Disaster Recovery hanya diizinkan melalui sesi login interaktif.' });
        }

        const adminId = req.session.adminId ? Number(req.session.adminId) : null;
        const dbAdmin = adminId ? await dbGet('SELECT id, username, role, permissions FROM admins WHERE id = ?', [adminId]) : null;
        const effectiveRole = String(dbAdmin?.role || req.session.adminRole || '').toLowerCase();
        const isSuperAdmin = ['super_admin', 'superadmin', 'owner'].includes(effectiveRole) || adminId === 1;

        let explicitPerms = [];
        if (!isSuperAdmin && dbAdmin?.permissions) {
            try {
                const parsed = JSON.parse(dbAdmin.permissions);
                if (Array.isArray(parsed)) explicitPerms = parsed;
            } catch (_) {}
        }

        const canRestore = isSuperAdmin || explicitPerms.includes('backup_restore');
        const canManage = canRestore || explicitPerms.includes('backup_manage');

        if (level === 'restore' && !canRestore) {
            await auditService.logSecurityIncident({
                req,
                eventType: 'PRIVILEGE_ESCALATION_ATTEMPT',
                severity: 'HIGH',
                riskScore: 80,
                targetResource: req.originalUrl,
                description: `Admin ${req.session.adminUser || adminId} mencoba melakukan Disaster Recovery tanpa permission backup_restore`,
                status: 'BLOCKED'
            }).catch(() => {});
            return res.status(403).json({
                success: false,
                message: 'Akses ditolak (403): Diperlukan role Super Admin atau permission khusus backup_restore.'
            });
        }

        if (!canManage) {
            if (wantsJson) {
                return res.status(403).json({
                    success: false,
                    message: 'Akses ditolak (403): Diperlukan role Super Admin atau permission backup_manage.'
                });
            }
            return res.status(403).render('error', {
                message: 'Akses ditolak: Diperlukan role Super Admin atau permission backup_manage.',
                error: { status: 403 }
            });
        }

        req.backupActor = {
            id: `admin:${adminId || 1}`,
            name: dbAdmin?.username || req.session.adminUser || 'Super Admin',
            isSuperAdmin,
            canRestore
        };
        return next();
    };
}

// =============================================================================
// 1. MAIN DASHBOARD PAGE (/admin/backup-restore)
// =============================================================================
router.get('/', requireBackupPermission('manage'), async (req, res) => {
    try {
        const overview = await backupDrEngine.getDashboardOverview();
        const scheduleSummary = backupSchedulerService.getScheduleSummary();
        res.render('admin/system/backup-restore', {
            page: 'backup_restore',
            title: 'Backup & Disaster Recovery',
            companyName: getSetting('company_name', 'MediaTech Digital'),
            adminUser: req.backupActor.name,
            backupActor: req.backupActor,
            overview,
            scheduleSummary,
            jsonSafe
        });
    } catch (error) {
        res.status(500).render('error', {
            message: `Gagal memuat halaman Backup & Restore: ${error.message}`,
            error: { status: 500 }
        });
    }
});

// =============================================================================
// 2. OVERVIEW, HISTORY & JOB POLLING API
// =============================================================================
router.get('/api/overview', requireBackupPermission('manage'), async (req, res) => {
    try {
        const overview = await backupDrEngine.getDashboardOverview();
        const scheduleSummary = backupSchedulerService.getScheduleSummary();
        res.json({
            success: true,
            ...overview,
            scheduleSummary,
            actor: req.backupActor
        });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

router.get('/api/jobs/:backupId', requireBackupPermission('manage'), async (req, res) => {
    try {
        const job = await backupDrEngine.getBackupJobById(req.params.backupId);
        if (!job) return res.status(404).json({ success: false, message: 'Backup job tidak ditemukan.' });
        res.json({
            success: true,
            job,
            liveProgress: backupDrEngine.activeJobProgress?.backupId === job.backup_id ? backupDrEngine.activeJobProgress : null
        });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

// =============================================================================
// 3. GOOGLE DRIVE CONFIGURATION & OAUTH2 / SERVICE ACCOUNT CONNECT
// =============================================================================
router.post('/api/drive/oauth-url', requireBackupPermission('restore'), async (req, res) => {
    try {
        const url = googleDriveService.generateOAuthUrl({
            clientId: req.body?.clientId,
            clientSecret: req.body?.clientSecret,
            redirectUri: req.body?.redirectUri || 'http://localhost:3000'
        });
        res.json({ success: true, authUrl: url });
    } catch (error) {
        res.status(400).json({ success: false, message: error.message });
    }
});

router.post('/api/drive/connect-oauth', requireBackupPermission('restore'), async (req, res) => {
    try {
        const { clientId, clientSecret, refreshToken, authCode, redirectUri, rootFolderId } = req.body || {};
        let driveStatus;
        if (authCode && String(authCode).trim()) {
            driveStatus = await googleDriveService.connectWithAuthCode({
                clientId,
                clientSecret,
                redirectUri,
                code: authCode,
                rootFolderId
            });
        } else {
            driveStatus = await googleDriveService.saveOAuthCredentials({
                clientId,
                clientSecret,
                refreshToken,
                redirectUri,
                rootFolderId
            });
        }
        await backupDrEngine.writeAuditLog({
            userId: req.backupActor.id,
            actorName: req.backupActor.name,
            action: 'CONNECT_GOOGLE_DRIVE_OAUTH',
            description: `Menghubungkan akun Google Drive OAuth2 (${driveStatus.driveEmail || driveStatus.driveAccount})`,
            ipAddress: getClientIp(req)
        });
        res.json({ success: true, message: 'Google Drive berhasil terhubung & terverifikasi.', drive: driveStatus });
    } catch (error) {
        res.status(400).json({ success: false, message: error.message });
    }
});

router.post('/api/drive/connect-service-account', requireBackupPermission('restore'), async (req, res) => {
    try {
        const driveStatus = await googleDriveService.saveServiceAccountCredentials({
            serviceAccountJson: req.body?.serviceAccountJson,
            rootFolderId: req.body?.rootFolderId
        });
        await backupDrEngine.writeAuditLog({
            userId: req.backupActor.id,
            actorName: req.backupActor.name,
            action: 'CONNECT_GOOGLE_DRIVE_SA',
            description: `Menghubungkan Service Account Google Drive (${driveStatus.driveEmail}) ke folder ${driveStatus.rootFolderId}`,
            ipAddress: getClientIp(req)
        });
        res.json({ success: true, message: 'Service Account Google Drive berhasil diverifikasi.', drive: driveStatus });
    } catch (error) {
        res.status(400).json({ success: false, message: error.message });
    }
});

router.post('/api/drive/verify', requireBackupPermission('manage'), async (req, res) => {
    try {
        const driveStatus = await googleDriveService.verifyConnection();
        res.json({ success: true, message: 'Koneksi Google Drive aktif.', drive: driveStatus });
    } catch (error) {
        res.status(400).json({ success: false, message: error.message });
    }
});

router.get('/api/drive/folders', requireBackupPermission('manage'), async (req, res) => {
    try {
        const folders = await googleDriveService.browseDriveFolders(req.query.parentId || 'root');
        res.json({ success: true, folders });
    } catch (error) {
        res.status(400).json({ success: false, message: error.message });
    }
});

router.post('/api/drive/select-folder', requireBackupPermission('restore'), async (req, res) => {
    try {
        const driveStatus = await googleDriveService.setTargetFolder(req.body?.folderId);
        await backupDrEngine.writeAuditLog({
            userId: req.backupActor.id,
            actorName: req.backupActor.name,
            action: 'SELECT_DRIVE_FOLDER',
            description: `Mengubah folder tujuan backup Google Drive menjadi ${driveStatus.rootFolderName} (${driveStatus.rootFolderId})`,
            ipAddress: getClientIp(req)
        });
        res.json({ success: true, message: 'Folder tujuan backup berhasil diperbarui.', drive: driveStatus });
    } catch (error) {
        res.status(400).json({ success: false, message: error.message });
    }
});

router.post('/api/drive/disconnect', requireBackupPermission('restore'), async (req, res) => {
    try {
        const driveStatus = await googleDriveService.disconnect();
        await backupDrEngine.writeAuditLog({
            userId: req.backupActor.id,
            actorName: req.backupActor.name,
            action: 'DISCONNECT_GOOGLE_DRIVE',
            description: 'Memutuskan sesi koneksi Google Drive dari server',
            ipAddress: getClientIp(req)
        });
        res.json({ success: true, message: 'Koneksi Google Drive telah diputuskan.', drive: driveStatus });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

// =============================================================================
// 4. BACKUP CONFIGURATION, RETENTION PINNING & MANUAL BACKUP TRIGGERS
// =============================================================================
router.post('/api/config', requireBackupPermission('restore'), async (req, res) => {
    try {
        const cfg = await backupDrEngine.updateConfiguration(req.body || {}, req.backupActor, getClientIp(req));
        const scheduleSummary = backupSchedulerService.reloadSchedules();
        res.json({
            success: true,
            message: 'Pengaturan jadwal, retensi, dan enkripsi berhasil disimpan.',
            config: cfg,
            scheduleSummary
        });
    } catch (error) {
        res.status(error.statusCode || 400).json({ success: false, message: error.message });
    }
});

router.post('/api/manual-backup', requireBackupPermission('manage'), async (req, res) => {
    try {
        const { backupType = 'full', backupMode = null } = req.body || {};
        const job = await backupDrEngine.enqueueBackupJob({
            backupType,
            backupMode,
            tier: 'manual',
            triggeredBy: req.backupActor.name,
            actorId: req.backupActor.id,
            ipAddress: getClientIp(req)
        });
        res.status(202).json({
            success: true,
            message: `Proses backup (${backupType}) telah dijadwalkan di background.`,
            job
        });
    } catch (error) {
        res.status(error.statusCode || 400).json({ success: false, message: error.message });
    }
});

router.post('/api/backups/:backupId/pin', requireBackupPermission('restore'), async (req, res) => {
    try {
        const result = await backupDrEngine.togglePinBackup(
            req.params.backupId,
            Boolean(req.body?.pinned),
            req.backupActor,
            getClientIp(req)
        );
        res.json({ success: true, ...result });
    } catch (error) {
        res.status(400).json({ success: false, message: error.message });
    }
});

// =============================================================================
// 5. DISASTER RECOVERY — BROWSE DRIVE, PREVIEW/VALIDATE, STAGED RESTORE & PROMOTE
// =============================================================================
router.get('/api/recovery/snapshots', requireBackupPermission('manage'), async (req, res) => {
    try {
        const snapshots = await disasterRecoveryService.listAvailableSnapshots();
        res.json({ success: true, snapshots });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

router.post('/api/recovery/preview', requireBackupPermission('manage'), async (req, res) => {
    try {
        const preview = await disasterRecoveryService.previewAndValidateSnapshot({
            manifestDriveFileId: req.body?.manifestDriveFileId || null,
            backupId: req.body?.backupId || null,
            verifyRemoteFiles: req.body?.verifyRemoteFiles !== false
        });
        res.json({ success: true, preview });
    } catch (error) {
        res.status(400).json({ success: false, message: error.message });
    }
});

// Execute Safe Staged Restore (downloads, decrypts & validates into isolated staging directory — does NOT overwrite production!)
router.post('/api/recovery/stage-restore', requireBackupPermission('restore'), async (req, res) => {
    try {
        const result = await disasterRecoveryService.executeStagedRecovery({
            manifestDriveFileId: req.body?.manifestDriveFileId || null,
            backupId: req.body?.backupId || null,
            recoveryType: req.body?.recoveryType || 'full_dr',
            selectedPaths: Array.isArray(req.body?.selectedPaths) ? req.body.selectedPaths : [],
            selectedCategory: req.body?.selectedCategory || null,
            decryptionKey: req.body?.decryptionKey || null,
            actor: req.backupActor,
            ipAddress: getClientIp(req)
        });
        res.json({
            success: true,
            message: 'Pemulihan bertahap (Staged Recovery) berhasil diunduh dan diverifikasi 100% tanpa menimpa data produksi.',
            result
        });
    } catch (error) {
        res.status(error.statusCode || 400).json({ success: false, message: error.message });
    }
});

// Promote Staged Recovery into Production (Explicit "RESTORE PRODUCTION" phrase + Super Admin / backup_restore permission required!)
router.post('/api/recovery/:recoveryId/promote', requireBackupPermission('restore'), async (req, res) => {
    try {
        const result = await disasterRecoveryService.promoteStagedToProduction(
            req.params.recoveryId,
            { confirmPhrase: req.body?.confirmPhrase || '' },
            req.backupActor,
            getClientIp(req)
        );
        res.json({
            success: true,
            message: 'Pemulihan ke produksi berhasil diterapkan. Salinan kondisi sebelumnya telah diamankan otomatis.',
            result
        });
    } catch (error) {
        res.status(error.statusCode || 400).json({ success: false, message: error.message });
    }
});

module.exports = router;
