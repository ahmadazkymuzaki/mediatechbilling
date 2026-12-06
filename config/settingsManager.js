const fs = require('fs');
const path = require('path');
const performanceMonitor = require('./performanceMonitor');
const secretManager = require('./secretManager');

const settingsPath = path.join(process.cwd(), 'settings.json');

// Migrate legacy plaintext secrets & deprecated admin credentials out of settings.json once on startup
secretManager.ensureMigratedOnce();

const FORCE_FLAT_PREFIXES = ['technician_numbers.', 'whatsapp_daily_count.', 'admins.'];

const KNOWN_BOOLEAN_SETTING_KEYS = new Set([
  'pppoe_monitor_enable',
  'pppoe_monitor.auto_schedule_enabled',
  'whatsapp_keep_alive',
  'whatsapp_restart_on_error',
  'whatsapp_dual_mode',
  'whatsapp_rate_limit.enabled',
  'whatsapp_groups.enabled',
  'rx_power_notification_enable',
  'rxpower_recap_enable',
  'offline_notification_enable',
  'olt_notifications_enabled',
  'olt.sync_enabled',
  'customerPortalOtp',
  'auto_suspension_enabled',
  'auto_restoration_enabled',
  'admin_notifications_enabled',
  'billing_auto_generate_enabled',
  'billing_reminders_enabled',
  'security_2fa_master_enabled',
  'push_on_new_invoice',
  'push_on_payment_success',
  'push_on_ticket_update',
  'broadcast_auto_enabled',
  'sch_on_new',
  'sch_on_unpaid',
  'sch_on_h3',
  'sch_on_today',
  'sch_on_iso',
  'pppoe_notifications.enabled',
  'pppoe_notifications.loginNotifications',
  'pppoe_notifications.logoutNotifications',
  'pppoe_notifications.includeOfflineList',
  'trouble_report.enabled',
  'trouble_report.auto_ticket',
  'trouble_report.auto_ticket_pppoe',
  'trouble_report.notify_tech_individual',
  'trouble_report.auto_resolve_pppoe',
  'trouble_report.auto_resolve_notify_customer',
  'voucher_cleanup.enabled',
  'voucher_cleanup.delete_expired_invoices',
  'voucher_cleanup.log_cleanup_actions',
  'telegram_bot.enabled',
  'telegram_bot.auto_session_cleanup',
  'telegram_bot.notification_settings.enable_notifications',
  'telegram_bot.notification_settings.error_notifications',
  'telegram_bot.notification_settings.command_logging',
  'telegram_bot.mikrotik_settings.auto_comment_enabled',
  'telegram_bot.mikrotik_settings.session_management_enabled',
  'sidebar_visibility.customer_management',
  'sidebar_visibility.invoice_management',
  'sidebar_visibility.finance',
  'sidebar_visibility.network_mikrotik',
  'sidebar_visibility.inventory_network',
  'sidebar_visibility.ai_automation',
  'sidebar_visibility.settings_layanan',
  'google_drive.enabled',
  'payment_gateway.tripay.enabled',
  'payment_gateway.tripay.production',
  'payment_gateway.midtrans.enabled',
  'payment_gateway.midtrans.production',
  'payment_gateway.xendit.enabled',
  'payment_gateway.xendit.production'
]);

function shouldStayFlatKey(key) {
  return FORCE_FLAT_PREFIXES.some((prefix) => key.startsWith(prefix));
}

/**
 * Strict, explicit boolean parser.
 * Never relies on JS truthy/falsy rules (e.g. "false" or "0" will NEVER become true).
 */
function parseStrictBoolean(value, fallback = undefined) {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (value === 1) return true;
    if (value === 0) return false;
    return fallback;
  }
  if (typeof value === 'string') {
    const norm = value.trim().toLowerCase();
    if (norm === 'true' || norm === '1' || norm === 'on' || norm === 'yes') return true;
    if (norm === 'false' || norm === '0' || norm === 'off' || norm === 'no') return false;
  }
  return fallback;
}

/**
 * Coerces scalar value to boolean ONLY when the key is a known boolean setting
 * or the string is an explicit 'true' / 'false' literal (preserving numeric strings like "1").
 */
function coerceSettingScalar(fullKey, value) {
  if (secretManager.isManagedSecretKey(fullKey)) {
    return value;
  }
  if (KNOWN_BOOLEAN_SETTING_KEYS.has(fullKey)) {
    const parsed = parseStrictBoolean(value, undefined);
    if (typeof parsed === 'boolean') return parsed;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim().toLowerCase();
    if (trimmed === 'true') return true;
    if (trimmed === 'false') return false;
  }
  return value;
}

function normalizeNestedValues(node, prefix = '') {
  if (Array.isArray(node)) {
    return node.map((item, idx) => normalizeNestedValues(item, prefix ? `${prefix}.${idx}` : String(idx)));
  }
  if (node && typeof node === 'object') {
    const result = {};
    for (const [k, v] of Object.entries(node)) {
      if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
      const fullKey = prefix ? `${prefix}.${k}` : k;
      result[k] = normalizeNestedValues(v, fullKey);
    }
    return result;
  }
  return coerceSettingScalar(prefix, node);
}

/**
 * Canonicalizes settings object:
 * 1. Recursively normalizes boolean strings ("true"/"false") at every nesting level.
 * 2. Eliminates conflicting flat dotted keys vs nested objects (preserving FORCE_FLAT_PREFIXES).
 * 3. Unifies legacy `customer_otp_enabled` into canonical `customerPortalOtp`.
 */
function normalizeSettingsStructure(rawSettings) {
  if (!rawSettings || typeof rawSettings !== 'object' || Array.isArray(rawSettings)) {
    return {};
  }

  const normalized = {};
  const deferredDottedEntries = [];

  for (const [key, value] of Object.entries(rawSettings)) {
    if (!key || key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
    if (key.includes('.') && !shouldStayFlatKey(key)) {
      deferredDottedEntries.push([key, value]);
    } else {
      normalized[key] = normalizeNestedValues(value, key);
    }
  }

  // Merge any legacy flat dotted keys into canonical nested structure (nested wins if already present)
  for (const [dottedKey, rawVal] of deferredDottedEntries) {
    const parts = dottedKey.split('.');
    if (parts.some((p) => !p || p === '__proto__' || p === 'constructor' || p === 'prototype')) continue;
    let cur = normalized;
    for (let i = 0; i < parts.length - 1; i++) {
      const part = parts[i];
      if (!cur[part] || typeof cur[part] !== 'object' || Array.isArray(cur[part])) {
        cur[part] = {};
      }
      cur = cur[part];
    }
    const leaf = parts[parts.length - 1];
    if (!Object.prototype.hasOwnProperty.call(cur, leaf) || cur[leaf] === undefined) {
      cur[leaf] = normalizeNestedValues(rawVal, dottedKey);
    }
  }

  // Unify legacy customer_otp_enabled into canonical customerPortalOtp
  if (Object.prototype.hasOwnProperty.call(normalized, 'customerPortalOtp')) {
    const parsedOtp = parseStrictBoolean(normalized.customerPortalOtp, false);
    normalized.customerPortalOtp = parsedOtp;
    delete normalized.customer_otp_enabled;
  } else if (Object.prototype.hasOwnProperty.call(normalized, 'customer_otp_enabled')) {
    normalized.customerPortalOtp = parseStrictBoolean(normalized.customer_otp_enabled, false);
    delete normalized.customer_otp_enabled;
  }

  return normalized;
}

function writeSettingsFileAtomicSync(diskSafeSettings) {
  const serialized = JSON.stringify(diskSafeSettings, null, 2);
  const tmpPath = `${settingsPath}.tmp.${process.pid}.${Date.now()}`;
  try {
    fs.writeFileSync(tmpPath, serialized, 'utf-8');
    fs.renameSync(tmpPath, settingsPath);
  } catch (_) {
    try { if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath); } catch (_) {}
    fs.writeFileSync(settingsPath, serialized, 'utf-8');
  }
}

let diskNormalizedOnce = false;

// In-memory cache untuk performa (stores runtime-overlaid settings)
let settingsCache = null;
let lastModified = null;
let cacheExpiry = null;
const CACHE_TTL = 5000; // 5 detik cache

function loadSettingsFromFile() {
  const startTime = Date.now();
  let wasCacheHit = false;

  try {
    secretManager.ensureMigratedOnce();
    const stats = fs.statSync(settingsPath);
    const fileModified = stats.mtime.getTime();

    // Jika file tidak berubah dan cache masih valid, gunakan cache
    if (settingsCache &&
      lastModified === fileModified &&
      cacheExpiry &&
      Date.now() < cacheExpiry) {
      wasCacheHit = true;
      performanceMonitor.recordCall(startTime, wasCacheHit);
      return settingsCache;
    }

    // Baca file, normalisasi boolean & struktur nested, lalu overlay secret runtime
    const raw = fs.readFileSync(settingsPath, 'utf-8');
    const parsed = JSON.parse(raw);
    const normalizedDisk = normalizeSettingsStructure(parsed);

    // One-time self-heal on disk if legacy string booleans or duplicate dotted keys existed
    if (!diskNormalizedOnce) {
      diskNormalizedOnce = true;
      try {
        const sanitizedForCheck = secretManager.extractAndSanitizeSettingsForDisk(normalizedDisk);
        if (JSON.stringify(parsed) !== JSON.stringify(sanitizedForCheck)) {
          writeSettingsFileAtomicSync(sanitizedForCheck);
        }
      } catch (_) {}
    }

    settingsCache = normalizeSettingsStructure(secretManager.overlaySecretsForRuntime(normalizedDisk));
    try {
      lastModified = fs.statSync(settingsPath).mtime.getTime();
    } catch (_) {
      lastModified = fileModified;
    }
    cacheExpiry = Date.now() + CACHE_TTL;

    performanceMonitor.recordCall(startTime, wasCacheHit);
    return settingsCache;
  } catch (e) {
    performanceMonitor.recordCall(startTime, wasCacheHit);
    // Jika ada error, return cache lama atau empty object
    return settingsCache || {};
  }
}

function getSettingsWithCache() {
  return loadSettingsFromFile();
}

function getMaskedSettingsForFrontend() {
  return secretManager.maskSettingsForFrontend(getSettingsWithCache());
}

function getSetting(key, defaultValue) {
  if (secretManager.DEPRECATED_ADMIN_SETTING_KEYS.has(key)) {
    return defaultValue;
  }
  const settings = getSettingsWithCache();

  // 1. For explicit flat keys (e.g. "technician_numbers.0", "whatsapp_daily_count.*"), check direct lookup first
  if (!key.includes('.') || shouldStayFlatKey(key)) {
    if (Object.prototype.hasOwnProperty.call(settings, key) && settings[key] !== undefined) {
      return settings[key];
    }
    return defaultValue;
  }

  // 2. For dotted nested keys, check canonical nested path first
  const parts = key.split('.');
  let current = settings;
  let foundNested = true;
  for (const part of parts) {
    if (current && typeof current === 'object' && part in current) {
      current = current[part];
    } else {
      foundNested = false;
      break;
    }
  }
  if (foundNested && current !== undefined) {
    return current;
  }

  // 3. Fallback to legacy flat key if still present
  if (Object.prototype.hasOwnProperty.call(settings, key) && settings[key] !== undefined) {
    return settings[key];
  }

  return defaultValue;
}

/**
 * Explicit boolean setting getter.
 * Never uses `||` or truthy coercion so `false`, `"false"`, `0`, `"0"` always return `false`.
 */
function getBooleanSetting(key, defaultValue = false) {
  const fallback = Boolean(defaultValue);
  const raw = getSetting(key, undefined);
  if (raw === undefined || raw === null || raw === '') {
    return fallback;
  }
  const parsed = parseStrictBoolean(raw, undefined);
  return typeof parsed === 'boolean' ? parsed : fallback;
}

function setSetting(key, value) {
  return updateSetting(key, value);
}

function preserveMaskedNestedSecrets(targetSettings, previousSettings) {
  for (const secretKey of Object.keys(secretManager.SECRET_KEY_ENV_MAP)) {
    const parts = secretKey.split('.');
    let cur = targetSettings;
    for (let i = 0; i < parts.length - 1; i++) {
      cur = cur && typeof cur === 'object' ? cur[parts[i]] : undefined;
    }
    const leaf = parts[parts.length - 1];
    if (cur && typeof cur === 'object' && Object.prototype.hasOwnProperty.call(cur, leaf)) {
      if (secretManager.isMaskedSecretValue(cur[leaf])) {
        // Restore previous resolved value in memory rather than overwriting with mask
        let prevCur = previousSettings;
        for (const p of parts) {
          prevCur = prevCur && typeof prevCur === 'object' ? prevCur[p] : undefined;
        }
        cur[leaf] = typeof prevCur === 'string' ? prevCur : '';
      } else if (cur[leaf] === '') {
        // Explicit empty string clear -> update managed secret store too
        secretManager.updateManagedSecret(secretKey, '');
      }
    }
  }
}

function updateSetting(key, value) {
  try {
    const canonicalKey = key === 'customer_otp_enabled' ? 'customerPortalOtp' : key;
    if (secretManager.DEPRECATED_ADMIN_SETTING_KEYS.has(canonicalKey)) {
      return true;
    }
    if (secretManager.isMaskedSecretValue(value)) {
      return true;
    }

    const previousSettings = JSON.parse(JSON.stringify(getSettingsWithCache()));
    const settings = JSON.parse(JSON.stringify(previousSettings));
    const coercedValue = normalizeNestedValues(value, canonicalKey);

    if (canonicalKey.includes('.') && !shouldStayFlatKey(canonicalKey)) {
      // Remove any legacy flat key to prevent split-brain state
      if (Object.prototype.hasOwnProperty.call(settings, canonicalKey)) {
        delete settings[canonicalKey];
      }
      const parts = canonicalKey.split('.');
      let current = settings;
      for (let i = 0; i < parts.length - 1; i++) {
        const part = parts[i];
        if (!current[part] || typeof current[part] !== 'object' || Array.isArray(current[part])) {
          current[part] = {};
        }
        current = current[part];
      }
      current[parts[parts.length - 1]] = coercedValue;
    } else {
      settings[canonicalKey] = coercedValue;
    }

    if (canonicalKey === 'customerPortalOtp') {
      delete settings.customer_otp_enabled;
    }

    const normalizedSettings = normalizeSettingsStructure(settings);
    preserveMaskedNestedSecrets(normalizedSettings, previousSettings);

    if (secretManager.isManagedSecretKey(canonicalKey) && value === '') {
      secretManager.updateManagedSecret(canonicalKey, '');
    }

    const diskSafeSettings = secretManager.extractAndSanitizeSettingsForDisk(normalizedSettings);
    writeSettingsFileAtomicSync(diskSafeSettings);

    // Update runtime cache immediately with normalized & resolved secrets
    settingsCache = normalizeSettingsStructure(secretManager.overlaySecretsForRuntime(diskSafeSettings));
    try {
      const stats = fs.statSync(settingsPath);
      lastModified = stats.mtime.getTime();
    } catch (e) {
      lastModified = Date.now();
    }
    cacheExpiry = Date.now() + CACHE_TTL;

    return true;
  } catch (e) {
    console.error(`Error updating setting ${key}:`, e);
    return false;
  }
}

// Clear cache function untuk debugging/maintenance
function clearSettingsCache() {
  settingsCache = null;
  lastModified = null;
  cacheExpiry = null;
}

module.exports = {
  getSettingsWithCache,
  getMaskedSettingsForFrontend,
  getSetting,
  getBooleanSetting,
  parseStrictBoolean,
  normalizeSettingsStructure,
  shouldStayFlatKey,
  writeSettingsFileAtomicSync,
  setSetting,
  updateSetting,
  clearSettingsCache,
  getPerformanceStats: () => performanceMonitor.getStats(),
  getPerformanceReport: () => performanceMonitor.getPerformanceReport(),
  getQuickStats: () => performanceMonitor.getQuickStats()
};