const crypto = require('crypto');
const path = require('path');
const sqlite3 = require('sqlite3').verbose();
const {
    getContext,
    getRequestId,
    getClientIp,
    getUserAgent,
    resolveActor,
    generateRequestId
} = require('../utils/requestContext');

const SENSITIVE_KEY_PATTERN = /(password|pass|pwd|passwd|secret|token|api_?key|private_?key|client_?secret|server_?key|session_?secret|otp|wa_?otp|two_?factor|pin|authorization|cookie|set-cookie|credential|signature)/i;

let cachedCustomDbPath = null;
let cachedCustomDb = null;
let overrideDb = null;
let cacheInvalidator = null;
let anomalyHook = null;

function setCacheInvalidator(fn) {
    cacheInvalidator = typeof fn === 'function' ? fn : null;
}

function setAnomalyHook(fn) {
    anomalyHook = typeof fn === 'function' ? fn : null;
}

function setDbForTesting(customDb) {
    overrideDb = customDb || null;
}

function getDb() {
    if (overrideDb) return overrideDb;
    const envDbPath = process.env.DB_PATH ? path.resolve(process.env.DB_PATH) : null;
    if (envDbPath) {
        if (!cachedCustomDb || cachedCustomDbPath !== envDbPath) {
            cachedCustomDbPath = envDbPath;
            cachedCustomDb = new sqlite3.Database(envDbPath);
            cachedCustomDb.run('PRAGMA journal_mode = WAL', () => {});
            cachedCustomDb.run('PRAGMA busy_timeout = 5000', () => {});
        }
        return cachedCustomDb;
    }
    return require('./database');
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

function formatJakartaTimestamp(date = new Date()) {
    const d = date instanceof Date ? date : new Date(date);
    if (Number.isNaN(d.getTime())) {
        return formatJakartaTimestamp(new Date());
    }
    return new Intl.DateTimeFormat('sv-SE', {
        timeZone: 'Asia/Jakarta',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        hourCycle: 'h23'
    }).format(d).replace(',', '');
}

function redactText(input) {
    if (input === null || input === undefined) return input;
    let text = String(input);
    // Redact Bearer tokens
    text = text.replace(/Bearer\s+[A-Za-z0-9._\-+=]+/gi, 'Bearer [REDACTED]');
    // Redact JWT tokens (header.payload.signature)
    text = text.replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{6,}\b/g, '[REDACTED_JWT]');
    // Redact Basic auth in URLs
    text = text.replace(/(https?:\/\/)([^:@/\s]+):([^@/\s]+)@/gi, '$1[REDACTED]@');
    // Redact inline key=value / key: value secrets
    text = text.replace(/\b(password|passwd|pwd|secret|token|access_token|refresh_token|api_key|apikey|private_key|otp|pin|authorization)\b(\s*[:=]\s*)(['"]?)[^'"\s,&;\r\n]+\3/gi, '$1$2[REDACTED]');
    return text;
}

function redactDeep(input, depth = 0, seen = new WeakSet()) {
    if (input === null || input === undefined) return input;
    if (typeof input === 'string') return redactText(input);
    if (typeof input !== 'object') return input;
    if (depth > 6) return '[TRUNCATED]';
    if (seen.has(input)) return '[CIRCULAR]';
    seen.add(input);

    if (Buffer.isBuffer(input)) return '[BUFFER]';
    if (input instanceof Date) return input.toISOString();

    if (Array.isArray(input)) {
        return input.slice(0, 100).map(item => redactDeep(item, depth + 1, seen));
    }

    const out = {};
    for (const [k, v] of Object.entries(input)) {
        if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
        if (SENSITIVE_KEY_PATTERN.test(k)) {
            out[k] = (v !== undefined && v !== null && String(v) !== '') ? '[REDACTED]' : '';
        } else if (typeof v === 'object' && v !== null) {
            out[k] = redactDeep(v, depth + 1, seen);
        } else if (typeof v === 'string') {
            out[k] = redactText(v);
        } else {
            out[k] = v;
        }
    }
    return out;
}

function safeJsonSerialize(data, maxLen = 8000) {
    if (data === null || data === undefined) return null;
    if (typeof data === 'string') {
        const clean = redactText(data);
        return clean.length > maxLen ? clean.slice(0, maxLen) + '...[TRUNCATED]' : clean;
    }
    try {
        const sanitized = redactDeep(data);
        const json = JSON.stringify(sanitized);
        if (!json) return null;
        return json.length > maxLen ? json.slice(0, maxLen) : json;
    } catch (_) {
        return redactText(String(data)).slice(0, maxLen);
    }
}

function sanitizeStackTrace(errOrStack) {
    if (!errOrStack) return null;
    const raw = errOrStack instanceof Error ? (errOrStack.stack || errOrStack.message) : String(errOrStack);
    const cleaned = redactText(raw)
        .replace(/([A-Za-z]:)?[\\/][^\s:()]+[\\/]node_modules[\\/]/g, 'node_modules/')
        .slice(0, 4000);
    return cleaned || null;
}

function strOrNull(val, maxLen = 2000) {
    if (val === null || val === undefined || val === '') return null;
    const s = redactText(String(val));
    return s.length > maxLen ? s.slice(0, maxLen) : s;
}

function intOrNull(val) {
    if (val === null || val === undefined || val === '') return null;
    const n = Number(val);
    return Number.isFinite(n) ? Math.trunc(n) : null;
}

function computeHashPayload(tableName, fields) {
    return crypto
        .createHash('sha256')
        .update(JSON.stringify([tableName, ...fields]))
        .digest('hex');
}

function buildCanonicalFields(tableName, row) {
    if (tableName === 'activity_logs') {
        return [
            row.timestamp,
            row.actor_type,
            row.actor_id,
            row.actor_name,
            row.actor_role,
            row.action,
            row.module,
            row.resource_type,
            row.resource_id,
            row.description,
            row.ip_address,
            row.user_agent,
            row.request_id,
            row.status,
            row.severity,
            Number(row.is_security_event || 0),
            row.before_data,
            row.after_data,
            row.metadata,
            row.prev_hash
        ];
    }
    if (tableName === 'system_logs') {
        return [
            row.timestamp,
            row.service,
            row.category,
            row.event,
            row.severity,
            row.error_code,
            row.message,
            row.request_id,
            row.duration_ms === undefined ? null : row.duration_ms,
            row.status,
            row.stack_trace,
            row.metadata,
            row.prev_hash
        ];
    }
    if (tableName === 'security_events') {
        return [
            row.timestamp,
            row.activity_log_id === undefined ? null : row.activity_log_id,
            row.event_type,
            row.severity,
            Number(row.risk_score || 50),
            row.actor_type,
            row.actor_role,
            row.actor_id,
            row.actor_name,
            row.ip_address,
            row.user_agent,
            row.request_id,
            row.target_resource,
            row.description,
            row.details,
            row.status,
            row.prev_hash
        ];
    }
    throw new Error(`Unsupported log table: ${tableName}`);
}

// Per-table serialized write queue for atomic SHA-256 hash chaining without blocking callers unnecessarily
const tableQueues = {
    activity_logs: Promise.resolve(),
    system_logs: Promise.resolve(),
    security_events: Promise.resolve()
};

function enqueueTableWrite(tableName, taskFn) {
    const prev = tableQueues[tableName] || Promise.resolve();
    const next = prev.then(() => taskFn()).catch((err) => {
        console.error(`[AUDIT-QUEUE:${tableName}]`, err?.message || err);
        return null;
    });
    tableQueues[tableName] = next.then(() => undefined, () => undefined);
    return next;
}

function notifyPostWrite(kind, payload) {
    try {
        if (cacheInvalidator) cacheInvalidator();
    } catch (_) {}
    try {
        if (anomalyHook) {
            setImmediate(() => {
                try {
                    anomalyHook(kind, payload);
                } catch (_) {}
            });
        }
    } catch (_) {}
}

async function getLatestPrevHash(db, tableName) {
    const lastRow = await dbGet(db, `SELECT entry_hash FROM ${tableName} ORDER BY id DESC LIMIT 1`);
    if (lastRow && lastRow.entry_hash) {
        return lastRow.entry_hash;
    }
    try {
        const archiveRow = await dbGet(
            db,
            `SELECT last_entry_hash FROM monitoring_archives WHERE table_name = ? ORDER BY id DESC LIMIT 1`,
            [tableName]
        );
        if (archiveRow && archiveRow.last_entry_hash) {
            return archiveRow.last_entry_hash;
        }
    } catch (_) {}
    return 'GENESIS';
}

/**
 * Append an immutable, hash-chained entry to activity_logs.
 */
async function logActivity(entry = {}) {
    const req = entry.req || null;
    const actor = resolveActor(req, entry.actor || (entry.actorRole ? {
        actorType: entry.actorType,
        actorRole: entry.actorRole,
        actorId: entry.actorId,
        actorName: entry.actorName
    } : null));

    const prepared = {
        timestamp: entry.timestamp || formatJakartaTimestamp(),
        actor_type: strOrNull(entry.actorType || actor.actorType || 'human', 32) || 'human',
        actor_id: strOrNull(entry.actorId !== undefined ? entry.actorId : actor.actorId, 128),
        actor_name: strOrNull(entry.actorName !== undefined ? entry.actorName : actor.actorName, 200),
        actor_role: strOrNull(entry.actorRole || actor.actorRole || 'System', 64) || 'System',
        action: strOrNull(entry.action || 'ACTION', 100).toUpperCase(),
        module: strOrNull(entry.module || 'SYSTEM', 100).toUpperCase(),
        resource_type: strOrNull(entry.resourceType, 100),
        resource_id: strOrNull(entry.resourceId, 200),
        description: strOrNull(entry.description || entry.message, 2000),
        ip_address: strOrNull(entry.ipAddress !== undefined ? entry.ipAddress : getClientIp(req), 64),
        user_agent: strOrNull(entry.userAgent !== undefined ? entry.userAgent : getUserAgent(req), 500),
        request_id: strOrNull(entry.requestId || getRequestId(req) || generateRequestId('act'), 80),
        status: strOrNull(entry.status || 'SUCCESS', 32).toUpperCase(),
        severity: strOrNull(entry.severity || 'INFO', 32).toUpperCase(),
        is_security_event: entry.isSecurityEvent ? 1 : 0,
        before_data: safeJsonSerialize(entry.beforeData),
        after_data: safeJsonSerialize(entry.afterData),
        metadata: safeJsonSerialize(entry.metadata)
    };

    const inserted = await enqueueTableWrite('activity_logs', async () => {
        const db = getDb();
        const prevHash = await getLatestPrevHash(db, 'activity_logs');
        const row = { ...prepared, prev_hash: prevHash };
        const entryHash = computeHashPayload('activity_logs', buildCanonicalFields('activity_logs', row));

        const res = await dbRun(
            db,
            `INSERT INTO activity_logs (
                timestamp, actor_type, actor_id, actor_name, actor_role,
                action, module, resource_type, resource_id, description,
                ip_address, user_agent, request_id, status, severity,
                is_security_event, before_data, after_data, metadata, prev_hash, entry_hash
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
                row.timestamp, row.actor_type, row.actor_id, row.actor_name, row.actor_role,
                row.action, row.module, row.resource_type, row.resource_id, row.description,
                row.ip_address, row.user_agent, row.request_id, row.status, row.severity,
                row.is_security_event, row.before_data, row.after_data, row.metadata, prevHash, entryHash
            ]
        );
        return { id: res.lastID, ...row, entry_hash: entryHash };
    });

    if (inserted) {
        notifyPostWrite('activity', inserted);
    }
    return inserted;
}

/**
 * Append an immutable, hash-chained entry to system_logs.
 */
async function logSystemEvent(entry = {}) {
    const req = entry.req || null;
    const stackSource = entry.stackTrace || (entry.error instanceof Error ? entry.error : null);

    const prepared = {
        timestamp: entry.timestamp || formatJakartaTimestamp(),
        service: strOrNull(entry.service || 'APPLICATION', 64).toUpperCase(),
        category: strOrNull(entry.category || inferServiceCategory(entry.service), 64).toUpperCase(),
        event: strOrNull(entry.event || 'EVENT', 120).toUpperCase(),
        severity: strOrNull(entry.severity || 'INFO', 32).toUpperCase(),
        error_code: strOrNull(entry.errorCode || entry.error?.code, 64),
        message: strOrNull(entry.message || entry.error?.message || entry.event || 'System event', 2000) || 'System event',
        request_id: strOrNull(entry.requestId || getRequestId(req) || generateRequestId('sys'), 80),
        duration_ms: intOrNull(entry.durationMs),
        status: strOrNull(entry.status || (['ERROR', 'CRITICAL'].includes(String(entry.severity || '').toUpperCase()) ? 'FAILED' : 'OK'), 32).toUpperCase(),
        stack_trace: sanitizeStackTrace(stackSource),
        metadata: safeJsonSerialize(entry.metadata)
    };

    const inserted = await enqueueTableWrite('system_logs', async () => {
        const db = getDb();
        const prevHash = await getLatestPrevHash(db, 'system_logs');
        const row = { ...prepared, prev_hash: prevHash };
        const entryHash = computeHashPayload('system_logs', buildCanonicalFields('system_logs', row));

        const res = await dbRun(
            db,
            `INSERT INTO system_logs (
                timestamp, service, category, event, severity, error_code,
                message, request_id, duration_ms, status, stack_trace, metadata,
                prev_hash, entry_hash
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
                row.timestamp, row.service, row.category, row.event, row.severity, row.error_code,
                row.message, row.request_id, row.duration_ms, row.status, row.stack_trace, row.metadata,
                prevHash, entryHash
            ]
        );
        return { id: res.lastID, ...row, entry_hash: entryHash };
    });

    if (inserted) {
        notifyPostWrite('system', inserted);
    }
    return inserted;
}

function inferServiceCategory(service = '') {
    const s = String(service).toUpperCase();
    if (s.includes('SQLITE') || s.includes('DB') || s.includes('DATABASE')) return 'DATABASE';
    if (s.includes('MIKROTIK') || s.includes('GENIEACS') || s.includes('WHATSAPP') || s.includes('PAYMENT') || s.includes('FIREBASE') || s.includes('TELEGRAM')) return 'NETWORK';
    if (s.includes('WORKER') || s.includes('SCHEDULER') || s.includes('CRON') || s.includes('BACKUP')) return 'BACKGROUND';
    return 'APPLICATION';
}

/**
 * Append a security event into security_events (and optionally linked activity_logs).
 */
async function logSecurityIncident(entry = {}) {
    const req = entry.req || null;
    const actor = resolveActor(req, entry.actor || (entry.actorRole ? {
        actorType: entry.actorType,
        actorRole: entry.actorRole,
        actorId: entry.actorId,
        actorName: entry.actorName
    } : null));

    const timestamp = entry.timestamp || formatJakartaTimestamp();
    const requestId = strOrNull(entry.requestId || getRequestId(req) || generateRequestId('sec'), 80);
    const ipAddress = strOrNull(entry.ipAddress !== undefined ? entry.ipAddress : getClientIp(req), 64);
    const userAgent = strOrNull(entry.userAgent !== undefined ? entry.userAgent : getUserAgent(req), 500);
    const severity = strOrNull(entry.severity || 'WARNING', 32).toUpperCase();
    const eventType = strOrNull(entry.eventType || entry.action || 'SECURITY_EVENT', 100).toUpperCase();
    const riskScore = intOrNull(entry.riskScore) ?? (severity === 'CRITICAL' ? 95 : severity === 'HIGH' ? 80 : severity === 'WARNING' ? 55 : 25);

    let activityLogId = entry.activityLogId || null;
    if (!activityLogId && !entry.skipActivityMirror) {
        const actRow = await logActivity({
            req,
            timestamp,
            actorType: entry.actorType || actor.actorType,
            actorId: entry.actorId !== undefined ? entry.actorId : actor.actorId,
            actorName: entry.actorName !== undefined ? entry.actorName : actor.actorName,
            actorRole: entry.actorRole || actor.actorRole,
            action: eventType,
            module: entry.module || 'SECURITY',
            resourceType: entry.resourceType || 'SECURITY',
            resourceId: entry.targetResource || entry.targetId || null,
            description: entry.description || eventType,
            ipAddress,
            userAgent,
            requestId,
            status: entry.status || 'BLOCKED',
            severity: severity === 'HIGH' ? 'ERROR' : severity,
            isSecurityEvent: true,
            beforeData: entry.beforeData,
            afterData: entry.afterData,
            metadata: entry.details
        });
        activityLogId = actRow?.id || null;
    }

    const prepared = {
        timestamp,
        activity_log_id: intOrNull(activityLogId),
        event_type: eventType,
        severity,
        risk_score: riskScore,
        actor_type: strOrNull(entry.actorType || actor.actorType || 'human', 32) || 'human',
        actor_role: strOrNull(entry.actorRole || actor.actorRole || 'Anonymous', 64) || 'Anonymous',
        actor_id: strOrNull(entry.actorId !== undefined ? entry.actorId : actor.actorId, 128),
        actor_name: strOrNull(entry.actorName !== undefined ? entry.actorName : actor.actorName, 200),
        ip_address: ipAddress,
        user_agent: userAgent,
        request_id: requestId,
        target_resource: strOrNull(entry.targetResource || entry.targetId, 300),
        description: strOrNull(entry.description || eventType, 2000) || eventType,
        details: safeJsonSerialize(entry.details),
        status: strOrNull(entry.status || 'BLOCKED', 32).toUpperCase()
    };

    const inserted = await enqueueTableWrite('security_events', async () => {
        const db = getDb();
        const prevHash = await getLatestPrevHash(db, 'security_events');
        const row = { ...prepared, prev_hash: prevHash };
        const entryHash = computeHashPayload('security_events', buildCanonicalFields('security_events', row));

        const res = await dbRun(
            db,
            `INSERT INTO security_events (
                timestamp, activity_log_id, event_type, severity, risk_score,
                actor_type, actor_role, actor_id, actor_name, ip_address, user_agent,
                request_id, target_resource, description, details, status, prev_hash, entry_hash
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
                row.timestamp, row.activity_log_id, row.event_type, row.severity, row.risk_score,
                row.actor_type, row.actor_role, row.actor_id, row.actor_name, row.ip_address, row.user_agent,
                row.request_id, row.target_resource, row.description, row.details, row.status, prevHash, entryHash
            ]
        );
        return { id: res.lastID, ...row, entry_hash: entryHash };
    });

    if (inserted) {
        notifyPostWrite('security', inserted);
    }
    return inserted;
}

/**
 * Verify SHA-256 hash chain integrity for an append-only monitoring table.
 */
async function verifyHashChain(tableName = 'activity_logs') {
    const allowed = ['activity_logs', 'system_logs', 'security_events'];
    if (!allowed.includes(tableName)) {
        throw new Error(`Invalid audit table: ${tableName}`);
    }

    const db = getDb();
    const rows = await dbAll(db, `SELECT * FROM ${tableName} ORDER BY id ASC`);
    if (rows.length === 0) {
        return {
            table: tableName,
            valid: true,
            totalRows: 0,
            verifiedRows: 0,
            status: 'EMPTY',
            headHash: 'GENESIS',
            tailHash: 'GENESIS',
            brokenAtId: null,
            reason: null
        };
    }

    let expectedPrev = 'GENESIS';
    if (rows[0].id > 1) {
        const archive = await dbGet(
            db,
            `SELECT last_entry_hash FROM monitoring_archives WHERE table_name = ? AND last_id < ? ORDER BY last_id DESC LIMIT 1`,
            [tableName, rows[0].id]
        );
        if (archive && archive.last_entry_hash) {
            expectedPrev = archive.last_entry_hash;
        }
    }

    let verifiedCount = 0;
    for (const row of rows) {
        if (row.prev_hash !== expectedPrev) {
            return {
                table: tableName,
                valid: false,
                totalRows: rows.length,
                verifiedRows: verifiedCount,
                status: 'CHAIN_BROKEN',
                headHash: rows[0].entry_hash,
                tailHash: rows[rows.length - 1].entry_hash,
                brokenAtId: row.id,
                reason: `prev_hash mismatch at row #${row.id} (expected ${expectedPrev.slice(0, 12)}..., got ${String(row.prev_hash).slice(0, 12)}...)`
            };
        }
        const expectedHash = computeHashPayload(tableName, buildCanonicalFields(tableName, row));
        if (row.entry_hash !== expectedHash) {
            return {
                table: tableName,
                valid: false,
                totalRows: rows.length,
                verifiedRows: verifiedCount,
                status: 'TAMPERED',
                headHash: rows[0].entry_hash,
                tailHash: rows[rows.length - 1].entry_hash,
                brokenAtId: row.id,
                reason: `SHA-256 content digest mismatch at row #${row.id}`
            };
        }
        expectedPrev = row.entry_hash;
        verifiedCount += 1;
    }

    return {
        table: tableName,
        valid: true,
        totalRows: rows.length,
        verifiedRows: verifiedCount,
        status: 'VERIFIED',
        headHash: rows[0].entry_hash,
        tailHash: rows[rows.length - 1].entry_hash,
        brokenAtId: null,
        reason: null
    };
}

/**
 * Backward-compatible Admin Action logger (writes to legacy audit_logs + centralized activity_logs).
 */
async function logAdminAction(req, action, moduleName, targetId, details, extra = {}) {
    const timestamp = formatJakartaTimestamp();
    const adminId = req?.session?.adminUser || req?.session?.adminId || extra.actorName || 'System';
    const ipAddress = getClientIp(req) || '127.0.0.1';

    let detailsText = details;
    let beforeData = extra.beforeData ?? null;
    let afterData = extra.afterData ?? null;
    let description = extra.description ?? null;

    if (details && typeof details === 'object') {
        const sanitized = redactDeep(details);
        if (sanitized.before !== undefined && beforeData === null) beforeData = sanitized.before;
        if (sanitized.after !== undefined && afterData === null) afterData = sanitized.after;
        description = description || sanitized.description || sanitized.message || JSON.stringify(sanitized);
        detailsText = JSON.stringify(sanitized);
    } else if (details !== null && details !== undefined) {
        detailsText = redactText(String(details));
        description = description || detailsText;
    }

    // Legacy mirror for /admin/security view compatibility
    try {
        const db = getDb();
        await dbRun(
            db,
            `INSERT INTO audit_logs (admin_id, action, module, target_id, details, ip_address, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
            [
                strOrNull(adminId, 100),
                String(action || 'ACTION').toUpperCase(),
                String(moduleName || 'SYSTEM').toUpperCase(),
                targetId ? String(targetId) : null,
                detailsText ? String(detailsText).slice(0, 4000) : null,
                ipAddress,
                timestamp
            ]
        );
    } catch (error) {
        console.error('❌ Legacy audit log write error:', error.message);
    }

    // Determine whether this is human Admin vs Scheduler/Worker/System (preserve AsyncLocalStorage actor context!)
    const hasAdminSession = Boolean(req?.session?.isAdmin || req?.session?.adminUser || req?.session?.adminId);
    const ctxActor = getContext()?.actor || null;
    const actorOverride = extra.actor || (!hasAdminSession && !req ? (ctxActor || {
        actorType: 'system',
        actorRole: 'System',
        actorId: 'system',
        actorName: 'System'
    }) : null);

    return logActivity({
        req,
        timestamp,
        actor: actorOverride,
        action,
        module: moduleName,
        resourceType: extra.resourceType || String(moduleName || 'SYSTEM').toUpperCase(),
        resourceId: targetId ? String(targetId) : null,
        description: description || `${action} ${moduleName}`,
        status: extra.status || 'SUCCESS',
        severity: extra.severity || (String(action).toUpperCase() === 'DELETE' ? 'WARNING' : 'INFO'),
        isSecurityEvent: Boolean(extra.isSecurityEvent),
        beforeData,
        afterData,
        metadata: extra.metadata
    });
}

/**
 * Backward-compatible Security Event logger supporting both 4-arg and 5-arg legacy signatures.
 */
async function logSecurityEvent(req, action, arg3, arg4, arg5) {
    let moduleName = 'SECURITY';
    let targetId = arg3;
    let details = arg4;
    let extra = {};

    if (arg5 !== undefined || (typeof arg3 === 'string' && ['SECURITY', 'ADMIN', 'AUTH', 'CSRF', 'IDOR', 'PAYMENT', 'MIKROTIK', 'UPLOAD'].includes(arg3.toUpperCase()))) {
        if (arguments.length >= 5) {
            moduleName = String(arg3 || 'SECURITY').toUpperCase();
            targetId = arg4;
            details = arg5;
        } else if (arg4 !== undefined) {
            targetId = arg3;
            details = arg4;
        }
    }

    if (details && typeof details === 'object' && details.extra) {
        extra = details.extra;
    }

    const actionUpper = String(action || 'SECURITY_EVENT').toUpperCase();
    const severity = extra.severity || (
        /LOCKOUT|ESCALAT|TAMPER|BRUTE|IDOR|CSRF|UNAUTHORIZED|PRIVILEGE/i.test(actionUpper)
            ? 'HIGH'
            : 'WARNING'
    );

    // Mirror into legacy audit_logs via logAdminAction + full security_events table
    await logAdminAction(req, actionUpper, 'SECURITY', targetId, details, {
        ...extra,
        isSecurityEvent: true,
        severity: severity === 'HIGH' ? 'ERROR' : severity,
        status: extra.status || 'BLOCKED'
    });

    return logSecurityIncident({
        req,
        eventType: actionUpper,
        module: moduleName,
        targetResource: targetId ? String(targetId) : (req?.originalUrl || null),
        description: typeof details === 'string' ? details : (details?.message || details?.description || `${actionUpper}`),
        details: typeof details === 'object' ? details : { message: details, targetId },
        severity,
        status: extra.status || 'BLOCKED',
        skipActivityMirror: true,
        actor: extra.actor,
        actorRole: extra.actorRole,
        actorId: extra.actorId,
        actorName: extra.actorName
    });
}

/**
 * Backward-compatible getter used by /admin/security
 */
async function getAuditLogs(limit = 100) {
    const db = getDb();
    return new Promise((resolve, reject) => {
        db.all(
            `SELECT * FROM audit_logs ORDER BY created_at DESC, id DESC LIMIT ?`,
            [limit],
            (err, rows) => {
                if (err) reject(err);
                else resolve(rows || []);
            }
        );
    });
}

module.exports = {
    getDb,
    setDbForTesting,
    setCacheInvalidator,
    setAnomalyHook,
    formatJakartaTimestamp,
    redactText,
    redactDeep,
    safeJsonSerialize,
    sanitizeStackTrace,
    logActivity,
    logSystemEvent,
    logSecurityIncident,
    verifyHashChain,
    logAdminAction,
    logSecurityEvent,
    getAuditLogs
};
