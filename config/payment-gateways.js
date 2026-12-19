const fs = require('fs');
const path = require('path');
const axios = require('axios');
const envFileService = require('../services/envFileService');
const logger = require('./logger');

const SETTINGS_PATH = path.resolve(process.cwd(), 'settings.json');
const MASK_PLACEHOLDER = '••••••••';

/**
 * Canonical definitions for all supported Payment Gateways.
 * Secrets are stored EXCLUSIVELY in .env (never in settings.json or DB).
 * Non-secret operational state (enabled, active, base_url, last_test) lives in settings.json.
 */
const GATEWAY_DEFINITIONS = {
    tripay: {
        id: 'tripay',
        name: 'Tripay',
        description: 'Payment Gateway Indonesia — QRIS, Virtual Account, E-Wallet, dan Retail.',
        logoIcon: 'bi-lightning-charge-fill',
        accentColor: '#6366f1',
        webhookPath: '/payment/webhook/tripay',
        fields: [
            { name: 'mode', label: 'Mode Environment', type: 'select', options: ['sandbox', 'production'], envKey: 'TRIPAY_MODE', secret: false, required: true },
            { name: 'merchant_code', label: 'Merchant Code', type: 'text', envKey: 'TRIPAY_MERCHANT_CODE', secret: false, required: true, placeholder: 'Contoh: T12345' },
            { name: 'api_key', label: 'API Key', type: 'password', envKey: 'TRIPAY_API_KEY', secret: true, required: true, placeholder: 'DEV-... atau live API key' },
            { name: 'private_key', label: 'Private Key', type: 'password', envKey: 'TRIPAY_PRIVATE_KEY', secret: true, required: true, placeholder: 'Private Key untuk signature' },
            { name: 'base_url', label: 'Base URL Callback (Opsional)', type: 'url', envKey: null, secret: false, required: false, placeholder: 'https://billing.domainanda.com' }
        ]
    },
    midtrans: {
        id: 'midtrans',
        name: 'Midtrans',
        description: 'Snap Payment Gateway (GoTo Financial) — Kartu Kredit, VA, GoPay, QRIS.',
        logoIcon: 'bi-shield-lock-fill',
        accentColor: '#0ea5e9',
        webhookPath: '/payment/webhook/midtrans',
        fields: [
            { name: 'mode', label: 'Mode Environment', type: 'select', options: ['sandbox', 'production'], envKey: 'MIDTRANS_MODE', secret: false, required: true },
            { name: 'merchant_id', label: 'Merchant ID (Opsional)', type: 'text', envKey: 'MIDTRANS_MERCHANT_ID', secret: false, required: false, placeholder: 'Contoh: G123456789' },
            { name: 'server_key', label: 'Server Key', type: 'password', envKey: 'MIDTRANS_SERVER_KEY', secret: true, required: true, placeholder: 'SB-Mid-server-... atau Mid-server-...' },
            { name: 'client_key', label: 'Client Key', type: 'password', envKey: 'MIDTRANS_CLIENT_KEY', secret: true, required: true, placeholder: 'SB-Mid-client-... atau Mid-client-...' },
            { name: 'base_url', label: 'Base URL Callback (Opsional)', type: 'url', envKey: null, secret: false, required: false, placeholder: 'https://billing.domainanda.com' }
        ]
    },
    xendit: {
        id: 'xendit',
        name: 'Xendit',
        description: 'Payment Infrastructure Asia Tenggara — Invoice, VA, E-Wallet, QRIS.',
        logoIcon: 'bi-credit-card-2-front-fill',
        accentColor: '#10b981',
        webhookPath: '/payment/webhook/xendit',
        fields: [
            { name: 'mode', label: 'Mode Environment', type: 'select', options: ['sandbox', 'production'], envKey: 'XENDIT_MODE', secret: false, required: true },
            { name: 'api_key', label: 'Secret Key (API Key)', type: 'password', envKey: 'XENDIT_API_KEY', secret: true, required: true, placeholder: 'xnd_development_... atau xnd_production_...' },
            { name: 'public_key', label: 'Public Key (Opsional)', type: 'password', envKey: 'XENDIT_PUBLIC_KEY', secret: true, required: false, placeholder: 'xnd_public_...' },
            { name: 'callback_token', label: 'Webhook Verification Token', type: 'password', envKey: 'XENDIT_CALLBACK_TOKEN', secret: true, required: true, placeholder: 'Token verifikasi callback Xendit' },
            { name: 'base_url', label: 'Base URL Callback (Opsional)', type: 'url', envKey: null, secret: false, required: false, placeholder: 'https://billing.domainanda.com' }
        ]
    }
};

const SUPPORTED_PROVIDERS = Object.keys(GATEWAY_DEFINITIONS);
const SECRET_KEYS_TO_STRIP = new Set(['api_key', 'private_key', 'server_key', 'client_key', 'callback_token', 'public_key']);

function isMaskedValue(val) {
    if (typeof val !== 'string') return false;
    const t = val.trim();
    if (!t) return false;
    return t === MASK_PLACEHOLDER || t === '[REDACTED]' || /^[•*]{4,}/.test(t);
}

function maskSecretForDisplay(secret) {
    const s = String(secret || '').trim();
    if (!s) return '';
    if (s.length <= 6) return MASK_PLACEHOLDER;
    return `${MASK_PLACEHOLDER}${s.slice(-4)}`;
}

function readRawSettingsJson(settingsPath = SETTINGS_PATH) {
    try {
        if (!fs.existsSync(settingsPath)) return {};
        return JSON.parse(fs.readFileSync(settingsPath, 'utf8')) || {};
    } catch (_) {
        return {};
    }
}

function writeRawSettingsJson(obj, settingsPath = SETTINGS_PATH) {
    // Strip all payment gateway secret keys before persisting settings.json
    if (obj && obj.payment_gateway && typeof obj.payment_gateway === 'object') {
        for (const p of SUPPORTED_PROVIDERS) {
            if (obj.payment_gateway[p] && typeof obj.payment_gateway[p] === 'object') {
                for (const sk of SECRET_KEYS_TO_STRIP) {
                    delete obj.payment_gateway[p][sk];
                }
            }
        }
    }
    const tmp = `${settingsPath}.tmp.${process.pid}.${Date.now()}`;
    fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), 'utf8');
    fs.renameSync(tmp, settingsPath);
    // Clear settingsManager cache so other modules see updated non-secret settings
    try {
        const { clearSettingsCache } = require('./settingsManager');
        if (typeof clearSettingsCache === 'function') clearSettingsCache();
    } catch (_) {}
}

/**
 * Read current .env values (disk .env takes precedence over stale process.env
 * so multi-worker / PM2 instances always see credentials newly saved from the web UI).
 */
function readEnvValues(options = {}) {
    let diskEnv = {};
    try {
        diskEnv = envFileService.readEnvFile(options.envPath);
    } catch (_) {
        diskEnv = {};
    }
    if (options.envPath) {
        return diskEnv;
    }
    const merged = { ...diskEnv };
    for (const key of envFileService.ALLOWED_PAYMENT_ENV_KEYS) {
        if (Object.prototype.hasOwnProperty.call(diskEnv, key)) {
            merged[key] = diskEnv[key];
        } else if (process.env[key] !== undefined) {
            merged[key] = process.env[key];
        }
    }
    return merged;
}

/**
 * Reload payment gateway environment variables from disk .env into process.env
 * (useful for workers, schedulers, or after external updates).
 */
function reloadEnvFromDisk(options = {}) {
    const diskEnv = envFileService.readEnvFile(options.envPath);
    if (!options.envPath) {
        for (const key of envFileService.ALLOWED_PAYMENT_ENV_KEYS) {
            if (Object.prototype.hasOwnProperty.call(diskEnv, key)) {
                process.env[key] = diskEnv[key];
            }
        }
    }
    return diskEnv;
}

/**
 * Get full runtime configuration for a single provider (INCLUDES SECRETS — SERVER SIDE ONLY!).
 * Secrets come EXCLUSIVELY from .env / process.env. Never falls back to settings.json for secrets.
 */
function getProviderConfig(providerId, options = {}) {
    const id = String(providerId || '').toLowerCase();
    const def = GATEWAY_DEFINITIONS[id];
    if (!def) return null;

    const env = readEnvValues(options);
    const settings = readRawSettingsJson(options.settingsPath);
    const pgMeta = (settings.payment_gateway && settings.payment_gateway[id]) || {};

    const config = {
        id,
        enabled: Boolean(pgMeta.enabled),
        base_url: String(pgMeta.base_url || '').trim(),
        last_test: pgMeta.last_test || null
    };

    for (const field of def.fields) {
        if (field.envKey) {
            let val = env[field.envKey] !== undefined ? String(env[field.envKey]).trim() : '';
            // Fallback for non-secret mode & merchant_code/merchant_id only (NEVER for secrets!)
            if (!val && !field.secret) {
                if (field.name === 'mode') {
                    val = pgMeta.production === true ? 'production' : 'sandbox';
                } else if (pgMeta[field.name]) {
                    val = String(pgMeta[field.name]).trim();
                }
            }
            config[field.name] = val;
        }
    }

    // Normalize mode & production boolean for adapter compatibility
    const mode = config.mode === 'production' ? 'production' : 'sandbox';
    config.mode = mode;
    config.production = mode === 'production';

    return config;
}

/**
 * Validate provider configuration completeness and format.
 */
function validateProviderConfig(providerId, config) {
    const id = String(providerId || '').toLowerCase();
    const def = GATEWAY_DEFINITIONS[id];
    if (!def) {
        return { valid: false, configured: false, missingFields: [], errors: ['Provider tidak dikenali.'] };
    }

    const missingFields = [];
    const errors = [];

    for (const field of def.fields) {
        const val = String(config[field.name] ?? '').trim();
        if (field.required && !val) {
            missingFields.push(field.name);
            errors.push(`${field.label} wajib diisi.`);
        }
    }

    if (config.mode && !['sandbox', 'production'].includes(config.mode)) {
        errors.push('Mode harus bernilai "sandbox" atau "production".');
    }

    if (config.base_url && !/^https?:\/\/.+/i.test(config.base_url)) {
        errors.push('Base URL callback harus diawali dengan http:// atau https://.');
    }

    // Provider-specific format validation
    if (id === 'xendit' && config.api_key && !config.api_key.startsWith('xnd_')) {
        errors.push('Xendit Secret Key harus diawali dengan "xnd_".');
    }

    return {
        valid: errors.length === 0,
        configured: missingFields.length === 0 && errors.length === 0,
        missingFields,
        errors
    };
}

/**
 * Get active primary gateway ID from non-secret operational settings.
 */
function getActiveGatewayId(options = {}) {
    const settings = readRawSettingsJson(options.settingsPath);
    const active = settings.payment_gateway && settings.payment_gateway.active;
    return SUPPORTED_PROVIDERS.includes(active) ? active : null;
}

/**
 * Return safe, frontend-ready status & masked config for all providers.
 * NEVER includes raw secret values!
 */
function getAllProvidersPublicStatus(options = {}) {
    const activeId = getActiveGatewayId(options);
    const settings = readRawSettingsJson(options.settingsPath);
    const appBase = String(process.env.APP_URL || '').replace(/\/+$/, '') ||
        `http://${settings.server_host || 'localhost'}${settings.server_port ? ':' + settings.server_port : ''}`;

    const providers = {};
    for (const id of SUPPORTED_PROVIDERS) {
        const def = GATEWAY_DEFINITIONS[id];
        const cfg = getProviderConfig(id, options);
        const validation = validateProviderConfig(id, cfg);

        const fields = def.fields.map((f) => {
            const rawVal = String(cfg[f.name] ?? '');
            return {
                name: f.name,
                label: f.label,
                type: f.type,
                options: f.options || null,
                secret: f.secret,
                required: f.required,
                placeholder: f.placeholder || '',
                envKey: f.envKey,
                isSet: rawVal.length > 0,
                value: f.secret ? '' : rawVal,
                maskedValue: f.secret ? maskSecretForDisplay(rawVal) : ''
            };
        });

        let configStatus = 'incomplete';
        if (validation.configured) {
            configStatus = cfg.enabled ? 'ready' : 'configured_inactive';
        }

        providers[id] = {
            id: def.id,
            name: def.name,
            description: def.description,
            logoIcon: def.logoIcon,
            accentColor: def.accentColor,
            enabled: cfg.enabled,
            isPrimary: activeId === id && cfg.enabled,
            mode: cfg.mode,
            production: cfg.production,
            configured: validation.configured,
            missingFields: validation.missingFields,
            validationErrors: validation.errors,
            configStatus,
            lastTest: cfg.last_test || null,
            webhookUrl: `${(cfg.base_url || appBase).replace(/\/+$/, '')}${def.webhookPath}`,
            fields
        };
    }

    return {
        activeGateway: activeId,
        providers
    };
}

/**
 * Save provider configuration: secrets & env fields -> .env (atomically),
 * non-secret operational settings -> settings.json (with all secrets stripped).
 */
async function saveProviderConfig(providerId, input = {}, options = {}) {
    const id = String(providerId || '').toLowerCase();
    const def = GATEWAY_DEFINITIONS[id];
    if (!def) {
        throw new Error(`Provider "${providerId}" tidak didukung.`);
    }

    const currentCfg = getProviderConfig(id, options);
    const clearSecrets = new Set(Array.isArray(input.clear_secrets) ? input.clear_secrets : []);
    const nextCfg = { ...currentCfg };
    const envUpdates = {};

    for (const field of def.fields) {
        const incoming = input[field.name];
        if (field.secret) {
            if (clearSecrets.has(field.name)) {
                nextCfg[field.name] = '';
                envUpdates[field.envKey] = '';
            } else if (incoming !== undefined && incoming !== null) {
                const str = String(incoming).trim();
                // Empty string or masked placeholder preserves existing secret!
                if (str !== '' && !isMaskedValue(str)) {
                    nextCfg[field.name] = str;
                    envUpdates[field.envKey] = str;
                }
            }
        } else if (incoming !== undefined && incoming !== null) {
            const str = String(incoming).trim();
            nextCfg[field.name] = str;
            if (field.envKey) {
                envUpdates[field.envKey] = str;
            }
        }
    }

    nextCfg.mode = nextCfg.mode === 'production' ? 'production' : 'sandbox';
    nextCfg.production = nextCfg.mode === 'production';
    envUpdates[def.fields.find((f) => f.name === 'mode').envKey] = nextCfg.mode;

    // Validate format of provided fields (allow partial save if gateway is disabled,
    // but block invalid URLs or malformed keys!)
    const formatErrors = [];
    if (nextCfg.base_url && !/^https?:\/\/.+/i.test(nextCfg.base_url)) {
        formatErrors.push('Base URL callback harus diawali dengan http:// atau https://.');
    }
    if (id === 'xendit' && nextCfg.api_key && !nextCfg.api_key.startsWith('xnd_')) {
        formatErrors.push('Xendit Secret Key harus diawali dengan "xnd_".');
    }
    if (formatErrors.length > 0) {
        const err = new Error(formatErrors.join(' '));
        err.statusCode = 400;
        err.errors = formatErrors;
        throw err;
    }

    // 1. Write .env atomically FIRST (if this fails, nothing changes!)
    const envResult = await envFileService.updatePaymentEnvVars(envUpdates, {
        envPath: options.envPath,
        backupDir: options.backupDir
    });

    // 2. Check completeness after save; if now incomplete, auto-disable to stay safe
    const validation = validateProviderConfig(id, nextCfg);
    const settings = readRawSettingsJson(options.settingsPath);
    settings.payment_gateway = settings.payment_gateway || {};
    const prevMeta = settings.payment_gateway[id] || {};
    const nextEnabled = validation.configured ? Boolean(prevMeta.enabled) : false;

    settings.payment_gateway[id] = {
        enabled: nextEnabled,
        production: nextCfg.production,
        base_url: nextCfg.base_url || '',
        last_test: prevMeta.last_test || null
    };
    if (!nextEnabled && settings.payment_gateway.active === id) {
        settings.payment_gateway.active = null;
    }

    writeRawSettingsJson(settings, options.settingsPath);

    return {
        provider: id,
        updatedEnvKeys: envResult.updatedKeys,
        configured: validation.configured,
        missingFields: validation.missingFields,
        enabled: nextEnabled,
        statusLabel: validation.configured ? 'Configuration Saved' : 'Configuration Incomplete'
    };
}

/**
 * Explicitly clear all secrets for a provider (and deactivate it).
 */
async function clearProviderSecrets(providerId, options = {}) {
    const id = String(providerId || '').toLowerCase();
    const def = GATEWAY_DEFINITIONS[id];
    if (!def) throw new Error(`Provider "${providerId}" tidak didukung.`);

    const secretFieldNames = def.fields.filter((f) => f.secret).map((f) => f.name);
    return saveProviderConfig(id, { clear_secrets: secretFieldNames }, options);
}

/**
 * Enable or disable a provider. Refuses enabling if required credentials are missing!
 */
function setProviderEnabled(providerId, enabled, options = {}) {
    const id = String(providerId || '').toLowerCase();
    if (!GATEWAY_DEFINITIONS[id]) {
        const err = new Error(`Provider "${providerId}" tidak didukung.`);
        err.statusCode = 400;
        throw err;
    }

    const cfg = getProviderConfig(id, options);
    const validation = validateProviderConfig(id, cfg);
    const wantEnabled = Boolean(enabled);

    if (wantEnabled && !validation.configured) {
        const err = new Error(`Gateway ${GATEWAY_DEFINITIONS[id].name} belum dapat diaktifkan karena konfigurasi wajib belum lengkap: ${validation.errors.join(' ')}`);
        err.statusCode = 400;
        err.code = 'CONFIGURATION_INCOMPLETE';
        throw err;
    }

    const settings = readRawSettingsJson(options.settingsPath);
    settings.payment_gateway = settings.payment_gateway || {};
    const prevMeta = settings.payment_gateway[id] || {};

    settings.payment_gateway[id] = {
        enabled: wantEnabled,
        production: cfg.production,
        base_url: cfg.base_url || '',
        last_test: prevMeta.last_test || null
    };

    if (wantEnabled && !settings.payment_gateway.active) {
        settings.payment_gateway.active = id;
    } else if (!wantEnabled && settings.payment_gateway.active === id) {
        // Switch active to another enabled gateway if any, otherwise null
        const fallback = SUPPORTED_PROVIDERS.find((p) => p !== id && settings.payment_gateway[p]?.enabled);
        settings.payment_gateway.active = fallback || null;
    }

    writeRawSettingsJson(settings, options.settingsPath);
    return {
        provider: id,
        enabled: wantEnabled,
        activeGateway: settings.payment_gateway.active
    };
}

/**
 * Set primary active gateway (must already be configured and enabled).
 */
function setPrimaryGateway(providerId, options = {}) {
    const id = String(providerId || '').toLowerCase();
    if (!GATEWAY_DEFINITIONS[id]) {
        const err = new Error(`Provider "${providerId}" tidak didukung.`);
        err.statusCode = 400;
        throw err;
    }

    const cfg = getProviderConfig(id, options);
    const validation = validateProviderConfig(id, cfg);
    if (!validation.configured) {
        const err = new Error(`Gateway ${GATEWAY_DEFINITIONS[id].name} belum lengkap konfigurasinya.`);
        err.statusCode = 400;
        throw err;
    }

    const settings = readRawSettingsJson(options.settingsPath);
    settings.payment_gateway = settings.payment_gateway || {};
    const prevMeta = settings.payment_gateway[id] || {};
    settings.payment_gateway[id] = {
        enabled: true,
        production: cfg.production,
        base_url: cfg.base_url || '',
        last_test: prevMeta.last_test || null
    };
    settings.payment_gateway.active = id;
    writeRawSettingsJson(settings, options.settingsPath);

    return { activeGateway: id };
}

/**
 * Official read-only Test Connection per provider (NEVER creates a production transaction).
 */
async function testProviderConnection(providerId, options = {}) {
    const id = String(providerId || '').toLowerCase();
    const def = GATEWAY_DEFINITIONS[id];
    if (!def) {
        const err = new Error(`Provider "${providerId}" tidak didukung.`);
        err.statusCode = 400;
        throw err;
    }

    // Pastikan membaca konfigurasi terbaru dari .env di disk sebelum test koneksi
    try { reloadEnvFromDisk(options); } catch (_) {}

    const cfg = getProviderConfig(id, options);
    const validation = validateProviderConfig(id, cfg);
    const startedAt = Date.now();

    if (!validation.configured) {
        const failResult = {
            success: false,
            status: 'invalid',
            statusLabel: 'Configuration Invalid',
            mode: cfg.mode,
            message: `Konfigurasi belum lengkap: ${validation.errors.join(' ')}`,
            tested_at: new Date().toISOString(),
            latency_ms: Date.now() - startedAt
        };
        persistLastTestResult(id, failResult, options);
        return failResult;
    }

    let result;
    try {
        if (id === 'tripay') {
            const baseUrl = cfg.production ? 'https://tripay.co.id/api' : 'https://tripay.co.id/api-sandbox';
            const resp = await axios.get(`${baseUrl}/merchant/payment-channel`, {
                headers: { Authorization: `Bearer ${cfg.api_key}` },
                timeout: 10000,
                validateStatus: () => true
            });
            if (resp.status === 200 && resp.data && resp.data.success) {
                const count = Array.isArray(resp.data.data) ? resp.data.data.filter((c) => c.active).length : 0;
                result = {
                    success: true,
                    status: 'connected',
                    statusLabel: 'Gateway Ready',
                    mode: cfg.mode,
                    message: `Terhubung ke Tripay (${cfg.mode}). Ditemukan ${count} channel pembayaran aktif.`
                };
            } else {
                const msg = resp.data?.message || `HTTP ${resp.status}`;
                let hint = '';
                if (cfg.production && /^DEV-/i.test(cfg.api_key)) {
                    hint = ' (API Key diawali "DEV-" adalah kunci Sandbox, ubah Mode ke Sandbox atau gunakan API Key Production)';
                } else if (!cfg.production && cfg.api_key && !/^DEV-/i.test(cfg.api_key)) {
                    hint = ' (API Key tidak diawali "DEV-" — jika ini kunci Live, ubah Mode ke Production)';
                }
                result = {
                    success: false,
                    status: 'failed',
                    statusLabel: 'Connection Failed',
                    mode: cfg.mode,
                    message: `Tripay menolak kredensial atau request (${msg}).${hint}`
                };
            }
        } else if (id === 'midtrans') {
            // Official read-only status endpoint: 404 = Auth valid (order doesn't exist), 401 = Invalid Server Key
            const apiBase = cfg.production ? 'https://api.midtrans.com' : 'https://api.sandbox.midtrans.com';
            const authHeader = 'Basic ' + Buffer.from(`${cfg.server_key}:`).toString('base64');
            const resp = await axios.get(`${apiBase}/v2/__mtb_conn_check__/status`, {
                headers: { Authorization: authHeader, Accept: 'application/json' },
                timeout: 10000,
                validateStatus: () => true
            });
            const statusCode = String(resp.data?.status_code || resp.status);
            if (resp.status === 404 || statusCode === '404' || resp.status === 200) {
                result = {
                    success: true,
                    status: 'connected',
                    statusLabel: 'Gateway Ready',
                    mode: cfg.mode,
                    message: `Autentikasi Server Key Midtrans (${cfg.mode}) valid dan terhubung.`
                };
            } else if (resp.status === 401 || statusCode === '401') {
                result = {
                    success: false,
                    status: 'failed',
                    statusLabel: 'Connection Failed',
                    mode: cfg.mode,
                    message: `Server Key Midtrans tidak valid atau tidak sesuai dengan mode ${cfg.mode}.`
                };
            } else {
                result = {
                    success: false,
                    status: 'failed',
                    statusLabel: 'Connection Failed',
                    mode: cfg.mode,
                    message: `Midtrans mengembalikan status ${resp.status}: ${resp.data?.status_message || 'Unknown error'}.`
                };
            }
        } else if (id === 'xendit') {
            // Official read-only /balance endpoint
            const authHeader = 'Basic ' + Buffer.from(`${cfg.api_key}:`).toString('base64');
            const resp = await axios.get('https://api.xendit.co/balance', {
                headers: { Authorization: authHeader, Accept: 'application/json' },
                timeout: 10000,
                validateStatus: () => true
            });
            if (resp.status === 200) {
                result = {
                    success: true,
                    status: 'connected',
                    statusLabel: 'Gateway Ready',
                    mode: cfg.mode,
                    message: `Terhubung ke Xendit (${cfg.mode}). Secret Key valid.`
                };
            } else if (resp.status === 401 || resp.status === 403) {
                result = {
                    success: false,
                    status: 'failed',
                    statusLabel: 'Connection Failed',
                    mode: cfg.mode,
                    message: `Secret Key Xendit ditolak (${resp.data?.message || 'Unauthorized'}).`
                };
            } else {
                result = {
                    success: false,
                    status: 'failed',
                    statusLabel: 'Connection Failed',
                    mode: cfg.mode,
                    message: `Xendit mengembalikan HTTP ${resp.status}: ${resp.data?.message || 'Error'}.`
                };
            }
        }
    } catch (netErr) {
        result = {
            success: false,
            status: 'failed',
            statusLabel: 'Connection Failed',
            mode: cfg.mode,
            message: `Gagal menghubungi server ${def.name}: ${netErr.code || netErr.message}`
        };
    }

    result.tested_at = new Date().toISOString();
    result.latency_ms = Date.now() - startedAt;
    persistLastTestResult(id, result, options);
    return result;
}

function persistLastTestResult(providerId, testResult, options = {}) {
    try {
        const settings = readRawSettingsJson(options.settingsPath);
        settings.payment_gateway = settings.payment_gateway || {};
        settings.payment_gateway[providerId] = {
            ...(settings.payment_gateway[providerId] || {}),
            last_test: {
                success: Boolean(testResult.success),
                status: testResult.status,
                statusLabel: testResult.statusLabel,
                mode: testResult.mode,
                message: testResult.message,
                tested_at: testResult.tested_at,
                latency_ms: testResult.latency_ms
            }
        };
        writeRawSettingsJson(settings, options.settingsPath);
    } catch (err) {
        logger.warn(`[PAYMENT-GW] Could not persist last_test for ${providerId}: ${err.message}`);
    }
}

/**
 * Strip legacy secret keys from settings.json (keeps non-secret enabled/active/base_url/last_test).
 */
function stripPaymentSecretsFromSettingsJson(options = {}) {
    const settingsPath = options.settingsPath || SETTINGS_PATH;
    const settings = readRawSettingsJson(settingsPath);
    if (!settings.payment_gateway || typeof settings.payment_gateway !== 'object') return false;

    let stripped = false;
    for (const id of SUPPORTED_PROVIDERS) {
        const pg = settings.payment_gateway[id];
        if (!pg || typeof pg !== 'object') continue;
        for (const sk of SECRET_KEYS_TO_STRIP) {
            if (Object.prototype.hasOwnProperty.call(pg, sk)) {
                delete pg[sk];
                stripped = true;
            }
        }
    }
    if (stripped) {
        writeRawSettingsJson(settings, settingsPath);
    }
    return stripped;
}

module.exports = {
    GATEWAY_DEFINITIONS,
    SUPPORTED_PROVIDERS,
    MASK_PLACEHOLDER,
    isMaskedValue,
    maskSecretForDisplay,
    reloadEnvFromDisk,
    getProviderConfig,
    validateProviderConfig,
    getActiveGatewayId,
    getAllProvidersPublicStatus,
    saveProviderConfig,
    clearProviderSecrets,
    setProviderEnabled,
    setPrimaryGateway,
    testProviderConnection,
    stripPaymentSecretsFromSettingsJson
};
