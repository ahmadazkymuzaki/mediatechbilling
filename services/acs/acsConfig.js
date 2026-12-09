/**
 * Konfigurasi ACS Dashboard.
 * Prioritas: env ACS_NBI_* (ACS baru) -> settings genieacs_* (ACS lama, kompatibilitas).
 * Password tidak pernah diekspos: gunakan getPublicConfig() untuk UI.
 */
const { getSetting } = require('../../config/settingsManager');

function bool(v, def) {
    if (v === undefined || v === null || v === '') return def;
    return /^(1|true|yes|on)$/i.test(String(v));
}

function getConfig() {
    const envUrl = String(process.env.ACS_NBI_URL || '').trim();
    const useEnv = Boolean(envUrl);
    const url = (useEnv ? envUrl : String(getSetting('genieacs_url', '') || '')).replace(/\/+$/, '');
    return {
        provider: useEnv ? 'new' : 'legacy',
        url,
        username: useEnv ? (process.env.ACS_NBI_USER || '') : String(getSetting('genieacs_username', '') || ''),
        password: useEnv ? (process.env.ACS_NBI_PASS || '') : String(getSetting('genieacs_password', '') || ''),
        timeoutMs: Number(process.env.ACS_HTTP_TIMEOUT_MS) || 10000,
        taskTimeoutMs: Number(process.env.ACS_TASK_TIMEOUT_MS) || 120000,
        connectionRequestTimeoutMs: Number(process.env.ACS_CONN_REQ_TIMEOUT_MS) || 5000,
        cacheTtlMs: Number(process.env.ACS_CACHE_TTL_MS) || 30000,
        onlineThresholdMs: (Number(process.env.ACS_ONLINE_THRESHOLD_MIN) || 15) * 60000,
        syncEnabled: bool(process.env.ACS_SYNC_ENABLED, false),
        syncIntervalMin: Math.max(1, Number(process.env.ACS_SYNC_INTERVAL_MIN) || 10),
        syncPageSize: Math.min(500, Math.max(20, Number(process.env.ACS_SYNC_PAGE_SIZE) || 200)),
        // Aksi tulis ke ACS LAMA dimatikan secara default (jangan dua kontrol / jangan ubah produksi tanpa sengaja)
        allowActionsOnLegacy: bool(process.env.ACS_ALLOW_ACTIONS_LEGACY, false)
    };
}

function isConfigured() { return Boolean(getConfig().url); }

function actionsAllowed() {
    const c = getConfig();
    return c.provider === 'new' || c.allowActionsOnLegacy;
}

function getPublicConfig() {
    const c = getConfig();
    let host = '';
    try { host = new URL(c.url).host; } catch (_) { /* url kosong */ }
    return {
        provider: c.provider, configured: Boolean(c.url), nbiHost: host,
        actionsAllowed: actionsAllowed(), syncEnabled: c.syncEnabled,
        onlineThresholdMin: c.onlineThresholdMs / 60000
    };
}

module.exports = { getConfig, isConfigured, actionsAllowed, getPublicConfig };
