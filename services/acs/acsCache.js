/** Cache TTL untuk respons ACS (memakai cacheManager existing, prefix 'acs:'). */
const cacheManager = require('../../config/cacheManager');
const { getConfig } = require('./acsConfig');

async function remember(key, loader, ttlMs) {
    const k = `acs:${key}`;
    const hit = cacheManager.get(k);
    if (hit !== null && hit !== undefined) return hit;
    const v = await loader();
    cacheManager.set(k, v, ttlMs || getConfig().cacheTtlMs);
    return v;
}
function invalidateDevice(deviceId) {
    // invalidatePattern memakai regex: escape karakter khusus pada device id
    const esc = String(deviceId).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    cacheManager.invalidatePattern(`^acs:dev:${esc}`);
}
module.exports = { remember, invalidateDevice };
