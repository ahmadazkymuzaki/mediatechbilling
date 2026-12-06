const net = require('net');
const fs = require('fs');
const path = require('path');
const axios = require('axios');
const auditService = require('./auditService');
const { getSetting, getSettingsWithCache } = require('../config/settingsManager');

const SERVICE_REGISTRY = [
    { key: 'main_app', name: 'Main Application', category: 'APPLICATION' },
    { key: 'sqlite_db', name: 'SQLite Database', category: 'DATABASE' },
    { key: 'mikrotik_api', name: 'MikroTik API', category: 'NETWORK' },
    { key: 'genieacs', name: 'GenieACS', category: 'NETWORK' },
    { key: 'whatsapp_baileys', name: 'WhatsApp Baileys', category: 'INTEGRATION' },
    { key: 'firebase', name: 'Firebase', category: 'INTEGRATION' },
    { key: 'payment_gateway', name: 'Payment Gateway', category: 'INTEGRATION' },
    { key: 'background_worker', name: 'Background Worker', category: 'BACKGROUND' },
    { key: 'scheduled_tasks', name: 'Scheduled Tasks', category: 'BACKGROUND' }
];

// Live in-memory runtime heartbeats registered by workers and scheduled jobs
const workerHeartbeats = new Map();
const cronHeartbeats = new Map();
let healthTimer = null;

function recordWorkerHeartbeat(workerName, status = 'Online', details = {}) {
    workerHeartbeats.set(workerName, {
        workerName,
        status,
        lastSeenMs: Date.now(),
        lastSeenAt: auditService.formatJakartaTimestamp(),
        details
    });
}

function recordCronRun(jobName, status = 'Online', details = {}) {
    cronHeartbeats.set(jobName, {
        jobName,
        status,
        lastRunMs: Date.now(),
        lastRunAt: auditService.formatJakartaTimestamp(),
        details
    });
}

function dbGet(db, sql, params = []) {
    return new Promise((resolve, reject) => {
        db.get(sql, params, (err, row) => (err ? reject(err) : resolve(row || null)));
    });
}

function dbAll(db, sql, params = []) {
    return new Promise((resolve, reject) => {
        db.all(sql, params, (err, rows) => (err ? reject(err) : resolve(rows || [])));
    });
}

function dbRun(db, sql, params = []) {
    return new Promise((resolve, reject) => {
        db.run(sql, params, function (err) {
            if (err) reject(err);
            else resolve({ lastID: this.lastID, changes: this.changes });
        });
    });
}

function probeTcp(host, port, timeoutMs = 3000) {
    return new Promise((resolve) => {
        const start = Date.now();
        const socket = new net.Socket();
        let settled = false;

        const finish = (ok, message) => {
            if (settled) return;
            settled = true;
            try { socket.destroy(); } catch (_) {}
            resolve({ ok, latencyMs: Date.now() - start, message });
        };

        socket.setTimeout(timeoutMs);
        socket.once('connect', () => finish(true, `TCP reachable (${host}:${port})`));
        socket.once('timeout', () => finish(false, `TCP timeout after ${timeoutMs}ms (${host}:${port})`));
        socket.once('error', (err) => finish(false, err?.message || `TCP error (${host}:${port})`));

        try {
            socket.connect(Number(port), String(host));
        } catch (err) {
            finish(false, err?.message || 'TCP connect exception');
        }
    });
}

function parseJakartaDiffSeconds(startStr, endDate = new Date()) {
    if (!startStr) return 0;
    // Both timestamps are Asia/Jakarta (+07:00)
    const startMs = Date.parse(String(startStr).replace(' ', 'T') + '+07:00');
    if (Number.isNaN(startMs)) return 0;
    return Math.max(0, Math.round((endDate.getTime() - startMs) / 1000));
}

async function checkMainApp() {
    const mem = process.memoryUsage();
    const uptimeSec = Math.round(process.uptime());
    const rssMb = Math.round(mem.rss / (1024 * 1024));
    const heapUsedMb = Math.round(mem.heapUsed / (1024 * 1024));
    const status = rssMb > 1536 ? 'Degraded' : 'Online';
    return {
        status,
        configured: true,
        latencyMs: 1,
        message: status === 'Online'
            ? `Node ${process.version} active (uptime ${uptimeSec}s, RSS ${rssMb} MB)`
            : `High memory pressure detected (RSS ${rssMb} MB)`,
        details: { nodeVersion: process.version, uptimeSec, rssMb, heapUsedMb, pid: process.pid }
    };
}

async function checkSqliteDb() {
    const db = auditService.getDb();
    const start = Date.now();
    try {
        await dbGet(db, 'SELECT 1 AS ok');
        const check = await dbGet(db, 'PRAGMA quick_check(1)');
        const journal = await dbGet(db, 'PRAGMA journal_mode');
        const latencyMs = Date.now() - start;
        const ok = check && (check.quick_check === 'ok' || Object.values(check)[0] === 'ok');
        const status = !ok ? 'Degraded' : latencyMs > 500 ? 'Degraded' : 'Online';
        return {
            status,
            configured: true,
            latencyMs,
            message: ok
                ? `SQLite ${journal?.journal_mode || 'wal'} healthy (${latencyMs} ms)`
                : `SQLite quick_check abnormal`,
            details: { journalMode: journal?.journal_mode || 'unknown', quickCheck: check }
        };
    } catch (err) {
        return {
            status: 'Offline',
            configured: true,
            latencyMs: Date.now() - start,
            message: `SQLite error: ${err.message}`,
            details: { error: err.message }
        };
    }
}

async function checkMikrotikApi() {
    const start = Date.now();
    try {
        const db = auditService.getDb();
        let routers = [];
        try {
            routers = await dbAll(db, 'SELECT id, name, host, api_port, is_active FROM routers WHERE COALESCE(is_active, 1) = 1');
        } catch (_) {}

        if (!routers || routers.length === 0) {
            const host = getSetting('mikrotik_host', '');
            const port = Number(getSetting('mikrotik_port', 8728)) || 8728;
            if (host) {
                routers = [{ id: 'default', name: 'Primary MikroTik', host, api_port: port }];
            }
        }

        if (!routers || routers.length === 0) {
            return {
                status: 'Unknown',
                configured: false,
                latencyMs: null,
                message: 'Belum ada router MikroTik yang dikonfigurasi',
                details: { configuredCount: 0 }
            };
        }

        const results = [];
        for (const r of routers.slice(0, 5)) {
            if (!r.host) continue;
            const probe = await probeTcp(r.host, r.api_port || 8728, 3000);
            results.push({ id: r.id, name: r.name || r.host, host: r.host, port: r.api_port || 8728, ...probe });
        }

        if (results.length === 0) {
            return {
                status: 'Unknown',
                configured: false,
                latencyMs: null,
                message: 'Host router MikroTik belum terisi',
                details: { configuredCount: 0 }
            };
        }

        const okCount = results.filter(r => r.ok).length;
        const avgLatency = Math.round(results.reduce((s, r) => s + (r.latencyMs || 0), 0) / results.length);
        let status = 'Online';
        if (okCount === 0) status = 'Offline';
        else if (okCount < results.length) status = 'Degraded';

        return {
            status,
            configured: true,
            latencyMs: avgLatency,
            message: `${okCount}/${results.length} router MikroTik API reachable`,
            details: { routers: results }
        };
    } catch (err) {
        return {
            status: 'Offline',
            configured: true,
            latencyMs: Date.now() - start,
            message: `MikroTik probe error: ${err.message}`,
            details: { error: err.message }
        };
    }
}

async function checkGenieAcs() {
    const start = Date.now();
    const rawUrl = String(getSetting('genieacs_url', '') || '').trim();
    if (!rawUrl) {
        return {
            status: 'Unknown',
            configured: false,
            latencyMs: null,
            message: 'GenieACS URL belum dikonfigurasi',
            details: { url: null }
        };
    }
    const baseUrl = rawUrl.replace(/\/+$/, '');
    const username = getSetting('genieacs_username', 'acs');
    const password = getSetting('genieacs_password', '');

    try {
        const resp = await axios.get(`${baseUrl}/devices`, {
            params: { limit: 1, projection: '_id' },
            auth: username ? { username, password } : undefined,
            timeout: 3000,
            validateStatus: () => true
        });
        const latencyMs = Date.now() - start;
        if (resp.status >= 200 && resp.status < 300) {
            return {
                status: latencyMs > 2000 ? 'Degraded' : 'Online',
                configured: true,
                latencyMs,
                message: `GenieACS REST API OK (HTTP ${resp.status}, ${latencyMs} ms)`,
                details: { url: baseUrl, httpStatus: resp.status }
            };
        }
        return {
            status: resp.status === 401 || resp.status === 403 ? 'Degraded' : 'Offline',
            configured: true,
            latencyMs,
            message: `GenieACS merespons HTTP ${resp.status}`,
            details: { url: baseUrl, httpStatus: resp.status }
        };
    } catch (err) {
        return {
            status: 'Offline',
            configured: true,
            latencyMs: Date.now() - start,
            message: `GenieACS unreachable: ${err.code || err.message}`,
            details: { url: baseUrl, error: err.code || err.message }
        };
    }
}

async function checkWhatsAppBaileys() {
    const start = Date.now();
    try {
        const waState = global.whatsappStatus || {};
        const sessionDir = path.join(process.cwd(), 'whatsapp-session');
        const hasSession = fs.existsSync(sessionDir) && fs.existsSync(path.join(sessionDir, 'creds.json'));

        let sock = null;
        try {
            const waModule = require('../config/whatsapp');
            if (typeof waModule.getSock === 'function') sock = waModule.getSock();
        } catch (_) {}

        const rawStatus = String(waState.status || '').toLowerCase();
        const isConnected = Boolean(waState.connected) || rawStatus === 'connected';
        const latencyMs = Date.now() - start;

        if (isConnected && sock) {
            return {
                status: 'Online',
                configured: true,
                latencyMs,
                message: `WhatsApp Baileys terhubung (${waState.phoneNumber || waState.user?.id || 'session aktif'})`,
                details: { status: waState.status, connected: true, hasSession, hasSock: Boolean(sock) }
            };
        }

        if (rawStatus === 'connecting' || rawStatus === 'reconnecting' || rawStatus === 'qr') {
            return {
                status: 'Degraded',
                configured: true,
                latencyMs,
                message: `WhatsApp status: ${rawStatus}${rawStatus === 'qr' ? ' (menunggu scan QR)' : ''}`,
                details: { status: waState.status, connected: false, hasSession }
            };
        }

        if (!hasSession && !waState.status) {
            return {
                status: 'Unknown',
                configured: false,
                latencyMs,
                message: 'WhatsApp Baileys belum ditautkan / sesi belum aktif',
                details: { status: 'uninitialized', hasSession: false }
            };
        }

        return {
            status: 'Offline',
            configured: true,
            latencyMs,
            message: `WhatsApp terputus (${waState.status || 'disconnected'})`,
            details: { status: waState.status || 'disconnected', connected: false, hasSession }
        };
    } catch (err) {
        return {
            status: 'Unknown',
            configured: false,
            latencyMs: Date.now() - start,
            message: `Tidak dapat membaca status WhatsApp: ${err.message}`,
            details: { error: err.message }
        };
    }
}

async function checkFirebase() {
    const start = Date.now();
    const saPath = path.join(process.cwd(), 'fcm', 'service-account.json');
    const exists = fs.existsSync(saPath);
    if (!exists) {
        return {
            status: 'Unknown',
            configured: false,
            latencyMs: Date.now() - start,
            message: 'Firebase service-account.json belum dikonfigurasi',
            details: { configured: false }
        };
    }
    try {
        const { getApps } = require('firebase-admin/app');
        const appsCount = getApps().length;
        if (appsCount > 0) {
            return {
                status: 'Online',
                configured: true,
                latencyMs: Date.now() - start,
                message: `Firebase Admin SDK aktif (${appsCount} app initialized)`,
                details: { appsCount }
            };
        }
        return {
            status: 'Degraded',
            configured: true,
            latencyMs: Date.now() - start,
            message: 'File service-account.json ada namun Firebase Admin belum terinisialisasi',
            details: { appsCount: 0 }
        };
    } catch (err) {
        return {
            status: 'Offline',
            configured: true,
            latencyMs: Date.now() - start,
            message: `Firebase error: ${err.message}`,
            details: { error: err.message }
        };
    }
}

async function checkPaymentGateway() {
    const start = Date.now();
    const settings = getSettingsWithCache();
    const pg = settings.payment_gateway || {};
    const active = pg.active || null;
    const enabledNames = ['midtrans', 'xendit', 'tripay'].filter(k => pg[k] && pg[k].enabled);

    if (enabledNames.length === 0 && !active) {
        return {
            status: 'Unknown',
            configured: false,
            latencyMs: Date.now() - start,
            message: 'Belum ada Payment Gateway yang diaktifkan',
            details: { enabled: [] }
        };
    }

    const targetName = (active && pg[active]?.enabled) ? active : enabledNames[0];
    if (!targetName) {
        return {
            status: 'Unknown',
            configured: false,
            latencyMs: Date.now() - start,
            message: 'Gateway aktif di settings tidak dalam status enabled',
            details: { active, enabledNames }
        };
    }

    const cfg = pg[targetName] || {};
    const hasCredentials = Boolean(
        (targetName === 'midtrans' && (cfg.server_key || cfg.client_key)) ||
        (targetName === 'xendit' && cfg.secret_key) ||
        (targetName === 'tripay' && (cfg.api_key || cfg.private_key))
    );

    if (!hasCredentials) {
        return {
            status: 'Degraded',
            configured: true,
            latencyMs: Date.now() - start,
            message: `Payment gateway ${targetName} aktif tetapi kredensial belum lengkap`,
            details: { active: targetName, hasCredentials: false }
        };
    }

    const hostMap = {
        midtrans: cfg.production ? 'api.midtrans.com' : 'api.sandbox.midtrans.com',
        xendit: 'api.xendit.co',
        tripay: cfg.production ? 'tripay.co.id' : 'tripay.co.id'
    };

    const tcp = await probeTcp(hostMap[targetName], 443, 3000);
    return {
        status: tcp.ok ? 'Online' : 'Offline',
        configured: true,
        latencyMs: tcp.latencyMs,
        message: tcp.ok
            ? `${targetName.toUpperCase()} endpoint reachable (${tcp.latencyMs} ms)`
            : `${targetName.toUpperCase()} endpoint unreachable: ${tcp.message}`,
        details: {
            gateway: targetName,
            mode: cfg.production ? 'production' : 'sandbox',
            endpoint: hostMap[targetName],
            enabledGateways: enabledNames
        }
    };
}

async function checkBackgroundWorker() {
    const start = Date.now();
    const workers = Array.from(workerHeartbeats.values());
    let intervalInitialized = false;
    try {
        const im = require('../config/intervalManager');
        intervalInitialized = Boolean(im && im.isInitialized);
    } catch (_) {}

    if (workers.length === 0 && !intervalInitialized) {
        return {
            status: 'Unknown',
            configured: true,
            latencyMs: Date.now() - start,
            message: 'Menunggu heartbeat background worker pertama',
            details: { intervalInitialized: false, registeredWorkers: 0 }
        };
    }

    const failed = workers.filter(w => w.status === 'Offline' || w.status === 'Error');
    const stale = workers.filter(w => (Date.now() - w.lastSeenMs) > 15 * 60 * 1000);
    let status = 'Online';
    if (failed.length === workers.length && workers.length > 0) status = 'Offline';
    else if (failed.length > 0 || stale.length > 0) status = 'Degraded';

    return {
        status,
        configured: true,
        latencyMs: Date.now() - start,
        message: status === 'Online'
            ? `Background worker berjalan (${Math.max(workers.length, intervalInitialized ? 1 : 0)} aktif)`
            : `${failed.length} worker bermasalah, ${stale.length} worker stale`,
        details: { intervalInitialized, workers }
    };
}

async function checkScheduledTasks() {
    const start = Date.now();
    const jobs = Array.from(cronHeartbeats.values());
    let registeredJobsCount = 0;
    try {
        const scheduler = require('../config/scheduler');
        if (scheduler && Array.isArray(scheduler.staticJobs)) {
            registeredJobsCount += scheduler.staticJobs.length;
        }
    } catch (_) {}

    if (registeredJobsCount === 0 && jobs.length === 0) {
        return {
            status: 'Unknown',
            configured: true,
            latencyMs: Date.now() - start,
            message: 'Belum ada task scheduler yang teregistrasi pada proses ini',
            details: { registeredJobsCount: 0, executedJobs: 0 }
        };
    }

    const errored = jobs.filter(j => j.status === 'Offline' || j.status === 'Error' || j.status === 'Failed');
    const status = errored.length > 0 ? 'Degraded' : 'Online';

    return {
        status,
        configured: true,
        latencyMs: Date.now() - start,
        message: errored.length > 0
            ? `${errored.length} scheduled task mengalami error terakhir kali`
            : `${registeredJobsCount} scheduled jobs aktif, ${jobs.length} tercatat berjalan`,
        details: { registeredJobsCount, recentRuns: jobs }
    };
}

const PROBE_MAP = {
    main_app: checkMainApp,
    sqlite_db: checkSqliteDb,
    mikrotik_api: checkMikrotikApi,
    genieacs: checkGenieAcs,
    whatsapp_baileys: checkWhatsAppBaileys,
    firebase: checkFirebase,
    payment_gateway: checkPaymentGateway,
    background_worker: checkBackgroundWorker,
    scheduled_tasks: checkScheduledTasks
};

async function runSingleHealthCheck(serviceKey, options = {}) {
    const meta = SERVICE_REGISTRY.find(s => s.key === serviceKey);
    const probeFn = PROBE_MAP[serviceKey];
    if (!meta || !probeFn) {
        throw new Error(`Unknown health check service: ${serviceKey}`);
    }

    const db = auditService.getDb();
    const checkedAt = auditService.formatJakartaTimestamp();
    const prev = await dbGet(db, 'SELECT * FROM service_health_checks WHERE service_key = ?', [serviceKey]);
    const result = await probeFn();

    const prevStatus = prev?.status || 'Unknown';
    const nextStatus = result.status || 'Unknown';
    const isHealthy = nextStatus === 'Online';
    const isUnhealthy = nextStatus === 'Offline' || nextStatus === 'Degraded';

    let lastOnlineAt = prev?.last_online_at || null;
    let downtimeStartedAt = prev?.downtime_started_at || null;
    let lastDowntimeSec = Number(prev?.last_downtime_duration_sec || 0);
    let consecutiveFailures = Number(prev?.consecutive_failures || 0);

    if (isHealthy) {
        lastOnlineAt = checkedAt;
        if (downtimeStartedAt) {
            lastDowntimeSec = parseJakartaDiffSeconds(downtimeStartedAt, new Date());
        }
        downtimeStartedAt = null;
        consecutiveFailures = 0;
    } else if (isUnhealthy) {
        if (!downtimeStartedAt) {
            downtimeStartedAt = checkedAt;
        }
        lastDowntimeSec = parseJakartaDiffSeconds(downtimeStartedAt, new Date());
        consecutiveFailures += 1;
    } else {
        downtimeStartedAt = null;
        consecutiveFailures = 0;
    }

    const detailsJson = auditService.safeJsonSerialize(result.details, 2000);

    await dbRun(
        db,
        `INSERT INTO service_health_checks (
            service_key, service_name, category, status, configured, latency_ms,
            last_checked_at, last_online_at, downtime_started_at, last_downtime_duration_sec,
            consecutive_failures, status_message, details, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(service_key) DO UPDATE SET
            service_name = excluded.service_name,
            category = excluded.category,
            status = excluded.status,
            configured = excluded.configured,
            latency_ms = excluded.latency_ms,
            last_checked_at = excluded.last_checked_at,
            last_online_at = excluded.last_online_at,
            downtime_started_at = excluded.downtime_started_at,
            last_downtime_duration_sec = excluded.last_downtime_duration_sec,
            consecutive_failures = excluded.consecutive_failures,
            status_message = excluded.status_message,
            details = excluded.details,
            updated_at = excluded.updated_at`,
        [
            meta.key, meta.name, meta.category, nextStatus, result.configured ? 1 : 0,
            result.latencyMs ?? null, checkedAt, lastOnlineAt, downtimeStartedAt,
            lastDowntimeSec, consecutiveFailures, result.message, detailsJson, checkedAt
        ]
    );

    await dbRun(
        db,
        `INSERT INTO service_health_history (service_key, status, latency_ms, status_message, checked_at)
         VALUES (?, ?, ?, ?, ?)`,
        [meta.key, nextStatus, result.latencyMs ?? null, result.message, checkedAt]
    );

    // Log genuine state transitions into system_logs automatically (never spam identical unchanged states)
    if (!options.suppressTransitionLog && prev && prevStatus !== nextStatus) {
        const severity = nextStatus === 'Offline' ? 'ERROR' : nextStatus === 'Degraded' ? 'WARNING' : 'INFO';
        const sysServiceMap = {
            main_app: 'APPLICATION',
            sqlite_db: 'SQLITE_DATABASE',
            mikrotik_api: 'MIKROTIK_API',
            genieacs: 'GENIEACS',
            whatsapp_baileys: 'WHATSAPP_BAILEYS',
            firebase: 'FIREBASE',
            payment_gateway: 'PAYMENT_GATEWAY',
            background_worker: 'BACKGROUND_WORKER',
            scheduled_tasks: 'SCHEDULER'
        };
        await auditService.logSystemEvent({
            service: sysServiceMap[meta.key] || 'APPLICATION',
            category: meta.category,
            event: `HEALTH_STATE_CHANGE_${nextStatus.toUpperCase()}`,
            severity,
            status: nextStatus === 'Online' ? 'OK' : nextStatus.toUpperCase(),
            durationMs: result.latencyMs,
            message: `${meta.name} status berubah: ${prevStatus} -> ${nextStatus}. ${result.message}`,
            metadata: { serviceKey: meta.key, previousStatus: prevStatus, newStatus: nextStatus, downtimeSec: lastDowntimeSec }
        });
    }

    return {
        service_key: meta.key,
        service_name: meta.name,
        category: meta.category,
        status: nextStatus,
        configured: Boolean(result.configured),
        latency_ms: result.latencyMs ?? null,
        last_checked_at: checkedAt,
        last_online_at: lastOnlineAt,
        downtime_started_at: downtimeStartedAt,
        last_downtime_duration_sec: lastDowntimeSec,
        consecutive_failures: consecutiveFailures,
        status_message: result.message,
        details: result.details || {}
    };
}

async function runAllHealthChecks(options = {}) {
    const settled = await Promise.allSettled(
        SERVICE_REGISTRY.map(s => runSingleHealthCheck(s.key, options))
    );
    return settled.map((res, idx) => {
        if (res.status === 'fulfilled') return res.value;
        const meta = SERVICE_REGISTRY[idx];
        return {
            service_key: meta.key,
            service_name: meta.name,
            category: meta.category,
            status: 'Unknown',
            configured: false,
            latency_ms: null,
            last_checked_at: auditService.formatJakartaTimestamp(),
            status_message: `Check error: ${res.reason?.message || 'unknown'}`
        };
    });
}

async function getLatestHealthSnapshot(refreshIfStale = true, maxAgeSec = 45) {
    const db = auditService.getDb();
    let rows = await dbAll(db, 'SELECT * FROM service_health_checks');
    const byKey = new Map(rows.map(r => [r.service_key, r]));

    const missingAny = SERVICE_REGISTRY.some(s => !byKey.has(s.key));
    const oldestRow = rows.reduce((min, r) => {
        const ts = r.last_checked_at ? Date.parse(String(r.last_checked_at).replace(' ', 'T') + '+07:00') : 0;
        return (!min || ts < min) ? ts : min;
    }, 0);

    const isStale = !oldestRow || (Date.now() - oldestRow) > maxAgeSec * 1000;
    if (refreshIfStale && (missingAny || isStale)) {
        return runAllHealthChecks();
    }

    return SERVICE_REGISTRY.map(meta => {
        const row = byKey.get(meta.key);
        if (!row) {
            return {
                service_key: meta.key,
                service_name: meta.name,
                category: meta.category,
                status: 'Unknown',
                configured: false,
                latency_ms: null,
                last_checked_at: null,
                last_online_at: null,
                downtime_started_at: null,
                last_downtime_duration_sec: 0,
                consecutive_failures: 0,
                status_message: 'Belum pernah diperiksa',
                details: {}
            };
        }
        let parsedDetails = {};
        try {
            if (row.details) parsedDetails = JSON.parse(row.details);
        } catch (_) {}
        return {
            ...row,
            configured: Boolean(row.configured),
            details: parsedDetails
        };
    });
}

function startPeriodicHealthChecks(intervalMs = 60000) {
    if (healthTimer) return;
    setTimeout(() => {
        runAllHealthChecks({ suppressTransitionLog: true }).catch(() => {});
    }, 3000);

    healthTimer = setInterval(() => {
        runAllHealthChecks().catch(() => {});
    }, intervalMs);
    if (typeof healthTimer.unref === 'function') healthTimer.unref();
}

function stopPeriodicHealthChecks() {
    if (healthTimer) {
        clearInterval(healthTimer);
        healthTimer = null;
    }
}

module.exports = {
    SERVICE_REGISTRY,
    recordWorkerHeartbeat,
    recordCronRun,
    runSingleHealthCheck,
    runAllHealthChecks,
    getLatestHealthSnapshot,
    startPeriodicHealthChecks,
    stopPeriodicHealthChecks
};
