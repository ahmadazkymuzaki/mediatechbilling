/**
 * Antrean pekerjaan GIS (outbox) di gis_sync_jobs.
 *  - Klaim atomik satu pernyataan (UPDATE ... RETURNING): dua worker tidak bisa mengambil job yang sama.
 *  - Retry dengan exponential backoff + jitter; setelah max_attempts -> 'dead' (dead-letter).
 *  - Idempotensi lewat idempotency_key unik: enqueue ulang dengan kunci sama tidak menggandakan job.
 *  - Job 'running' yang terkunci terlalu lama dipulihkan (worker mati di tengah jalan).
 */
const crypto = require('crypto');

const BASE_BACKOFF_SECONDS = 30;
const MAX_BACKOFF_SECONDS = 3600;
const LOCK_TIMEOUT_SECONDS = 600;
const STATUSES = ['pending', 'running', 'completed', 'dead'];

class PermanentJobError extends Error {
    constructor(message) { super(message); this.permanent = true; }
}

const backoffSeconds = (attempts) => {
    const exp = Math.min(BASE_BACKOFF_SECONDS * 2 ** Math.max(attempts - 1, 0), MAX_BACKOFF_SECONDS);
    return Math.round(exp * (0.85 + Math.random() * 0.3)); // jitter +-15%
};

class JobQueue {
    constructor(gdb) { this.g = gdb; }

    /** Tambah job. Mengembalikan {job_uuid, duplicate}. Kunci idempotensi sama = job yang ada dikembalikan. */
    async enqueue({ provider = 'billing', direction = 'inbound', operation, feature_uuid = null, payload = {}, idempotencyKey = null, maxAttempts = 5, delaySeconds = 0 }) {
        if (!operation || !/^[a-z0-9_.:-]{1,60}$/.test(operation)) throw new Error('operation tidak valid');
        const uuid = crypto.randomUUID();
        const delay = Math.max(0, Math.floor(Number(delaySeconds) || 0));
        try {
            await this.g.run(
                `INSERT INTO gis_sync_jobs(job_uuid, provider, direction, operation, feature_uuid, payload_json, max_attempts, available_at, idempotency_key)
                 VALUES (?,?,?,?,?,?,?, datetime('now', ?), ?)`,
                [uuid, provider, direction, operation, feature_uuid, JSON.stringify(payload || {}), maxAttempts, `+${delay} seconds`, idempotencyKey]);
            return { job_uuid: uuid, duplicate: false };
        } catch (e) {
            if (idempotencyKey && /UNIQUE/i.test(e.message)) {
                const ex = await this.g.get('SELECT job_uuid FROM gis_sync_jobs WHERE idempotency_key = ?', [idempotencyKey]);
                return { job_uuid: ex ? ex.job_uuid : null, duplicate: true };
            }
            throw e;
        }
    }

    /** Ambil satu job siap-jalan secara atomik; null bila tidak ada. */
    async claim() {
        return this.g.tx((db) => db.get(
            `UPDATE gis_sync_jobs SET status = 'running', locked_at = datetime('now'), attempts = attempts + 1
             WHERE id = (SELECT id FROM gis_sync_jobs WHERE status = 'pending' AND available_at <= datetime('now') ORDER BY available_at, id LIMIT 1)
             RETURNING *`));
    }

    async complete(job, result = null) {
        await this.g.run(`UPDATE gis_sync_jobs SET status = 'completed', completed_at = datetime('now'), locked_at = NULL, error_message = NULL WHERE id = ? AND status = 'running'`, [job.id]);
        await this._log(job, 'completed', result);
    }

    /** Gagal: jadwalkan ulang dengan backoff, atau dead-letter bila habis percobaan / error permanen. */
    async fail(job, err) {
        const msg = String((err && err.message) || err).slice(0, 500);
        const dead = (err && err.permanent) || job.attempts >= job.max_attempts;
        if (dead) {
            await this.g.run(`UPDATE gis_sync_jobs SET status = 'dead', locked_at = NULL, error_message = ?, completed_at = datetime('now') WHERE id = ? AND status = 'running'`, [msg, job.id]);
        } else {
            await this.g.run(`UPDATE gis_sync_jobs SET status = 'pending', locked_at = NULL, error_message = ?, available_at = datetime('now', ?) WHERE id = ? AND status = 'running'`,
                [msg, `+${backoffSeconds(job.attempts)} seconds`, job.id]);
        }
        await this._log(job, dead ? 'dead' : 'retry', { error: msg, attempts: job.attempts });
        return { dead };
    }

    /** Pulihkan job 'running' yang lock-nya kedaluwarsa (worker crash). Menghitung sebagai percobaan yang sudah dipakai. */
    async recoverStale(timeoutSeconds = LOCK_TIMEOUT_SECONDS) {
        const stale = await this.g.all(`SELECT * FROM gis_sync_jobs WHERE status = 'running' AND locked_at <= datetime('now', ?)`, [`-${Math.floor(timeoutSeconds)} seconds`]);
        for (const j of stale) await this.fail(j, new Error('Lock kedaluwarsa (worker berhenti saat memproses)'));
        return stale.length;
    }

    /** Kirim ulang job dead-letter secara manual. */
    async retryDead(jobUuid) {
        const r = await this.g.run(`UPDATE gis_sync_jobs SET status = 'pending', attempts = 0, error_message = NULL, completed_at = NULL, available_at = datetime('now') WHERE job_uuid = ? AND status = 'dead'`, [jobUuid]);
        return r.changes === 1;
    }

    async stats() {
        const rows = await this.g.all(`SELECT status, COUNT(*) n FROM gis_sync_jobs GROUP BY status`);
        const out = Object.fromEntries(STATUSES.map((s) => [s, 0]));
        rows.forEach((r) => { out[r.status] = r.n; });
        const oldest = await this.g.get(`SELECT MIN(available_at) t FROM gis_sync_jobs WHERE status = 'pending'`);
        return { ...out, oldest_pending_at: oldest ? oldest.t : null };
    }

    list({ status = null, limit = 50 } = {}) {
        const lim = Math.min(Math.max(parseInt(limit, 10) || 50, 1), 200);
        const where = status && STATUSES.includes(status) ? 'WHERE status = ?' : '';
        return this.g.all(`SELECT job_uuid, provider, direction, operation, feature_uuid, status, attempts, max_attempts, available_at, locked_at, completed_at, error_message, created_at
            FROM gis_sync_jobs ${where} ORDER BY id DESC LIMIT ?`, where ? [status, lim] : [lim]);
    }

    async _log(job, status, details) {
        await this.g.run(`INSERT INTO gis_sync_logs(job_uuid, provider, direction, operation, status, records_processed, records_failed, duration_ms, details_json) VALUES (?,?,?,?,?,?,?,?,?)`,
            [job.job_uuid, job.provider, job.direction, job.operation, status, details && details.processed || 0, details && details.failed || 0, details && details.duration_ms || 0, details ? JSON.stringify(details).slice(0, 4000) : null]);
    }
}

module.exports = { JobQueue, PermanentJobError, backoffSeconds, BASE_BACKOFF_SECONDS, MAX_BACKOFF_SECONDS, LOCK_TIMEOUT_SECONDS };
