const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const auditService = require('./auditService');
const healthCheckService = require('./healthCheckService');
const cacheManager = require('../config/cacheManager');
const { getSetting, setSetting } = require('../config/settingsManager');

const MONITORING_CACHE_PREFIX = 'mc_stats:';
const CACHE_TTL_MS = 20000;

const ALL_MONITORING_PERMISSIONS = [
    'monitoring_view',
    'monitoring_export',
    'monitoring_verify',
    'monitoring_alerts_config',
    'fcm_view',
    'fcm_manage',
    'apk_builder_manage',
    'github_manage',
    'backup_manage',
    'backup_restore',
    'oauth_manage'
];

const ALL_ROLES = [
    'Admin',
    'Collector',
    'Cashier',
    'Technician',
    'Customer',
    'Agent',
    'Telegram',
    'System',
    'Scheduler',
    'Worker',
    'Anonymous'
];

function clearMonitoringCache() {
    for (const key of Array.from(cacheManager.cache.keys())) {
        if (String(key).startsWith(MONITORING_CACHE_PREFIX)) {
            cacheManager.delete(key);
        }
    }
}

auditService.setCacheInvalidator(clearMonitoringCache);

function dbGet(sql, params = []) {
    const db = auditService.getDb();
    return new Promise((resolve, reject) => {
        db.get(sql, params, (err, row) => (err ? reject(err) : resolve(row || null)));
    });
}

function dbAll(sql, params = []) {
    const db = auditService.getDb();
    return new Promise((resolve, reject) => {
        db.all(sql, params, (err, rows) => (err ? reject(err) : resolve(rows || [])));
    });
}

function dbRun(sql, params = []) {
    const db = auditService.getDb();
    return new Promise((resolve, reject) => {
        db.run(sql, params, function (err) {
            if (err) reject(err);
            else resolve({ lastID: this.lastID, changes: this.changes });
        });
    });
}

function getJakartaDateStr(date = new Date()) {
    return new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Asia/Jakarta',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit'
    }).format(date);
}

function addDaysToYmd(ymd, deltaDays) {
    const [y, m, d] = ymd.split('-').map(Number);
    const dt = new Date(Date.UTC(y, m - 1, d + deltaDays));
    return dt.toISOString().slice(0, 10);
}

function buildDateList(startYmd, endYmd, maxDays = 120) {
    const out = [];
    let cur = startYmd;
    let guard = 0;
    while (cur <= endYmd && guard < maxDays) {
        out.push(cur);
        cur = addDaysToYmd(cur, 1);
        guard += 1;
    }
    return out;
}

function resolveDateRange(query = {}) {
    const presetRaw = String(query.preset || query.range || '7d').toLowerCase();
    const today = getJakartaDateStr();
    let preset = presetRaw;
    let startDate = today;
    let endDate = today;
    let label = '7 Hari Terakhir';

    if (preset === 'today') {
        startDate = today;
        endDate = today;
        label = 'Hari Ini';
    } else if (preset === 'yesterday') {
        startDate = addDaysToYmd(today, -1);
        endDate = startDate;
        label = 'Kemarin';
    } else if (preset === '30d') {
        startDate = addDaysToYmd(today, -29);
        endDate = today;
        label = '30 Hari Terakhir';
    } else if (preset === '90d') {
        startDate = addDaysToYmd(today, -89);
        endDate = today;
        label = '90 Hari Terakhir';
    } else if (preset === 'this_month') {
        startDate = `${today.slice(0, 7)}-01`;
        endDate = today;
        label = 'Bulan Ini';
    } else if (preset === 'last_month') {
        const [y, m] = today.split('-').map(Number);
        const firstCurr = new Date(Date.UTC(y, m - 1, 1));
        const lastPrev = new Date(firstCurr.getTime() - 86400000);
        const prevYm = lastPrev.toISOString().slice(0, 7);
        startDate = `${prevYm}-01`;
        endDate = lastPrev.toISOString().slice(0, 10);
        label = 'Bulan Lalu';
    } else if (preset === 'custom' && query.from && query.to) {
        const fOk = /^\d{4}-\d{2}-\d{2}$/.test(String(query.from));
        const tOk = /^\d{4}-\d{2}-\d{2}$/.test(String(query.to));
        if (fOk && tOk) {
            startDate = String(query.from) <= String(query.to) ? String(query.from) : String(query.to);
            endDate = String(query.from) <= String(query.to) ? String(query.to) : String(query.from);
            label = `${startDate} s/d ${endDate}`;
        } else {
            preset = '7d';
            startDate = addDaysToYmd(today, -6);
            endDate = today;
            label = '7 Hari Terakhir';
        }
    } else {
        preset = '7d';
        startDate = addDaysToYmd(today, -6);
        endDate = today;
        label = '7 Hari Terakhir';
    }

    return {
        preset,
        startDate,
        endDate,
        start: `${startDate} 00:00:00`,
        end: `${endDate} 23:59:59`,
        todayStart: `${today} 00:00:00`,
        todayEnd: `${today} 23:59:59`,
        today,
        timezone: 'Asia/Jakarta (WIB)',
        label
    };
}

function getJakartaWindowStart(windowMinutes) {
    const dt = new Date(Date.now() - Math.max(1, Number(windowMinutes) || 15) * 60000);
    return auditService.formatJakartaTimestamp(dt);
}

/**
 * Compute real-time overview metrics, 8 activity analytics charts, and system error trends from SQLite.
 */
async function getDashboardOverview(rangeInput = {}) {
    const range = rangeInput.start ? rangeInput : resolveDateRange(rangeInput);
    const cacheKey = `${MONITORING_CACHE_PREFIX}overview:${range.preset}:${range.startDate}:${range.endDate}`;
    const cached = cacheManager.get(cacheKey);
    if (cached) return cached;

    const paramsRange = [range.start, range.end];
    const paramsToday = [range.todayStart, range.todayEnd];

    const [
        actAgg,
        actTodayRow,
        secAgg,
        sysAgg,
        sysModuleAgg,
        hourlyRows,
        dailyRows,
        monthlyRows,
        moduleRows,
        roleRows,
        statusRows,
        topUsersRows,
        sysTrendRows,
        recentActivities,
        recentSecurity,
        recentSystem,
        activeAlerts
    ] = await Promise.all([
        dbGet(`
            SELECT
                COUNT(*) AS total_activities,
                COUNT(DISTINCT CASE WHEN actor_type = 'human' THEN COALESCE(actor_id, actor_name) || ':' || actor_role END) AS active_users,
                COUNT(DISTINCT CASE WHEN actor_role = 'Admin' AND actor_type = 'human' THEN COALESCE(actor_id, actor_name) END) AS active_admins,
                SUM(CASE WHEN module = 'MIKROTIK' THEN 1 ELSE 0 END) AS mikrotik_activities,
                SUM(CASE WHEN module = 'WHATSAPP' THEN 1 ELSE 0 END) AS whatsapp_activities,
                SUM(CASE WHEN module IN ('BILLING', 'INVOICE', 'CUSTOMER', 'PAYMENT') THEN 1 ELSE 0 END) AS billing_changes,
                SUM(CASE WHEN module = 'PAYMENT' THEN 1 ELSE 0 END) AS payment_activities,
                SUM(CASE WHEN action IN ('LOGIN_FAILED', 'AUTH_FAILED', '2FA_FAILED', 'OTP_FAILED') THEN 1 ELSE 0 END) AS failed_logins
            FROM activity_logs
            WHERE timestamp BETWEEN ? AND ?
        `, paramsRange),
        dbGet(`SELECT COUNT(*) AS cnt FROM activity_logs WHERE timestamp BETWEEN ? AND ?`, paramsToday),
        dbGet(`SELECT COUNT(*) AS total_security FROM security_events WHERE timestamp BETWEEN ? AND ?`, paramsRange),
        dbGet(`
            SELECT
                COUNT(*) AS total_system_logs,
                SUM(CASE WHEN severity IN ('ERROR', 'CRITICAL') THEN 1 ELSE 0 END) AS system_errors,
                SUM(CASE WHEN severity = 'ERROR' THEN 1 ELSE 0 END) AS errors_count,
                SUM(CASE WHEN severity = 'WARNING' THEN 1 ELSE 0 END) AS warnings_count,
                SUM(CASE WHEN severity = 'CRITICAL' THEN 1 ELSE 0 END) AS critical_count,
                SUM(CASE WHEN service = 'WHATSAPP_BAILEYS' AND event LIKE '%RECONNECT%' THEN 1 ELSE 0 END) AS wa_reconnects,
                SUM(CASE WHEN service = 'MIKROTIK_API' AND (status IN ('FAILED', 'TIMEOUT', 'OFFLINE') OR severity IN ('WARNING', 'ERROR', 'CRITICAL')) THEN 1 ELSE 0 END) AS mikrotik_disconnects,
                SUM(CASE WHEN category = 'DATABASE' AND severity IN ('ERROR', 'CRITICAL') THEN 1 ELSE 0 END) AS db_errors,
                SUM(CASE WHEN service = 'BACKGROUND_WORKER' AND severity IN ('ERROR', 'CRITICAL') THEN 1 ELSE 0 END) AS worker_failures,
                SUM(CASE WHEN service = 'SCHEDULER' AND severity IN ('ERROR', 'CRITICAL') THEN 1 ELSE 0 END) AS scheduler_failures,
                SUM(CASE WHEN category IN ('APPLICATION', 'NETWORK') AND event LIKE '%API%' AND severity IN ('ERROR', 'CRITICAL') THEN 1 ELSE 0 END) AS api_failures
            FROM system_logs
            WHERE timestamp BETWEEN ? AND ?
        `, paramsRange),
        dbGet(`
            SELECT
                SUM(CASE WHEN service = 'MIKROTIK_API' THEN 1 ELSE 0 END) AS sys_mikrotik,
                SUM(CASE WHEN service = 'WHATSAPP_BAILEYS' THEN 1 ELSE 0 END) AS sys_wa
            FROM system_logs
            WHERE timestamp BETWEEN ? AND ?
        `, paramsRange),
        dbAll(`
            SELECT substr(timestamp, 12, 2) AS hh, COUNT(*) AS cnt
            FROM activity_logs
            WHERE timestamp BETWEEN ? AND ?
            GROUP BY hh
            ORDER BY hh ASC
        `, [`${range.endDate} 00:00:00`, `${range.endDate} 23:59:59`]),
        dbAll(`
            SELECT substr(timestamp, 1, 10) AS dd, COUNT(*) AS cnt
            FROM activity_logs
            WHERE timestamp BETWEEN ? AND ?
            GROUP BY dd
            ORDER BY dd ASC
        `, paramsRange),
        dbAll(`
            SELECT substr(timestamp, 1, 7) AS ym, COUNT(*) AS cnt
            FROM activity_logs
            WHERE timestamp >= ?
            GROUP BY ym
            ORDER BY ym ASC
        `, [addDaysToYmd(range.today, -365) + ' 00:00:00']),
        dbAll(`
            SELECT module, COUNT(*) AS total,
                   SUM(CASE WHEN status IN ('FAILED', 'BLOCKED') OR severity IN ('ERROR', 'CRITICAL') THEN 1 ELSE 0 END) AS errors
            FROM activity_logs
            WHERE timestamp BETWEEN ? AND ?
            GROUP BY module
            ORDER BY total DESC
            LIMIT 10
        `, paramsRange),
        dbAll(`
            SELECT actor_role AS role, COUNT(*) AS total
            FROM activity_logs
            WHERE timestamp BETWEEN ? AND ?
            GROUP BY actor_role
            ORDER BY total DESC
        `, paramsRange),
        dbAll(`
            SELECT status, COUNT(*) AS total
            FROM activity_logs
            WHERE timestamp BETWEEN ? AND ?
            GROUP BY status
            ORDER BY total DESC
        `, paramsRange),
        dbAll(`
            SELECT COALESCE(actor_name, actor_id, 'Unknown') AS actor_name,
                   actor_role,
                   actor_id,
                   COUNT(*) AS total,
                   MAX(timestamp) AS last_seen
            FROM activity_logs
            WHERE timestamp BETWEEN ? AND ? AND actor_type = 'human'
            GROUP BY actor_role, COALESCE(actor_id, actor_name)
            ORDER BY total DESC
            LIMIT 10
        `, paramsRange),
        dbAll(`
            SELECT substr(timestamp, 1, 10) AS dd,
                   SUM(CASE WHEN severity = 'ERROR' THEN 1 ELSE 0 END) AS errors,
                   SUM(CASE WHEN severity = 'WARNING' THEN 1 ELSE 0 END) AS warnings,
                   SUM(CASE WHEN severity = 'CRITICAL' THEN 1 ELSE 0 END) AS critical
            FROM system_logs
            WHERE timestamp BETWEEN ? AND ?
            GROUP BY dd
            ORDER BY dd ASC
        `, paramsRange),
        dbAll(`
            SELECT id, timestamp, 'ACTIVITY' AS feed_type, actor_role, actor_name, action, module, resource_type, resource_id, description, status, severity, ip_address, request_id
            FROM activity_logs
            WHERE timestamp BETWEEN ? AND ?
            ORDER BY id DESC
            LIMIT 10
        `, paramsRange),
        dbAll(`
            SELECT id, timestamp, 'SECURITY' AS feed_type, actor_role, actor_name, event_type AS action, 'SECURITY' AS module, target_resource AS resource_id, description, status, severity, ip_address, request_id
            FROM security_events
            WHERE timestamp BETWEEN ? AND ?
            ORDER BY id DESC
            LIMIT 8
        `, paramsRange),
        dbAll(`
            SELECT id, timestamp, 'SYSTEM' AS feed_type, service AS actor_role, service AS actor_name, event AS action, category AS module, error_code AS resource_id, message AS description, status, severity, NULL AS ip_address, request_id
            FROM system_logs
            WHERE timestamp BETWEEN ? AND ? AND severity IN ('WARNING', 'ERROR', 'CRITICAL')
            ORDER BY id DESC
            LIMIT 8
        `, paramsRange),
        dbAll(`
            SELECT * FROM monitoring_alerts
            WHERE status = 'ACTIVE'
            ORDER BY CASE severity WHEN 'CRITICAL' THEN 1 WHEN 'HIGH' THEN 2 WHEN 'WARNING' THEN 3 ELSE 4 END, last_seen_at DESC
            LIMIT 25
        `)
    ]);

    // Continuous 24h series
    const hourMap = new Map(hourlyRows.map(r => [r.hh, Number(r.cnt || 0)]));
    const hourly24h = {
        labels: Array.from({ length: 24 }, (_, h) => `${String(h).padStart(2, '0')}:00`),
        counts: Array.from({ length: 24 }, (_, h) => hourMap.get(String(h).padStart(2, '0')) || 0)
    };

    // Continuous daily series for activity & system error trend
    const allDays = buildDateList(range.startDate, range.endDate, 120);
    const dailyMap = new Map(dailyRows.map(r => [r.dd, Number(r.cnt || 0)]));
    const dailyTrend = {
        labels: allDays,
        counts: allDays.map(d => dailyMap.get(d) || 0)
    };

    const sysTrendMap = new Map(sysTrendRows.map(r => [r.dd, r]));
    const systemTrend = {
        labels: allDays,
        errors: allDays.map(d => Number(sysTrendMap.get(d)?.errors || 0)),
        warnings: allDays.map(d => Number(sysTrendMap.get(d)?.warnings || 0)),
        critical: allDays.map(d => Number(sysTrendMap.get(d)?.critical || 0))
    };

    // Continuous 12-month series ending at current Jakarta month
    const monthLabels = [];
    const [curY, curM] = range.today.split('-').map(Number);
    for (let i = 11; i >= 0; i--) {
        const d = new Date(Date.UTC(curY, curM - 1 - i, 1));
        monthLabels.push(d.toISOString().slice(0, 7));
    }
    const monthMap = new Map(monthlyRows.map(r => [r.ym, Number(r.cnt || 0)]));
    const monthlyTrend = {
        labels: monthLabels,
        counts: monthLabels.map(m => monthMap.get(m) || 0)
    };

    // Merge role breakdown preserving 7 core roles order when present
    const roleMap = new Map(roleRows.map(r => [r.role, Number(r.total || 0)]));
    const orderedRoles = ['Admin', 'Collector', 'Cashier', 'Technician', 'Customer', 'Agent', 'Telegram', 'System', 'Scheduler', 'Worker', 'Anonymous'];
    const byRole = orderedRoles
        .map(r => ({ role: r, total: roleMap.get(r) || 0 }))
        .filter(item => ['Admin', 'Collector', 'Cashier', 'Technician', 'Customer', 'Agent', 'Telegram'].includes(item.role) || item.total > 0);

    const recentTimeline = [...recentActivities, ...recentSecurity, ...recentSystem]
        .sort((a, b) => String(b.timestamp).localeCompare(String(a.timestamp)))
        .slice(0, 15);

    const payload = {
        range,
        stats: {
            totalActivities: Number(actAgg?.total_activities || 0),
            activitiesToday: Number(actTodayRow?.cnt || 0),
            activeUsers: Number(actAgg?.active_users || 0),
            activeAdmins: Number(actAgg?.active_admins || 0),
            failedLogins: Number(actAgg?.failed_logins || 0),
            securityEvents: Number(secAgg?.total_security || 0),
            systemErrors: Number(sysAgg?.system_errors || 0),
            mikrotikActions: Number(actAgg?.mikrotik_activities || 0) + Number(sysModuleAgg?.sys_mikrotik || 0),
            whatsappActivities: Number(actAgg?.whatsapp_activities || 0) + Number(sysModuleAgg?.sys_wa || 0),
            billingChanges: Number(actAgg?.billing_changes || 0),
            paymentActivities: Number(actAgg?.payment_activities || 0)
        },
        charts: {
            hourly24h,
            dailyTrend,
            monthlyTrend,
            byModule: moduleRows.map(r => ({ module: r.module, total: Number(r.total || 0), errors: Number(r.errors || 0) })),
            byRole,
            statusBreakdown: statusRows.map(r => ({ status: r.status, total: Number(r.total || 0) })),
            topActiveUsers: topUsersRows.map(r => ({
                actor_name: r.actor_name,
                actor_role: r.actor_role,
                actor_id: r.actor_id,
                total: Number(r.total || 0),
                last_seen: r.last_seen
            })),
            topModules: moduleRows.map(r => ({ module: r.module, total: Number(r.total || 0), errors: Number(r.errors || 0) }))
        },
        systemAnalytics: {
            totalSystemLogs: Number(sysAgg?.total_system_logs || 0),
            errorsCount: Number(sysAgg?.errors_count || 0),
            warningsCount: Number(sysAgg?.warnings_count || 0),
            criticalCount: Number(sysAgg?.critical_count || 0),
            whatsappReconnects: Number(sysAgg?.wa_reconnects || 0),
            mikrotikDisconnects: Number(sysAgg?.mikrotik_disconnects || 0),
            databaseErrors: Number(sysAgg?.db_errors || 0),
            workerFailures: Number(sysAgg?.worker_failures || 0),
            schedulerFailures: Number(sysAgg?.scheduler_failures || 0),
            apiFailures: Number(sysAgg?.api_failures || 0),
            trend: systemTrend
        },
        activeAlerts,
        recentTimeline
    };

    cacheManager.set(cacheKey, payload, CACHE_TTL_MS);
    return payload;
}

function buildActivityWhere(filters = {}) {
    const clauses = [];
    const params = [];

    if (filters.range?.start && filters.range?.end) {
        clauses.push('timestamp BETWEEN ? AND ?');
        params.push(filters.range.start, filters.range.end);
    }
    if (filters.user) {
        const u = `%${String(filters.user).trim()}%`;
        clauses.push('(actor_name LIKE ? OR actor_id LIKE ?)');
        params.push(u, u);
    }
    if (filters.role) {
        clauses.push('actor_role = ?');
        params.push(String(filters.role).trim());
    }
    if (filters.actorType) {
        clauses.push('actor_type = ?');
        params.push(String(filters.actorType).trim());
    }
    if (filters.module) {
        clauses.push('module = ?');
        params.push(String(filters.module).trim().toUpperCase());
    }
    if (filters.action) {
        clauses.push('action = ?');
        params.push(String(filters.action).trim().toUpperCase());
    }
    if (filters.status) {
        clauses.push('status = ?');
        params.push(String(filters.status).trim().toUpperCase());
    }
    if (filters.severity) {
        clauses.push('severity = ?');
        params.push(String(filters.severity).trim().toUpperCase());
    }
    if (filters.ip) {
        clauses.push('ip_address LIKE ?');
        params.push(`%${String(filters.ip).trim()}%`);
    }
    if (filters.requestId) {
        clauses.push('request_id = ?');
        params.push(String(filters.requestId).trim());
    }
    if (filters.search) {
        const s = `%${String(filters.search).trim()}%`;
        clauses.push('(description LIKE ? OR actor_name LIKE ? OR resource_id LIKE ? OR module LIKE ? OR action LIKE ? OR ip_address LIKE ? OR request_id LIKE ?)');
        params.push(s, s, s, s, s, s, s);
    }

    return {
        whereSql: clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '',
        params
    };
}

async function queryActivityLogs(options = {}) {
    const range = options.range || resolveDateRange(options);
    const page = Math.max(1, parseInt(options.page, 10) || 1);
    const pageSize = Math.min(100, Math.max(10, parseInt(options.pageSize || options.limit, 10) || 25));
    const offset = (page - 1) * pageSize;

    const { whereSql, params } = buildActivityWhere({ ...options, range });

    const [countRow, rows, distinctModules, distinctActions] = await Promise.all([
        dbGet(`SELECT COUNT(*) AS total FROM activity_logs ${whereSql}`, params),
        dbAll(`
            SELECT id, timestamp, actor_type, actor_id, actor_name, actor_role,
                   action, module, resource_type, resource_id, description,
                   ip_address, user_agent, request_id, status, severity, is_security_event,
                   CASE WHEN before_data IS NOT NULL OR after_data IS NOT NULL THEN 1 ELSE 0 END AS has_diff,
                   entry_hash
            FROM activity_logs
            ${whereSql}
            ORDER BY id DESC
            LIMIT ? OFFSET ?
        `, [...params, pageSize, offset]),
        dbAll('SELECT DISTINCT module FROM activity_logs ORDER BY module ASC LIMIT 50'),
        dbAll('SELECT DISTINCT action FROM activity_logs ORDER BY action ASC LIMIT 50')
    ]);

    const total = Number(countRow?.total || 0);
    return {
        range,
        rows,
        pagination: {
            page,
            pageSize,
            total,
            totalPages: Math.max(1, Math.ceil(total / pageSize))
        },
        facets: {
            roles: ALL_ROLES,
            modules: distinctModules.map(r => r.module),
            actions: distinctActions.map(r => r.action),
            statuses: ['SUCCESS', 'FAILED', 'BLOCKED', 'WARNING'],
            severities: ['INFO', 'WARNING', 'ERROR', 'CRITICAL']
        }
    };
}

function safeJsonParse(raw) {
    if (!raw) return null;
    try {
        return JSON.parse(raw);
    } catch (_) {
        return raw;
    }
}

async function getActivityLogById(id) {
    const row = await dbGet('SELECT * FROM activity_logs WHERE id = ?', [Number(id)]);
    if (!row) return null;
    let related = [];
    if (row.request_id) {
        const [acts, sys, secs] = await Promise.all([
            dbAll('SELECT id, timestamp, actor_role, action, module, status FROM activity_logs WHERE request_id = ? AND id != ? ORDER BY id ASC LIMIT 20', [row.request_id, row.id]),
            dbAll('SELECT id, timestamp, service, event, severity, status, message FROM system_logs WHERE request_id = ? ORDER BY id ASC LIMIT 20', [row.request_id]),
            dbAll('SELECT id, timestamp, event_type, severity, status, description FROM security_events WHERE request_id = ? ORDER BY id ASC LIMIT 20', [row.request_id])
        ]);
        related = { activities: acts, systemLogs: sys, securityEvents: secs };
    }
    return {
        ...row,
        before_data_parsed: safeJsonParse(row.before_data),
        after_data_parsed: safeJsonParse(row.after_data),
        metadata_parsed: safeJsonParse(row.metadata),
        related
    };
}

function buildSystemWhere(filters = {}) {
    const clauses = [];
    const params = [];

    if (filters.range?.start && filters.range?.end) {
        clauses.push('timestamp BETWEEN ? AND ?');
        params.push(filters.range.start, filters.range.end);
    }
    if (filters.service) {
        clauses.push('service = ?');
        params.push(String(filters.service).trim().toUpperCase());
    }
    if (filters.category) {
        clauses.push('category = ?');
        params.push(String(filters.category).trim().toUpperCase());
    }
    if (filters.severity) {
        clauses.push('severity = ?');
        params.push(String(filters.severity).trim().toUpperCase());
    }
    if (filters.status) {
        clauses.push('status = ?');
        params.push(String(filters.status).trim().toUpperCase());
    }
    if (filters.errorCode) {
        clauses.push('error_code LIKE ?');
        params.push(`%${String(filters.errorCode).trim()}%`);
    }
    if (filters.requestId) {
        clauses.push('request_id = ?');
        params.push(String(filters.requestId).trim());
    }
    if (filters.search) {
        const s = `%${String(filters.search).trim()}%`;
        clauses.push('(message LIKE ? OR event LIKE ? OR error_code LIKE ? OR service LIKE ? OR request_id LIKE ?)');
        params.push(s, s, s, s, s);
    }

    return {
        whereSql: clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '',
        params
    };
}

async function querySystemLogs(options = {}) {
    const range = options.range || resolveDateRange(options);
    const page = Math.max(1, parseInt(options.page, 10) || 1);
    const pageSize = Math.min(100, Math.max(10, parseInt(options.pageSize || options.limit, 10) || 25));
    const offset = (page - 1) * pageSize;

    const { whereSql, params } = buildSystemWhere({ ...options, range });

    const [countRow, sevSummary, rows, distinctServices] = await Promise.all([
        dbGet(`SELECT COUNT(*) AS total FROM system_logs ${whereSql}`, params),
        dbGet(`
            SELECT
                SUM(CASE WHEN severity = 'INFO' THEN 1 ELSE 0 END) AS info_cnt,
                SUM(CASE WHEN severity = 'WARNING' THEN 1 ELSE 0 END) AS warn_cnt,
                SUM(CASE WHEN severity = 'ERROR' THEN 1 ELSE 0 END) AS err_cnt,
                SUM(CASE WHEN severity = 'CRITICAL' THEN 1 ELSE 0 END) AS crit_cnt
            FROM system_logs ${whereSql}
        `, params),
        dbAll(`
            SELECT id, timestamp, service, category, event, severity, error_code,
                   message, request_id, duration_ms, status,
                   CASE WHEN stack_trace IS NOT NULL THEN 1 ELSE 0 END AS has_stack,
                   entry_hash
            FROM system_logs
            ${whereSql}
            ORDER BY id DESC
            LIMIT ? OFFSET ?
        `, [...params, pageSize, offset]),
        dbAll('SELECT DISTINCT service FROM system_logs ORDER BY service ASC LIMIT 50')
    ]);

    const total = Number(countRow?.total || 0);
    return {
        range,
        rows,
        summary: {
            INFO: Number(sevSummary?.info_cnt || 0),
            WARNING: Number(sevSummary?.warn_cnt || 0),
            ERROR: Number(sevSummary?.err_cnt || 0),
            CRITICAL: Number(sevSummary?.crit_cnt || 0)
        },
        pagination: {
            page,
            pageSize,
            total,
            totalPages: Math.max(1, Math.ceil(total / pageSize))
        },
        facets: {
            services: distinctServices.map(r => r.service),
            categories: ['APPLICATION', 'DATABASE', 'NETWORK', 'BACKGROUND'],
            severities: ['INFO', 'WARNING', 'ERROR', 'CRITICAL'],
            statuses: ['OK', 'FAILED', 'DEGRADED', 'TIMEOUT', 'RECONNECTING', 'OFFLINE']
        }
    };
}

async function getSystemLogById(id) {
    const row = await dbGet('SELECT * FROM system_logs WHERE id = ?', [Number(id)]);
    if (!row) return null;
    return {
        ...row,
        metadata_parsed: safeJsonParse(row.metadata)
    };
}

function buildSecurityWhere(filters = {}) {
    const clauses = [];
    const params = [];

    if (filters.range?.start && filters.range?.end) {
        clauses.push('timestamp BETWEEN ? AND ?');
        params.push(filters.range.start, filters.range.end);
    }
    if (filters.eventType) {
        clauses.push('event_type = ?');
        params.push(String(filters.eventType).trim().toUpperCase());
    }
    if (filters.severity) {
        clauses.push('severity = ?');
        params.push(String(filters.severity).trim().toUpperCase());
    }
    if (filters.role) {
        clauses.push('actor_role = ?');
        params.push(String(filters.role).trim());
    }
    if (filters.ip) {
        clauses.push('ip_address LIKE ?');
        params.push(`%${String(filters.ip).trim()}%`);
    }
    if (filters.status) {
        clauses.push('status = ?');
        params.push(String(filters.status).trim().toUpperCase());
    }
    if (filters.search) {
        const s = `%${String(filters.search).trim()}%`;
        clauses.push('(description LIKE ? OR event_type LIKE ? OR actor_name LIKE ? OR target_resource LIKE ? OR ip_address LIKE ? OR request_id LIKE ?)');
        params.push(s, s, s, s, s, s);
    }

    return {
        whereSql: clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '',
        params
    };
}

async function querySecurityEvents(options = {}) {
    const range = options.range || resolveDateRange(options);
    const page = Math.max(1, parseInt(options.page, 10) || 1);
    const pageSize = Math.min(100, Math.max(10, parseInt(options.pageSize || options.limit, 10) || 25));
    const offset = (page - 1) * pageSize;

    const { whereSql, params } = buildSecurityWhere({ ...options, range });

    const [countRow, prioritySummary, topAttackIps, rows, distinctTypes] = await Promise.all([
        dbGet(`SELECT COUNT(*) AS total FROM security_events ${whereSql}`, params),
        dbGet(`
            SELECT
                SUM(CASE WHEN severity = 'CRITICAL' THEN 1 ELSE 0 END) AS crit_cnt,
                SUM(CASE WHEN severity = 'HIGH' THEN 1 ELSE 0 END) AS high_cnt,
                SUM(CASE WHEN severity = 'WARNING' THEN 1 ELSE 0 END) AS warn_cnt,
                SUM(CASE WHEN severity = 'INFO' THEN 1 ELSE 0 END) AS info_cnt,
                MAX(risk_score) AS max_risk
            FROM security_events ${whereSql}
        `, params),
        dbAll(`
            SELECT ip_address, COUNT(*) AS attempts, MAX(severity) AS max_severity, MAX(timestamp) AS last_seen
            FROM security_events
            ${whereSql ? `${whereSql} AND ip_address IS NOT NULL` : 'WHERE ip_address IS NOT NULL'}
            GROUP BY ip_address
            ORDER BY attempts DESC
            LIMIT 5
        `, params),
        dbAll(`
            SELECT id, timestamp, activity_log_id, event_type, severity, risk_score,
                   actor_type, actor_role, actor_id, actor_name, ip_address, user_agent,
                   request_id, target_resource, description, status, entry_hash
            FROM security_events
            ${whereSql}
            ORDER BY id DESC
            LIMIT ? OFFSET ?
        `, [...params, pageSize, offset]),
        dbAll('SELECT DISTINCT event_type FROM security_events ORDER BY event_type ASC LIMIT 60')
    ]);

    const total = Number(countRow?.total || 0);
    return {
        range,
        rows,
        summary: {
            CRITICAL: Number(prioritySummary?.crit_cnt || 0),
            HIGH: Number(prioritySummary?.high_cnt || 0),
            WARNING: Number(prioritySummary?.warn_cnt || 0),
            INFO: Number(prioritySummary?.info_cnt || 0),
            maxRisk: Number(prioritySummary?.max_risk || 0)
        },
        topAttackIps,
        pagination: {
            page,
            pageSize,
            total,
            totalPages: Math.max(1, Math.ceil(total / pageSize))
        },
        facets: {
            eventTypes: distinctTypes.map(r => r.event_type),
            severities: ['CRITICAL', 'HIGH', 'WARNING', 'INFO'],
            roles: ALL_ROLES
        }
    };
}

async function getSecurityEventById(id) {
    const row = await dbGet('SELECT * FROM security_events WHERE id = ?', [Number(id)]);
    if (!row) return null;
    return {
        ...row,
        details_parsed: safeJsonParse(row.details)
    };
}

// --- ANOMALY & ALERT ENGINE ---

async function upsertAlert({ ruleKey, title, severity, causeSummary, eventCount, windowMinutes, cooldownMinutes, relatedActor, relatedIp, relatedService, metadata }) {
    const nowTs = auditService.formatJakartaTimestamp();
    const cooldownStart = getJakartaWindowStart(cooldownMinutes || 20);

    // Check existing active or recently triggered alert for same rule + scope to avoid duplicate noise
    const existing = await dbGet(`
        SELECT * FROM monitoring_alerts
        WHERE rule_key = ?
          AND COALESCE(related_ip, '') = COALESCE(?, '')
          AND COALESCE(related_service, '') = COALESCE(?, '')
          AND (status = 'ACTIVE' OR last_seen_at >= ?)
        ORDER BY id DESC LIMIT 1
    `, [ruleKey, relatedIp || null, relatedService || null, cooldownStart]);

    if (existing) {
        if (existing.status === 'ACTIVE') {
            await dbRun(
                `UPDATE monitoring_alerts
                 SET event_count = ?, cause_summary = ?, last_seen_at = ?, severity = ?, metadata = ?
                 WHERE id = ?`,
                [
                    Math.max(Number(existing.event_count || 1), Number(eventCount || 1)),
                    causeSummary,
                    nowTs,
                    severity,
                    auditService.safeJsonSerialize(metadata, 2000),
                    existing.id
                ]
            );
        }
        return existing.id;
    }

    const res = await dbRun(
        `INSERT INTO monitoring_alerts (
            rule_key, title, severity, cause_summary, event_count, window_minutes,
            related_actor, related_ip, related_service, status, triggered_at, last_seen_at, metadata
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'ACTIVE', ?, ?, ?)`,
        [
            ruleKey,
            title,
            severity,
            causeSummary,
            Number(eventCount || 1),
            Number(windowMinutes || 15),
            relatedActor || null,
            relatedIp || null,
            relatedService || null,
            nowTs,
            nowTs,
            auditService.safeJsonSerialize(metadata, 2000)
        ]
    );
    clearMonitoringCache();
    return res.lastID;
}

async function getAlertRule(ruleKey) {
    return dbGet('SELECT * FROM monitoring_alert_rules WHERE rule_key = ?', [ruleKey]);
}

async function evaluateRule(ruleKey, context = {}) {
    const rule = await getAlertRule(ruleKey);
    if (!rule || !rule.enabled) return null;

    const since = getJakartaWindowStart(rule.window_minutes);

    if (ruleKey === 'FAILED_LOGIN_SPIKE') {
        const ip = context.ipAddress || null;
        const row = await dbGet(`
            SELECT COUNT(*) AS cnt FROM activity_logs
            WHERE timestamp >= ? AND action IN ('LOGIN_FAILED', 'AUTH_FAILED', '2FA_FAILED', 'OTP_FAILED')
              AND (? IS NULL OR ip_address = ?)
        `, [since, ip, ip]);
        const cnt = Number(row?.cnt || 0);
        if (cnt >= rule.threshold_count) {
            return upsertAlert({
                ruleKey,
                title: rule.name,
                severity: rule.severity,
                causeSummary: `${cnt} percobaan login gagal terdeteksi dalam ${rule.window_minutes} menit${ip ? ` dari IP ${ip}` : ''}.`,
                eventCount: cnt,
                windowMinutes: rule.window_minutes,
                cooldownMinutes: rule.cooldown_minutes,
                relatedActor: context.actorName || null,
                relatedIp: ip,
                relatedService: 'AUTH',
                metadata: { threshold: rule.threshold_count, sampleAction: context.action }
            });
        }
    }

    if (ruleKey === 'ADMIN_BURST_ACTIVITY') {
        const actor = context.actorId || context.actorName || null;
        const row = await dbGet(`
            SELECT COUNT(*) AS cnt FROM activity_logs
            WHERE timestamp >= ? AND actor_role = 'Admin' AND actor_type = 'human'
              AND (? IS NULL OR COALESCE(actor_id, actor_name) = ?)
        `, [since, actor, actor]);
        const cnt = Number(row?.cnt || 0);
        if (cnt >= rule.threshold_count) {
            return upsertAlert({
                ruleKey,
                title: rule.name,
                severity: rule.severity,
                causeSummary: `Aktivitas admin ${actor || 'Admin'} mencapai ${cnt} aksi dalam ${rule.window_minutes} menit (ambang: ${rule.threshold_count}).`,
                eventCount: cnt,
                windowMinutes: rule.window_minutes,
                cooldownMinutes: rule.cooldown_minutes,
                relatedActor: context.actorName || actor,
                relatedIp: context.ipAddress || null,
                relatedService: 'ADMIN'
            });
        }
    }

    if (ruleKey === 'CROSS_ROLE_ATTEMPT') {
        const row = await dbGet(`
            SELECT COUNT(*) AS cnt FROM security_events
            WHERE timestamp >= ? AND event_type IN ('PRIVILEGE_ESCALATION', 'CROSS_ROLE_ACCESS', 'UNAUTHORIZED_ACCESS', 'IDOR_ATTEMPT', 'BLOCKED_PRIVILEGED_ACTION')
        `, [since]);
        const cnt = Number(row?.cnt || 0);
        if (cnt >= rule.threshold_count) {
            return upsertAlert({
                ruleKey,
                title: rule.name,
                severity: rule.severity,
                causeSummary: `${cnt} percobaan akses lintas role / eskalasi hak akses terblokir dalam ${rule.window_minutes} menit.`,
                eventCount: cnt,
                windowMinutes: rule.window_minutes,
                cooldownMinutes: rule.cooldown_minutes,
                relatedActor: context.actorName || null,
                relatedIp: context.ipAddress || null,
                relatedService: 'SECURITY'
            });
        }
    }

    if (ruleKey === 'UNUSUAL_INVOICE_EDITS') {
        const row = await dbGet(`
            SELECT COUNT(*) AS cnt FROM activity_logs
            WHERE timestamp >= ? AND module IN ('BILLING', 'INVOICE') AND action IN ('UPDATE', 'DELETE', 'BULK_DELETE', 'AMOUNT_UPDATE')
        `, [since]);
        const cnt = Number(row?.cnt || 0);
        if (cnt >= rule.threshold_count) {
            return upsertAlert({
                ruleKey,
                title: rule.name,
                severity: rule.severity,
                causeSummary: `${cnt} perubahan/penghapusan tagihan terjadi dalam ${rule.window_minutes} menit (ambang: ${rule.threshold_count}).`,
                eventCount: cnt,
                windowMinutes: rule.window_minutes,
                cooldownMinutes: rule.cooldown_minutes,
                relatedActor: context.actorName || null,
                relatedIp: context.ipAddress || null,
                relatedService: 'BILLING'
            });
        }
    }

    if (ruleKey === 'REPEATED_FAILED_PAYMENTS') {
        const row = await dbGet(`
            SELECT COUNT(*) AS cnt FROM activity_logs
            WHERE timestamp >= ? AND module = 'PAYMENT' AND (status IN ('FAILED', 'BLOCKED') OR action LIKE '%FAILED%' OR action LIKE '%REJECT%')
        `, [since]);
        const cnt = Number(row?.cnt || 0);
        if (cnt >= rule.threshold_count) {
            return upsertAlert({
                ruleKey,
                title: rule.name,
                severity: rule.severity,
                causeSummary: `${cnt} kegagalan pembayaran / verifikasi dalam ${rule.window_minutes} menit terakhir.`,
                eventCount: cnt,
                windowMinutes: rule.window_minutes,
                cooldownMinutes: rule.cooldown_minutes,
                relatedActor: context.actorName || null,
                relatedIp: context.ipAddress || null,
                relatedService: 'PAYMENT'
            });
        }
    }

    if (ruleKey === 'WA_FREQUENT_RECONNECTS') {
        const row = await dbGet(`
            SELECT COUNT(*) AS cnt FROM system_logs
            WHERE timestamp >= ? AND service = 'WHATSAPP_BAILEYS' AND (event LIKE '%RECONNECT%' OR event LIKE '%DISCONNECT%' OR event LIKE '%CONNECTION_CLOSE%')
        `, [since]);
        const cnt = Number(row?.cnt || 0);
        if (cnt >= rule.threshold_count) {
            return upsertAlert({
                ruleKey,
                title: rule.name,
                severity: rule.severity,
                causeSummary: `WhatsApp Baileys mengalami ${cnt} kali disconnect/reconnect dalam ${rule.window_minutes} menit.`,
                eventCount: cnt,
                windowMinutes: rule.window_minutes,
                cooldownMinutes: rule.cooldown_minutes,
                relatedService: 'WHATSAPP_BAILEYS'
            });
        }
    }

    if (ruleKey === 'MIKROTIK_DISCONNECT_SPIKE') {
        const row = await dbGet(`
            SELECT COUNT(*) AS cnt FROM system_logs
            WHERE timestamp >= ? AND service = 'MIKROTIK_API' AND (status IN ('FAILED', 'TIMEOUT', 'OFFLINE') OR severity IN ('ERROR', 'CRITICAL'))
        `, [since]);
        const cnt = Number(row?.cnt || 0);
        if (cnt >= rule.threshold_count) {
            return upsertAlert({
                ruleKey,
                title: rule.name,
                severity: rule.severity,
                causeSummary: `Router MikroTik API mengalami ${cnt} error/timeout koneksi dalam ${rule.window_minutes} menit.`,
                eventCount: cnt,
                windowMinutes: rule.window_minutes,
                cooldownMinutes: rule.cooldown_minutes,
                relatedService: 'MIKROTIK_API'
            });
        }
    }

    if (ruleKey === 'DB_ERROR_SPIKE') {
        const row = await dbGet(`
            SELECT COUNT(*) AS cnt FROM system_logs
            WHERE timestamp >= ? AND category = 'DATABASE' AND severity IN ('ERROR', 'CRITICAL')
        `, [since]);
        const cnt = Number(row?.cnt || 0);
        if (cnt >= rule.threshold_count) {
            return upsertAlert({
                ruleKey,
                title: rule.name,
                severity: rule.severity,
                causeSummary: `${cnt} error SQLite Database terjadi dalam ${rule.window_minutes} menit terakhir.`,
                eventCount: cnt,
                windowMinutes: rule.window_minutes,
                cooldownMinutes: rule.cooldown_minutes,
                relatedService: 'SQLITE_DATABASE'
            });
        }
    }

    if (ruleKey === 'BACKGROUND_WORKER_STOPPED') {
        const row = await dbGet(`
            SELECT COUNT(*) AS cnt FROM system_logs
            WHERE timestamp >= ? AND service = 'BACKGROUND_WORKER' AND severity IN ('ERROR', 'CRITICAL')
        `, [since]);
        const cnt = Number(row?.cnt || 0);
        if (cnt >= rule.threshold_count) {
            return upsertAlert({
                ruleKey,
                title: rule.name,
                severity: rule.severity,
                causeSummary: `Background worker terdeteksi berhenti/error (${cnt} kejadian dalam ${rule.window_minutes} menit).`,
                eventCount: cnt,
                windowMinutes: rule.window_minutes,
                cooldownMinutes: rule.cooldown_minutes,
                relatedService: 'BACKGROUND_WORKER'
            });
        }
    }

    if (ruleKey === 'MISSED_CRON_JOB') {
        const row = await dbGet(`
            SELECT COUNT(*) AS cnt FROM system_logs
            WHERE timestamp >= ? AND service = 'SCHEDULER' AND (severity IN ('ERROR', 'CRITICAL') OR status = 'FAILED')
        `, [since]);
        const cnt = Number(row?.cnt || 0);
        if (cnt >= rule.threshold_count) {
            return upsertAlert({
                ruleKey,
                title: rule.name,
                severity: rule.severity,
                causeSummary: `${cnt} scheduled cron job mengalami kegagalan/terlewat dalam ${rule.window_minutes} menit.`,
                eventCount: cnt,
                windowMinutes: rule.window_minutes,
                cooldownMinutes: rule.cooldown_minutes,
                relatedService: 'SCHEDULER'
            });
        }
    }

    return null;
}

async function evaluateAnomalyForEvent(kind, entry) {
    if (!entry) return;
    try {
        if (kind === 'activity') {
            const action = String(entry.action || '').toUpperCase();
            const mod = String(entry.module || '').toUpperCase();
            if (['LOGIN_FAILED', 'AUTH_FAILED', '2FA_FAILED', 'OTP_FAILED'].includes(action)) {
                await evaluateRule('FAILED_LOGIN_SPIKE', { ipAddress: entry.ip_address, actorName: entry.actor_name, action });
            }
            if (entry.actor_role === 'Admin' && entry.actor_type === 'human') {
                await evaluateRule('ADMIN_BURST_ACTIVITY', { actorId: entry.actor_id, actorName: entry.actor_name, ipAddress: entry.ip_address });
            }
            if (['BILLING', 'INVOICE'].includes(mod) && ['UPDATE', 'DELETE', 'BULK_DELETE', 'AMOUNT_UPDATE'].includes(action)) {
                await evaluateRule('UNUSUAL_INVOICE_EDITS', { actorName: entry.actor_name, ipAddress: entry.ip_address });
            }
            if (mod === 'PAYMENT' && (entry.status === 'FAILED' || entry.status === 'BLOCKED' || action.includes('FAILED'))) {
                await evaluateRule('REPEATED_FAILED_PAYMENTS', { actorName: entry.actor_name, ipAddress: entry.ip_address });
            }
        } else if (kind === 'security') {
            await evaluateRule('CROSS_ROLE_ATTEMPT', { actorName: entry.actor_name, ipAddress: entry.ip_address });
        } else if (kind === 'system') {
            const svc = String(entry.service || '').toUpperCase();
            if (svc === 'WHATSAPP_BAILEYS') await evaluateRule('WA_FREQUENT_RECONNECTS', {});
            if (svc === 'MIKROTIK_API') await evaluateRule('MIKROTIK_DISCONNECT_SPIKE', {});
            if (entry.category === 'DATABASE') await evaluateRule('DB_ERROR_SPIKE', {});
            if (svc === 'BACKGROUND_WORKER') await evaluateRule('BACKGROUND_WORKER_STOPPED', {});
            if (svc === 'SCHEDULER') await evaluateRule('MISSED_CRON_JOB', {});
        }
    } catch (_) {}
}

auditService.setAnomalyHook(evaluateAnomalyForEvent);

async function listAlertRules() {
    return dbAll('SELECT * FROM monitoring_alert_rules ORDER BY category ASC, rule_key ASC');
}

async function updateAlertRule(ruleKey, updates, adminName) {
    const existing = await getAlertRule(ruleKey);
    if (!existing) throw new Error('Alert rule tidak ditemukan');

    const threshold = Math.max(1, Math.min(10000, parseInt(updates.threshold_count, 10) || existing.threshold_count));
    const windowMin = Math.max(1, Math.min(1440, parseInt(updates.window_minutes, 10) || existing.window_minutes));
    const cooldownMin = Math.max(1, Math.min(1440, parseInt(updates.cooldown_minutes, 10) || existing.cooldown_minutes));
    const enabled = updates.enabled === true || updates.enabled === 'true' || updates.enabled === 1 || updates.enabled === '1' ? 1 : 0;
    const validSev = ['INFO', 'WARNING', 'HIGH', 'CRITICAL'].includes(String(updates.severity || '').toUpperCase())
        ? String(updates.severity).toUpperCase()
        : existing.severity;

    const nowTs = auditService.formatJakartaTimestamp();
    await dbRun(
        `UPDATE monitoring_alert_rules
         SET enabled = ?, severity = ?, threshold_count = ?, window_minutes = ?, cooldown_minutes = ?, updated_by = ?, updated_at = ?
         WHERE rule_key = ?`,
        [enabled, validSev, threshold, windowMin, cooldownMin, adminName || 'Admin', nowTs, ruleKey]
    );
    clearMonitoringCache();
    return {
        before: existing,
        after: await getAlertRule(ruleKey)
    };
}

async function listAlerts(status = null, limit = 50) {
    if (status) {
        return dbAll('SELECT * FROM monitoring_alerts WHERE status = ? ORDER BY last_seen_at DESC, id DESC LIMIT ?', [status, limit]);
    }
    return dbAll('SELECT * FROM monitoring_alerts ORDER BY CASE status WHEN \'ACTIVE\' THEN 1 WHEN \'ACKNOWLEDGED\' THEN 2 ELSE 3 END, last_seen_at DESC, id DESC LIMIT ?', [limit]);
}

async function acknowledgeAlert(id, adminName) {
    const nowTs = auditService.formatJakartaTimestamp();
    await dbRun(
        `UPDATE monitoring_alerts SET status = 'ACKNOWLEDGED', acknowledged_by = ?, acknowledged_at = ? WHERE id = ? AND status = 'ACTIVE'`,
        [adminName || 'Admin', nowTs, Number(id)]
    );
    clearMonitoringCache();
}

async function resolveAlert(id, adminName) {
    const nowTs = auditService.formatJakartaTimestamp();
    await dbRun(
        `UPDATE monitoring_alerts SET status = 'RESOLVED', resolved_by = ?, resolved_at = ? WHERE id = ?`,
        [adminName || 'Admin', nowTs, Number(id)]
    );
    clearMonitoringCache();
}

// --- EXPORTS, FORMULA ESCAPE & REPORTING ---

function escapeCsvCell(val) {
    if (val === null || val === undefined) return '""';
    let s = auditService.redactText(String(val));
    // CSV Formula Injection protection for Excel/LibreOffice/Google Sheets
    if (/^[=+\-@\t\r]/.test(s)) {
        s = `'${s}`;
    }
    return `"${s.replace(/"/g, '""')}"`;
}

function toCsv(headers, rows) {
    const lines = [headers.map(h => escapeCsvCell(h.label)).join(',')];
    for (const row of rows) {
        lines.push(headers.map(h => escapeCsvCell(typeof h.get === 'function' ? h.get(row) : row[h.key])).join(','));
    }
    return '\uFEFF' + lines.join('\r\n');
}

async function exportCsvData(kind, filters = {}) {
    const range = filters.range || resolveDateRange(filters);
    const limit = Math.min(10000, parseInt(filters.maxRows, 10) || 5000);

    if (kind === 'activity') {
        const { whereSql, params } = buildActivityWhere({ ...filters, range });
        const rows = await dbAll(`SELECT * FROM activity_logs ${whereSql} ORDER BY id DESC LIMIT ?`, [...params, limit]);
        const headers = [
            { key: 'id', label: 'ID' },
            { key: 'timestamp', label: 'Timestamp (WIB)' },
            { key: 'actor_type', label: 'Actor Type' },
            { key: 'actor_role', label: 'Role' },
            { key: 'actor_id', label: 'Actor ID' },
            { key: 'actor_name', label: 'Actor Name' },
            { key: 'action', label: 'Action' },
            { key: 'module', label: 'Module' },
            { key: 'resource_type', label: 'Resource Type' },
            { key: 'resource_id', label: 'Resource ID' },
            { key: 'description', label: 'Description' },
            { key: 'status', label: 'Status' },
            { key: 'severity', label: 'Severity' },
            { key: 'ip_address', label: 'IP Address' },
            { key: 'user_agent', label: 'User Agent' },
            { key: 'request_id', label: 'Request ID' },
            { key: 'before_data', label: 'Before Data' },
            { key: 'after_data', label: 'After Data' },
            { key: 'entry_hash', label: 'Entry SHA-256' }
        ];
        return { csv: toCsv(headers, rows), count: rows.length, range };
    }

    if (kind === 'system') {
        const { whereSql, params } = buildSystemWhere({ ...filters, range });
        const rows = await dbAll(`SELECT * FROM system_logs ${whereSql} ORDER BY id DESC LIMIT ?`, [...params, limit]);
        const headers = [
            { key: 'id', label: 'ID' },
            { key: 'timestamp', label: 'Timestamp (WIB)' },
            { key: 'service', label: 'Service' },
            { key: 'category', label: 'Category' },
            { key: 'event', label: 'Event' },
            { key: 'severity', label: 'Severity' },
            { key: 'error_code', label: 'Error Code' },
            { key: 'status', label: 'Status' },
            { key: 'duration_ms', label: 'Duration (ms)' },
            { key: 'message', label: 'Message' },
            { key: 'request_id', label: 'Request ID' },
            { key: 'stack_trace', label: 'Sanitized Stack Trace' },
            { key: 'entry_hash', label: 'Entry SHA-256' }
        ];
        return { csv: toCsv(headers, rows), count: rows.length, range };
    }

    if (kind === 'security') {
        const { whereSql, params } = buildSecurityWhere({ ...filters, range });
        const rows = await dbAll(`SELECT * FROM security_events ${whereSql} ORDER BY id DESC LIMIT ?`, [...params, limit]);
        const headers = [
            { key: 'id', label: 'ID' },
            { key: 'timestamp', label: 'Timestamp (WIB)' },
            { key: 'event_type', label: 'Event Type' },
            { key: 'severity', label: 'Severity' },
            { key: 'risk_score', label: 'Risk Score' },
            { key: 'actor_role', label: 'Role' },
            { key: 'actor_name', label: 'Actor' },
            { key: 'ip_address', label: 'IP Address' },
            { key: 'target_resource', label: 'Target Resource' },
            { key: 'status', label: 'Status' },
            { key: 'description', label: 'Description' },
            { key: 'request_id', label: 'Request ID' },
            { key: 'entry_hash', label: 'Entry SHA-256' }
        ];
        return { csv: toCsv(headers, rows), count: rows.length, range };
    }

    throw new Error(`Unsupported export type: ${kind}`);
}

async function generateSummaryReport(reportType, rangeInput = {}) {
    const range = rangeInput.start ? rangeInput : resolveDateRange(rangeInput);
    const params = [range.start, range.end];

    if (reportType === 'user') {
        const rows = await dbAll(`
            SELECT actor_role, COALESCE(actor_id, 'N/A') AS actor_id, COALESCE(actor_name, 'Unknown') AS actor_name,
                   COUNT(*) AS total_actions,
                   SUM(CASE WHEN status = 'SUCCESS' THEN 1 ELSE 0 END) AS success_count,
                   SUM(CASE WHEN status IN ('FAILED', 'BLOCKED') THEN 1 ELSE 0 END) AS failed_count,
                   MAX(timestamp) AS last_activity
            FROM activity_logs
            WHERE timestamp BETWEEN ? AND ?
            GROUP BY actor_role, COALESCE(actor_id, actor_name)
            ORDER BY total_actions DESC
        `, params);
        const headers = [
            { key: 'actor_role', label: 'Role' },
            { key: 'actor_id', label: 'Actor ID' },
            { key: 'actor_name', label: 'Actor Name' },
            { key: 'total_actions', label: 'Total Actions' },
            { key: 'success_count', label: 'Success' },
            { key: 'failed_count', label: 'Failed/Blocked' },
            { key: 'last_activity', label: 'Last Activity (WIB)' }
        ];
        return { rows, csv: toCsv(headers, rows), range };
    }

    if (reportType === 'role') {
        const rows = await dbAll(`
            SELECT actor_role, COUNT(*) AS total_actions,
                   COUNT(DISTINCT COALESCE(actor_id, actor_name)) AS unique_actors,
                   SUM(CASE WHEN status IN ('FAILED', 'BLOCKED') THEN 1 ELSE 0 END) AS failed_count,
                   SUM(CASE WHEN is_security_event = 1 THEN 1 ELSE 0 END) AS security_count
            FROM activity_logs
            WHERE timestamp BETWEEN ? AND ?
            GROUP BY actor_role
            ORDER BY total_actions DESC
        `, params);
        const headers = [
            { key: 'actor_role', label: 'Role' },
            { key: 'total_actions', label: 'Total Actions' },
            { key: 'unique_actors', label: 'Unique Actors' },
            { key: 'failed_count', label: 'Failed/Blocked' },
            { key: 'security_count', label: 'Security Events' }
        ];
        return { rows, csv: toCsv(headers, rows), range };
    }

    if (reportType === 'module') {
        const rows = await dbAll(`
            SELECT module, COUNT(*) AS total_actions,
                   SUM(CASE WHEN action = 'CREATE' THEN 1 ELSE 0 END) AS creates,
                   SUM(CASE WHEN action = 'UPDATE' THEN 1 ELSE 0 END) AS updates,
                   SUM(CASE WHEN action = 'DELETE' THEN 1 ELSE 0 END) AS deletes,
                   SUM(CASE WHEN status IN ('FAILED', 'BLOCKED') THEN 1 ELSE 0 END) AS failed_count
            FROM activity_logs
            WHERE timestamp BETWEEN ? AND ?
            GROUP BY module
            ORDER BY total_actions DESC
        `, params);
        const headers = [
            { key: 'module', label: 'Module' },
            { key: 'total_actions', label: 'Total Actions' },
            { key: 'creates', label: 'Creates' },
            { key: 'updates', label: 'Updates' },
            { key: 'deletes', label: 'Deletes' },
            { key: 'failed_count', label: 'Failed/Blocked' }
        ];
        return { rows, csv: toCsv(headers, rows), range };
    }

    if (reportType === 'errors') {
        const rows = await dbAll(`
            SELECT substr(timestamp, 1, 10) AS date, service, severity, COUNT(*) AS total,
                   MAX(timestamp) AS last_occurrence
            FROM system_logs
            WHERE timestamp BETWEEN ? AND ? AND severity IN ('WARNING', 'ERROR', 'CRITICAL')
            GROUP BY substr(timestamp, 1, 10), service, severity
            ORDER BY date DESC, total DESC
        `, params);
        const headers = [
            { key: 'date', label: 'Date (WIB)' },
            { key: 'service', label: 'Service' },
            { key: 'severity', label: 'Severity' },
            { key: 'total', label: 'Total Events' },
            { key: 'last_occurrence', label: 'Last Occurrence (WIB)' }
        ];
        return { rows, csv: toCsv(headers, rows), range };
    }

    throw new Error(`Unsupported report type: ${reportType}`);
}

// --- RETENTION, ARCHIVAL & INTEGRITY BACKUP ---

function getRetentionConfig() {
    const saved = getSetting('monitoring_retention', {});
    return {
        activity_days: Math.max(7, parseInt(saved?.activity_days, 10) || 90),
        system_days: Math.max(7, parseInt(saved?.system_days, 10) || 60),
        security_days: Math.max(30, parseInt(saved?.security_days, 10) || 180),
        health_history_days: Math.max(7, parseInt(saved?.health_history_days, 10) || 30),
        auto_archive_enabled: saved?.auto_archive_enabled !== false
    };
}

function updateRetentionConfig(input = {}) {
    const current = getRetentionConfig();
    const next = {
        activity_days: Math.max(7, Math.min(3650, parseInt(input.activity_days, 10) || current.activity_days)),
        system_days: Math.max(7, Math.min(3650, parseInt(input.system_days, 10) || current.system_days)),
        security_days: Math.max(30, Math.min(3650, parseInt(input.security_days, 10) || current.security_days)),
        health_history_days: Math.max(7, Math.min(365, parseInt(input.health_history_days, 10) || current.health_history_days)),
        auto_archive_enabled: input.auto_archive_enabled === undefined
            ? current.auto_archive_enabled
            : (input.auto_archive_enabled === true || input.auto_archive_enabled === 'true')
    };
    setSetting('monitoring_retention', next);
    return next;
}

async function archiveTableBeforeCutoff(tableName, retentionDays, adminName) {
    const today = getJakartaDateStr();
    const cutoffDate = addDaysToYmd(today, -Math.max(7, retentionDays));
    const cutoffTs = `${cutoffDate} 00:00:00`;

    const rows = await dbAll(`SELECT * FROM ${tableName} WHERE timestamp < ? ORDER BY id ASC`, [cutoffTs]);
    if (rows.length === 0) {
        return { tableName, archivedCount: 0, cutoffTs, archiveFile: null };
    }

    const archiveDir = path.join(process.cwd(), 'backups', 'monitoring-archives');
    if (!fs.existsSync(archiveDir)) fs.mkdirSync(archiveDir, { recursive: true });

    const stamp = auditService.formatJakartaTimestamp().replace(/[: ]/g, '-');
    const filename = `${tableName}-${stamp}.json`;
    const filePath = path.join(archiveDir, filename);

    const payload = JSON.stringify({
        table: tableName,
        cutoffTimestamp: cutoffTs,
        exportedAt: auditService.formatJakartaTimestamp(),
        exportedBy: adminName || 'System',
        count: rows.length,
        rows
    }, null, 2);

    const sha256 = crypto.createHash('sha256').update(payload).digest('hex');
    fs.writeFileSync(filePath, payload, 'utf8');

    const firstRow = rows[0];
    const lastRow = rows[rows.length - 1];

    // Controlled purge strictly of already-archived rows outside retention window
    try {
        await dbRun(`UPDATE monitoring_runtime_flags SET flag_value = '1', updated_at = ? WHERE flag_key = 'allow_retention_purge'`, [auditService.formatJakartaTimestamp()]);
        await dbRun(
            `INSERT INTO monitoring_archives (
                table_name, archived_count, first_id, last_id, first_prev_hash, last_entry_hash,
                cutoff_timestamp, archive_file, archive_sha256, created_by
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
                tableName, rows.length, firstRow.id, lastRow.id,
                firstRow.prev_hash, lastRow.entry_hash, cutoffTs,
                filename, sha256, adminName || 'System'
            ]
        );
        await dbRun(`DELETE FROM ${tableName} WHERE id <= ?`, [lastRow.id]);
    } finally {
        await dbRun(`UPDATE monitoring_runtime_flags SET flag_value = '0', updated_at = ? WHERE flag_key = 'allow_retention_purge'`, [auditService.formatJakartaTimestamp()]);
    }

    return {
        tableName,
        archivedCount: rows.length,
        cutoffTs,
        archiveFile: filename,
        archiveSha256: sha256
    };
}

async function runRetentionArchival(adminName = 'System') {
    const cfg = getRetentionConfig();
    const results = [];
    results.push(await archiveTableBeforeCutoff('activity_logs', cfg.activity_days, adminName));
    results.push(await archiveTableBeforeCutoff('system_logs', cfg.system_days, adminName));
    results.push(await archiveTableBeforeCutoff('security_events', cfg.security_days, adminName));

    // Prune service_health_history beyond retention
    const cutoffHealth = `${addDaysToYmd(getJakartaDateStr(), -cfg.health_history_days)} 00:00:00`;
    const delHealth = await dbRun('DELETE FROM service_health_history WHERE checked_at < ?', [cutoffHealth]);
    clearMonitoringCache();

    return {
        config: cfg,
        archivedTables: results,
        prunedHealthHistoryRows: delHealth.changes || 0
    };
}

async function createAuditIntegritySnapshot(adminName = 'Admin') {
    const [actChain, sysChain, secChain, archives] = await Promise.all([
        auditService.verifyHashChain('activity_logs'),
        auditService.verifyHashChain('system_logs'),
        auditService.verifyHashChain('security_events'),
        dbAll('SELECT * FROM monitoring_archives ORDER BY id DESC LIMIT 20')
    ]);

    return {
        generatedAt: auditService.formatJakartaTimestamp(),
        timezone: 'Asia/Jakarta (WIB)',
        generatedBy: adminName,
        allValid: Boolean(actChain.valid && sysChain.valid && secChain.valid),
        chains: {
            activity_logs: actChain,
            system_logs: sysChain,
            security_events: secChain
        },
        archives
    };
}

// --- RBAC HELPERS ---

async function getAdminPermissions(adminId) {
    if (!adminId) return [];
    const row = await dbGet('SELECT id, username, permissions FROM admins WHERE id = ?', [Number(adminId)]);
    if (!row) return [];
    if (!row.permissions) return ALL_MONITORING_PERMISSIONS;
    try {
        const parsed = JSON.parse(row.permissions);
        return Array.isArray(parsed) ? parsed : ALL_MONITORING_PERMISSIONS;
    } catch (_) {
        return ALL_MONITORING_PERMISSIONS;
    }
}

async function hasMonitoringPermission(req, permission) {
    if (!req?.session?.isAdmin) return false;
    if (permission !== 'monitoring_view' && (req.session.isApiToken || !req.session.adminId)) {
        return false;
    }
    if (!req.session.adminId) return false;
    const perms = await getAdminPermissions(req.session.adminId);
    return perms.includes(permission);
}

module.exports = {
    ALL_MONITORING_PERMISSIONS,
    ALL_ROLES,
    clearMonitoringCache,
    resolveDateRange,
    getDashboardOverview,
    queryActivityLogs,
    getActivityLogById,
    querySystemLogs,
    getSystemLogById,
    querySecurityEvents,
    getSecurityEventById,
    evaluateRule,
    evaluateAnomalyForEvent,
    listAlertRules,
    updateAlertRule,
    listAlerts,
    acknowledgeAlert,
    resolveAlert,
    escapeCsvCell,
    exportCsvData,
    generateSummaryReport,
    getRetentionConfig,
    updateRetentionConfig,
    runRetentionArchival,
    createAuditIntegritySnapshot,
    getAdminPermissions,
    hasMonitoringPermission,
    healthCheckService
};
