/**
 * NOC (Network Operations Center) Express Router
 * Mounted under `/noc` — seluruh endpoint dilindungi autentikasi & permission granular di backend.
 */
const express = require('express');
const { getClientIp } = require('../utils/ipSecurityUtils');
const bcrypt = require('bcrypt');
const router = express.Router();

const billingManager = require('../config/billing');
const { runNocMigration } = require('../migrations/noc_schema');
const { requireNocAuth, requireNocPermission, requireNocAdminOrSuperAdmin } = require('../middleware/nocAuth');
const { logNocAudit } = require('../services/noc/nocPermissionService');
const nocAccountService = require('../services/noc/nocAccountService');
const { encryptSecret } = require('../services/noc/nocCryptoService');
const worker = require('../services/noc/nocMonitoringWorker');
const alertIncident = require('../services/noc/nocAlertIncidentService');
const commandService = require('../services/noc/nocCommandService');
const opsService = require('../services/noc/nocOperationsService');
const zteAdapter = require('../services/noc/adapters/zteC300Adapter');
const genieAdapter = require('../services/noc/adapters/genieAcsAdapter');
const pppoeAdapter = require('../services/noc/adapters/pppoeMonitoringAdapter');

const db = () => billingManager.db;
const dbGet = (sql, params = []) => new Promise((resolve, reject) =>
    db().get(sql, params, (err, row) => (err ? reject(err) : resolve(row || null))));
const dbAll = (sql, params = []) => new Promise((resolve, reject) =>
    db().all(sql, params, (err, rows) => (err ? reject(err) : resolve(rows || []))));
const dbRun = (sql, params = []) => new Promise((resolve, reject) =>
    db().run(sql, params, function (err) { return err ? reject(err) : resolve(this); }));

router.use(requireNocAuth);

/* ------------------------------------------------------------------ */
/* UI Entrypoint                                                       */
/* ------------------------------------------------------------------ */
router.get('/', (req, res) => res.redirect('/noc/dashboard'));

router.get('/dashboard', requireNocPermission('noc.dashboard.view'), async (req, res) => {
    try {
        await runNocMigration();
        const [areas, technicians, routers, olts, odps] = await Promise.all([
            dbAll('SELECT id, name FROM coverage_areas ORDER BY name ASC').catch(() => []),
            dbAll('SELECT id, name FROM technicians WHERE is_active = 1 ORDER BY name ASC').catch(() => []),
            dbAll('SELECT id, name, ip_address FROM routers ORDER BY name ASC').catch(() => []),
            dbAll('SELECT id, name, ip_address FROM olts ORDER BY name ASC').catch(() => []),
            dbAll('SELECT id, name, code FROM odps ORDER BY name ASC LIMIT 200').catch(() => [])
        ]);
        res.render('noc/workspace', {
            title: 'NOC — Network Operations Center',
            actor: req.nocActor,
            permissions: Array.from(req.nocPermissions || []),
            areas,
            technicians,
            routers,
            olts,
            odps,
            incidentCategories: alertIncident.INCIDENT_CATEGORIES
        });
    } catch (err) {
        res.status(500).render('error', { message: 'Gagal memuat modul NOC: ' + err.message, error: err });
    }
});

/* ------------------------------------------------------------------ */
/* Dashboard & Monitoring Polling                                      */
/* ------------------------------------------------------------------ */
router.get('/api/dashboard', requireNocPermission('noc.dashboard.view'), async (req, res) => {
    try {
        const data = await opsService.getDashboardSummary({
            periodHours: req.query.hours || 24,
            deviceId: req.query.device_id ? Number(req.query.device_id) : null,
            areaId: req.query.area_id ? Number(req.query.area_id) : null
        });
        res.json({ success: true, data });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

router.get('/api/monitoring', requireNocPermission('noc.monitoring.view'), async (req, res) => {
    try {
        const overview = await opsService.getMonitoringOverview();
        res.json({ success: true, ...overview });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

router.post('/api/poll/run', requireNocPermission('noc.monitoring.view'), async (req, res) => {
    try {
        const summary = await worker.runPollCycle();
        res.json({ success: true, summary });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

router.post('/api/devices/:id/poll', requireNocPermission('noc.monitoring.view'), async (req, res) => {
    try {
        const out = await worker.pollSingleDevice(Number(req.params.id));
        res.json({ success: true, data: out });
    } catch (err) {
        res.status(400).json({ success: false, message: err.message });
    }
});

/* ------------------------------------------------------------------ */
/* MikroTik Router Monitoring                                          */
/* ------------------------------------------------------------------ */
router.get('/api/routers', requireNocPermission('noc.router.view'), async (req, res) => {
    try {
        await worker.syncExistingDevicesToNoc();
        const rows = await dbAll(
            `SELECT d.id, d.name, d.host, d.port, d.protocol, d.external_ref_id AS router_id, d.is_active,
                    COALESCE(s.status, 'not_configured') AS status, s.identity, s.version, s.uptime,
                    s.cpu_load, s.memory_usage, s.storage_usage, s.latency_ms, s.rx_bps, s.tx_bps,
                    s.active_pppoe, s.interfaces_down, s.last_checked_at, s.last_error
             FROM noc_devices d
             LEFT JOIN noc_device_status s ON s.device_id = d.id
             WHERE d.device_type = 'mikrotik'
             ORDER BY d.name ASC`
        );
        res.json({ success: true, routers: rows });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

router.get('/api/routers/:id', requireNocPermission('noc.router.view'), async (req, res) => {
    try {
        const deviceId = Number(req.params.id);
        const device = await dbGet(
            `SELECT d.id, d.name, d.host, d.port, d.protocol, d.external_ref_id AS router_id, d.is_active,
                    COALESCE(s.status, 'not_configured') AS status, s.identity, s.version, s.uptime,
                    s.cpu_load, s.memory_usage, s.storage_usage, s.latency_ms, s.rx_bps, s.tx_bps,
                    s.active_pppoe, s.interfaces_down, s.details_json, s.last_checked_at, s.last_error
             FROM noc_devices d
             LEFT JOIN noc_device_status s ON s.device_id = d.id
             WHERE d.id = ? AND d.device_type = 'mikrotik'`,
            [deviceId]
        );
        if (!device) return res.status(404).json({ success: false, message: 'Router tidak ditemukan.' });

        const [interfaces, snapshots, incidents, commands] = await Promise.all([
            dbAll('SELECT * FROM noc_interface_metrics WHERE device_id = ? ORDER BY interface_name ASC', [deviceId]),
            dbAll('SELECT captured_at, status, cpu_load, memory_usage, rx_bps, tx_bps, active_pppoe, latency_ms FROM noc_monitoring_snapshots WHERE device_id = ? ORDER BY id DESC LIMIT 40', [deviceId]),
            dbAll(
                `SELECT i.id, i.incident_number, i.title, i.priority, i.status, i.occurred_at, i.resolved_at
                 FROM noc_incidents i INNER JOIN noc_incident_devices idv ON idv.incident_id = i.id
                 WHERE idv.device_id = ? ORDER BY i.occurred_at DESC LIMIT 20`,
                [deviceId]
            ),
            dbAll('SELECT id, command_key, target_ref, status, approval_status, requested_by, reason, result_summary, created_at, executed_at FROM noc_device_commands WHERE device_id = ? ORDER BY id DESC LIMIT 20', [deviceId])
        ]);

        let details = {};
        try { details = JSON.parse(device.details_json || '{}'); } catch (_) {}
        delete device.details_json;

        res.json({ success: true, router: device, details, interfaces, snapshots: snapshots.reverse(), incidents, commands });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

/* ------------------------------------------------------------------ */
/* ZTE C300 OLT Monitoring (OLT -> Board -> PON -> ONU -> Customer)    */
/* ------------------------------------------------------------------ */
router.get('/api/olts', requireNocPermission('noc.olt.view'), async (req, res) => {
    try {
        await worker.syncExistingDevicesToNoc();
        const rows = await dbAll(
            `SELECT d.id, d.name, d.host, d.port, d.model, d.external_ref_id AS olt_id,
                    COALESCE(s.status, 'not_configured') AS status, s.latency_ms,
                    s.onu_total, s.onu_online, s.onu_offline, s.last_checked_at, s.last_error
             FROM noc_devices d
             LEFT JOIN noc_device_status s ON s.device_id = d.id
             WHERE d.device_type = 'olt_zte_c300'
             ORDER BY d.name ASC`
        );
        res.json({ success: true, olts: rows });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

router.get('/api/olts/:id', requireNocPermission('noc.olt.view'), async (req, res) => {
    try {
        const device = await dbGet("SELECT * FROM noc_devices WHERE id = ? AND device_type = 'olt_zte_c300'", [Number(req.params.id)]);
        if (!device || !device.external_ref_id) {
            return res.status(404).json({ success: false, message: 'OLT ZTE C300 tidak ditemukan.' });
        }
        const [statusRow, hierarchy, snapshots] = await Promise.all([
            dbGet('SELECT * FROM noc_device_status WHERE device_id = ?', [device.id]),
            zteAdapter.getOltHierarchyWithCustomers(device.external_ref_id),
            dbAll('SELECT captured_at, status, latency_ms, onu_online, onu_offline FROM noc_monitoring_snapshots WHERE device_id = ? ORDER BY id DESC LIMIT 30', [device.id])
        ]);
        res.json({
            success: true,
            device: {
                id: device.id,
                name: device.name,
                host: device.host,
                status: (statusRow && statusRow.status) || 'unknown',
                last_checked_at: statusRow && statusRow.last_checked_at,
                last_error: statusRow && statusRow.last_error
            },
            hierarchy,
            snapshots
        });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

/* ------------------------------------------------------------------ */
/* GenieACS Integration                                                */
/* ------------------------------------------------------------------ */
router.get('/api/genieacs/devices', requireNocPermission('noc.genieacs.view'), async (req, res) => {
    try {
        const result = await genieAdapter.listDevices({ search: req.query.search || '', limit: req.query.limit || 100 });
        res.json({ success: true, ...result });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

router.get('/api/genieacs/devices/:deviceId', requireNocPermission('noc.genieacs.device.view'), async (req, res) => {
    try {
        const detail = await genieAdapter.getDeviceDetail(req.params.deviceId);
        res.json({ success: true, ...detail });
    } catch (err) {
        res.status(400).json({ success: false, message: err.message });
    }
});

/* ------------------------------------------------------------------ */
/* PPPoE & Customer Operational Troubleshooting                        */
/* ------------------------------------------------------------------ */
router.get('/api/customers/search', requireNocPermission('noc.customer.view'), async (req, res) => {
    try {
        const customers = await pppoeAdapter.searchCustomersForNoc(req.query.q || '', req.query.limit || 30);
        res.json({ success: true, customers });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

router.get('/api/customers/:id', requireNocPermission('noc.customer.view'), async (req, res) => {
    try {
        const detail = await pppoeAdapter.getCustomerOperationalDetail(Number(req.params.id));
        if (!detail) return res.status(404).json({ success: false, message: 'Pelanggan tidak ditemukan.' });
        res.json({ success: true, ...detail });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

/* ------------------------------------------------------------------ */
/* Metro & Upstream Monitoring                                         */
/* ------------------------------------------------------------------ */
router.get('/api/upstreams', requireNocPermission('noc.upstream.view'), async (req, res) => {
    try {
        await runNocMigration();
        const targets = await dbAll(
            `SELECT t.*, r.name AS router_name
             FROM noc_network_targets t
             LEFT JOIN routers r ON r.id = t.router_id
             ORDER BY t.id DESC`
        );
        res.json({ success: true, targets });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

router.post('/api/upstreams', requireNocAdminOrSuperAdmin, async (req, res) => {
    try {
        await runNocMigration();
        const b = req.body || {};
        const name = String(b.name || '').trim();
        if (!name) return res.status(400).json({ success: false, message: 'Nama koneksi Metro/Upstream wajib diisi.' });
        const rawIps = Array.isArray(b.target_ips)
            ? b.target_ips
            : String(b.target_ips || '').split(/[\s,;]+/).map((s) => s.trim()).filter(Boolean);

        const ins = await dbRun(
            `INSERT INTO noc_network_targets (name, provider, gateway_ip, target_ips_json, router_id, interface_name, bandwidth_mbps, location, status)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
                name,
                String(b.provider || '').trim(),
                String(b.gateway_ip || '').trim(),
                JSON.stringify(rawIps),
                b.router_id ? Number(b.router_id) : null,
                String(b.interface_name || '').trim(),
                b.bandwidth_mbps ? Number(b.bandwidth_mbps) : null,
                String(b.location || '').trim(),
                rawIps.length > 0 || b.gateway_ip ? 'unknown' : 'not_configured'
            ]
        );
        await logNocAudit({
            actorUsername: req.nocActor.username,
            actorRole: req.nocActor.role,
            actionType: 'UPSTREAM_CREATE',
            params: { name, provider: b.provider, target_count: rawIps.length },
            resultStatus: 'success',
            sourceIp: getClientIp(req)
        });
        const row = await dbGet('SELECT * FROM noc_network_targets WHERE id = ?', [ins.lastID]);
        res.json({ success: true, target: row });
    } catch (err) {
        res.status(400).json({ success: false, message: err.message });
    }
});

router.post('/api/upstreams/:id/poll', requireNocPermission('noc.upstream.view'), async (req, res) => {
    try {
        const result = await worker.pollSingleUpstreamTarget(Number(req.params.id));
        res.json({ success: true, result });
    } catch (err) {
        res.status(400).json({ success: false, message: err.message });
    }
});

router.delete('/api/upstreams/:id', requireNocAdminOrSuperAdmin, async (req, res) => {
    try {
        await dbRun('DELETE FROM noc_network_targets WHERE id = ?', [Number(req.params.id)]);
        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

/* ------------------------------------------------------------------ */
/* Device Operational Commands & High-Risk Approval Workflow           */
/* ------------------------------------------------------------------ */
router.get('/api/commands', requireNocPermission('noc.monitoring.view'), async (req, res) => {
    try {
        const commands = await commandService.listCommands({ status: req.query.status || '', limit: req.query.limit || 50 });
        res.json({ success: true, commands });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

router.post('/api/commands/execute', async (req, res) => {
    try {
        const b = req.body || {};
        const cmd = await commandService.requestDeviceCommand({
            session: req.session,
            actor: req.nocActor,
            deviceId: b.device_id ? Number(b.device_id) : null,
            deviceType: String(b.device_type || '').trim(),
            targetRef: String(b.target_ref || '').trim(),
            commandKey: String(b.command_key || '').trim(),
            params: b.params || {},
            reason: b.reason || '',
            sourceIp: getClientIp(req)
        });
        res.json({ success: true, command: cmd });
    } catch (err) {
        res.status(err.statusCode || 400).json({ success: false, message: err.message });
    }
});

router.post('/api/commands/:id/decide', requireNocAdminOrSuperAdmin, async (req, res) => {
    try {
        const decision = req.body && req.body.decision === 'reject' ? 'reject' : 'approve';
        const cmd = await commandService.decideApproval(Number(req.params.id), decision, (req.body && req.body.note) || '', req.nocActor, getClientIp(req));
        res.json({ success: true, command: cmd });
    } catch (err) {
        res.status(400).json({ success: false, message: err.message });
    }
});

/* ------------------------------------------------------------------ */
/* Incident Management & Mass Outage                                   */
/* ------------------------------------------------------------------ */
router.get('/api/incidents', requireNocPermission('noc.incident.view'), async (req, res) => {
    try {
        await runNocMigration();
        const params = [];
        let where = '1=1';
        if (req.query.status) { where += ' AND i.status = ?'; params.push(req.query.status); }
        if (req.query.priority) { where += ' AND i.priority = ?'; params.push(req.query.priority); }
        if (req.query.category) { where += ' AND i.category = ?'; params.push(req.query.category); }
        const rows = await dbAll(
            `SELECT i.*, ca.name AS area_name, t.name AS technician_name
             FROM noc_incidents i
             LEFT JOIN coverage_areas ca ON ca.id = i.area_id
             LEFT JOIN technicians t ON t.id = i.assigned_technician_id
             WHERE ${where}
             ORDER BY i.id DESC LIMIT 100`,
            params
        );
        res.json({ success: true, incidents: rows });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

router.get('/api/incidents/:id', requireNocPermission('noc.incident.view'), async (req, res) => {
    try {
        const detail = await alertIncident.getIncidentDetail(Number(req.params.id));
        if (!detail) return res.status(404).json({ success: false, message: 'Incident tidak ditemukan.' });
        res.json({ success: true, incident: detail });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

router.post('/api/incidents', requireNocPermission('noc.incident.manage'), async (req, res) => {
    try {
        const resObj = await alertIncident.createIncident(req.body || {}, req.nocActor, getClientIp(req));
        res.json({ success: true, ...resObj });
    } catch (err) {
        res.status(400).json({ success: false, message: err.message });
    }
});

router.put('/api/incidents/:id', requireNocPermission('noc.incident.manage'), async (req, res) => {
    try {
        const updated = await alertIncident.updateIncident(Number(req.params.id), req.body || {}, req.nocActor, getClientIp(req));
        res.json({ success: true, incident: updated });
    } catch (err) {
        res.status(400).json({ success: false, message: err.message });
    }
});

router.post('/api/incidents/:id/comments', requireNocPermission('noc.incident.view'), async (req, res) => {
    try {
        const comments = await alertIncident.addIncidentComment(
            Number(req.params.id),
            req.body && req.body.body,
            req.nocActor,
            req.nocActor.role === 'technician' ? 'field_report' : 'comment'
        );
        res.json({ success: true, comments });
    } catch (err) {
        res.status(400).json({ success: false, message: err.message });
    }
});

router.post('/api/mass-outage/scan', requireNocPermission('noc.monitoring.view'), async (req, res) => {
    try {
        const scan = await alertIncident.evaluateMassOutage();
        res.json({ success: true, ...scan });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

/* ------------------------------------------------------------------ */
/* Alerts & Alert Rules                                                */
/* ------------------------------------------------------------------ */
router.get('/api/alerts', requireNocPermission('noc.alert.view'), async (req, res) => {
    try {
        await runNocMigration();
        const status = req.query.status || '';
        const rows = status
            ? await dbAll('SELECT a.*, d.name AS device_name FROM noc_alerts a LEFT JOIN noc_devices d ON d.id = a.device_id WHERE a.status = ? ORDER BY a.id DESC LIMIT 100', [status])
            : await dbAll('SELECT a.*, d.name AS device_name FROM noc_alerts a LEFT JOIN noc_devices d ON d.id = a.device_id ORDER BY a.id DESC LIMIT 100');
        res.json({ success: true, alerts: rows });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

router.post('/api/alerts/:id/status', requireNocPermission('noc.alert.view'), async (req, res) => {
    try {
        const alert = await alertIncident.updateAlertStatus(Number(req.params.id), req.body.status, req.nocActor, req.body.note || '');
        res.json({ success: true, alert });
    } catch (err) {
        res.status(400).json({ success: false, message: err.message });
    }
});

router.get('/api/alert-rules', requireNocPermission('noc.alert.view'), async (req, res) => {
    try {
        await runNocMigration();
        const rules = await dbAll('SELECT * FROM noc_alert_rules ORDER BY id ASC');
        res.json({ success: true, rules });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

router.put('/api/alert-rules/:id', requireNocAdminOrSuperAdmin, async (req, res) => {
    try {
        const b = req.body || {};
        const recipients = Array.isArray(b.wa_recipients)
            ? b.wa_recipients
            : String(b.wa_recipients || '').split(/[\s,;]+/).filter(Boolean);
        await dbRun(
            `UPDATE noc_alert_rules SET
                threshold = COALESCE(?, threshold),
                time_window_sec = COALESCE(?, time_window_sec),
                cooldown_sec = COALESCE(?, cooldown_sec),
                priority = COALESCE(?, priority),
                notify_whatsapp = COALESCE(?, notify_whatsapp),
                wa_recipients_json = ?,
                message_template = COALESCE(?, message_template),
                is_active = COALESCE(?, is_active),
                updated_by = ?, updated_at = CURRENT_TIMESTAMP
             WHERE id = ?`,
            [
                b.threshold !== undefined ? Number(b.threshold) : null,
                b.time_window_sec !== undefined ? Number(b.time_window_sec) : null,
                b.cooldown_sec !== undefined ? Number(b.cooldown_sec) : null,
                b.priority || null,
                b.notify_whatsapp !== undefined ? (b.notify_whatsapp ? 1 : 0) : null,
                JSON.stringify(recipients),
                b.message_template || null,
                b.is_active !== undefined ? (b.is_active ? 1 : 0) : null,
                req.nocActor.username,
                Number(req.params.id)
            ]
        );
        const rule = await dbGet('SELECT * FROM noc_alert_rules WHERE id = ?', [Number(req.params.id)]);
        res.json({ success: true, rule });
    } catch (err) {
        res.status(400).json({ success: false, message: err.message });
    }
});

/* ------------------------------------------------------------------ */
/* Network Topology                                                    */
/* ------------------------------------------------------------------ */
router.get('/api/topology', requireNocPermission('noc.topology.view'), async (req, res) => {
    try {
        const data = await opsService.getTopologyData(req.query.area_id ? Number(req.query.area_id) : null);
        res.json({ success: true, ...data });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

router.post('/api/topology/nodes', requireNocAdminOrSuperAdmin, async (req, res) => {
    try {
        const node = await opsService.addTopologyNode(req.body || {});
        res.json({ success: true, node });
    } catch (err) {
        res.status(400).json({ success: false, message: err.message });
    }
});

router.post('/api/topology/connections', requireNocAdminOrSuperAdmin, async (req, res) => {
    try {
        const conn = await opsService.addTopologyConnection(req.body || {});
        res.json({ success: true, connection: conn });
    } catch (err) {
        res.status(400).json({ success: false, message: err.message });
    }
});

router.delete('/api/topology/nodes/:id', requireNocAdminOrSuperAdmin, async (req, res) => {
    try {
        const nid = Number(req.params.id);
        await dbRun('DELETE FROM noc_topology_connections WHERE parent_node_id = ? OR child_node_id = ?', [nid, nid]);
        await dbRun('DELETE FROM noc_topology_nodes WHERE id = ?', [nid]);
        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

/* ------------------------------------------------------------------ */
/* Maintenance & Shift Handover                                        */
/* ------------------------------------------------------------------ */
router.get('/api/maintenances', requireNocPermission('noc.maintenance.manage'), async (req, res) => {
    try {
        await runNocMigration();
        const rows = await dbAll('SELECT * FROM noc_maintenances ORDER BY scheduled_start DESC LIMIT 100');
        res.json({ success: true, maintenances: rows });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

router.post('/api/maintenances', requireNocPermission('noc.maintenance.manage'), async (req, res) => {
    try {
        const b = req.body || {};
        if (!b.title || !b.scheduled_start || !b.scheduled_end) {
            return res.status(400).json({ success: false, message: 'Nama pekerjaan, waktu mulai, dan waktu selesai wajib diisi.' });
        }
        const ins = await dbRun(
            `INSERT INTO noc_maintenances (title, device_id, area_id, target_label, scheduled_start, scheduled_end, description, assigned_staff, service_impact, status, created_by)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
                String(b.title).trim(),
                b.device_id ? Number(b.device_id) : null,
                b.area_id ? Number(b.area_id) : null,
                String(b.target_label || '').trim(),
                b.scheduled_start,
                b.scheduled_end,
                String(b.description || '').trim(),
                String(b.assigned_staff || '').trim(),
                String(b.service_impact || '').trim(),
                b.status || 'scheduled',
                req.nocActor.username
            ]
        );
        const row = await dbGet('SELECT * FROM noc_maintenances WHERE id = ?', [ins.lastID]);
        res.json({ success: true, maintenance: row });
    } catch (err) {
        res.status(400).json({ success: false, message: err.message });
    }
});

router.put('/api/maintenances/:id', requireNocPermission('noc.maintenance.manage'), async (req, res) => {
    try {
        const b = req.body || {};
        await dbRun(
            'UPDATE noc_maintenances SET status = COALESCE(?, status), description = COALESCE(?, description), updated_at = CURRENT_TIMESTAMP WHERE id = ?',
            [b.status || null, b.description || null, Number(req.params.id)]
        );
        const row = await dbGet('SELECT * FROM noc_maintenances WHERE id = ?', [Number(req.params.id)]);
        res.json({ success: true, maintenance: row });
    } catch (err) {
        res.status(400).json({ success: false, message: err.message });
    }
});

router.get('/api/handovers', requireNocPermission('noc.maintenance.manage'), async (req, res) => {
    try {
        await runNocMigration();
        const rows = await dbAll('SELECT * FROM noc_shift_handovers ORDER BY handover_at DESC LIMIT 50');
        res.json({ success: true, handovers: rows });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

router.post('/api/handovers', requireNocPermission('noc.maintenance.manage'), async (req, res) => {
    try {
        const b = req.body || {};
        if (!b.outgoing_staff || !b.incoming_staff) {
            return res.status(400).json({ success: false, message: 'Petugas shift sebelumnya dan berikutnya wajib diisi.' });
        }
        const openIncs = await dbAll("SELECT id, incident_number, title, priority, status FROM noc_incidents WHERE status NOT IN ('resolved','closed') ORDER BY id DESC LIMIT 30");
        const ins = await dbRun(
            `INSERT INTO noc_shift_handovers (outgoing_staff, incoming_staff, open_incidents_json, ongoing_issues, completed_activities, pending_tasks, handover_notes, created_by)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
            [
                String(b.outgoing_staff).trim(),
                String(b.incoming_staff).trim(),
                JSON.stringify(openIncs),
                String(b.ongoing_issues || '').trim(),
                String(b.completed_activities || '').trim(),
                String(b.pending_tasks || '').trim(),
                String(b.handover_notes || '').trim(),
                req.nocActor.username
            ]
        );
        const row = await dbGet('SELECT * FROM noc_shift_handovers WHERE id = ?', [ins.lastID]);
        res.json({ success: true, handover: row });
    } catch (err) {
        res.status(400).json({ success: false, message: err.message });
    }
});

/* ------------------------------------------------------------------ */
/* Reports & Audit Logs                                                */
/* ------------------------------------------------------------------ */
router.get('/api/reports', requireNocPermission('noc.report.view'), async (req, res) => {
    try {
        const report = await opsService.getNocReports({ days: req.query.days || 30 });
        res.json({ success: true, report });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

router.get('/api/audit-logs', requireNocPermission('noc.audit.view'), async (req, res) => {
    try {
        await runNocMigration();
        const logs = await dbAll('SELECT * FROM noc_audit_logs ORDER BY id DESC LIMIT ?', [Math.min(Number(req.query.limit) || 100, 300)]);
        res.json({ success: true, logs });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

/* ------------------------------------------------------------------ */
/* Admin / Super Admin: Permission Matrix, Akun NOC & Device Creds     */
/* (Akun NOC disimpan di tabel noc_accounts — TERPISAH dari admins!)   */
/* ------------------------------------------------------------------ */
router.get('/api/permissions', requireNocAdminOrSuperAdmin, async (req, res) => {
    try {
        const [matrix, accounts, summary] = await Promise.all([
            nocAccountService.getPermissionsAndAdminAccessMatrix(),
            nocAccountService.listAccounts(),
            nocAccountService.getSummaryStats()
        ]);
        res.json({ success: true, ...matrix, nocUsers: accounts, summary });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

router.put('/api/permissions/role/noc', requireNocAdminOrSuperAdmin, async (req, res) => {
    try {
        await nocAccountService.updateNocRoleDefaults((req.body && req.body.permissions) || {}, req.nocActor, getClientIp(req));
        res.json({ success: true, message: 'Default permission role NOC berhasil diperbarui.' });
    } catch (err) {
        res.status(400).json({ success: false, message: err.message });
    }
});

router.put('/api/permissions/user/:nocAccountId', requireNocAdminOrSuperAdmin, async (req, res) => {
    try {
        const updated = await nocAccountService.updateAccount(
            Number(req.params.nocAccountId),
            { permissions: (req.body && req.body.permissions) || {} },
            req.nocActor,
            getClientIp(req)
        );
        res.json({ success: true, message: 'Permission akun NOC berhasil diperbarui.', account: updated });
    } catch (err) {
        res.status(400).json({ success: false, message: err.message });
    }
});

router.post('/api/accounts', requireNocAdminOrSuperAdmin, async (req, res) => {
    try {
        const account = await nocAccountService.createAccount(req.body || {}, req.nocActor, getClientIp(req));
        res.json({ success: true, account });
    } catch (err) {
        res.status(err.statusCode || 400).json({ success: false, message: err.message });
    }
});

router.post('/api/devices/:id/credentials', requireNocAdminOrSuperAdmin, async (req, res) => {
    try {
        await runNocMigration();
        const deviceId = Number(req.params.id);
        const dev = await dbGet('SELECT id, name FROM noc_devices WHERE id = ?', [deviceId]);
        if (!dev) return res.status(404).json({ success: false, message: 'Perangkat tidak ditemukan.' });

        const b = req.body || {};
        await dbRun(
            `INSERT INTO noc_device_credentials (device_id, username_enc, password_enc, community_enc, token_enc, updated_by, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
             ON CONFLICT(device_id) DO UPDATE SET
                username_enc = COALESCE(excluded.username_enc, noc_device_credentials.username_enc),
                password_enc = COALESCE(excluded.password_enc, noc_device_credentials.password_enc),
                community_enc = COALESCE(excluded.community_enc, noc_device_credentials.community_enc),
                token_enc = COALESCE(excluded.token_enc, noc_device_credentials.token_enc),
                updated_by = excluded.updated_by,
                updated_at = CURRENT_TIMESTAMP`,
            [
                deviceId,
                encryptSecret(b.username),
                encryptSecret(b.password),
                encryptSecret(b.community),
                encryptSecret(b.token),
                req.nocActor.username
            ]
        );
        await logNocAudit({
            actorUsername: req.nocActor.username,
            actorRole: req.nocActor.role,
            deviceId,
            deviceLabel: dev.name,
            actionType: 'DEVICE_CREDENTIAL_UPDATE',
            params: { has_username: Boolean(b.username), has_password: Boolean(b.password) },
            resultStatus: 'success',
            sourceIp: getClientIp(req)
        });
        res.json({ success: true, message: 'Credential perangkat berhasil disimpan terenkripsi (AES-256-GCM).' });
    } catch (err) {
        res.status(400).json({ success: false, message: err.message });
    }
});

module.exports = router;
