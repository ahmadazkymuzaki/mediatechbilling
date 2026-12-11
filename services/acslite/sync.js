/**
 * Menyalin data perangkat dari ACS Lite ke cache lokal. Halaman Billing membaca cache, bukan ACS.
 * Berjalan di proses web, atau di proses sendiri lewat scripts/modem-sync-worker.js.
 */
const dbService = require('../dbService');
const client = require('./client');
const cache = require('./cache');
const { ensureSchema } = require('./schema');
const { getConfig } = require('./config');

const RETRIES = 2;
const MAX_WAIT_MIN = 60;
const KEEP_LOGS = 200;

const state = { lastOk: null, lastError: null, count: 0 };
let running = null, timer = null, failures = 0;

const pause = (ms) => new Promise((r) => setTimeout(r, ms));
// jeda 1 detik, lalu 2 detik, sebelum satu halaman dianggap gagal
async function fetchPage(page) {
    for (let attempt = 0; ; attempt++) {
        try { return await client.devices(page); } catch (e) {
            if (attempt >= RETRIES || e.status === 503) throw e;
            await pause(1000 * 2 ** attempt);
        }
    }
}

async function record(started, ok, devices, changed, message) {
    await dbService.dbRun('INSERT INTO acsl_sync_log (started_at, finished_at, ok, devices, changed, message) VALUES (?,?,?,?,?,?)',
        [started, new Date().toISOString(), ok ? 1 : 0, devices, changed, message]);
    await dbService.dbRun('DELETE FROM acsl_sync_log WHERE id <= (SELECT MAX(id) FROM acsl_sync_log) - ?', [KEEP_LOGS]);
}

async function run() {
    await ensureSchema();
    const started = new Date().toISOString();
    try {
        // ambil semua halaman dulu: cache hanya diubah bila seluruh pengambilan berhasil
        const devices = [];
        for (let page = 1; page <= 50; page++) {
            const r = await fetchPage(page);
            const rows = Array.isArray(r && r.data) ? r.data : [];
            devices.push(...rows.filter((d) => d && typeof d.sn === 'string' && d.sn && d.sn.length <= 100));
            if (!rows.length || page >= Number(r.pages)) break;
        }
        const now = new Date().toISOString();
        const changed = await cache.store(devices, now);
        await record(started, true, devices.length, changed, null);
        state.lastOk = now;
        state.lastError = null;
        state.count = devices.length;
        failures = 0;
        // hanya setelah sinkron berhasil: ACS yang mati tidak boleh dianggap semua modem mati
        await require('./acsUrl').track().catch((e) => require('../../config/logger').warn(`[ACSLITE-URL] ${e.message}`));
        if (devices.length) await require('./alerts').check().catch((e) => require('../../config/logger').warn(`[ACSLITE-ALERT] ${e.message}`));
        return { synced: devices.length, changed };
    } catch (e) {
        const message = e.status ? e.message : 'Sinkron gagal.';
        failures++;
        state.lastError = { at: new Date().toISOString(), message };
        await record(started, false, 0, 0, message).catch(() => {});
        throw e;
    }
}

// audit pelanggan mengikuti setiap sinkron, berhasil atau gagal; kegagalannya tidak menggagalkan sinkron
async function audit() {
    try { await require('./customerAudit').run(); } catch (e) { require('../../config/logger').warn(`[ACSLITE-AUDIT] ${e.message}`); }
}

/** Hanya satu sinkron berjalan pada satu waktu. */
function sync() {
    if (!running) running = run().finally(async () => { await audit(); running = null; });
    return running;
}

/** Percobaan terakhir, dibaca dari database supaya sama untuk proses web dan worker. */
async function last() {
    await ensureSchema();
    return dbService.dbGet('SELECT finished_at, ok, message FROM acsl_sync_log ORDER BY id DESC LIMIT 1');
}

/** Selang berikutnya: berlipat selama ACS Lite gagal, paling lama satu jam. */
function nextDelayMin(interval = getConfig().syncIntervalMin, failed = failures) {
    return Math.min(interval * 2 ** Math.max(0, failed - 1), Math.max(MAX_WAIT_MIN, interval));
}

function schedule(ms, keepAlive) {
    timer = setTimeout(async () => {
        const logger = require('../../config/logger');
        if (getConfig().ready) await sync().catch((e) => logger.warn(`[ACSLITE-SYNC] ${e.message} (coba lagi ${nextDelayMin()} menit)`));
        else await audit();
        schedule(nextDelayMin() * 60000, keepAlive);
    }, ms);
    if (!keepAlive) timer.unref();
}

function start({ worker = false } = {}) {
    if (timer) return false;
    // proses web melepas tugas ini bila worker terpisah dipakai
    if (!worker && (/^(0|false|no|off)$/i.test(process.env.ACSLITE_SYNC_IN_WEB || '') || !getConfig().ready)) return false;
    schedule(20000, worker);
    require('../../config/logger').info(`[ACSLITE-SYNC] aktif tiap ${getConfig().syncIntervalMin} menit`);
    return true;
}

/** Dipakai setelah pengaturan diubah dari UI. */
function restart() {
    clearTimeout(timer);
    timer = null;
    failures = 0;
    return start();
}

module.exports = { sync, start, restart, last, nextDelayMin, state };
