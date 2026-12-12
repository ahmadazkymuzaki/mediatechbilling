/**
 * Entry point proses worker GIS (terpisah dari app.js).
 *   node workers/gisWorker.js
 * Env: GIS_DATABASE_PATH, GIS_WORKER_POLL_MS (5000), GIS_SYNC_INTERVAL_MINUTES (0=mati), GIS_MAINTENANCE_HOURS (24)
 * Hanya MEMBACA billing.db dan menulis ke mediatech_gis.sqlite.
 */
require('dotenv').config();
const { getGisDb } = require('../services/gis/db');
const { GisRepository } = require('../services/gis/repository');
const { GisWorker } = require('../services/gis/worker');

(async () => {
    const gdb = await getGisDb();
    const worker = new GisWorker(new GisRepository(gdb), {
        pollMs: Math.max(1000, parseInt(process.env.GIS_WORKER_POLL_MS, 10) || 5000),
        syncIntervalMinutes: Math.max(0, parseInt(process.env.GIS_SYNC_INTERVAL_MINUTES, 10) || 0),
        maintenanceHours: Math.max(0, parseInt(process.env.GIS_MAINTENANCE_HOURS, 10) || 24)
    });
    worker.start();
    console.log('[GIS-WORKER] berjalan (pid %d)', process.pid);
    const shutdown = async (sig) => {
        console.log(`[GIS-WORKER] ${sig}: berhenti...`);
        await worker.stop(); await gdb.close(); process.exit(0);
    };
    process.on('SIGINT', () => shutdown('SIGINT'));
    process.on('SIGTERM', () => shutdown('SIGTERM'));
})().catch((e) => { console.error('[GIS-WORKER] gagal start:', e.message); process.exit(1); });
