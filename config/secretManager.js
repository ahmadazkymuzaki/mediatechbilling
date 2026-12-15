const fs = require('fs');
const path = require('path');

const ROOT_DIR = process.cwd();
const SETTINGS_PATH = path.join(ROOT_DIR, 'settings.json');
const ENV_PATH = path.join(ROOT_DIR, '.env');
const MANAGED_SECRETS_PATH = path.join(ROOT_DIR, 'data', '.managed-secrets.json');

/**
 * Canonical mapping between settings.json paths and .env variable names.
 */
const SECRET_KEY_ENV_MAP = {
    'payment_gateway.tripay.api_key': 'TRIPAY_API_KEY',
    'payment_gateway.tripay.private_key': 'TRIPAY_PRIVATE_KEY',
    'payment_gateway.midtrans.server_key': 'MIDTRANS_SERVER_KEY',
    'payment_gateway.midtrans.client_key': 'MIDTRANS_CLIENT_KEY',
    'payment_gateway.xendit.api_key': 'XENDIT_API_KEY',
    'payment_gateway.xendit.callback_token': 'XENDIT_CALLBACK_TOKEN',
    'telegram_bot.bot_token': 'TELEGRAM_BOT_TOKEN',
    'wablas.api_token': 'WABLAS_API_TOKEN',
    'wablas.secret_key': 'WABLAS_SECRET_KEY',
    'whatsapp_meta_api_key': 'WHATSAPP_META_API_KEY',
    'whatsapp_meta_verify_token': 'WHATSAPP_META_VERIFY_TOKEN',
    'mikrotik_password': 'MIKROTIK_PASSWORD',
    'billing_api_token': 'BILLING_API_TOKEN',
    'acslite_token': 'ACSLITE_TOKEN',
    'zte_provisioning_key': 'ZTE_PROVISIONING_KEY',
    'bot_ai.gemini_key': 'GEMINI_API_KEY',
    'bot_ai.claude_key': 'ANTHROPIC_API_KEY',
    'bot_ai.openai_key': 'OPENAI_API_KEY',
    'google_drive.client_secret': 'GOOGLE_DRIVE_CLIENT_SECRET',
    'google_drive.refresh_token': 'GOOGLE_DRIVE_REFRESH_TOKEN',
    'digital_signature.psre_api_key': 'PSRE_API_KEY',
    'digital_signature.psre_client_secret': 'PSRE_CLIENT_SECRET',
    'digital_signature.psre_passphrase': 'PSRE_PASSPHRASE',
    'digital_signature.tsa_password': 'TSA_AUTH_PASSWORD',
    'digital_signature.keystore_passphrase': 'PDF_SIGN_P12_PASSPHRASE'
};

const DEPRECATED_ADMIN_SETTING_KEYS = new Set([
    'admin_username',
    'admin_password'
]);

const MASK_PLACEHOLDER = '••••••••';

let managedStoreCache = null;
let migrationDone = false;

function isMaskedSecretValue(val) {
    if (typeof val !== 'string') return false;
    const trimmed = val.trim();
    if (!trimmed) return false;
    if (trimmed === '[REDACTED]' || trimmed === MASK_PLACEHOLDER) return true;
    if (/^[•*]{4,}$/.test(trimmed)) return true;
    return false;
}

function getNestedValue(obj, dottedKey) {
    if (!obj || typeof obj !== 'object') return undefined;
    if (Object.prototype.hasOwnProperty.call(obj, dottedKey)) {
        return obj[dottedKey];
    }
    if (!dottedKey.includes('.')) return obj[dottedKey];
    const parts = dottedKey.split('.');
    let cur = obj;
    for (const p of parts) {
        if (cur && typeof cur === 'object' && p in cur) {
            cur = cur[p];
        } else {
            return undefined;
        }
    }
    return cur;
}

function setNestedValue(obj, dottedKey, value) {
    if (!dottedKey.includes('.')) {
        obj[dottedKey] = value;
        return;
    }
    const parts = dottedKey.split('.');
    let cur = obj;
    for (let i = 0; i < parts.length - 1; i++) {
        const p = parts[i];
        if (!cur[p] || typeof cur[p] !== 'object') {
            cur[p] = {};
        }
        cur = cur[p];
    }
    cur[parts[parts.length - 1]] = value;
}

function loadManagedSecrets() {
    if (managedStoreCache) return managedStoreCache;
    try {
        if (fs.existsSync(MANAGED_SECRETS_PATH)) {
            managedStoreCache = JSON.parse(fs.readFileSync(MANAGED_SECRETS_PATH, 'utf8')) || {};
            return managedStoreCache;
        }
    } catch (_) {}
    managedStoreCache = {};
    return managedStoreCache;
}

function saveManagedSecrets(store) {
    const dir = path.dirname(MANAGED_SECRETS_PATH);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(MANAGED_SECRETS_PATH, JSON.stringify(store, null, 2), { encoding: 'utf8', mode: 0o600 });
    managedStoreCache = store;
}

function formatEnvValue(val) {
    const str = String(val ?? '');
    if (/[\s#"']/.test(str)) {
        return `"${str.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\r?\n/g, '\\n')}"`;
    }
    return str;
}

function syncSecretsToEnvFile(envUpdates) {
    const entries = Object.entries(envUpdates).filter(([, v]) => v !== undefined && v !== null && String(v) !== '');
    if (entries.length === 0) return;

    let content = '';
    try {
        if (fs.existsSync(ENV_PATH)) {
            content = fs.readFileSync(ENV_PATH, 'utf8');
        }
    } catch (_) {}

    const lines = content ? content.split(/\r?\n/) : [];
    const existingKeys = new Map();
    lines.forEach((line, idx) => {
        const m = line.match(/^\s*([A-Z0-9_]+)\s*=/);
        if (m) existingKeys.set(m[1], idx);
    });

    let changed = false;
    for (const [envKey, val] of entries) {
        process.env[envKey] = String(val);
        const formatted = `${envKey}=${formatEnvValue(val)}`;
        if (existingKeys.has(envKey)) {
            const idx = existingKeys.get(envKey);
            if (lines[idx] !== formatted) {
                lines[idx] = formatted;
                changed = true;
            }
        } else {
            lines.push(formatted);
            existingKeys.set(envKey, lines.length - 1);
            changed = true;
        }
    }

    if (changed) {
        try {
            const normalized = lines.join('\n').replace(/\n+$/, '') + '\n';
            fs.writeFileSync(ENV_PATH, normalized, 'utf8');
        } catch (err) {
            console.error('[SECRET-MANAGER] Warning syncing .env:', err.message);
        }
    }
}

function resolveSecret(settingKey, fallbackFromFile = '') {
    const store = loadManagedSecrets();
    const envKey = SECRET_KEY_ENV_MAP[settingKey];

    if (store[settingKey] !== undefined && store[settingKey] !== '' && !isMaskedSecretValue(store[settingKey])) {
        return store[settingKey];
    }
    if (envKey && process.env[envKey] !== undefined && process.env[envKey] !== '' && !isMaskedSecretValue(process.env[envKey])) {
        return process.env[envKey];
    }
    if (fallbackFromFile && !isMaskedSecretValue(fallbackFromFile)) {
        return fallbackFromFile;
    }
    return '';
}

function isManagedSecretKey(key) {
    return Object.prototype.hasOwnProperty.call(SECRET_KEY_ENV_MAP, key);
}

function updateManagedSecret(settingKey, newValue) {
    if (!isManagedSecretKey(settingKey)) return false;
    if (isMaskedSecretValue(newValue)) return false;

    const store = { ...loadManagedSecrets() };
    const cleanVal = newValue === null || newValue === undefined ? '' : String(newValue);
    store[settingKey] = cleanVal;
    saveManagedSecrets(store);

    const envKey = SECRET_KEY_ENV_MAP[settingKey];
    if (envKey && cleanVal !== '') {
        syncSecretsToEnvFile({ [envKey]: cleanVal });
    } else if (envKey && cleanVal === '') {
        delete process.env[envKey];
    }
    return true;
}

/**
 * Extract secrets from a candidate settings object (e.g. before writing settings.json),
 * persist real secret updates to managed storage/.env, and return a sanitized copy
 * safe for writing to settings.json (no plaintext secrets, no admin_username/admin_password).
 */
function extractAndSanitizeSettingsForDisk(candidateSettings) {
    const clone = JSON.parse(JSON.stringify(candidateSettings || {}));
    const store = { ...loadManagedSecrets() };
    const envUpdates = {};
    let storeModified = false;

    for (const depKey of DEPRECATED_ADMIN_SETTING_KEYS) {
        if (Object.prototype.hasOwnProperty.call(clone, depKey)) {
            delete clone[depKey];
        }
    }

    for (const [settingKey, envKey] of Object.entries(SECRET_KEY_ENV_MAP)) {
        const val = getNestedValue(clone, settingKey);
        if (typeof val === 'string' && val.trim() !== '' && !isMaskedSecretValue(val)) {
            if (store[settingKey] !== val) {
                store[settingKey] = val;
                storeModified = true;
            }
            envUpdates[envKey] = val;
        }
        // Always remove payment_gateway secret keys completely from settings.json, and blank other managed secrets
        if (val !== undefined) {
            if (settingKey.startsWith('payment_gateway.')) {
                const parts = settingKey.split('.');
                const parentObj = clone?.payment_gateway?.[parts[1]];
                if (parentObj && typeof parentObj === 'object') {
                    delete parentObj[parts[2]];
                }
            } else {
                setNestedValue(clone, settingKey, '');
            }
        }
    }

    if (storeModified) {
        saveManagedSecrets(store);
    }
    if (Object.keys(envUpdates).length > 0) {
        syncSecretsToEnvFile(envUpdates);
    }

    return clone;
}

/**
 * Overlay resolved secrets onto a parsed settings.json object for internal server runtime use.
 */
function overlaySecretsForRuntime(rawSettings) {
    const runtime = JSON.parse(JSON.stringify(rawSettings || {}));
    for (const depKey of DEPRECATED_ADMIN_SETTING_KEYS) {
        delete runtime[depKey];
    }
    for (const settingKey of Object.keys(SECRET_KEY_ENV_MAP)) {
        const fileVal = getNestedValue(runtime, settingKey);
        const resolved = resolveSecret(settingKey, typeof fileVal === 'string' ? fileVal : '');
        if (resolved !== '' || fileVal !== undefined) {
            setNestedValue(runtime, settingKey, resolved);
        }
    }
    return runtime;
}

/**
 * Mask all secrets for safe frontend display / JSON API delivery.
 */
function maskSettingsForFrontend(settingsObj) {
    const out = JSON.parse(JSON.stringify(settingsObj || {}));
    for (const depKey of DEPRECATED_ADMIN_SETTING_KEYS) {
        delete out[depKey];
    }
    for (const settingKey of Object.keys(SECRET_KEY_ENV_MAP)) {
        const current = getNestedValue(out, settingKey);
        const resolved = resolveSecret(settingKey, typeof current === 'string' ? current : '');
        if (resolved && String(resolved).trim() !== '') {
            setNestedValue(out, settingKey, MASK_PLACEHOLDER);
        } else if (current !== undefined) {
            setNestedValue(out, settingKey, '');
        }
    }
    return out;
}

/**
 * One-time idempotent migration on startup: moves plaintext secrets out of settings.json
 * into data/.managed-secrets.json + .env and removes admin_username/admin_password from settings.json.
 */
function ensureMigratedOnce() {
    if (migrationDone) return;
    migrationDone = true;
    try {
        if (!fs.existsSync(SETTINGS_PATH)) return;
        const rawText = fs.readFileSync(SETTINGS_PATH, 'utf8');
        const parsed = JSON.parse(rawText);

        let needsDiskCleanup = false;
        for (const depKey of DEPRECATED_ADMIN_SETTING_KEYS) {
            if (Object.prototype.hasOwnProperty.call(parsed, depKey)) {
                needsDiskCleanup = true;
            }
        }
        for (const settingKey of Object.keys(SECRET_KEY_ENV_MAP)) {
            const v = getNestedValue(parsed, settingKey);
            if (typeof v === 'string' && v.trim() !== '') {
                needsDiskCleanup = true;
            }
            if (settingKey.startsWith('payment_gateway.') && v !== undefined) {
                needsDiskCleanup = true;
            }
        }

        if (needsDiskCleanup) {
            const sanitized = extractAndSanitizeSettingsForDisk(parsed);
            fs.writeFileSync(SETTINGS_PATH, JSON.stringify(sanitized, null, 2), 'utf8');
        }
    } catch (err) {
        console.error('[SECRET-MANAGER] Migration warning:', err.message);
    }
}

module.exports = {
    SECRET_KEY_ENV_MAP,
    DEPRECATED_ADMIN_SETTING_KEYS,
    MASK_PLACEHOLDER,
    isMaskedSecretValue,
    isManagedSecretKey,
    resolveSecret,
    updateManagedSecret,
    extractAndSanitizeSettingsForDisk,
    overlaySecretsForRuntime,
    maskSettingsForFrontend,
    ensureMigratedOnce
};
