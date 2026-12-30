/**
 * Persistent MikroTik Provisioning Queue (Outbox + Idempotent Auto-Retry)
 *
 * Guarantees 0% lost PPPoE creations when MikroTik x86 (2,000+ users) temporarily times out:
 *  - Every critical provisioning action is persisted in SQLite (`mikrotik_provisioning_jobs`)
 *    and executed immediately.
 *  - On transient timeout / disconnect, the job transitions to `retry_wait` with exponential
 *    backoff (15s -> 30s -> 1m -> 2m -> 5m -> 10m -> ... up to 12 attempts).
 *  - `addPPPoEUser` / `addPPPoESecret` is idempotent: if the router actually created the secret
 *    before the response timed out, the retry cleanly syncs and marks the job `completed`.
 */
const logger = require('../config/logger');
const { dbRun, dbGet, dbAll } = require('./dbService');

const BACKOFF_SECONDS = [15, 30, 60, 120, 300, 600, 900, 1200, 1800, 1800, 3600, 3600];
const DEFAULT_MAX_ATTEMPTS = BACKOFF_SECONDS.length;
const WORKER_INTERVAL_MS = 15000;

let schemaReady = false;
let workerTimer = null;
let workerBusy = false;

async function ensureQueueSchema() {
    if (schemaReady) return;
    await dbRun(`
        CREATE TABLE IF NOT EXISTS mikrotik_provisioning_jobs (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            job_type TEXT NOT NULL DEFAULT 'create_pppoe',
            customer_id INTEGER,
            router_id INTEGER,
            pppoe_username TEXT NOT NULL,
            payload_json TEXT NOT NULL,
            status TEXT NOT NULL DEFAULT 'pending',
            attempts INTEGER NOT NULL DEFAULT 0,
            max_attempts INTEGER NOT NULL DEFAULT 12,
            last_error TEXT,
            triggered_by TEXT,
            next_retry_at DATETIME,
            created_at DATETIME DEFAULT (datetime('now', '+7 hours')),
            updated_at DATETIME DEFAULT (datetime('now', '+7 hours')),
            completed_at DATETIME
        )
    `);
    await dbRun(`
        CREATE INDEX IF NOT EXISTS idx_mt_prov_jobs_due
        ON mikrotik_provisioning_jobs (status, next_retry_at)
    `);
    await dbRun(`
        CREATE INDEX IF NOT EXISTS idx_mt_prov_jobs_customer
        ON mikrotik_provisioning_jobs (customer_id, pppoe_username)
    `);
    schemaReady = true;
}

function calcNextRetrySqlExpr(attemptCount) {
    const idx = Math.min(Math.max(0, Number(attemptCount || 1) - 1), BACKOFF_SECONDS.length - 1);
    const secs = BACKOFF_SECONDS[idx];
    return {
        secs,
        expr: `datetime('now', '+7 hours', '+${secs} seconds')`
    };
}

async function executeJobRow(jobRow) {
    const mikrotik = require('../config/mikrotik');
    let payload = {};
    try {
        payload = JSON.parse(jobRow.payload_json || '{}');
    } catch (_) {
        payload = {};
    }

    let routerConfig = null;
    if (jobRow.router_id) {
        routerConfig = await dbGet('SELECT * FROM routers WHERE id = ?', [jobRow.router_id]);
        if (!routerConfig) {
            return { success: false, fatal: true, message: `Router ID=${jobRow.router_id} tidak ditemukan di database.` };
        }
    }

    if (jobRow.job_type === 'create_pppoe') {
        const res = await mikrotik.addPPPoEUser({
            username: payload.username || jobRow.pppoe_username,
            password: payload.password || payload.username || jobRow.pppoe_username,
            profile: payload.profile || 'default',
            static_ip: payload.static_ip || null,
            comment: payload.comment || '',
            router_id: jobRow.router_id || null
        }, routerConfig);

        if (res && res.success) {
            return {
                success: true,
                alreadyExisted: Boolean(res.alreadyExisted),
                message: res.message || 'Secret PPPoE berhasil dibuat'
            };
        }
        return {
            success: false,
            fatal: false,
            message: (res && res.message) || 'MikroTik tidak merespons (timeout)'
        };
    }

    return { success: false, fatal: true, message: `Jenis job tidak dikenal: ${jobRow.job_type}` };
}

async function runJobById(jobId) {
    await ensureQueueSchema();
    const job = await dbGet('SELECT * FROM mikrotik_provisioning_jobs WHERE id = ?', [jobId]);
    if (!job) return { success: false, message: 'Job provisioning tidak ditemukan' };
    if (job.status === 'completed') return { success: true, alreadyCompleted: true, jobId };

    const nextAttempts = Number(job.attempts || 0) + 1;
    await dbRun(
        `UPDATE mikrotik_provisioning_jobs
         SET status = 'processing', attempts = ?, updated_at = datetime('now', '+7 hours')
         WHERE id = ?`,
        [nextAttempts, jobId]
    );

    let outcome;
    try {
        outcome = await executeJobRow(job);
    } catch (err) {
        outcome = { success: false, fatal: false, message: err.message || 'Unknown MikroTik error' };
    }

    if (outcome.success) {
        await dbRun(
            `UPDATE mikrotik_provisioning_jobs
             SET status = 'completed',
                 last_error = NULL,
                 next_retry_at = NULL,
                 completed_at = datetime('now', '+7 hours'),
                 updated_at = datetime('now', '+7 hours')
             WHERE id = ?`,
            [jobId]
        );
        logger.info(`[MT-QUEUE] Job #${jobId} (${job.job_type}: ${job.pppoe_username}) BERHASIL pada percobaan ke-${nextAttempts}.`);
        return { success: true, queued: false, jobId, alreadyExisted: outcome.alreadyExisted, message: outcome.message };
    }

    const maxAttempts = Number(job.max_attempts || DEFAULT_MAX_ATTEMPTS);
    if (outcome.fatal || nextAttempts >= maxAttempts) {
        await dbRun(
            `UPDATE mikrotik_provisioning_jobs
             SET status = 'failed',
                 last_error = ?,
                 next_retry_at = NULL,
                 updated_at = datetime('now', '+7 hours')
             WHERE id = ?`,
            [String(outcome.message || 'Gagal').slice(0, 500), jobId]
        );
        logger.error(`[MT-QUEUE] Job #${jobId} (${job.pppoe_username}) GAGAL PERMANEN setelah ${nextAttempts} percobaan: ${outcome.message}`);
        return { success: false, queued: false, jobId, message: outcome.message };
    }

    const backoff = calcNextRetrySqlExpr(nextAttempts);
    await dbRun(
        `UPDATE mikrotik_provisioning_jobs
         SET status = 'retry_wait',
             last_error = ?,
             next_retry_at = ${backoff.expr},
             updated_at = datetime('now', '+7 hours')
         WHERE id = ?`,
        [String(outcome.message || 'Timeout').slice(0, 500), jobId]
    );
    logger.warn(`[MT-QUEUE] Job #${jobId} (${job.pppoe_username}) gagal percobaan #${nextAttempts} (${outcome.message}). Auto-retry dalam ${backoff.secs}s.`);
    return {
        success: false,
        queued: true,
        jobId,
        nextRetrySeconds: backoff.secs,
        message: outcome.message
    };
}

/**
 * Enqueues a `create_pppoe` job and immediately attempts execution.
 * If MikroTik times out, the job stays persisted in `retry_wait` and is retried automatically.
 */
async function enqueueAndExecuteCreatePPPoE({
    customerId = null,
    routerId = null,
    username,
    password,
    profile = 'default',
    static_ip = null,
    comment = '',
    triggeredBy = 'registration'
}) {
    await ensureQueueSchema();
    const cleanUser = String(username || '').trim();
    if (!cleanUser) {
        return { success: false, queued: false, message: 'PPPoE username kosong' };
    }

    const payload = {
        username: cleanUser,
        password: password || cleanUser, // default password PPPoE = username
        profile: profile || 'default',
        static_ip: static_ip || null,
        comment: comment || ''
    };

    const insertRes = await dbRun(
        `INSERT INTO mikrotik_provisioning_jobs (
            job_type, customer_id, router_id, pppoe_username, payload_json,
            status, attempts, max_attempts, triggered_by
        ) VALUES ('create_pppoe', ?, ?, ?, ?, 'pending', 0, ?, ?)`,
        [
            customerId ? Number(customerId) : null,
            routerId ? Number(routerId) : null,
            cleanUser,
            JSON.stringify(payload),
            DEFAULT_MAX_ATTEMPTS,
            String(triggeredBy || 'registration').slice(0, 80)
        ]
    );

    const jobId = insertRes.lastID;
    return await runJobById(jobId);
}

async function processDueJobs() {
    if (workerBusy) return { processed: 0 };
    workerBusy = true;
    let processed = 0;
    try {
        await ensureQueueSchema();
        // Also recover any job stuck in 'processing' for > 3 minutes (e.g. after app crash/restart)
        await dbRun(
            `UPDATE mikrotik_provisioning_jobs
             SET status = 'retry_wait', next_retry_at = datetime('now', '+7 hours')
             WHERE status = 'processing' AND updated_at < datetime('now', '+7 hours', '-3 minutes')`
        );

        const dueJobs = await dbAll(
            `SELECT id FROM mikrotik_provisioning_jobs
             WHERE status IN ('pending', 'retry_wait')
               AND (next_retry_at IS NULL OR next_retry_at <= datetime('now', '+7 hours'))
             ORDER BY id ASC
             LIMIT 10`
        );

        for (const row of dueJobs) {
            await runJobById(row.id);
            processed++;
        }
    } catch (err) {
        logger.error('[MT-QUEUE] Worker cycle error:', err.message);
    } finally {
        workerBusy = false;
    }
    return { processed };
}

function startProvisioningWorker() {
    if (workerTimer) return;
    ensureQueueSchema().catch((err) => logger.warn('[MT-QUEUE] Schema init warning:', err.message));
    workerTimer = setInterval(() => {
        processDueJobs().catch(() => {});
    }, WORKER_INTERVAL_MS);
    if (typeof workerTimer.unref === 'function') {
        workerTimer.unref();
    }
    logger.info('[MT-QUEUE] MikroTik Provisioning Auto-Retry Worker aktif (interval 15 detik).');
}

async function getQueueSummary() {
    await ensureQueueSchema();
    const row = await dbGet(`
        SELECT
            COUNT(*) AS total,
            SUM(CASE WHEN status IN ('pending', 'retry_wait', 'processing') THEN 1 ELSE 0 END) AS pending,
            SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END) AS completed,
            SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed
        FROM mikrotik_provisioning_jobs
    `);
    return {
        total: Number(row?.total || 0),
        pending: Number(row?.pending || 0),
        completed: Number(row?.completed || 0),
        failed: Number(row?.failed || 0)
    };
}

async function listJobs({ status = 'all', limit = 50 } = {}) {
    await ensureQueueSchema();
    const params = [];
    let where = '';
    if (status && status !== 'all') {
        if (status === 'pending') {
            where = "WHERE j.status IN ('pending', 'retry_wait', 'processing')";
        } else {
            where = 'WHERE j.status = ?';
            params.push(status);
        }
    }
    const safeLimit = Math.min(200, Math.max(1, parseInt(limit, 10) || 50));
    params.push(safeLimit);

    return await dbAll(
        `SELECT j.id, j.job_type, j.customer_id, j.router_id, j.pppoe_username,
                j.status, j.attempts, j.max_attempts, j.last_error, j.triggered_by,
                j.next_retry_at, j.created_at, j.updated_at, j.completed_at,
                c.name AS customer_name, r.name AS router_name
         FROM mikrotik_provisioning_jobs j
         LEFT JOIN customers c ON j.customer_id = c.id
         LEFT JOIN routers r ON j.router_id = r.id
         ${where}
         ORDER BY j.id DESC
         LIMIT ?`,
        params
    );
}

async function retryJobNow(jobId) {
    await ensureQueueSchema();
    await dbRun(
        `UPDATE mikrotik_provisioning_jobs
         SET status = 'pending', max_attempts = MAX(max_attempts, attempts + 3), next_retry_at = datetime('now', '+7 hours')
         WHERE id = ? AND status != 'completed'`,
        [jobId]
    );
    return await runJobById(jobId);
}

async function retryAllPendingJobs() {
    await ensureQueueSchema();
    const rows = await dbAll(
        `SELECT id FROM mikrotik_provisioning_jobs
         WHERE status IN ('pending', 'retry_wait', 'failed')
         ORDER BY id ASC
         LIMIT 50`
    );
    let succeeded = 0;
    let failed = 0;
    for (const r of rows) {
        const res = await retryJobNow(r.id);
        if (res && res.success) succeeded++;
        else failed++;
    }
    return { total: rows.length, succeeded, failed };
}

module.exports = {
    ensureQueueSchema,
    enqueueAndExecuteCreatePPPoE,
    processDueJobs,
    startProvisioningWorker,
    getQueueSummary,
    listJobs,
    retryJobNow,
    retryAllPendingJobs
};
