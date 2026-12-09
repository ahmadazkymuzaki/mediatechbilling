/** Job latar belakang: sinkron ringkasan device + rekonsiliasi task. Default NONAKTIF (ACS_SYNC_ENABLED=true untuk mengaktifkan). */
const { getConfig, isConfigured } = require('./acsConfig');
const devices = require('./acsDeviceService');
const tasks = require('./acsTaskService');
let timer = null;

function start() {
    const cfg = getConfig();
    if (timer || !cfg.syncEnabled || !isConfigured()) return false;
    const logger = require('../../config/logger');
    const tick = async () => {
        try { await devices.syncSummaries(); await tasks.reconcile(); } catch (e) { logger.warn(`[ACS-SYNC] ${e.message}`); }
    };
    timer = setInterval(tick, cfg.syncIntervalMin * 60000);
    if (timer.unref) timer.unref();
    setTimeout(tick, 15000).unref();
    logger.info(`[ACS-SYNC] aktif tiap ${cfg.syncIntervalMin} menit`);
    return true;
}
function stop() { if (timer) clearInterval(timer); timer = null; }
module.exports = { start, stop };
