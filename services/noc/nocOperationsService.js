/**
 * NOC Operations Service:
 *  - Dashboard Summary (100% data aktual — tanpa angka dummy)
 *  - Network Topology (dari data aktual & konfigurasi manual Admin)
 *  - Maintenance & Shift Handover
 *  - Reports (Uptime/Downtime, Incident per kategori/prioritas, MTTR, Audit)
 */
const billingManager = require('../../config/billing');
const { runNocMigration } = require('../../migrations/noc_schema');
const { syncExistingDevicesToNoc, getPersistentWorkerState } = require('./nocMonitoringWorker');

const db = () => billingManager.db;
const dbGet = (sql, params = []) => new Promise((resolve, reject) =>
    db().get(sql, params, (err, row) => (err ? reject(err) : resolve(row || null))));
const dbAll = (sql, params = []) => new Promise((resolve, reject) =>
    db().all(sql, params, (err, rows) => (err ? reject(err) : resolve(rows || []))));
const dbRun = (sql, params = []) => new Promise((resolve, reject) =>
    db().run(sql, params, function (err) { return err ? reject(err) : resolve(this); }));

/* ------------------------------------------------------------------ */
/* Dashboard Summary (Actual Monitoring Data Only)                     */
/* ------------------------------------------------------------------ */
async function getDashboardSummary({ periodHours = 24, deviceId = null, areaId = null } = {}) {
    await syncExistingDevicesToNoc();
    const hours = Math.min(Math.max(Number(periodHours) || 24, 1), 720);

    const devices = await dbAll(
        `SELECT d.id, d.name, d.device_type, d.host, d.area_id, d.is_active,
                COALESCE(s.status, 'not_configured') AS status,
                s.cpu_load, s.memory_usage, s.latency_ms, s.packet_loss,
                s.rx_bps, s.tx_bps, s.active_pppoe, s.interfaces_down,
                s.onu_total, s.onu_online, s.onu_offline, s.last_checked_at, s.last_error
         FROM noc_devices d
         LEFT JOIN noc_device_status s ON s.device_id = d.id
         WHERE d.is_active = 1
         ORDER BY d.device_type, d.name`
    );

    const routers = devices.filter((d) => d.device_type === 'mikrotik');
    const olts = devices.filter((d) => d.device_type === 'olt_zte_c300');

    const deviceSummary = {
        mikrotik_total: routers.length,
        mikrotik_online: routers.filter((d) => d.status === 'online' || d.status === 'degraded').length,
        mikrotik_offline: routers.filter((d) => d.status === 'offline').length,
        mikrotik_unknown: routers.filter((d) => d.status === 'unknown' || d.status === 'not_configured').length,
        olt_total: olts.length,
        olt_online: olts.filter((d) => d.status === 'online' || d.status === 'degraded').length,
        olt_offline: olts.filter((d) => d.status === 'offline').length,
        olt_unknown: olts.filter((d) => d.status === 'unknown' || d.status === 'not_configured').length,
        onu_total: olts.reduce((a, o) => a + (Number(o.onu_total) || 0), 0),
        onu_online: olts.reduce((a, o) => a + (Number(o.onu_online) || 0), 0),
        onu_offline: olts.reduce((a, o) => a + (Number(o.onu_offline) || 0), 0),
        devices_with_issues: devices.filter((d) => d.status === 'offline' || d.status === 'degraded').length
    };

    const areaFilterSql = areaId ? ' AND coverage_area_id = ?' : '';
    const areaParams = areaId ? [areaId] : [];
    const custStats = await dbGet(
        `SELECT
            SUM(CASE WHEN status = 'active' THEN 1 ELSE 0 END) AS active_customers,
            SUM(CASE WHEN status = 'active' AND is_online = 1 THEN 1 ELSE 0 END) AS pppoe_online,
            SUM(CASE WHEN status = 'active' AND is_online = 0 THEN 1 ELSE 0 END) AS pppoe_offline
         FROM customers WHERE 1=1 ${areaFilterSql}`,
        areaParams
    );

    const massOutageAffected = await dbGet(
        `SELECT COALESCE(SUM(affected_customers_count), 0) AS total
         FROM noc_incidents WHERE is_mass_outage = 1 AND status NOT IN ('resolved', 'closed')`
    );
    const incidentAffected = await dbGet(
        `SELECT COALESCE(SUM(affected_customers_count), 0) AS total
         FROM noc_incidents WHERE status NOT IN ('resolved', 'closed')`
    );

    const upstreams = await dbAll('SELECT * FROM noc_network_targets WHERE is_active = 1 ORDER BY name ASC');
    const validLat = upstreams.map((u) => u.latency_ms).filter((v) => v !== null && v !== undefined);
    const validLoss = upstreams.map((u) => u.packet_loss).filter((v) => v !== null && v !== undefined);
    const validUtil = upstreams.map((u) => u.utilization_pct).filter((v) => v !== null && v !== undefined);

    let metroStatus = 'not_configured';
    if (upstreams.length > 0) {
        if (upstreams.every((u) => u.status === 'offline')) metroStatus = 'offline';
        else if (upstreams.some((u) => u.status === 'offline' || u.status === 'degraded')) metroStatus = 'degraded';
        else if (upstreams.some((u) => u.status === 'online')) metroStatus = 'online';
        else metroStatus = 'unknown';
    }

    const networkSummary = {
        metro_status: metroStatus,
        upstream_count: upstreams.length,
        avg_latency_ms: validLat.length ? Math.round((validLat.reduce((a, b) => a + Number(b), 0) / validLat.length) * 10) / 10 : null,
        avg_packet_loss: validLoss.length ? Math.round((validLoss.reduce((a, b) => a + Number(b), 0) / validLoss.length) * 10) / 10 : null,
        total_rx_bps: devices.reduce((a, d) => a + (Number(d.rx_bps) || 0), 0),
        total_tx_bps: devices.reduce((a, d) => a + (Number(d.tx_bps) || 0), 0),
        max_utilization_pct: validUtil.length ? Math.max(...validUtil.map(Number)) : null,
        interfaces_down: devices.reduce((a, d) => a + (Number(d.interfaces_down) || 0), 0)
    };

    const incStats = await dbGet(
        `SELECT
            SUM(CASE WHEN priority = 'critical' AND status NOT IN ('resolved','closed') THEN 1 ELSE 0 END) AS critical,
            SUM(CASE WHEN priority = 'high' AND status NOT IN ('resolved','closed') THEN 1 ELSE 0 END) AS high,
            SUM(CASE WHEN priority = 'medium' AND status NOT IN ('resolved','closed') THEN 1 ELSE 0 END) AS medium,
            SUM(CASE WHEN priority = 'low' AND status NOT IN ('resolved','closed') THEN 1 ELSE 0 END) AS low,
            SUM(CASE WHEN status = 'open' THEN 1 ELSE 0 END) AS open_count,
            SUM(CASE WHEN status = 'investigating' THEN 1 ELSE 0 END) AS investigating_count,
            SUM(CASE WHEN status IN ('resolved','closed') THEN 1 ELSE 0 END) AS resolved_count
         FROM noc_incidents`
    );

    const openAlerts = await dbAll(
        `SELECT a.*, d.name AS device_name
         FROM noc_alerts a
         LEFT JOIN noc_devices d ON d.id = a.device_id
         WHERE a.status IN ('open', 'acknowledged')
         ORDER BY CASE a.priority WHEN 'critical' THEN 1 WHEN 'high' THEN 2 WHEN 'medium' THEN 3 ELSE 4 END, a.triggered_at DESC
         LIMIT 20`
    );

    const snapFilter = deviceId ? 'AND device_id = ?' : '';
    const snapParams = deviceId ? [`-${hours} hours`, deviceId] : [`-${hours} hours`];
    const trafficSeries = await dbAll(
        `SELECT strftime('%H:%M', captured_at) AS label,
                ROUND(AVG(COALESCE(rx_bps, 0)), 0) AS rx_bps,
                ROUND(AVG(COALESCE(tx_bps, 0)), 0) AS tx_bps,
                ROUND(AVG(latency_ms), 1) AS latency_ms
         FROM noc_monitoring_snapshots
         WHERE captured_at >= datetime('now', ?) ${snapFilter}
         GROUP BY strftime('%Y-%m-%d %H:%M', captured_at)
         ORDER BY captured_at ASC
         LIMIT 60`,
        snapParams
    );

    const pendingApprovals = await dbGet(
        "SELECT COUNT(*) AS cnt FROM noc_device_commands WHERE approval_status = 'pending'"
    );

    const workerState = await getPersistentWorkerState();

    return {
        worker: workerState,
        devices_summary: deviceSummary,
        customers_summary: {
            active_customers: (custStats && custStats.active_customers) || 0,
            pppoe_online: (custStats && custStats.pppoe_online) || 0,
            pppoe_offline: (custStats && custStats.pppoe_offline) || 0,
            affected_customers: (incidentAffected && incidentAffected.total) || 0,
            mass_outage_affected: (massOutageAffected && massOutageAffected.total) || 0
        },
        network_summary: networkSummary,
        incidents_summary: {
            critical: (incStats && incStats.critical) || 0,
            high: (incStats && incStats.high) || 0,
            medium: (incStats && incStats.medium) || 0,
            low: (incStats && incStats.low) || 0,
            open: (incStats && incStats.open_count) || 0,
            investigating: (incStats && incStats.investigating_count) || 0,
            resolved: (incStats && incStats.resolved_count) || 0
        },
        pending_approvals: (pendingApprovals && pendingApprovals.cnt) || 0,
        open_alerts: openAlerts,
        devices,
        upstreams,
        traffic_series: trafficSeries
    };
}

/* ------------------------------------------------------------------ */
/* Network Topology (Actual DB Entities + Manual Connections)          */
/* ------------------------------------------------------------------ */
async function getTopologyData(areaId = null) {
    await syncExistingDevicesToNoc();
    const whereArea = areaId ? 'WHERE n.area_id = ?' : '';
    const params = areaId ? [areaId] : [];

    const nodes = await dbAll(
        `SELECT n.*, COALESCE(s.status, 'unknown') AS device_status, d.host, d.device_type, ca.name AS area_name
         FROM noc_topology_nodes n
         LEFT JOIN noc_devices d ON d.id = n.device_id
         LEFT JOIN noc_device_status s ON s.device_id = n.device_id
         LEFT JOIN coverage_areas ca ON ca.id = n.area_id
         ${whereArea}
         ORDER BY n.id ASC`,
        params
    );

    const nodeIds = new Set(nodes.map((n) => n.id));
    const allEdges = await dbAll('SELECT * FROM noc_topology_connections ORDER BY id ASC');
    const edges = areaId
        ? allEdges.filter((e) => nodeIds.has(e.parent_node_id) && nodeIds.has(e.child_node_id))
        : allEdges;

    // Hitung pelanggan terdampak aktual untuk node yang berelasi ke router/olt/odp
    for (const n of nodes) {
        n.affected_customers = 0;
        if (n.external_ref_table === 'routers' && n.external_ref_id) {
            const c = await dbGet("SELECT COUNT(*) AS cnt FROM customers WHERE router_id = ? AND status = 'active'", [n.external_ref_id]);
            n.affected_customers = (c && c.cnt) || 0;
        } else if (n.external_ref_table === 'olts' && n.external_ref_id) {
            const c = await dbGet("SELECT COUNT(*) AS cnt FROM customers WHERE olt_id = ? AND status = 'active'", [n.external_ref_id]);
            n.affected_customers = (c && c.cnt) || 0;
        } else if (n.external_ref_table === 'odps' && n.external_ref_id) {
            const c = await dbGet("SELECT COUNT(*) AS cnt FROM customers WHERE odp_id = ? AND status = 'active'", [n.external_ref_id]);
            n.affected_customers = (c && c.cnt) || 0;
        }
    }

    return { nodes, edges };
}

async function addTopologyNode(payload) {
    await runNocMigration();
    const label = String(payload.label || '').trim();
    const nodeType = String(payload.node_type || '').trim();
    const allowed = ['upstream', 'core_router', 'distribution_router', 'olt', 'odc', 'odp', 'onu'];
    if (!label) throw new Error('Nama node topologi wajib diisi.');
    if (!allowed.includes(nodeType)) throw new Error('Tipe node topologi tidak valid.');

    const ins = await dbRun(
        `INSERT INTO noc_topology_nodes (label, node_type, device_id, external_ref_table, external_ref_id, area_id, pos_x, pos_y)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [
            label, nodeType,
            payload.device_id || null,
            payload.external_ref_table || null,
            payload.external_ref_id || null,
            payload.area_id || null,
            Number(payload.pos_x) || 0,
            Number(payload.pos_y) || 0
        ]
    );
    return dbGet('SELECT * FROM noc_topology_nodes WHERE id = ?', [ins.lastID]);
}

async function addTopologyConnection({ parent_node_id, child_node_id, link_label = '', link_type = 'fiber' }) {
    await runNocMigration();
    if (!parent_node_id || !child_node_id || Number(parent_node_id) === Number(child_node_id)) {
        throw new Error('Node induk dan node turunan harus valid dan berbeda.');
    }
    const ins = await dbRun(
        `INSERT OR IGNORE INTO noc_topology_connections (parent_node_id, child_node_id, link_label, link_type)
         VALUES (?, ?, ?, ?)`,
        [Number(parent_node_id), Number(child_node_id), String(link_label || ''), String(link_type || 'fiber')]
    );
    return { id: ins.lastID, parent_node_id: Number(parent_node_id), child_node_id: Number(child_node_id), link_label, link_type };
}

/* ------------------------------------------------------------------ */
/* NOC Reports (Uptime, Downtime, MTTR, Category, Upstream, Activity)  */
/* ------------------------------------------------------------------ */
async function getNocReports({ days = 30 } = {}) {
    await runNocMigration();
    const d = Math.min(Math.max(Number(days) || 30, 1), 365);
    const windowSql = `-${d} days`;

    const [uptimeRows, byCategory, byPriority, mttrRow, upstreamHistory, staffActivity] = await Promise.all([
        dbAll(
            `SELECT d.id, d.name, d.device_type, d.host,
                    COUNT(s.id) AS total_samples,
                    SUM(CASE WHEN s.status IN ('online','degraded') THEN 1 ELSE 0 END) AS online_samples,
                    SUM(CASE WHEN s.status = 'offline' THEN 1 ELSE 0 END) AS offline_samples,
                    ROUND(AVG(s.latency_ms), 1) AS avg_latency_ms
             FROM noc_devices d
             LEFT JOIN noc_monitoring_snapshots s ON s.device_id = d.id AND s.captured_at >= datetime('now', ?)
             WHERE d.is_active = 1
             GROUP BY d.id
             ORDER BY d.device_type, d.name`,
            [windowSql]
        ),
        dbAll(
            `SELECT category, COUNT(*) AS total, SUM(affected_customers_count) AS affected_customers
             FROM noc_incidents
             WHERE occurred_at >= datetime('now', ?)
             GROUP BY category ORDER BY total DESC`,
            [windowSql]
        ),
        dbAll(
            `SELECT priority, COUNT(*) AS total
             FROM noc_incidents
             WHERE occurred_at >= datetime('now', ?)
             GROUP BY priority`,
            [windowSql]
        ),
        dbGet(
            `SELECT
                COUNT(*) AS total_incidents,
                ROUND(AVG(CASE WHEN acknowledged_at IS NOT NULL THEN (strftime('%s', acknowledged_at) - strftime('%s', occurred_at)) / 60.0 END), 1) AS avg_response_min,
                ROUND(AVG(CASE WHEN resolved_at IS NOT NULL THEN (strftime('%s', resolved_at) - strftime('%s', occurred_at)) / 60.0 END), 1) AS avg_resolution_min,
                COALESCE(SUM(affected_customers_count), 0) AS total_affected_customers
             FROM noc_incidents
             WHERE occurred_at >= datetime('now', ?)`,
            [windowSql]
        ),
        dbAll('SELECT id, name, provider, status, latency_ms, packet_loss, utilization_pct, last_checked_at, last_downtime_at FROM noc_network_targets ORDER BY name'),
        dbAll(
            `SELECT actor_username, actor_role, COUNT(*) AS total_actions,
                    SUM(CASE WHEN result_status = 'success' THEN 1 ELSE 0 END) AS success_actions,
                    SUM(CASE WHEN result_status = 'failed' THEN 1 ELSE 0 END) AS failed_actions
             FROM noc_audit_logs
             WHERE created_at >= datetime('now', ?)
             GROUP BY actor_username, actor_role
             ORDER BY total_actions DESC`,
            [windowSql]
        )
    ]);

    const deviceUptime = uptimeRows.map((r) => ({
        ...r,
        uptime_pct: r.total_samples > 0 ? Math.round((r.online_samples / r.total_samples) * 10000) / 100 : null,
        downtime_pct: r.total_samples > 0 ? Math.round((r.offline_samples / r.total_samples) * 10000) / 100 : null
    }));

    return {
        period_days: d,
        device_uptime: deviceUptime,
        incidents_by_category: byCategory,
        incidents_by_priority: byPriority,
        mttr: mttrRow || { total_incidents: 0, avg_response_min: null, avg_resolution_min: null, total_affected_customers: 0 },
        upstream_history: upstreamHistory,
        staff_activity: staffActivity
    };
}

async function getMonitoringOverview() {
    await syncExistingDevicesToNoc();
    const [workerState, devices, recentSnapshots] = await Promise.all([
        getPersistentWorkerState(),
        dbAll(
            `SELECT d.id, d.name, d.device_type, d.host, d.port, d.protocol, d.vendor, d.model, d.is_active,
                    COALESCE(s.status, 'not_configured') AS status, s.identity, s.version, s.uptime,
                    s.cpu_load, s.memory_usage, s.latency_ms, s.packet_loss, s.rx_bps, s.tx_bps,
                    s.active_pppoe, s.onu_total, s.onu_online, s.onu_offline, s.last_checked_at, s.last_online_at, s.last_error
             FROM noc_devices d
             LEFT JOIN noc_device_status s ON s.device_id = d.id
             ORDER BY d.device_type, d.name`
        ),
        dbAll(
            `SELECT sn.id, sn.device_id, d.name AS device_name, d.device_type, sn.status,
                    sn.cpu_load, sn.memory_usage, sn.latency_ms, sn.rx_bps, sn.tx_bps, sn.captured_at
             FROM noc_monitoring_snapshots sn
             INNER JOIN noc_devices d ON d.id = sn.device_id
             ORDER BY sn.id DESC
             LIMIT 50`
        )
    ]);
    return { worker: workerState, devices, recent_snapshots: recentSnapshots };
}

module.exports = {
    getDashboardSummary,
    getMonitoringOverview,
    getTopologyData,
    addTopologyNode,
    addTopologyConnection,
    getNocReports
};
