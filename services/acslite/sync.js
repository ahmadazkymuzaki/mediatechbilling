/** Menyalin ringkasan perangkat dari ACS Lite ke cache lokal. Halaman Billing membaca cache, bukan ACS. */
const dbService = require('../dbService');
const client = require('./client');
const { ensureSchema } = require('./schema');
const { getConfig } = require('./config');

const state = { lastOk: null, lastError: null, count: 0 };
let running = null, timer = null;

const text = (v) => (v === null || v === undefined ? '' : String(v).slice(0, 200));
const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);

async function run() {
    await ensureSchema();
    // ambil semua halaman dulu: cache hanya diubah bila seluruh pengambilan berhasil
    const devices = [];
    for (let page = 1; page <= 50; page++) {
        const r = await client.devices(page);
        const rows = Array.isArray(r && r.data) ? r.data : [];
        devices.push(...rows.filter((d) => d && typeof d.sn === 'string' && d.sn && d.sn.length <= 100));
        if (!rows.length || page >= Number(r.pages)) break;
    }
    const now = new Date().toISOString();
    await dbService.dbTransaction(async (tx) => {
        await tx.run('UPDATE acsl_device SET missing = 1');
        for (const d of devices) {
            const problems = (Array.isArray(d.problems) ? d.problems : []).slice(0, 10)
                .map((p) => ({ category: text(p.category), level: p.level === 'bad' ? 'bad' : 'warn', text: text(p.text) }));
            await tx.run(`INSERT INTO acsl_device (sn, manufacturer, product_class, vendor, model, hardware, software, online, seen, last_inform,
                ip, wan_ip, pppoe, ssid, clients, rx, temp, problems, missing, synced_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,0,?)
                ON CONFLICT(sn) DO UPDATE SET manufacturer=excluded.manufacturer, product_class=excluded.product_class, vendor=excluded.vendor,
                model=excluded.model, hardware=excluded.hardware, software=excluded.software, online=excluded.online, seen=excluded.seen,
                last_inform=excluded.last_inform, ip=excluded.ip, wan_ip=excluded.wan_ip, pppoe=excluded.pppoe, ssid=excluded.ssid,
                clients=excluded.clients, rx=excluded.rx, temp=excluded.temp, problems=excluded.problems, missing=0, synced_at=excluded.synced_at`,
            [d.sn, text(d.manufacturer), text(d.productClass), text(d.vendor), text(d.model), text(d.hardware), text(d.software),
                d.online ? 1 : 0, d.seen ? 1 : 0, text(d.lastInform), text(d.ip), text(d.wanIp), text(d.pppoe).trim(), text(d.ssid),
                num(d.clients), num(d.rx), num(d.temp), JSON.stringify(problems), now]);
        }
    });
    state.lastOk = now;
    state.lastError = null;
    state.count = devices.length;
    return { synced: devices.length };
}

/** Hanya satu sinkron berjalan pada satu waktu. */
function sync() {
    if (!running) {
        running = run()
            .catch((e) => { state.lastError = { at: new Date().toISOString(), message: e.status ? e.message : 'Sinkron gagal.' }; throw e; })
            .finally(() => { running = null; });
    }
    return running;
}

function start() {
    const c = getConfig();
    if (timer || !c.ready) return false;
    const logger = require('../../config/logger');
    const tick = () => sync().catch((e) => logger.warn(`[ACSLITE-SYNC] ${e.message}`));
    timer = setInterval(tick, c.syncIntervalMin * 60000);
    timer.unref();
    setTimeout(tick, 20000).unref();
    logger.info(`[ACSLITE-SYNC] aktif tiap ${c.syncIntervalMin} menit`);
    return true;
}

/** Dipakai setelah pengaturan diubah dari UI. */
function restart() {
    clearInterval(timer);
    timer = null;
    return start();
}

module.exports = { sync, start, restart, state };
