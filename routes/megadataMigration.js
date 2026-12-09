/**
 * Megadata Migration Admin Routes
 * Mounted under: /admin/billing/megadata-migration (protected by noCache, blockTechnicianAccess, adminAuth)
 *
 * Keamanan:
 *  - Pemeriksaan otorisasi admin di middleware mount & ulang di router ini.
 *  - Seluruh ID pelanggan divalidasi ulang terhadap database di backend.
 *  - File hasil export disimpan di private_uploads/megadata-exports/ (bukan publik).
 *  - Audit log mencatat aktivitas export TANPA password PPPoE / data sensitif.
 */
const express = require('express');
const { getClientIp } = require('../utils/ipSecurityUtils');
const router = express.Router();
const megadataService = require('../services/megadataMigrationService');
const auditService = require('../services/auditService');

function ensureAuthorizedAdmin(req, res, next) {
    if (!req.session || !req.session.isAdmin) {
        return res.status(401).json({ success: false, message: 'Akses ditolak. Hanya admin yang berwenang.' });
    }
    const role = String(req.session.adminRole || '').toLowerCase();
    if (role === 'technician') {
        return res.status(403).json({ success: false, message: 'Role teknisi tidak memiliki akses fitur migrasi Megadata.' });
    }
    return next();
}

function getAdminActor(req) {
    return (req.session && (req.session.adminUser || req.session.admin_username || req.session.username)) || 'admin';
}

router.use(ensureAuthorizedAdmin);

/**
 * POST /admin/billing/megadata-migration/prepare
 * Body: { customerIds: number[] }
 */
router.post('/prepare', async (req, res) => {
    try {
        const customerIds = req.body && req.body.customerIds;
        if (!Array.isArray(customerIds) || customerIds.length === 0) {
            return res.status(400).json({ success: false, message: 'Pilih minimal satu pelanggan terlebih dahulu.' });
        }
        const data = await megadataService.prepareMigration(customerIds);
        return res.json({ success: true, data });
    } catch (err) {
        return res.status(400).json({ success: false, message: err.message || 'Gagal menyiapkan data migrasi.' });
    }
});

/**
 * POST /admin/billing/megadata-migration/config
 * Simpan konfigurasi migrasi untuk digunakan kembali
 */
router.post('/config', async (req, res) => {
    try {
        const actor = getAdminActor(req);
        const saved = await megadataService.saveConfig(req.body || {}, actor);
        try {
            await auditService.logAdminAction(
                actor,
                'MEGADATA_CONFIG_SAVE',
                'megadata_migration_config',
                '1',
                { kode_mitra: saved.kode_mitra, mapped_packages: Object.keys(saved.package_mappings || {}).length },
                getClientIp(req)
            );
        } catch (_) { /* non-fatal */ }
        return res.json({ success: true, message: 'Konfigurasi migrasi Megadata berhasil disimpan.', config: saved });
    } catch (err) {
        return res.status(400).json({ success: false, message: err.message || 'Gagal menyimpan konfigurasi migrasi.' });
    }
});

/**
 * POST /admin/billing/megadata-migration/validate
 * Validasi pelanggan terpilih + bangun preview sebelum export
 */
router.post('/validate', async (req, res) => {
    try {
        const { customerIds, config } = req.body || {};
        if (!Array.isArray(customerIds) || customerIds.length === 0) {
            return res.status(400).json({ success: false, message: 'Pilih minimal satu pelanggan terlebih dahulu.' });
        }
        const result = await megadataService.validateAndBuildRows(customerIds, config || {});
        return res.json({
            success: true,
            validation: {
                selectedCount: result.selectedCount,
                validCount: result.validCount,
                invalidCount: result.invalidCount,
                warningCount: result.warningCount,
                kodeMitra: result.kodeMitra,
                invalidItems: result.invalidItems,
                previewRows: result.previewRows
            }
        });
    } catch (err) {
        return res.status(400).json({ success: false, message: err.message || 'Gagal memvalidasi data pelanggan.' });
    }
});

/**
 * POST /admin/billing/megadata-migration/export
 * Generate Excel (.xlsx) & simpan riwayat export (arsip non-publik)
 */
router.post('/export', async (req, res) => {
    try {
        const { customerIds, config, mode, saveConfig } = req.body || {};
        if (!Array.isArray(customerIds) || customerIds.length === 0) {
            return res.status(400).json({ success: false, message: 'Pilih minimal satu pelanggan terlebih dahulu.' });
        }
        const actor = getAdminActor(req);
        const result = await megadataService.executeExport({
            customerIds,
            config: config || {},
            mode: mode === 'strict' ? 'strict' : 'valid_only',
            saveConfigFlag: saveConfig !== false,
            adminUsername: actor
        });

        if (!result.success) {
            return res.status(422).json(result);
        }

        // Audit log tanpa mencatat password PPPoE atau data sensitif
        try {
            await auditService.logAdminAction(
                actor,
                'MEGADATA_MIGRATION_EXPORT',
                'megadata_migration_history',
                String(result.historyId),
                {
                    filename: result.filename,
                    selectedCount: result.selectedCount,
                    exportedCount: result.exportedCount,
                    skippedCount: result.skippedCount,
                    status: result.status,
                    kode_mitra: (config && config.kode_mitra) || ''
                },
                getClientIp(req)
            );
        } catch (_) { /* non-fatal */ }

        return res.json({
            ...result,
            downloadUrl: `/admin/billing/megadata-migration/history/${result.historyId}/download`
        });
    } catch (err) {
        console.error('[MEGADATA_EXPORT] Error:', err.message);
        return res.status(500).json({ success: false, message: err.message || 'Gagal membuat file Excel migrasi Megadata.' });
    }
});

/**
 * GET /admin/billing/megadata-migration/history
 */
router.get('/history', async (req, res) => {
    try {
        const items = await megadataService.listHistory(req.query.limit || 50);
        return res.json({ success: true, history: items });
    } catch (err) {
        return res.status(500).json({ success: false, message: 'Gagal memuat riwayat export.' });
    }
});

/**
 * GET /admin/billing/megadata-migration/history/:id
 */
router.get('/history/:id', async (req, res) => {
    try {
        const detail = await megadataService.getHistoryDetail(req.params.id);
        if (!detail) return res.status(404).json({ success: false, message: 'Riwayat export tidak ditemukan.' });
        return res.json({ success: true, detail });
    } catch (err) {
        return res.status(500).json({ success: false, message: 'Gagal memuat detail riwayat export.' });
    }
});

/**
 * GET /admin/billing/megadata-migration/history/:id/download
 */
router.get('/history/:id/download', async (req, res) => {
    try {
        const file = await megadataService.getHistoryFile(req.params.id);
        if (!file) return res.status(404).type('text').send('Riwayat export tidak ditemukan.');
        if (file.missing) return res.status(404).type('text').send('File arsip export sudah tidak tersedia di server.');

        const actor = getAdminActor(req);
        try {
            await auditService.logAdminAction(
                actor,
                'MEGADATA_MIGRATION_DOWNLOAD',
                'megadata_migration_history',
                String(file.id),
                { filename: file.filename },
                getClientIp(req)
            );
        } catch (_) { /* non-fatal */ }

        res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
        res.setHeader('Content-Length', file.buffer.length);
        res.setHeader('Content-Disposition', `attachment; filename="${file.filename}"; filename*=UTF-8''${encodeURIComponent(file.filename)}`);
        res.setHeader('Cache-Control', 'private, no-store');
        res.setHeader('X-Content-Type-Options', 'nosniff');
        return res.send(file.buffer);
    } catch (err) {
        console.error('[MEGADATA_DOWNLOAD] Error:', err.message);
        return res.status(500).type('text').send('Gagal mengunduh file Excel migrasi.');
    }
});

module.exports = router;
