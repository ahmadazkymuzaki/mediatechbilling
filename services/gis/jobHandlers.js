/** Registri handler job. Setiap handler menerima (job, ctx{repo, queue}) dan mengembalikan ringkasan {processed, failed}. */
const { syncFromBilling, ALL_LAYERS } = require('./billingSource');
const { PermanentJobError } = require('./queueService');

const handlers = {
    // Billing -> GIS (hanya membaca billing)
    async billing_sync(job, { repo, billingDbPath }) {
        const payload = job.payload_json ? JSON.parse(job.payload_json) : {};
        const layers = Array.isArray(payload.layers) ? payload.layers.filter((l) => ALL_LAYERS.includes(l)) : ALL_LAYERS;
        if (!layers.length) throw new PermanentJobError('Tidak ada layer valid pada payload');
        const report = await syncFromBilling(repo, { layers, billingDbPath, actor: 'worker' });
        const stats = Object.values(report.layers);
        const failed = stats.filter((s) => s.error).length;
        if (failed === stats.length && stats.length > 0) throw new Error('Semua layer gagal disinkron: ' + stats.map((s) => s.error).filter(Boolean)[0]);
        return { processed: stats.reduce((n, s) => n + s.created + s.updated + s.unchanged, 0), failed, report: report.layers };
    },

    // Pemeliharaan: buang log lama & token kedaluwarsa lama. Tidak menyentuh fitur atau audit.
    async maintenance(job, { repo }) {
        const logs = await repo.g.run(`DELETE FROM gis_sync_logs WHERE created_at < datetime('now','-30 days')`);
        const jobs = await repo.g.run(`DELETE FROM gis_sync_jobs WHERE status = 'completed' AND completed_at < datetime('now','-14 days')`);
        const tokens = await repo.g.run(`DELETE FROM gis_access_tokens WHERE (revoked_at IS NOT NULL AND revoked_at < datetime('now','-90 days')) OR (expires_at IS NOT NULL AND expires_at < datetime('now','-90 days'))`);
        return { processed: logs.changes + jobs.changes + tokens.changes, logs: logs.changes, jobs: jobs.changes, tokens: tokens.changes };
    }
};

module.exports = { handlers };
