const express = require('express');
const router = express.Router();
const monitoringService = require('../services/monitoringService');
const healthCheckService = require('../services/healthCheckService');
const auditService = require('../services/auditService');
const { getSetting } = require('../config/settingsManager');

function requireMonitoringPermission(permission = 'monitoring_view') {
    return async (req, res, next) => {
        if (!req.session || !req.session.isAdmin) {
            return res.status(401).json({ success: false, message: 'Admin authentication required' });
        }

        // Strict block for static API tokens on privileged Monitoring Center actions (exports/config/integrity)
        if (permission !== 'monitoring_view' && (req.session.isApiToken || !req.session.adminId)) {
            await auditService.logSecurityIncident({
                req,
                eventType: 'BLOCKED_PRIVILEGED_ACTION',
                severity: 'HIGH',
                riskScore: 85,
                targetResource: req.originalUrl,
                description: `Rejected API-token / non-interactive session on ${permission}: ${req.originalUrl}`,
                status: 'BLOCKED'
            }).catch(() => {});
            return res.status(403).json({
                success: false,
                message: 'Akses ditolak: Aksi sensitif Monitoring Center hanya diizinkan melalui sesi admin interaktif.'
            });
        }

        const allowed = req.session.adminId
            ? await monitoringService.hasMonitoringPermission(req, permission)
            : (permission === 'monitoring_view');

        if (!allowed) {
            await auditService.logSecurityIncident({
                req,
                eventType: 'UNAUTHORIZED_ACCESS',
                severity: 'HIGH',
                riskScore: 80,
                targetResource: req.originalUrl,
                description: `Admin tidak memiliki permission ${permission} untuk mengakses ${req.originalUrl}`,
                status: 'BLOCKED'
            }).catch(() => {});
            if (req.xhr || req.headers.accept?.includes('json') || req.path.startsWith('/api')) {
                return res.status(403).json({ success: false, message: `Forbidden: Diperlukan izin ${permission}` });
            }
            return res.status(403).render('error', { message: `Akses ditolak: Diperlukan izin ${permission}` });
        }

        next();
    };
}

function jsonSafe(data) {
    return JSON.stringify(data ?? null)
        .replace(/</g, '\\u003c')
        .replace(/>/g, '\\u003e')
        .replace(/&/g, '\\u0026')
        .replace(/\u2028/g, '\\u2028')
        .replace(/\u2029/g, '\\u2029');
}

function renderSharedMeta(pageKey, title, req) {
    return {
        page: pageKey,
        title,
        companyName: getSetting('company_name', 'MediaTech Digital'),
        adminUser: req.session?.adminUser || 'Admin',
        jsonSafe
    };
}

// --- PAGE ROUTES ---

router.get('/', requireMonitoringPermission('monitoring_view'), async (req, res) => {
    try {
        const range = monitoringService.resolveDateRange(req.query);
        const [overview, healthServices, integritySnapshot, retentionConfig] = await Promise.all([
            monitoringService.getDashboardOverview(range),
            healthCheckService.getLatestHealthSnapshot(true, 45),
            monitoringService.createAuditIntegritySnapshot(req.session?.adminUser || 'Admin'),
            Promise.resolve(monitoringService.getRetentionConfig())
        ]);

        res.render('admin/monitoring-center/index', {
            ...renderSharedMeta('monitoring_center', 'Monitoring Center', req),
            overview,
            healthServices,
            integritySnapshot,
            retentionConfig,
            query: req.query
        });
    } catch (error) {
        console.error('Error loading Monitoring Center overview:', error);
        await auditService.logSystemEvent({
            req,
            service: 'APPLICATION',
            event: 'MONITORING_CENTER_LOAD_ERROR',
            severity: 'ERROR',
            message: `Gagal memuat Monitoring Center: ${error.message}`,
            stackTrace: error
        }).catch(() => {});
        res.status(500).render('error', { message: 'Gagal memuat Monitoring Center' });
    }
});

router.get('/activities', requireMonitoringPermission('monitoring_view'), async (req, res) => {
    try {
        const range = monitoringService.resolveDateRange(req.query);
        const data = await monitoringService.queryActivityLogs({
            ...req.query,
            range
        });
        res.render('admin/monitoring-center/activities', {
            ...renderSharedMeta('mc_activities', 'Activity Logs - Monitoring Center', req),
            data,
            filters: { ...req.query, preset: range.preset, from: range.startDate, to: range.endDate }
        });
    } catch (error) {
        console.error('Error loading Activity Logs:', error);
        res.status(500).render('error', { message: 'Gagal memuat Activity Logs' });
    }
});

router.get('/system-logs', requireMonitoringPermission('monitoring_view'), async (req, res) => {
    try {
        const range = monitoringService.resolveDateRange(req.query);
        const data = await monitoringService.querySystemLogs({
            ...req.query,
            range
        });
        res.render('admin/monitoring-center/system-logs', {
            ...renderSharedMeta('mc_system_logs', 'System Logs - Monitoring Center', req),
            data,
            filters: { ...req.query, preset: range.preset, from: range.startDate, to: range.endDate }
        });
    } catch (error) {
        console.error('Error loading System Logs:', error);
        res.status(500).render('error', { message: 'Gagal memuat System Logs' });
    }
});

router.get('/security-events', requireMonitoringPermission('monitoring_view'), async (req, res) => {
    try {
        const range = monitoringService.resolveDateRange(req.query);
        const [data, integritySnapshot, rules, alerts, retentionConfig] = await Promise.all([
            monitoringService.querySecurityEvents({ ...req.query, range }),
            monitoringService.createAuditIntegritySnapshot(req.session?.adminUser || 'Admin'),
            monitoringService.listAlertRules(),
            monitoringService.listAlerts(null, 50),
            Promise.resolve(monitoringService.getRetentionConfig())
        ]);

        // Audit view of sensitive Security Events & Audit Verification console
        await auditService.logActivity({
            req,
            action: 'AUDIT_LOG_VIEW',
            module: 'MONITORING_CENTER',
            resourceType: 'SECURITY_EVENTS',
            description: `Mengakses halaman Security Events & Integrity Verification (range: ${range.label})`
        }).catch(() => {});

        res.render('admin/monitoring-center/security-events', {
            ...renderSharedMeta('mc_security_events', 'Security Events & Integrity - Monitoring Center', req),
            data,
            integritySnapshot,
            rules,
            alerts,
            retentionConfig,
            filters: { ...req.query, preset: range.preset, from: range.startDate, to: range.endDate }
        });
    } catch (error) {
        console.error('Error loading Security Events:', error);
        res.status(500).render('error', { message: 'Gagal memuat Security Events' });
    }
});

// --- API ROUTES ---

// Explicit append-only tamper protection guard (Express 5 compatible)
router.use(['/api/activities', '/api/system-logs', '/api/security-events'], async (req, res, next) => {
    if (['PUT', 'PATCH', 'DELETE'].includes(req.method.toUpperCase())) {
        await auditService.logSecurityIncident({
            req,
            eventType: 'AUDIT_LOG_TAMPER_ATTEMPT',
            severity: 'CRITICAL',
            riskScore: 100,
            targetResource: req.originalUrl,
            description: `Percobaan ${req.method} terhadap audit log append-only diblokir`,
            status: 'BLOCKED'
        }).catch(() => {});
        return res.status(403).json({
            success: false,
            message: 'Forbidden: Audit log bersifat append-only dan tidak dapat diubah atau dihapus.'
        });
    }
    next();
});

router.get('/api/overview', requireMonitoringPermission('monitoring_view'), async (req, res) => {
    try {
        const range = monitoringService.resolveDateRange(req.query);
        const overview = await monitoringService.getDashboardOverview(range);
        res.json({ success: true, data: overview });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

router.get('/api/health', requireMonitoringPermission('monitoring_view'), async (req, res) => {
    try {
        const forceRefresh = req.query.refresh === '1' || req.query.refresh === 'true';
        const services = forceRefresh
            ? await healthCheckService.runAllHealthChecks()
            : await healthCheckService.getLatestHealthSnapshot(true, 45);
        res.json({ success: true, data: services });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

router.get('/api/activities', requireMonitoringPermission('monitoring_view'), async (req, res) => {
    try {
        const range = monitoringService.resolveDateRange(req.query);
        const result = await monitoringService.queryActivityLogs({ ...req.query, range });
        res.json({ success: true, data: result });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

router.get('/api/activities/:id', requireMonitoringPermission('monitoring_view'), async (req, res) => {
    try {
        const row = await monitoringService.getActivityLogById(req.params.id);
        if (!row) return res.status(404).json({ success: false, message: 'Log aktivitas tidak ditemukan' });
        res.json({ success: true, data: row });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

router.get('/api/system-logs', requireMonitoringPermission('monitoring_view'), async (req, res) => {
    try {
        const range = monitoringService.resolveDateRange(req.query);
        const result = await monitoringService.querySystemLogs({ ...req.query, range });
        res.json({ success: true, data: result });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

router.get('/api/system-logs/:id', requireMonitoringPermission('monitoring_view'), async (req, res) => {
    try {
        const row = await monitoringService.getSystemLogById(req.params.id);
        if (!row) return res.status(404).json({ success: false, message: 'System log tidak ditemukan' });
        res.json({ success: true, data: row });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

router.get('/api/security-events', requireMonitoringPermission('monitoring_view'), async (req, res) => {
    try {
        const range = monitoringService.resolveDateRange(req.query);
        const result = await monitoringService.querySecurityEvents({ ...req.query, range });
        res.json({ success: true, data: result });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

router.get('/api/security-events/:id', requireMonitoringPermission('monitoring_view'), async (req, res) => {
    try {
        const row = await monitoringService.getSecurityEventById(req.params.id);
        if (!row) return res.status(404).json({ success: false, message: 'Security event tidak ditemukan' });
        res.json({ success: true, data: row });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

// Alerts & Anomaly Configuration
router.get('/api/alerts', requireMonitoringPermission('monitoring_view'), async (req, res) => {
    try {
        const [alerts, rules] = await Promise.all([
            monitoringService.listAlerts(req.query.status || null, 100),
            monitoringService.listAlertRules()
        ]);
        res.json({ success: true, data: { alerts, rules } });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

router.post('/api/alerts/:id/acknowledge', requireMonitoringPermission('monitoring_alerts_config'), async (req, res) => {
    try {
        await monitoringService.acknowledgeAlert(req.params.id, req.session?.adminUser || 'Admin');
        await auditService.logActivity({
            req,
            action: 'ALERT_ACKNOWLEDGE',
            module: 'MONITORING_CENTER',
            resourceType: 'ALERT',
            resourceId: String(req.params.id),
            description: `Alert anomali #${req.params.id} ditandai ACKNOWLEDGED`
        });
        res.json({ success: true, message: 'Alert ditandai sudah ditinjau (Acknowledged)' });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

router.post('/api/alerts/:id/resolve', requireMonitoringPermission('monitoring_alerts_config'), async (req, res) => {
    try {
        await monitoringService.resolveAlert(req.params.id, req.session?.adminUser || 'Admin');
        await auditService.logActivity({
            req,
            action: 'ALERT_RESOLVE',
            module: 'MONITORING_CENTER',
            resourceType: 'ALERT',
            resourceId: String(req.params.id),
            description: `Alert anomali #${req.params.id} ditandai RESOLVED`
        });
        res.json({ success: true, message: 'Alert diselesaikan (Resolved)' });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

router.post('/api/alert-rules/:ruleKey', requireMonitoringPermission('monitoring_alerts_config'), async (req, res) => {
    try {
        const diff = await monitoringService.updateAlertRule(
            req.params.ruleKey,
            req.body || {},
            req.session?.adminUser || 'Admin'
        );
        await auditService.logAdminAction(req, 'UPDATE', 'MONITORING_CENTER', req.params.ruleKey, `Memperbarui threshold alert rule ${req.params.ruleKey}`, {
            beforeData: diff.before,
            afterData: diff.after
        });
        res.json({ success: true, data: diff.after, message: 'Aturan threshold alert berhasil disimpan' });
    } catch (error) {
        res.status(400).json({ success: false, message: error.message });
    }
});

// Integrity Verification, Retention & Audit Backup
router.post('/api/verify-integrity', requireMonitoringPermission('monitoring_verify'), async (req, res) => {
    try {
        const snapshot = await monitoringService.createAuditIntegritySnapshot(req.session?.adminUser || 'Admin');
        await auditService.logActivity({
            req,
            action: 'VERIFY_HASH_CHAIN',
            module: 'MONITORING_CENTER',
            resourceType: 'HASH_CHAIN',
            description: `Verifikasi integritas SHA-256 log selesai (valid: ${snapshot.allValid})`,
            status: snapshot.allValid ? 'SUCCESS' : 'WARNING',
            severity: snapshot.allValid ? 'INFO' : 'CRITICAL',
            isSecurityEvent: !snapshot.allValid,
            afterData: {
                allValid: snapshot.allValid,
                activity: snapshot.chains.activity_logs.status,
                system: snapshot.chains.system_logs.status,
                security: snapshot.chains.security_events.status
            }
        });
        if (!snapshot.allValid) {
            await auditService.logSecurityIncident({
                req,
                eventType: 'AUDIT_LOG_TAMPER_DETECTED',
                severity: 'CRITICAL',
                riskScore: 100,
                targetResource: 'hash_chain',
                description: 'Ketidakkonsistenan SHA-256 hash chain terdeteksi pada verifikasi integritas log!',
                details: snapshot.chains,
                status: 'FAILED',
                skipActivityMirror: true
            });
        }
        res.json({ success: true, data: snapshot, message: snapshot.allValid ? 'Semua rantai hash log valid & utuh' : 'PERINGATAN: Ditemukan anomali integritas log!' });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

router.get('/api/retention', requireMonitoringPermission('monitoring_view'), (req, res) => {
    res.json({ success: true, data: monitoringService.getRetentionConfig() });
});

router.post('/api/retention', requireMonitoringPermission('monitoring_alerts_config'), async (req, res) => {
    try {
        const before = monitoringService.getRetentionConfig();
        const after = monitoringService.updateRetentionConfig(req.body || {});
        await auditService.logAdminAction(req, 'UPDATE', 'MONITORING_CENTER', 'RETENTION_POLICY', 'Memperbarui kebijakan retensi & arsip log', {
            beforeData: before,
            afterData: after
        });
        res.json({ success: true, data: after, message: 'Kebijakan retensi berhasil diperbarui' });
    } catch (error) {
        res.status(400).json({ success: false, message: error.message });
    }
});

router.post('/api/archive-run', requireMonitoringPermission('monitoring_verify'), async (req, res) => {
    try {
        const result = await monitoringService.runRetentionArchival(req.session?.adminUser || 'Admin');
        await auditService.logActivity({
            req,
            action: 'ARCHIVE_LOGS',
            module: 'MONITORING_CENTER',
            resourceType: 'ARCHIVE',
            description: `Menjalankan arsip log di luar masa retensi`,
            afterData: result
        });
        res.json({ success: true, data: result, message: 'Proses arsip log selesai dijalankan' });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

router.get('/api/audit-backup', requireMonitoringPermission('monitoring_verify'), async (req, res) => {
    try {
        const snapshot = await monitoringService.createAuditIntegritySnapshot(req.session?.adminUser || 'Admin');
        const filename = `monitoring-integrity-snapshot-${auditService.formatJakartaTimestamp().replace(/[: ]/g, '-')}.json`;
        await auditService.logActivity({
            req,
            action: 'EXPORT_INTEGRITY_BACKUP',
            module: 'MONITORING_CENTER',
            resourceType: 'AUDIT_BACKUP',
            resourceId: filename,
            description: `Mengunduh snapshot verifikasi integritas audit log (${filename})`
        });
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
        res.send(JSON.stringify(snapshot, null, 2));
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

// CSV Exports & Reports (Redacted, Audited, Interactive Admin Only)
router.get('/api/export/:kind', requireMonitoringPermission('monitoring_export'), async (req, res) => {
    try {
        const kind = String(req.params.kind || '').toLowerCase();
        if (!['activity', 'system', 'security'].includes(kind)) {
            return res.status(400).json({ success: false, message: 'Jenis export tidak valid' });
        }
        const range = monitoringService.resolveDateRange(req.query);
        const { csv, count } = await monitoringService.exportCsvData(kind, { ...req.query, range });
        const filename = `monitoring-${kind}-${range.startDate}_to_${range.endDate}.csv`;

        await auditService.logActivity({
            req,
            action: 'EXPORT',
            module: 'MONITORING_CENTER',
            resourceType: kind.toUpperCase(),
            resourceId: filename,
            description: `Export CSV ${kind} (${count} baris, rentang ${range.label})`,
            metadata: { filters: req.query, rowCount: count }
        });

        res.setHeader('Content-Type', 'text/csv; charset=utf-8');
        res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
        res.send(csv);
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

router.get('/api/report/:reportType', requireMonitoringPermission('monitoring_export'), async (req, res) => {
    try {
        const reportType = String(req.params.reportType || '').toLowerCase();
        if (!['user', 'role', 'module', 'errors'].includes(reportType)) {
            return res.status(400).json({ success: false, message: 'Jenis laporan tidak valid' });
        }
        const range = monitoringService.resolveDateRange(req.query);
        const report = await monitoringService.generateSummaryReport(reportType, range);
        await auditService.logActivity({
            req,
            action: 'EXPORT_REPORT',
            module: 'MONITORING_CENTER',
            resourceType: `REPORT_${reportType.toUpperCase()}`,
            description: `Mengakses/export laporan ${reportType} (${report.rows.length} entri, rentang ${range.label})`
        });

        if (req.query.format === 'csv') {
            const filename = `report-${reportType}-${range.startDate}_to_${range.endDate}.csv`;
            res.setHeader('Content-Type', 'text/csv; charset=utf-8');
            res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
            return res.send(report.csv);
        }
        res.json({ success: true, data: report });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

module.exports = router;
