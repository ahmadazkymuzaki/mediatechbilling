/**
 * NOC Background Monitoring Worker & Device Inventory Synchronizer
 * - Berjalan asynchronous melalui scheduler (tidak memblokir request frontend/Billing).
 * - Single-flight lock (concurrency control) + timeout per perangkat.
 * - Tidak pernah mengarang data palsu: bila tidak ada perangkat/tidak terjangkau -> not_configured / offline.
 */
const billingManager = require('../../config/billing');
const { runNocMigration } = require('../../migrations/noc_schema');
const mikrotikAdapter = require('./adapters/mikrotikAdapter');
const zteC300Adapter = require('./adapters/zteC300Adapter');
const upstreamAdapter = require('./adapters/upstreamMonitoringAdapter');
const { triggerAlert, resolveAlertsByDedupKey, evaluateMassOutage } = require('./nocAlertIncidentService');

const db = () => billingManager.db;
const dbGet = (sql, params = []) => new Promise((resolve, reject) =>
    db().get(sql, params, (err, row) => (err ? reject(err) : resolve(row || null))));
const dbAll = (sql, params = []) => new Promise((resolve, reject) =>
    db().all(sql, params, (err, rows) => (err ? reject(err) : resolve(rows || []))));
const dbRun = (sql, params = []) => new Promise((resolve, reject) =>
    db().run(sql, params, function (err) { return err ? reject(err) : resolve(this); }));

let pollingRunning = false;
let pollTimer = null;
const activeDeviceJobs = new Set();
let lastPollSummary = {
    status: 'idle',
    startedAt: null,
    lastRunAt: null,
    lastDurationMs: null,
    totalCycles: 0,
    running: false,
    polledDevices: 0,
    polledTargets: 0,
    queuedJobs: 0,
    error: null
};

async function withLimitedRetry(taskFn, maxRetries = 1, delayMs = 300) {
    let lastErr = null;
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
        try {
            const res = await taskFn();
            if (res && res.status === 'offline' && attempt < maxRetries) {
                await new Promise((r) => setTimeout(r, delayMs));
                continue;
            }
            return res;
        } catch (err) {
            lastErr = err;
            if (attempt < maxRetries) {
                await new Promise((r) => setTimeout(r, delayMs));
            }
        }
    }
    throw lastErr || new Error('Polling gagal setelah retry.');
}

async function persistWorkerState(patch = {}) {
    try {
        await runNocMigration();
        const cur = await dbGet('SELECT * FROM noc_worker_state WHERE id = 1');
        const nextCycles = patch.incrementCycle ? ((cur && cur.total_cycles) || 0) + 1 : ((cur && cur.total_cycles) || 0);
        await dbRun(
            `UPDATE noc_worker_state SET
                status = COALESCE(?, status),
                started_at = COALESCE(?, started_at),
                last_poll_started_at = COALESCE(?, last_poll_started_at),
                last_poll_completed_at = COALESCE(?, last_poll_completed_at),
                last_duration_ms = COALESCE(?, last_duration_ms),
                total_cycles = ?,
                polled_devices = COALESCE(?, polled_devices),
                polled_targets = COALESCE(?, polled_targets),
                last_error = ?,
                updated_at = CURRENT_TIMESTAMP
             WHERE id = 1`,
            [
                patch.status || null,
                patch.started_at || null,
                patch.last_poll_started_at || null,
                patch.last_poll_completed_at || null,
                patch.last_duration_ms !== undefined ? patch.last_duration_ms : null,
                nextCycles,
                patch.polled_devices !== undefined ? patch.polled_devices : null,
                patch.polled_targets !== undefined ? patch.polled_targets : null,
                patch.last_error !== undefined ? patch.last_error : (cur ? cur.last_error : null)
            ]
        );
    } catch (_) {}
}

/**
 * Sinkronisasi perangkat dari tabel existing (`routers` & `olts`) ke `noc_devices`
 * tanpa duplikasi data dan tanpa menyalin credential plaintext ke tabel publik.
 */
async function syncExistingDevicesToNoc() {
    await runNocMigration();
    const routers = await dbAll('SELECT id, name, ip_address, api_port, auth_mode, is_active FROM routers').catch(() => []);
    for (const r of routers) {
        const existing = await dbGet(
            "SELECT id FROM noc_devices WHERE external_ref_table = 'routers' AND external_ref_id = ?",
            [r.id]
        );
        if (!existing) {
            const ins = await dbRun(
                `INSERT INTO noc_devices (name, device_type, host, port, protocol, external_ref_table, external_ref_id, vendor, is_active)
                 VALUES (?, 'mikrotik', ?, ?, ?, 'routers', ?, 'MikroTik', ?)`,
                [r.name || `Router-${r.id}`, r.ip_address || '', r.api_port || 8728, r.auth_mode || 'api', r.id, r.is_active ? 1 : 0]
            );
            await dbRun(
                `INSERT OR IGNORE INTO noc_device_status (device_id, status) VALUES (?, ?)`,
                [ins.lastID, r.ip_address ? 'unknown' : 'not_configured']
            );
        } else {
            await dbRun(
                `UPDATE noc_devices SET name = ?, host = ?, port = ?, is_active = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?`,
                [r.name || `Router-${r.id}`, r.ip_address || '', r.api_port || 8728, r.is_active ? 1 : 0, existing.id]
            );
        }
    }

    const olts = await dbAll('SELECT id, name, ip_address, web_port, brand, description FROM olts').catch(() => []);
    for (const o of olts) {
        const existing = await dbGet(
            "SELECT id FROM noc_devices WHERE external_ref_table = 'olts' AND external_ref_id = ?",
            [o.id]
        );
        if (!existing) {
            const ins = await dbRun(
                `INSERT INTO noc_devices (name, device_type, host, port, protocol, external_ref_table, external_ref_id, vendor, model, is_active)
                 VALUES (?, 'olt_zte_c300', ?, ?, 'telnet', 'olts', ?, 'ZTE', ?, 1)`,
                [o.name || `OLT-${o.id}`, o.ip_address || '', o.web_port || 23, o.id, o.brand || 'ZTE C300']
            );
            await dbRun(
                `INSERT OR IGNORE INTO noc_device_status (device_id, status) VALUES (?, ?)`,
                [ins.lastID, o.ip_address ? 'unknown' : 'not_configured']
            );
        } else {
            await dbRun(
                `UPDATE noc_devices SET name = ?, host = ?, model = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?`,
                [o.name || `OLT-${o.id}`, o.ip_address || '', o.brand || 'ZTE C300', existing.id]
            );
        }
    }
}

async function saveDevicePollResult(device, result) {
    const nowIso = new Date().toISOString();
    const isOnline = result.status === 'online' || result.status === 'degraded';
    await dbRun(
        `INSERT INTO noc_device_status (
            device_id, status, identity, version, uptime, cpu_load, memory_usage, storage_usage,
            latency_ms, packet_loss, rx_bps, tx_bps, active_pppoe, interfaces_down,
            onu_total, onu_online, onu_offline, details_json, last_checked_at, last_online_at, last_error, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
         ON CONFLICT(device_id) DO UPDATE SET
            status = excluded.status,
            identity = COALESCE(excluded.identity, noc_device_status.identity),
            version = COALESCE(excluded.version, noc_device_status.version),
            uptime = excluded.uptime,
            cpu_load = excluded.cpu_load,
            memory_usage = excluded.memory_usage,
            storage_usage = excluded.storage_usage,
            latency_ms = excluded.latency_ms,
            packet_loss = excluded.packet_loss,
            rx_bps = excluded.rx_bps,
            tx_bps = excluded.tx_bps,
            active_pppoe = excluded.active_pppoe,
            interfaces_down = excluded.interfaces_down,
            onu_total = COALESCE(excluded.onu_total, noc_device_status.onu_total),
            onu_online = excluded.onu_online,
            onu_offline = excluded.onu_offline,
            details_json = excluded.details_json,
            last_checked_at = excluded.last_checked_at,
            last_online_at = CASE WHEN excluded.last_online_at IS NOT NULL THEN excluded.last_online_at ELSE noc_device_status.last_online_at END,
            last_error = excluded.last_error,
            updated_at = CURRENT_TIMESTAMP`,
        [
            device.id,
            result.status || 'unknown',
            result.identity || null,
            result.version || null,
            result.uptime || null,
            result.cpu_load ?? null,
            result.memory_usage ?? null,
            result.storage_usage ?? null,
            result.latency_ms ?? null,
            result.packet_loss ?? null,
            result.rx_bps ?? null,
            result.tx_bps ?? null,
            result.active_pppoe ?? null,
            result.interfaces_down ?? null,
            result.onu_total ?? null,
            result.onu_online ?? null,
            result.onu_offline ?? null,
            JSON.stringify(result.details || {}),
            nowIso,
            isOnline ? nowIso : null,
            result.error || null
        ]
    );

    await dbRun(
        `INSERT INTO noc_monitoring_snapshots (
            device_id, status, cpu_load, memory_usage, latency_ms, packet_loss,
            rx_bps, tx_bps, active_pppoe, onu_online, onu_offline
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
            device.id,
            result.status || 'unknown',
            result.cpu_load ?? null,
            result.memory_usage ?? null,
            result.latency_ms ?? null,
            result.packet_loss ?? null,
            result.rx_bps ?? null,
            result.tx_bps ?? null,
            result.active_pppoe ?? null,
            result.onu_online ?? null,
            result.onu_offline ?? null
        ]
    );

    if (Array.isArray(result.interfaces)) {
        for (const iface of result.interfaces) {
            if (!iface.name) continue;
            await dbRun(
                `INSERT INTO noc_interface_metrics (device_id, interface_name, interface_type, running, disabled, rx_bps, tx_bps, mac_address, comment, updated_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
                 ON CONFLICT(device_id, interface_name) DO UPDATE SET
                    interface_type = excluded.interface_type,
                    running = excluded.running,
                    disabled = excluded.disabled,
                    rx_bps = excluded.rx_bps,
                    tx_bps = excluded.tx_bps,
                    mac_address = excluded.mac_address,
                    comment = excluded.comment,
                    updated_at = CURRENT_TIMESTAMP`,
                [
                    device.id,
                    iface.name,
                    iface.type || '',
                    iface.running ? 1 : 0,
                    iface.disabled ? 1 : 0,
                    Number(iface.rx_bps) || 0,
                    Number(iface.tx_bps) || 0,
                    iface.mac_address || '',
                    iface.comment || ''
                ]
            );
        }
    }

    // Evaluasi alert otomatis
    const offlineKey = `device_offline:${device.id}`;
    if (result.status === 'offline') {
        const rule = await dbGet("SELECT * FROM noc_alert_rules WHERE metric = 'device_offline' AND is_active = 1 LIMIT 1");
        await triggerAlert({
            dedupKey: offlineKey,
            rule,
            category: device.device_type === 'olt_zte_c300' ? 'OLT' : 'Core Router',
            priority: 'critical',
            deviceId: device.id,
            title: `Perangkat Offline: ${device.name}`,
            triggerCondition: result.error || `Perangkat ${device.host} tidak merespons polling.`
        });
    } else if (isOnline) {
        await resolveAlertsByDedupKey(offlineKey, 'monitoring_worker', `Perangkat ${device.name} kembali online.`);
    }

    if (result.cpu_load !== null && result.cpu_load !== undefined) {
        const cpuRule = await dbGet("SELECT * FROM noc_alert_rules WHERE metric = 'cpu_high' AND is_active = 1 LIMIT 1");
        const cpuThr = (cpuRule && Number(cpuRule.threshold)) || 85;
        const cpuKey = `cpu_high:${device.id}`;
        if (result.cpu_load >= cpuThr) {
            await triggerAlert({
                dedupKey: cpuKey,
                rule: cpuRule,
                category: 'Core Router',
                priority: (cpuRule && cpuRule.priority) || 'medium',
                deviceId: device.id,
                title: `CPU Tinggi pada ${device.name} (${result.cpu_load}%)`,
                triggerCondition: `CPU ${result.cpu_load}% melewati threshold ${cpuThr}%`
            });
        } else {
            await resolveAlertsByDedupKey(cpuKey, 'monitoring_worker', `CPU normal (${result.cpu_load}%).`);
        }
    }
}

async function pollSingleDevice(deviceId) {
    await syncExistingDevicesToNoc();
    const jobKey = `dev:${deviceId}`;
    if (activeDeviceJobs.has(jobKey)) {
        return { skipped: true, reason: 'device_poll_in_progress' };
    }
    activeDeviceJobs.add(jobKey);
    try {
        const device = await dbGet('SELECT * FROM noc_devices WHERE id = ?', [deviceId]);
        if (!device) throw new Error('Perangkat NOC tidak ditemukan.');

        let result;
        if (device.device_type === 'mikrotik' && device.external_ref_table === 'routers' && device.external_ref_id) {
            const routerRow = await dbGet('SELECT * FROM routers WHERE id = ?', [device.external_ref_id]);
            result = await withLimitedRetry(() => mikrotikAdapter.pollRouter(routerRow), 1, 300);
        } else if (device.device_type === 'olt_zte_c300' && device.external_ref_table === 'olts' && device.external_ref_id) {
            const oltRow = await dbGet('SELECT * FROM olts WHERE id = ?', [device.external_ref_id]);
            result = await withLimitedRetry(() => zteC300Adapter.pollOlt(oltRow), 1, 300);
        } else if (!device.host) {
            result = { status: 'not_configured', error: 'Host perangkat belum dikonfigurasi.' };
        } else {
            const probe = await withLimitedRetry(
                () => upstreamAdapter.pollTarget({ target_ips_json: JSON.stringify([device.host]) }),
                1,
                250
            );
            result = {
                status: probe.status,
                latency_ms: probe.latency_ms,
                packet_loss: probe.packet_loss,
                error: probe.error
            };
        }

        await saveDevicePollResult(device, result);
        return { device, result };
    } finally {
        activeDeviceJobs.delete(jobKey);
    }
}

async function pollSingleUpstreamTarget(targetId) {
    await runNocMigration();
    const target = await dbGet('SELECT * FROM noc_network_targets WHERE id = ?', [targetId]);
    if (!target) throw new Error('Target Metro/Upstream tidak ditemukan.');

    const res = await upstreamAdapter.pollTarget(target);
    const nowIso = new Date().toISOString();
    await dbRun(
        `UPDATE noc_network_targets SET
            status = ?, latency_ms = ?, packet_loss = ?, rx_bps = ?, tx_bps = ?,
            utilization_pct = ?, targets_reachable = ?, targets_total = ?,
            last_checked_at = ?, last_downtime_at = CASE WHEN ? = 'offline' THEN ? ELSE last_downtime_at END,
            last_error = ?, updated_at = CURRENT_TIMESTAMP
         WHERE id = ?`,
        [
            res.status, res.latency_ms, res.packet_loss, res.rx_bps, res.tx_bps,
            res.utilization_pct, res.targets_reachable, res.targets_total,
            nowIso, res.status, nowIso, res.error, target.id
        ]
    );

    const upKey = `upstream_offline:${target.id}`;
    if (res.status === 'offline') {
        const rule = await dbGet("SELECT * FROM noc_alert_rules WHERE metric = 'device_offline' AND is_active = 1 LIMIT 1");
        await triggerAlert({
            dedupKey: upKey,
            rule,
            category: 'Upstream',
            priority: 'critical',
            targetId: target.id,
            title: `Metro/Upstream Offline: ${target.name}`,
            triggerCondition: `Seluruh ${res.targets_total} target IP untuk ${target.name} (${target.provider || '-'}) tidak merespons.`
        });
    } else if (res.status === 'online') {
        await resolveAlertsByDedupKey(upKey, 'monitoring_worker', `Upstream ${target.name} kembali online.`);
    }

    return { targetId: target.id, ...res };
}

async function runPollCycle() {
    if (pollingRunning) return { skipped: true, reason: 'already_running' };
    pollingRunning = true;
    const cycleStartMs = Date.now();
    const cycleStartIso = new Date(cycleStartMs).toISOString();
    lastPollSummary.running = true;
    lastPollSummary.status = 'running';
    await persistWorkerState({ status: 'running', last_poll_started_at: cycleStartIso, last_error: null });

    let polledDevices = 0;
    let polledTargets = 0;

    try {
        await syncExistingDevicesToNoc();
        const devices = await dbAll('SELECT id FROM noc_devices WHERE is_active = 1');
        // Batasi concurrency (maks 3 paralel) agar ringan terhadap event loop Billing
        for (let i = 0; i < devices.length; i += 3) {
            const batch = devices.slice(i, i + 3);
            await Promise.allSettled(batch.map((d) => pollSingleDevice(d.id)));
            polledDevices += batch.length;
        }

        const targets = await dbAll('SELECT id FROM noc_network_targets WHERE is_active = 1');
        for (let i = 0; i < targets.length; i += 3) {
            const batch = targets.slice(i, i + 3);
            await Promise.allSettled(batch.map((t) => pollSingleUpstreamTarget(t.id)));
            polledTargets += batch.length;
        }

        // Jalankan deteksi mass outage berbasis data aktual
        await evaluateMassOutage();

        // Retensi snapshot: simpan 14 hari terakhir
        await dbRun(`DELETE FROM noc_monitoring_snapshots WHERE captured_at < datetime('now', '-14 days')`).catch(() => {});

        const completedIso = new Date().toISOString();
        const durationMs = Date.now() - cycleStartMs;
        lastPollSummary = {
            ...lastPollSummary,
            status: pollTimer ? 'idle' : 'idle',
            lastRunAt: completedIso,
            lastDurationMs: durationMs,
            totalCycles: (lastPollSummary.totalCycles || 0) + 1,
            running: false,
            polledDevices,
            polledTargets,
            queuedJobs: activeDeviceJobs.size,
            error: null
        };
        await persistWorkerState({
            status: 'idle',
            last_poll_completed_at: completedIso,
            last_duration_ms: durationMs,
            incrementCycle: true,
            polled_devices: polledDevices,
            polled_targets: polledTargets,
            last_error: null
        });
        return lastPollSummary;
    } catch (err) {
        const completedIso = new Date().toISOString();
        const durationMs = Date.now() - cycleStartMs;
        lastPollSummary = {
            ...lastPollSummary,
            status: 'error',
            lastRunAt: completedIso,
            lastDurationMs: durationMs,
            running: false,
            polledDevices,
            polledTargets,
            error: err.message
        };
        await persistWorkerState({
            status: 'error',
            last_poll_completed_at: completedIso,
            last_duration_ms: durationMs,
            polled_devices: polledDevices,
            polled_targets: polledTargets,
            last_error: err.message
        });
        return lastPollSummary;
    } finally {
        pollingRunning = false;
    }
}

function startBackgroundWorker(intervalMs = 60000) {
    if (pollTimer) return;
    if (process.env.NOC_DISABLE_AUTO_POLL === '1') return;
    const nowIso = new Date().toISOString();
    lastPollSummary.startedAt = nowIso;
    persistWorkerState({ status: 'idle', started_at: nowIso }).catch(() => {});
    syncExistingDevicesToNoc().then(() => {
        // Jalankan siklus awal non-blocking beberapa detik setelah boot agar snapshot tersedia
        const bootTimer = setTimeout(() => { runPollCycle().catch(() => {}); }, 3500);
        if (bootTimer.unref) bootTimer.unref();
    }).catch(() => {});
    pollTimer = setInterval(() => {
        runPollCycle().catch(() => {});
    }, Math.max(Number(intervalMs) || 60000, 15000));
    if (pollTimer.unref) pollTimer.unref();
}

function stopBackgroundWorker() {
    if (pollTimer) {
        clearInterval(pollTimer);
        pollTimer = null;
    }
    lastPollSummary.status = 'stopped';
    persistWorkerState({ status: 'stopped' }).catch(() => {});
}

async function getPersistentWorkerState() {
    await runNocMigration();
    const row = await dbGet('SELECT * FROM noc_worker_state WHERE id = 1').catch(() => null);
    return {
        status: pollingRunning ? 'running' : ((row && row.status) || lastPollSummary.status || 'idle'),
        running: pollingRunning,
        schedulerActive: Boolean(pollTimer),
        startedAt: (row && row.started_at) || lastPollSummary.startedAt || null,
        lastRunAt: (row && row.last_poll_completed_at) || lastPollSummary.lastRunAt || null,
        lastDurationMs: (row && row.last_duration_ms) ?? lastPollSummary.lastDurationMs ?? null,
        totalCycles: (row && row.total_cycles) || lastPollSummary.totalCycles || 0,
        polledDevices: (row && row.polled_devices) ?? lastPollSummary.polledDevices ?? 0,
        polledTargets: (row && row.polled_targets) ?? lastPollSummary.polledTargets ?? 0,
        activeJobs: activeDeviceJobs.size,
        error: (row && row.last_error) || lastPollSummary.error || null
    };
}

function getWorkerState() {
    return { ...lastPollSummary, schedulerActive: Boolean(pollTimer), activeJobs: activeDeviceJobs.size };
}

module.exports = {
    syncExistingDevicesToNoc,
    pollSingleDevice,
    pollSingleUpstreamTarget,
     saveDevicePollResult,
    runPollCycle,
    startBackgroundWorker,
    stopBackgroundWorker,
    getWorkerState,
    getPersistentWorkerState
};
