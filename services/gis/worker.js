/**
 * Worker GIS: mengambil job dari antrean dan menjalankannya. Dijalankan sebagai PROSES TERPISAH
 * (lihat workers/gisWorker.js dan ecosystem.gis.config.js) agar tidak mengganggu aplikasi utama/WhatsApp.
 * Bisa dijalankan lebih dari satu instance dengan aman karena klaim job bersifat atomik.
 */
const { JobQueue } = require('./queueService');
const { handlers } = require('./jobHandlers');

class GisWorker {
    constructor(repo, { pollMs = 5000, syncIntervalMinutes = 0, maintenanceHours = 24, handlers: h = handlers, billingDbPath = null, log = console } = {}) {
        this.repo = repo; this.queue = new JobQueue(repo.g);
        this.pollMs = pollMs; this.syncIntervalMinutes = syncIntervalMinutes; this.maintenanceHours = maintenanceHours;
        this.handlers = h; this.billingDbPath = billingDbPath; this.log = log;
        this.running = false; this.timer = null; this.current = null;
    }

    /** Jadwalkan sinkron berkala. Kunci per jendela waktu mencegah job ganda walau ada beberapa worker. */
    async schedulePeriodic() {
        if (this.syncIntervalMinutes > 0) {
            const w = Math.floor(Date.now() / (this.syncIntervalMinutes * 60000));
            await this.queue.enqueue({ operation: 'billing_sync', payload: {}, idempotencyKey: `billing_sync:all:${w}` });
        }
        if (this.maintenanceHours > 0) {
            const w = Math.floor(Date.now() / (this.maintenanceHours * 3600000));
            await this.queue.enqueue({ operation: 'maintenance', payload: {}, idempotencyKey: `maintenance:${w}` });
        }
    }

    /** Proses satu job bila ada. Mengembalikan true bila ada job yang dijalankan. */
    async runOnce() {
        const job = await this.queue.claim();
        if (!job) return false;
        const started = Date.now();
        this.current = job.job_uuid;
        try {
            const handler = this.handlers[job.operation];
            if (!handler) { const e = new Error(`Handler untuk '${job.operation}' tidak ada`); e.permanent = true; throw e; }
            const result = await handler(job, { repo: this.repo, queue: this.queue, billingDbPath: this.billingDbPath });
            await this.queue.complete(job, { ...(result || {}), duration_ms: Date.now() - started });
        } catch (e) {
            this.log.error && this.log.error(`[GIS-WORKER] job ${job.job_uuid} (${job.operation}) gagal: ${e.message}`);
            await this.queue.fail(job, e);
        } finally { this.current = null; }
        return true;
    }

    async tick() {
        if (!this.running) return;
        try {
            await this.queue.recoverStale();
            await this.schedulePeriodic();
            let guard = 0;
            while (this.running && guard++ < 50 && await this.runOnce()) { /* kuras antrean, maks 50 per putaran */ }
        } catch (e) { this.log.error && this.log.error('[GIS-WORKER] putaran gagal:', e.message); }
        if (this.running) this.timer = setTimeout(() => this.tick(), this.pollMs);
    }

    start() { if (this.running) return; this.running = true; this.tick(); }

    /** Berhenti dengan rapi: tunggu job yang sedang berjalan selesai. */
    async stop(timeoutMs = 15000) {
        this.running = false; if (this.timer) clearTimeout(this.timer);
        const t0 = Date.now();
        while (this.current && Date.now() - t0 < timeoutMs) await new Promise((r) => setTimeout(r, 100));
    }
}

module.exports = { GisWorker };
