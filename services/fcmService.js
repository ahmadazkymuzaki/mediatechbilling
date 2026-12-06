const { initializeApp, cert, getApps, deleteApp } = require('firebase-admin/app');
const { getMessaging } = require('firebase-admin/messaging');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const logger = require('../config/logger');

const FCM_DIR = path.resolve(__dirname, '../fcm');
const SERVICE_ACCOUNT_PATH = path.join(FCM_DIR, 'service-account.json');
const GOOGLE_SERVICES_PATH = path.join(FCM_DIR, 'google-services.json');
const FCM_BACKUP_DIR = path.resolve(__dirname, '../backups/fcm');

const REQUIRED_SERVICE_ACCOUNT_FIELDS = [
    'type',
    'project_id',
    'private_key_id',
    'private_key',
    'client_email',
    'client_id',
    'auth_uri',
    'token_uri'
];

const ERROR_MESSAGES = {
    INVALID_JSON: 'File bukan format JSON yang valid.',
    INVALID_SERVICE_ACCOUNT: 'Struktur Service Account JSON tidak lengkap atau bukan tipe service_account.',
    PRIVATE_KEY_INVALID: 'Format private_key (PEM) tidak valid atau rusak.',
    FIREBASE_PROJECT_MISMATCH: 'Project ID pada Service Account tidak cocok dengan google-services.json.',
    FIREBASE_INITIALIZATION_FAILED: 'Firebase Admin SDK gagal menginisialisasi kredensial.',
    FILE_PERMISSION_DENIED: 'Izin baca/tulis direktori fcm/ ditolak oleh sistem operasi.',
    FILE_STORAGE_FAILED: 'Gagal menyimpan file kredensial secara atomik ke disk.',
    FIREBASE_SDK_ERROR: 'Terjadi kesalahan internal pada Firebase Admin SDK.',
    FCM_SEND_FAILED: 'Gagal mengirim notifikasi melalui Google FCM.'
};

let isInitialized = false;
let activeProjectId = null;
let activeClientEmail = null;
let lastInitError = null;
let initializedAt = null;

function createFcmError(code, detail) {
    const err = new Error(detail || ERROR_MESSAGES[code] || 'Kesalahan Firebase FCM.');
    err.code = code;
    return err;
}

/**
 * Read expected project_id from fcm/google-services.json if present.
 */
function getExpectedProjectId() {
    try {
        if (!fs.existsSync(GOOGLE_SERVICES_PATH)) return null;
        const gs = JSON.parse(fs.readFileSync(GOOGLE_SERVICES_PATH, 'utf8'));
        return gs?.project_info?.project_id || null;
    } catch (_) {
        return null;
    }
}

/**
 * Parse and strictly validate a Firebase Service Account JSON string/buffer.
 * Handles UTF-8 BOM and double-escaped newline sequences in private_key.
 * NEVER logs private_key or full credential contents.
 */
function parseAndValidateServiceAccount(rawInput, { checkProjectMatch = false } = {}) {
    let text = Buffer.isBuffer(rawInput) ? rawInput.toString('utf8') : String(rawInput || '');
    // Strip UTF-8 BOM if present
    if (text.charCodeAt(0) === 0xFEFF) {
        text = text.slice(1);
    }
    text = text.trim();
    if (!text) {
        throw createFcmError('INVALID_JSON', 'File JSON kosong.');
    }

    let parsed;
    try {
        parsed = JSON.parse(text);
    } catch (parseErr) {
        throw createFcmError('INVALID_JSON', `JSON tidak dapat diparse: ${parseErr.message}`);
    }

    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw createFcmError('INVALID_SERVICE_ACCOUNT', 'Isi file harus berupa objek JSON Service Account.');
    }

    const missing = REQUIRED_SERVICE_ACCOUNT_FIELDS.filter(
        (field) => !parsed[field] || typeof parsed[field] !== 'string' || parsed[field].trim() === ''
    );
    if (missing.length > 0) {
        throw createFcmError(
            'INVALID_SERVICE_ACCOUNT',
            `Field wajib Service Account tidak lengkap: ${missing.join(', ')}.`
        );
    }

    if (parsed.type.trim() !== 'service_account') {
        throw createFcmError(
            'INVALID_SERVICE_ACCOUNT',
            `Field "type" harus bernilai "service_account" (ditemukan "${parsed.type}").`
        );
    }

    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(parsed.client_email.trim())) {
        throw createFcmError('INVALID_SERVICE_ACCOUNT', 'Format client_email tidak valid.');
    }

    // Normalize escaped newlines in private_key (handles \\n or \r\n)
    let normalizedKey = parsed.private_key
        .replace(/\\n/g, '\n')
        .replace(/\r\n/g, '\n')
        .trim();
    if (!normalizedKey.endsWith('\n')) normalizedKey += '\n';

    if (!normalizedKey.includes('-----BEGIN PRIVATE KEY-----') || !normalizedKey.includes('-----END PRIVATE KEY-----')) {
        throw createFcmError('PRIVATE_KEY_INVALID', 'private_key harus dalam format PEM PKCS#8 (BEGIN/END PRIVATE KEY).');
    }

    // Cryptographically verify the PEM private key using Node.js crypto
    try {
        crypto.createPrivateKey({ key: normalizedKey, format: 'pem' });
    } catch (keyErr) {
        throw createFcmError('PRIVATE_KEY_INVALID', `private_key PEM tidak valid: ${keyErr.message}`);
    }

    parsed.private_key = normalizedKey;

    if (checkProjectMatch) {
        const expectedProject = getExpectedProjectId();
        if (expectedProject && parsed.project_id.trim() !== expectedProject) {
            throw createFcmError(
                'FIREBASE_PROJECT_MISMATCH',
                `Project ID "${parsed.project_id}" tidak cocok dengan google-services.json ("${expectedProject}").`
            );
        }
    }

    return parsed;
}

/**
 * Test-initialize a temporary named Firebase Admin app to verify the SDK accepts the credential,
 * then immediately clean up the temporary app without disturbing the active default app.
 */
async function testCredentialWithSdk(serviceAccountObj) {
    const tempAppName = `__fcm_validate_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
    let tempApp = null;
    try {
        const cred = cert(serviceAccountObj);
        tempApp = initializeApp({ credential: cred, projectId: serviceAccountObj.project_id }, tempAppName);
        // Ensure getMessaging() accessor resolves cleanly
        getMessaging(tempApp);
        return true;
    } catch (sdkErr) {
        throw createFcmError('FIREBASE_INITIALIZATION_FAILED', `Firebase Admin SDK menolak kredensial: ${sdkErr.message}`);
    } finally {
        if (tempApp) {
            try { await deleteApp(tempApp); } catch (_) {}
        }
    }
}

/**
 * Backup existing service-account.json and atomically write the new validated JSON (mode 0o600).
 */
function atomicSaveServiceAccount(serviceAccountObj, targetPath = SERVICE_ACCOUNT_PATH) {
    const dir = path.dirname(targetPath);
    try {
        if (!fs.existsSync(dir)) {
            fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
        }
    } catch (mkdirErr) {
        const code = (mkdirErr.code === 'EACCES' || mkdirErr.code === 'EPERM') ? 'FILE_PERMISSION_DENIED' : 'FILE_STORAGE_FAILED';
        throw createFcmError(code, `Tidak dapat membuat direktori penyimpanan: ${mkdirErr.message}`);
    }

    // Backup existing credential before replacing
    if (fs.existsSync(targetPath)) {
        try {
            if (!fs.existsSync(FCM_BACKUP_DIR)) {
                fs.mkdirSync(FCM_BACKUP_DIR, { recursive: true, mode: 0o700 });
            }
            const ts = new Date().toISOString().replace(/[:.]/g, '-');
            const bakPath = path.join(FCM_BACKUP_DIR, `service-account.bak.${ts}.json`);
            fs.copyFileSync(targetPath, bakPath);
            try { fs.chmodSync(bakPath, 0o600); } catch (_) {}
        } catch (bakErr) {
            logger.warn(`[FCM] Non-fatal backup warning: ${bakErr.message}`);
        }
    }

    const tmpPath = `${targetPath}.tmp.${process.pid}.${crypto.randomBytes(6).toString('hex')}`;
    const payload = JSON.stringify(serviceAccountObj, null, 2) + '\n';
    try {
        fs.writeFileSync(tmpPath, payload, { encoding: 'utf8', mode: 0o600 });
        try { fs.chmodSync(tmpPath, 0o600); } catch (_) {}
        fs.renameSync(tmpPath, targetPath);
        try { fs.chmodSync(targetPath, 0o600); } catch (_) {}
    } catch (ioErr) {
        try { if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath); } catch (_) {}
        const code = (ioErr.code === 'EACCES' || ioErr.code === 'EPERM') ? 'FILE_PERMISSION_DENIED' : 'FILE_STORAGE_FAILED';
        throw createFcmError(code, `Gagal menyimpan service-account.json: ${ioErr.message}`);
    }
}

/**
 * Initialize (or reload) the default Firebase Admin SDK app from disk.
 */
let initChain = Promise.resolve();
function initializeFCM(opts = {}) {
    // Singleton guard: calls are serialized; an existing [DEFAULT] app is reused (no duplicate-app errors)
    const p = initChain.then(() => _initializeFCM(opts));
    initChain = p.catch(() => {});
    return p;
}

async function _initializeFCM({ forceReload = false } = {}) {
    try {
        if (!fs.existsSync(SERVICE_ACCOUNT_PATH)) {
            isInitialized = false;
            activeProjectId = null;
            activeClientEmail = null;
            lastInitError = null;
            console.warn('⚠️ Firebase service-account.json not found. Push notifications are disabled.');
            return { success: false, code: 'NOT_CONFIGURED', message: 'File service-account.json belum ditemukan.' };
        }

        const raw = fs.readFileSync(SERVICE_ACCOUNT_PATH, 'utf8');
        const parsed = parseAndValidateServiceAccount(raw, { checkProjectMatch: false });

        const existingApps = getApps().filter(Boolean);
        const defaultApp = existingApps.find((a) => a.name === '[DEFAULT]');

        if (defaultApp && forceReload) {
            await deleteApp(defaultApp);
        } else if (defaultApp && !forceReload) {
            isInitialized = true;
            activeProjectId = parsed.project_id;
            activeClientEmail = parsed.client_email;
            lastInitError = null;
            initializedAt = initializedAt || new Date().toISOString();
            return { success: true, projectId: activeProjectId, clientEmail: activeClientEmail };
        }

        initializeApp({
            credential: cert(parsed),
            projectId: parsed.project_id
        });

        isInitialized = true;
        activeProjectId = parsed.project_id;
        activeClientEmail = parsed.client_email;
        lastInitError = null;
        initializedAt = new Date().toISOString();
        console.log(`✅ Firebase Admin SDK initialized successfully (project: ${activeProjectId})`);
        return { success: true, projectId: activeProjectId, clientEmail: activeClientEmail };
    } catch (error) {
        const code = error.code && ERROR_MESSAGES[error.code]
            ? error.code
            : (error.code === 'EACCES' || error.code === 'EPERM' ? 'FILE_PERMISSION_DENIED' : 'FIREBASE_INITIALIZATION_FAILED');
        lastInitError = { code, message: error.message };
        // Keep previous state only if an existing default app is still alive
        const hasLiveApp = getApps().some((a) => a && a.name === '[DEFAULT]');
        isInitialized = hasLiveApp;
        logger.error(`❌ [FCM] Initialization error (${code}): ${error.message}`);
        return { success: false, code, message: error.message };
    }
}

// Initial startup attempt (non-blocking)
initializeFCM({ forceReload: false });

class FCMService {
    /**
     * Safe staged upload & activation:
     * 1. Validate JSON + PEM key in memory
     * 2. Test-initialize temporary Firebase SDK app
     * 3. Backup existing credential & atomic-write new credential (0o600)
     * 4. Reload active default Firebase app
     * If steps 1–3 fail, the existing active Firebase app and file remain completely untouched!
     */
    async uploadAndActivateServiceAccount(rawBuffer, options = {}) {
        // 1. Validate JSON & private key
        const parsed = parseAndValidateServiceAccount(rawBuffer, {
            checkProjectMatch: Boolean(options.strictProjectMatch)
        });

        // Warn (non-blocking unless strict) if google-services.json project differs
        const expectedProject = getExpectedProjectId();
        const projectMismatchWarning = (expectedProject && parsed.project_id !== expectedProject)
            ? `Peringatan: project_id (${parsed.project_id}) berbeda dengan google-services.json (${expectedProject}).`
            : null;

        // 2. Test credential in an isolated temporary Firebase app before touching disk or active app
        await testCredentialWithSdk(parsed);

        // 3. Atomic write with backup
        const targetPath = options.targetPath || SERVICE_ACCOUNT_PATH;
        atomicSaveServiceAccount(parsed, targetPath);

        // 4. Reload default Firebase app only when targeting live service-account.json
        if (!options.targetPath || path.resolve(options.targetPath) === SERVICE_ACCOUNT_PATH) {
            const initRes = await initializeFCM({ forceReload: true });
            if (!initRes.success) {
                throw createFcmError(initRes.code || 'FIREBASE_INITIALIZATION_FAILED', initRes.message);
            }
        }

        return {
            success: true,
            projectId: parsed.project_id,
            clientEmail: parsed.client_email,
            warning: projectMismatchWarning
        };
    }

    /**
     * Real credential verification: sends a Google FCM validate_only (dry-run) request.
     * Proves the service account authenticates against Google. Does NOT deliver a push.
     * A syntactically fake token yields an 'invalid token' error AFTER auth succeeded,
     * which is treated as credential-valid; auth errors are reported as failures.
     */
    async dryRunSend(token = 'dryrun:' + 'x'.repeat(140)) {
        if (!isInitialized) return { success: false, code: 'FIREBASE_INITIALIZATION_FAILED', message: 'FCM belum terinisialisasi' };
        try {
            const id = await getMessaging().send({ token, notification: { title: 'dry-run', body: 'dry-run' } }, true);
            return { success: true, credentialValid: true, messageId: id };
        } catch (error) {
            const c = String(error.code || '');
            const tokenProblem = ['messaging/invalid-argument', 'messaging/invalid-registration-token', 'messaging/registration-token-not-registered'].includes(c);
            if (tokenProblem) return { success: true, credentialValid: true, note: `Autentikasi OK (token uji ditolak: ${c})` };
            return { success: false, credentialValid: false, code: c || 'FCM_SEND_FAILED', message: error.message };
        }
    }

    /**
     * Convert all FCM data payload values to strings (strict Firebase Admin SDK requirement).
     */
    _stringifyDataPayload(dataObj = {}) {
        const out = {};
        if (!dataObj || typeof dataObj !== 'object') return out;
        for (const [k, v] of Object.entries(dataObj)) {
            if (v === undefined || v === null) continue;
            out[String(k)] = typeof v === 'string' ? v : JSON.stringify(v);
        }
        return out;
    }

    /**
     * Build unified Android + Notification + Data message envelope so both foreground & background
     * notifications render on high-importance channel without duplicates.
     */
    _buildMessageBase(payload = {}) {
        const title = String(payload.title || 'MediaTech Digital');
        const body = String(payload.body || '');
        const channelId = payload.channelId || 'sibango_fcm_notifications';
        const dataPayload = this._stringifyDataPayload({
            title,
            body,
            message: body,
            ...(payload.data || {})
        });

        return {
            notification: {
                title,
                body
            },
            data: dataPayload,
            android: {
                priority: 'high',
                ttl: 86400 * 1000, // 24h in ms
                notification: {
                    channelId,
                    sound: 'default',
                    defaultSound: true,
                    priority: 'high'
                }
            }
        };
    }

    async sendToToken(token, payload) {
        if (!isInitialized) return { success: false, code: 'FIREBASE_INITIALIZATION_FAILED', message: 'FCM belum terinisialisasi' };
        if (!token) return { success: false, code: 'FCM_SEND_FAILED', message: 'Device token tidak tersedia' };

        const message = {
            ...this._buildMessageBase(payload),
            token: token
        };

        try {
            const response = await getMessaging().send(message);
            return { success: true, response, messageId: response };
        } catch (error) {
            const errCode = String(error.code || 'unknown');
            logger.error(`[FCM] Send error (${errCode}): ${error.message}`);
            const isInvalid = (
                errCode === 'messaging/registration-token-not-registered' ||
                errCode === 'messaging/invalid-registration-token'
            );
            return {
                success: false,
                code: errCode,
                error: error.message,
                invalidToken: isInvalid
            };
        }
    }

    async sendToMultiple(tokens, payload) {
        if (!isInitialized) return { success: false, code: 'FIREBASE_INITIALIZATION_FAILED', message: 'FCM belum terinisialisasi' };
        if (!tokens || tokens.length === 0) return { success: false, code: 'FCM_SEND_FAILED', message: 'Tidak ada token tujuan' };

        const message = {
            ...this._buildMessageBase(payload),
            tokens: tokens
        };

        try {
            const response = await getMessaging().sendEachForMulticast(message);
            return { success: true, response };
        } catch (error) {
            const errCode = String(error.code || 'unknown');
            logger.error(`[FCM] Multicast error (${errCode}): ${error.message}`);
            return { success: false, code: errCode, error: error.message };
        }
    }

    async reInitialize() {
        const res = await initializeFCM({ forceReload: true });
        return res;
    }

    getStatus() {
        return {
            initialized: isInitialized,
            configured: fs.existsSync(SERVICE_ACCOUNT_PATH),
            projectId: activeProjectId,
            googleServicesProjectId: getExpectedProjectId(),
            clientEmail: activeClientEmail,
            initializedAt,
            lastError: lastInitError,
            appsCount: getApps().filter(Boolean).length
        };
    }

    // Exported for unit testing
    _parseAndValidateServiceAccount(raw, opts) {
        return parseAndValidateServiceAccount(raw, opts);
    }
}

module.exports = new FCMService();
