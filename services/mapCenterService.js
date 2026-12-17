/**
 * Resolves the default map center (Titik Pusat Kantor) for all maps in Admin & Technician portals.
 * Priority:
 *  1. `hris_settings` (`office_latitude`, `office_longitude`) if configured (and not the generic Monas Jakarta placeholder)
 *  2. `settings.json` (`office_latitude`/`office_longitude` or `map_default_lat`/`map_default_lng`)
 *  3. Median coordinate of real non-Jakarta ODPs in `odps` table
 *  4. Fallback (-7.547679, 109.224926)
 */
const { dbAll } = require('./dbService');
const { getSetting } = require('../config/settingsManager');

const FALLBACK = { lat: -7.547679, lng: 109.224926 };
const CACHE_TTL_MS = 30 * 1000;

let cache = { at: 0, value: FALLBACK };

const isValidCoord = (lat, lng) => Number.isFinite(lat) && Number.isFinite(lng)
    && !(Math.abs(lat) < 0.0001 && Math.abs(lng) < 0.0001)
    && lat >= -90 && lat <= 90 && lng >= -180 && lng <= 180;

const isPlaceholderJakarta = (lat, lng) => (
    (Math.abs(lat - (-6.1753924)) < 0.001 && Math.abs(lng - 106.8271528) < 0.001)
    || (Math.abs(lat - (-6.2088)) < 0.001 && Math.abs(lng - 106.8456) < 0.001)
);

async function resolveMapCenter() {
    if (Date.now() - cache.at < CACHE_TTL_MS && cache.value) {
        return cache.value;
    }

    let result = null;

    // 1. Check HRIS office location (Titik Pusat Kantor)
    try {
        const rows = await dbAll(
            "SELECT setting_key, setting_value FROM hris_settings WHERE setting_key IN ('office_latitude', 'office_longitude')"
        );
        const map = new Map((rows || []).map((r) => [r.setting_key, parseFloat(r.setting_value)]));
        const lat = map.get('office_latitude');
        const lng = map.get('office_longitude');
        if (isValidCoord(lat, lng) && !isPlaceholderJakarta(lat, lng)) {
            result = { lat, lng };
        }
    } catch (_) {}

    // 2. Check settings.json override
    if (!result) {
        const sLat = parseFloat(getSetting('office_latitude', getSetting('map_default_lat', '')));
        const sLng = parseFloat(getSetting('office_longitude', getSetting('map_default_lng', '')));
        if (isValidCoord(sLat, sLng) && !isPlaceholderJakarta(sLat, sLng)) {
            result = { lat: sLat, lng: sLng };
        }
    }

    // 3. Fallback to median of real non-placeholder ODPs
    if (!result) {
        try {
            const odps = await dbAll('SELECT latitude, longitude FROM odps WHERE latitude IS NOT NULL AND longitude IS NOT NULL LIMIT 300');
            const pts = (odps || [])
                .map((r) => [parseFloat(r.latitude), parseFloat(r.longitude)])
                .filter(([la, lo]) => isValidCoord(la, lo) && !isPlaceholderJakarta(la, lo));
            if (pts.length) {
                const lats = pts.map((p) => p[0]).sort((a, b) => a - b);
                const lngs = pts.map((p) => p[1]).sort((a, b) => a - b);
                result = { lat: lats[Math.floor(lats.length / 2)], lng: lngs[Math.floor(lngs.length / 2)] };
            }
        } catch (_) {}
    }

    cache = { at: Date.now(), value: result || FALLBACK };
    return cache.value;
}

function getCachedMapCenter() {
    return cache.value || FALLBACK;
}

function clearMapCenterCache() {
    cache.at = 0;
}

module.exports = {
    resolveMapCenter,
    getCachedMapCenter,
    clearMapCenterCache,
    isPlaceholderJakarta,
    FALLBACK
};
