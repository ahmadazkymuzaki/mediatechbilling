/**
 * MediaTech Billing — Centralized Authentication Security & Anti-Brute Force Engine
 *
 * Implements Sections 1–17 of Global Security Hardening:
 * - Trusted Direct Public IP detection (aaPanel / Nginx / Apache compatible, spoof-proof)
 * - Account-first + Shared NAT / MikroTik CGNAT-safe IP rate limiting & temporary lockouts (never permanent)
 * - Progressive delay on repeated failures
 * - IP & CIDR / Local Subnet Whitelist with Categories, Expiry, History, and Exact Exemption Matrix
 * - Manual Emergency IP Block & Admin Unlock controls
 * - Adaptive Cloudflare Turnstile CAPTCHA with backend siteverify, hostname check & replay prevention
 * - Automated Attack Detection (credential stuffing, distributed brute force, rapid burst, fuzzing, admin targeting)
 * - Standardized WIB Security Event Log (15 canonical event types) + Monitoring Center hash-chained integration
 * - Deduplicated Admin Security Notifications with cooldown
 * - Optional Redis centralized counter backend with seamless SQLite + write-through memory fallback
 */
const net = require('net');
const https = require('https');
const crypto = require('crypto');
const querystring = require('querystring');
const db = require('./database');
const logger = require('../config/logger');
const auditService = require('./auditService');
const adminNotificationService = require('./adminNotificationService');
const {
    getSetting,
    setSetting,
    getBooleanSetting,
    parseStrictBoolean,
    clearSettingsCache
} = require('../config/settingsManager');
const {
    resolveTrustedClientIp,
    parseAndNormalizeIpOrCidr,
    ipMatchesCidrOrSingle,
    classifyIpScope,
    normalizeIpAddress
} = require('../utils/ipSecurityUtils');
const {
    runSecurityHardeningMigration,
    encryptSecuritySecret,
    decryptSecuritySecret
} = require('../migrations/security_hardening_schema');

const WHITELIST_CATEGORIES = new Set([
    'ADMIN_NETWORK',
    'OFFICE_NETWORK',
    'CUSTOMER_NETWORK',
    'TRUSTED_NETWORK',
    'OTHER'
]);

const CANONICAL_EVENTS = {
    LOGIN_FAILED: 'LOGIN_FAILED',
    LOGIN_SUCCESS: 'LOGIN_SUCCESS',
    LOGIN_RATE_LIMITED: 'LOGIN_RATE_LIMITED',
    ACCOUNT_TEMPORARILY_LOCKED: 'ACCOUNT_TEMPORARILY_LOCKED',
    IP_RATE_LIMITED: 'IP_RATE_LIMITED',
    CAPTCHA_REQUIRED: 'CAPTCHA_REQUIRED',
    CAPTCHA_FAILED: 'CAPTCHA_FAILED',
    SUSPICIOUS_LOGIN_ACTIVITY: 'SUSPICIOUS_LOGIN_ACTIVITY',
    PASSWORD_RESET_RATE_LIMITED: 'PASSWORD_RESET_RATE_LIMITED',
    OTP_RATE_LIMITED: 'OTP_RATE_LIMITED',
    REGISTRATION_RATE_LIMITED: 'REGISTRATION_RATE_LIMITED',
    IP_WHITELIST_ADDED: 'IP_WHITELIST_ADDED',
    IP_WHITELIST_UPDATED: 'IP_WHITELIST_UPDATED',
    IP_WHITELIST_REMOVED: 'IP_WHITELIST_REMOVED',
    IP_WHITELIST_BLOCK_EXEMPTED: 'IP_WHITELIST_BLOCK_EXEMPTED'
};

// =============================================================================
// PROMISIFIED SQLITE HELPERS
// =============================================================================
function dbGet(sql, params = []) {
    return new Promise((resolve, reject) => {
        db.get(sql, params, (err, row) => (err ? reject(err) : resolve(row || null)));
    });
}

function dbAll(sql, params = []) {
    return new Promise((resolve, reject) => {
        db.all(sql, params, (err, rows) => (err ? reject(err) : resolve(rows || [])));
    });
}

function dbRun(sql, params = []) {
    return new Promise((resolve, reject) => {
        db.run(sql, params, function (err) {
            if (err) reject(err);
            else resolve({ lastID: this.lastID, changes: this.changes });
        });
    });
}

function formatWibNow(date = new Date()) {
    return new Intl.DateTimeFormat('sv-SE', {
        timeZone: 'Asia/Jakarta',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        hourCycle: 'h23'
    }).format(date).replace(',', '');
}

function formatWibFromMs(ms) {
    if (!ms || !Number.isFinite(ms)) return null;
    return formatWibNow(new Date(ms));
}

function parseWibOrIsoToMs(str) {
    if (!str) return null;
    const s = String(str).trim();
    if (!s) return null;
    if (s.includes('T')) {
        const t = Date.parse(s);
        return Number.isNaN(t) ? null : t;
    }
    const t = Date.parse(s.replace(' ', 'T') + '+07:00');
    return Number.isNaN(t) ? null : t;
}

// =============================================================================
// LIGHTWEIGHT OPTIONAL REDIS RESP CLIENT (Zero external npm dependency required!)
// Automatically activates if REDIS_URL or REDIS_HOST is configured and reachable.
// =============================================================================
class OptionalRedisStore {
    constructor() {
        this.configured = Boolean(process.env.REDIS_URL || process.env.REDIS_HOST);
        this.connected = false;
        this.socket = null;
        this.queue = [];
        this.buffer = Buffer.alloc(0);
        this.lastError = null;
        this.connecting = false;
        if (this.configured) {
            this._connect().catch(() => {});
        }
    }

    _parseConfig() {
        if (process.env.REDIS_URL) {
            try {
                const u = new URL(process.env.REDIS_URL);
                return {
                    host: u.hostname || '127.0.0.1',
                    port: Number(u.port || 6379),
                    password: u.password ? decodeURIComponent(u.password) : (process.env.REDIS_PASSWORD || ''),
                    db: u.pathname && u.pathname.length > 1 ? Number(u.pathname.slice(1)) : 0
                };
            } catch (_) {}
        }
        return {
            host: process.env.REDIS_HOST || '127.0.0.1',
            port: Number(process.env.REDIS_PORT || 6379),
            password: process.env.REDIS_PASSWORD || '',
            db: Number(process.env.REDIS_DB || 0)
        };
    }

    async _connect() {
        if (!this.configured || this.connected || this.connecting) return;
        this.connecting = true;
        const cfg = this._parseConfig();

        return new Promise((resolve) => {
            const sock = net.createConnection({ host: cfg.host, port: cfg.port });
            sock.setTimeout(2500);

            const cleanupFail = (err) => {
                this.connected = false;
                this.connecting = false;
                this.socket = null;
                this.lastError = err ? err.message : 'disconnected';
                while (this.queue.length > 0) {
                    const item = this.queue.shift();
                    item.reject(new Error('Redis disconnected'));
                }
                try { sock.destroy(); } catch (_) {}
                resolve(false);
            };

            sock.once('error', cleanupFail);
            sock.once('timeout', () => cleanupFail(new Error('Redis connect timeout')));
            sock.on('close', () => {
                this.connected = false;
                this.socket = null;
            });
            sock.on('data', (chunk) => {
                this.buffer = Buffer.concat([this.buffer, chunk]);
                this._drainResponses();
            });

            sock.once('connect', async () => {
                sock.setTimeout(0);
                this.socket = sock;
                this.connected = true;
                this.connecting = false;
                try {
                    if (cfg.password) {
                        await this.sendCommand(['AUTH', cfg.password]);
                    }
                    if (cfg.db > 0) {
                        await this.sendCommand(['SELECT', String(cfg.db)]);
                    }
                    logger.info(`[SECURITY-REDIS] Connected to Redis (${cfg.host}:${cfg.port}) for centralized rate limiting`);
                    resolve(true);
                } catch (authErr) {
                    cleanupFail(authErr);
                }
            });
        });
    }

    _drainResponses() {
        while (this.buffer.length > 0 && this.queue.length > 0) {
            const parsed = this._parseResp(this.buffer, 0);
            if (!parsed) break;
            this.buffer = this.buffer.subarray(parsed.nextOffset);
            const req = this.queue.shift();
            if (parsed.isError) req.reject(new Error(parsed.value));
            else req.resolve(parsed.value);
        }
    }

    _parseResp(buf, offset) {
        if (offset >= buf.length) return null;
        const prefix = String.fromCharCode(buf[offset]);
        const crlf = buf.indexOf('\r\n', offset);
        if (crlf === -1) return null;
        const line = buf.toString('utf8', offset + 1, crlf);

        if (prefix === '+') return { value: line, isError: false, nextOffset: crlf + 2 };
        if (prefix === '-') return { value: line, isError: true, nextOffset: crlf + 2 };
        if (prefix === ':') return { value: Number(line), isError: false, nextOffset: crlf + 2 };
        if (prefix === '$') {
            const len = Number(line);
            if (len === -1) return { value: null, isError: false, nextOffset: crlf + 2 };
            const end = crlf + 2 + len;
            if (buf.length < end + 2) return null;
            return {
                value: buf.toString('utf8', crlf + 2, end),
                isError: false,
                nextOffset: end + 2
            };
        }
        return { value: null, isError: false, nextOffset: crlf + 2 };
    }

    sendCommand(args) {
        return new Promise((resolve, reject) => {
            if (!this.connected || !this.socket) {
                return reject(new Error('Redis not connected'));
            }
            const parts = [`*${args.length}\r\n`];
            for (const a of args) {
                const s = String(a);
                parts.push(`$${Buffer.byteLength(s, 'utf8')}\r\n${s}\r\n`);
            }
            this.queue.push({ resolve, reject });
            this.socket.write(parts.join(''));
        });
    }

    async incrWithWindow(key, windowMs) {
        if (!this.configured) return null;
        if (!this.connected) await this._connect();
        if (!this.connected) return null;
        try {
            const fullKey = `mtb:sec:${key}`;
            const val = await this.sendCommand(['INCR', fullKey]);
            if (val === 1) {
                await this.sendCommand(['PEXPIRE', fullKey, String(windowMs)]);
            }
            return Number(val);
        } catch (_) {
            return null;
        }
    }

    async getCount(key) {
        if (!this.configured || !this.connected) return null;
        try {
            const val = await this.sendCommand(['GET', `mtb:sec:${key}`]);
            return val === null ? 0 : Number(val);
        } catch (_) {
            return null;
        }
    }

    async delKey(key) {
        if (!this.configured || !this.connected) return;
        try {
            await this.sendCommand(['DEL', `mtb:sec:${key}`]);
        } catch (_) {}
    }

    getStatus() {
        if (!this.configured) return { mode: 'sqlite_persistent', configured: false, connected: false };
        return {
            mode: this.connected ? 'redis_centralized' : 'sqlite_fallback',
            configured: true,
            connected: this.connected,
            lastError: this.lastError
        };
    }
}

// =============================================================================
// MAIN AUTH SECURITY SERVICE
// =============================================================================
class AuthSecurityService {
    constructor() {
        this.initialized = false;
        this.initPromise = null;
        this.redis = new OptionalRedisStore();

        // Fast write-through in-memory caches synced with SQLite
        this.whitelistCache = [];
        this.whitelistLoadedAt = 0;

        this.counterCache = new Map();  // counterKey -> { count, firstHitMs, lastHitMs, expiresMs }
        this.lockoutCache = new Map();  // lockKey -> { lockType, targetValue, portal, reason, failureCount, expiresAtMs, expiresAt }

        // Rolling 10-minute anomaly telemetry (Section 11)
        this.ipAccountsMap = new Map();      // ip -> Map(account -> tsMs)
        this.accountIpsMap = new Map();      // account -> Map(ip -> tsMs)
        this.ipBurstTimestamps = new Map();  // ip -> number[] (last 20s)
        this.alertCooldownMap = new Map();   // dedupKey -> expiresMs
        this.exemptLogCooldown = new Map();  // ip -> expiresMs

        // Periodic background cleanup every 3 minutes (.unref() so tests never hang)
        this.cleanupTimer = setInterval(() => {
            this.cleanupExpiredState().catch(() => {});
        }, 3 * 60 * 1000);
        if (typeof this.cleanupTimer.unref === 'function') {
            this.cleanupTimer.unref();
        }
    }

    async ensureInitialized() {
        if (this.initialized) return;
        if (this.initPromise) return this.initPromise;

        this.initPromise = (async () => {
            await runSecurityHardeningMigration();
            await this.reloadWhitelistCache();
            await this._hydrateActiveLockouts();
            this.initialized = true;
        })().catch((err) => {
            this.initPromise = null;
            logger.error(`[AUTH-SECURITY] Initialization warning: ${err.message}`);
        });

        return this.initPromise;
    }

    // =========================================================================
    // POLICY & TURNSTILE CONFIGURATION
    // =========================================================================
    getPolicy() {
        const num = (key, fallback, min, max) => {
            const raw = getSetting(key, fallback);
            const parsed = Number(raw);
            if (!Number.isFinite(parsed)) return fallback;
            return Math.max(min, Math.min(max, Math.round(parsed)));
        };

        return {
            // Section 3 defaults: 5 fails / 10m -> 15m lock per account; 10 fails / 10m -> 15m lock per IP
            accountMaxAttempts: num('security.account_max_attempts', 5, 2, 50),
            accountWindowMinutes: num('security.account_window_minutes', 10, 1, 120),
            accountLockoutMinutes: num('security.account_lockout_minutes', 15, 1, 240),

            ipMaxAttempts: num('security.ip_max_attempts', 10, 3, 200),
            ipWindowMinutes: num('security.ip_window_minutes', 10, 1, 120),
            ipLockoutMinutes: num('security.ip_lockout_minutes', 15, 1, 240),

            progressiveDelayEnabled: getBooleanSetting('security.progressive_delay_enabled', true),
            sharedNatProtectionEnabled: getBooleanSetting('security.shared_nat_protection_enabled', true),
            trustPrivateLanOnlyViaWhitelist: getBooleanSetting('security.private_lan_whitelist_only', true),

            otpSendMaxPerTarget: num('security.otp_send_max_per_target', 4, 2, 20),
            otpVerifyMaxAttempts: num('security.otp_verify_max_attempts', 5, 3, 15),
            registrationMaxPerIp: num('security.registration_max_per_ip', 5, 2, 30),
            passwordResetMaxPerIp: num('security.password_reset_max_per_ip', 5, 2, 30),

            notificationsEnabled: getBooleanSetting('security.notifications_enabled', true),
            notificationCooldownMinutes: num('security.notification_cooldown_minutes', 10, 1, 120)
        };
    }

    getTurnstileConfig() {
        const envSiteKey = String(process.env.CLOUDFLARE_TURNSTILE_SITE_KEY || '').trim();
        const envSecretKey = String(process.env.CLOUDFLARE_TURNSTILE_SECRET_KEY || '').trim();

        const storedSiteKey = String(getSetting('security.turnstile_site_key', '') || '').trim();
        const storedSecretEnc = String(getSetting('security.turnstile_secret_key_enc', '') || '').trim();
        const storedSecretKey = storedSecretEnc ? (decryptSecuritySecret(storedSecretEnc) || '') : '';

        const siteKey = envSiteKey || storedSiteKey;
        const secretKey = envSecretKey || storedSecretKey;
        const hasCredentials = Boolean(siteKey && secretKey);

        const envEnabledRaw = process.env.TURNSTILE_ENABLED;
        const enabledToggle = envEnabledRaw !== undefined && envEnabledRaw !== ''
            ? parseStrictBoolean(envEnabledRaw, false)
            : getBooleanSetting('security.turnstile_enabled', false);

        const envThresholdRaw = process.env.TURNSTILE_THRESHOLD;
        const rawThreshold = envThresholdRaw !== undefined && envThresholdRaw !== ''
            ? Number(envThresholdRaw)
            : Number(getSetting('security.turnstile_threshold', 3));
        const threshold = Number.isFinite(rawThreshold)
            ? Math.max(1, Math.min(10, Math.round(rawThreshold)))
            : 3;

        const allowedHostnames = String(
            process.env.TURNSTILE_ALLOWED_HOSTNAMES ||
            getSetting('security.turnstile_allowed_hostnames', '') ||
            ''
        )
            .split(',')
            .map((h) => h.trim().toLowerCase())
            .filter(Boolean);

        return {
            configured: hasCredentials,
            toggleEnabled: Boolean(enabledToggle),
            // Truthful state (Section 7): NEVER report active unless BOTH toggle AND valid keys exist!
            active: Boolean(enabledToggle && hasCredentials),
            siteKey: hasCredentials ? siteKey : '',
            siteKeyPreview: siteKey ? `${siteKey.slice(0, 6)}...${siteKey.slice(-4)}` : '',
            hasSecretKey: Boolean(secretKey),
            source: envSiteKey && envSecretKey ? 'env' : (hasCredentials ? 'database_encrypted' : 'unconfigured'),
            threshold,
            allowedHostnames,
            _secretKey: secretKey // internal backend-only; NEVER serialize to frontend!
        };
    }

    getPublicTurnstileConfig() {
        const cfg = this.getTurnstileConfig();
        return {
            configured: cfg.configured,
            toggleEnabled: cfg.toggleEnabled,
            active: cfg.active,
            siteKey: cfg.active ? cfg.siteKey : '',
            siteKeyPreview: cfg.siteKeyPreview,
            hasSecretKey: cfg.hasSecretKey,
            source: cfg.source,
            threshold: cfg.threshold,
            allowedHostnames: cfg.allowedHostnames
        };
    }

    async updateSecurityConfiguration(payload = {}, req = null) {
        await this.ensureInitialized();
        const beforePolicy = this.getPolicy();
        const beforeTurnstile = this.getPublicTurnstileConfig();

        const intField = (val, min, max) => {
            if (val === undefined || val === null || val === '') return undefined;
            const n = Number(val);
            if (!Number.isFinite(n)) return undefined;
            return Math.max(min, Math.min(max, Math.round(n)));
        };

        const mappings = [
            ['accountMaxAttempts', 'security.account_max_attempts', 2, 50],
            ['accountWindowMinutes', 'security.account_window_minutes', 1, 120],
            ['accountLockoutMinutes', 'security.account_lockout_minutes', 1, 240],
            ['ipMaxAttempts', 'security.ip_max_attempts', 3, 200],
            ['ipWindowMinutes', 'security.ip_window_minutes', 1, 120],
            ['ipLockoutMinutes', 'security.ip_lockout_minutes', 1, 240],
            ['otpSendMaxPerTarget', 'security.otp_send_max_per_target', 2, 20],
            ['otpVerifyMaxAttempts', 'security.otp_verify_max_attempts', 3, 15],
            ['registrationMaxPerIp', 'security.registration_max_per_ip', 2, 30],
            ['passwordResetMaxPerIp', 'security.password_reset_max_per_ip', 2, 30],
            ['notificationCooldownMinutes', 'security.notification_cooldown_minutes', 1, 120]
        ];

        for (const [prop, settingKey, min, max] of mappings) {
            const v = intField(payload[prop], min, max);
            if (v !== undefined) setSetting(settingKey, v);
        }

        const boolMappings = [
            ['progressiveDelayEnabled', 'security.progressive_delay_enabled'],
            ['sharedNatProtectionEnabled', 'security.shared_nat_protection_enabled'],
            ['notificationsEnabled', 'security.notifications_enabled'],
            ['turnstileEnabled', 'security.turnstile_enabled']
        ];
        for (const [prop, settingKey] of boolMappings) {
            if (payload[prop] !== undefined) {
                setSetting(settingKey, parseStrictBoolean(payload[prop], false));
            }
        }

        if (payload.turnstileThreshold !== undefined) {
            const th = intField(payload.turnstileThreshold, 1, 10);
            if (th !== undefined) setSetting('security.turnstile_threshold', th);
        }

        if (typeof payload.turnstileSiteKey === 'string') {
            setSetting('security.turnstile_site_key', payload.turnstileSiteKey.trim());
        }
        if (typeof payload.turnstileSecretKey === 'string' && payload.turnstileSecretKey.trim() !== '') {
            setSetting('security.turnstile_secret_key_enc', encryptSecuritySecret(payload.turnstileSecretKey.trim()));
        }
        if (payload.clearTurnstileSecret === true || payload.clearTurnstileSecret === 'true') {
            setSetting('security.turnstile_secret_key_enc', '');
        }
        if (typeof payload.turnstileAllowedHostnames === 'string') {
            setSetting('security.turnstile_allowed_hostnames', payload.turnstileAllowedHostnames.trim());
        }

        clearSettingsCache();

        const afterPolicy = this.getPolicy();
        const afterTurnstile = this.getPublicTurnstileConfig();

        if (req) {
            await auditService.logAdminAction(
                req,
                'UPDATE',
                'SECURITY',
                'GLOBAL_AUTH_POLICY',
                'Updated global anti-brute force & Turnstile security configuration',
                {
                    beforeData: { policy: beforePolicy, turnstile: beforeTurnstile },
                    afterData: { policy: afterPolicy, turnstile: afterTurnstile }
                }
            );
        }

        return {
            policy: afterPolicy,
            turnstile: afterTurnstile
        };
    }

    // =========================================================================
    // TRUSTED DIRECT IP & ACCOUNT NORMALIZATION
    // =========================================================================
    getTrustedIpInfo(req) {
        const ip = resolveTrustedClientIp(req);
        const scope = classifyIpScope(ip);
        const whitelistMatch = this.matchWhitelistSync(ip);
        return {
            ip,
            scope,
            isPrivateLan: scope === 'PRIVATE_LAN',
            isLoopback: scope === 'LOOPBACK',
            isWhitelisted: Boolean(whitelistMatch),
            whitelistEntry: whitelistMatch || null
        };
    }

    normalizeAccountKey(portal, rawIdentifier) {
        if (!rawIdentifier) return '';
        let s = String(rawIdentifier).trim().toLowerCase();
        if (!s) return '';
        // Normalize phone numbers consistently across portals (08xx / +628xx / 628xx -> 628xx)
        if (/^\+?[0-9\s\-]{7,18}$/.test(s)) {
            let digits = s.replace(/\D/g, '');
            if (digits.startsWith('08')) digits = '62' + digits.slice(1);
            s = digits;
        }
        return `${String(portal || 'all').toLowerCase()}:${s.slice(0, 120)}`;
    }

    // =========================================================================
    // IP WHITELIST & TRUSTED NETWORK MANAGEMENT (Section 4)
    // =========================================================================
    async reloadWhitelistCache() {
        try {
            const rows = await dbAll(`SELECT * FROM security_ip_whitelist ORDER BY id DESC`);
            this.whitelistCache = rows || [];
            this.whitelistLoadedAt = Date.now();
        } catch (err) {
            logger.warn(`[AUTH-SECURITY] Failed loading IP whitelist cache: ${err.message}`);
        }
        return this.whitelistCache;
    }

    matchWhitelistSync(ipAddress) {
        const cleanIp = normalizeIpAddress(ipAddress);
        if (!cleanIp || !Array.isArray(this.whitelistCache)) return null;
        const nowMs = Date.now();

        for (const entry of this.whitelistCache) {
            if (!entry || Number(entry.is_active) !== 1) continue;
            if (entry.expires_at) {
                const expMs = parseWibOrIsoToMs(entry.expires_at);
                if (expMs && expMs <= nowMs) continue;
            }
            if (ipMatchesCidrOrSingle(cleanIp, entry.ip_or_cidr)) {
                return entry;
            }
        }
        return null;
    }

    async matchWhitelist(ipAddress) {
        await this.ensureInitialized();
        if (Date.now() - this.whitelistLoadedAt > 30000) {
            await this.reloadWhitelistCache();
        }
        return this.matchWhitelistSync(ipAddress);
    }

    async listWhitelists() {
        await this.ensureInitialized();
        await this.reloadWhitelistCache();
        const nowMs = Date.now();
        return this.whitelistCache.map((row) => {
            const expMs = row.expires_at ? parseWibOrIsoToMs(row.expires_at) : null;
            const isExpired = Boolean(expMs && expMs <= nowMs);
            return {
                ...row,
                is_active: Number(row.is_active) === 1,
                is_expired: isExpired,
                effective_active: Number(row.is_active) === 1 && !isExpired
            };
        });
    }

    async getWhitelistHistory(limit = 50) {
        await this.ensureInitialized();
        return dbAll(
            `SELECT * FROM security_ip_whitelist_history ORDER BY id DESC LIMIT ?`,
            [Math.max(1, Math.min(200, Number(limit) || 50))]
        );
    }

    async addWhitelist(data = {}, req = null) {
        await this.ensureInitialized();
        const parsed = parseAndNormalizeIpOrCidr(data.ip_or_cidr || data.ipOrCidr);
        if (!parsed.valid) {
            const err = new Error(parsed.message);
            err.statusCode = 400;
            throw err;
        }

        const networkName = String(data.network_name || data.networkName || '').trim();
        if (!networkName) {
            const err = new Error('Nama jaringan / whitelist wajib diisi.');
            err.statusCode = 400;
            throw err;
        }

        const category = String(data.category || 'CUSTOMER_NETWORK').trim().toUpperCase();
        if (!WHITELIST_CATEGORIES.has(category)) {
            const err = new Error('Kategori whitelist tidak valid.');
            err.statusCode = 400;
            throw err;
        }

        const description = data.description ? String(data.description).trim().slice(0, 500) : null;
        const isActive = data.is_active === undefined ? 1 : (parseStrictBoolean(data.is_active, true) ? 1 : 0);
        let expiresAt = null;
        if (data.expires_at && String(data.expires_at).trim()) {
            const expMs = parseWibOrIsoToMs(data.expires_at);
            if (!expMs) {
                const err = new Error('Format masa berlaku (expires_at) tidak valid.');
                err.statusCode = 400;
                throw err;
            }
            expiresAt = formatWibFromMs(expMs);
        }

        const existing = await dbGet(`SELECT id FROM security_ip_whitelist WHERE ip_or_cidr = ?`, [parsed.normalized]);
        if (existing) {
            const err = new Error(`IP/CIDR "${parsed.normalized}" sudah terdaftar dalam whitelist.`);
            err.statusCode = 409;
            throw err;
        }

        const actorName = req?.session?.adminUser || 'Admin';
        const actorId = req?.session?.adminId ? String(req.session.adminId) : actorName;
        const clientIp = req ? resolveTrustedClientIp(req) : '127.0.0.1';
        const nowWib = formatWibNow();

        const ins = await dbRun(
            `INSERT INTO security_ip_whitelist
             (ip_or_cidr, entry_type, network_name, description, category, is_active, expires_at, created_by, updated_by, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [parsed.normalized, parsed.entryType, networkName, description, category, isActive, expiresAt, actorName, actorName, nowWib, nowWib]
        );

        const created = await dbGet(`SELECT * FROM security_ip_whitelist WHERE id = ?`, [ins.lastID]);
        await this.reloadWhitelistCache();

        await dbRun(
            `INSERT INTO security_ip_whitelist_history
             (whitelist_id, action, ip_or_cidr, category, network_name, actor_id, actor_name, ip_address, before_json, after_json, created_at)
             VALUES (?, 'ADDED', ?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
            [ins.lastID, parsed.normalized, category, networkName, actorId, actorName, clientIp, JSON.stringify(created), nowWib]
        );

        await this.recordSecurityEvent({
            req,
            eventType: CANONICAL_EVENTS.IP_WHITELIST_ADDED,
            username: actorName,
            role: 'Admin',
            portal: 'admin',
            ipAddress: clientIp,
            endpoint: req?.originalUrl || '/admin/security/whitelist',
            severity: 'INFO',
            authStatus: 'ADMIN_ACTION',
            reason: `Menambahkan IP Whitelist ${parsed.normalized} (${category} - ${networkName})`,
            isWhitelisted: true,
            whitelistCategory: category,
            metadata: { whitelistId: ins.lastID, ipOrCidr: parsed.normalized, entryType: parsed.entryType, category, expiresAt }
        });

        if (req) {
            await auditService.logAdminAction(req, 'CREATE', 'SECURITY', 'IP_WHITELIST', `Added IP Whitelist ${parsed.normalized} (${category})`, {
                afterData: created
            });
        }

        return created;
    }

    async updateWhitelist(id, data = {}, req = null) {
        await this.ensureInitialized();
        const whitelistId = Number(id);
        const existing = await dbGet(`SELECT * FROM security_ip_whitelist WHERE id = ?`, [whitelistId]);
        if (!existing) {
            const err = new Error('Data IP Whitelist tidak ditemukan.');
            err.statusCode = 404;
            throw err;
        }

        let normalizedIpCidr = existing.ip_or_cidr;
        let entryType = existing.entry_type;
        if (data.ip_or_cidr !== undefined || data.ipOrCidr !== undefined) {
            const parsed = parseAndNormalizeIpOrCidr(data.ip_or_cidr ?? data.ipOrCidr);
            if (!parsed.valid) {
                const err = new Error(parsed.message);
                err.statusCode = 400;
                throw err;
            }
            const dup = await dbGet(
                `SELECT id FROM security_ip_whitelist WHERE ip_or_cidr = ? AND id != ?`,
                [parsed.normalized, whitelistId]
            );
            if (dup) {
                const err = new Error(`IP/CIDR "${parsed.normalized}" sudah digunakan oleh entri whitelist lain.`);
                err.statusCode = 409;
                throw err;
            }
            normalizedIpCidr = parsed.normalized;
            entryType = parsed.entryType;
        }

        const networkName = data.network_name !== undefined
            ? String(data.network_name).trim()
            : existing.network_name;
        if (!networkName) {
            const err = new Error('Nama jaringan / whitelist wajib diisi.');
            err.statusCode = 400;
            throw err;
        }

        const category = data.category !== undefined
            ? String(data.category).trim().toUpperCase()
            : existing.category;
        if (!WHITELIST_CATEGORIES.has(category)) {
            const err = new Error('Kategori whitelist tidak valid.');
            err.statusCode = 400;
            throw err;
        }

        const description = data.description !== undefined
            ? (data.description ? String(data.description).trim().slice(0, 500) : null)
            : existing.description;

        const isActive = data.is_active !== undefined
            ? (parseStrictBoolean(data.is_active, true) ? 1 : 0)
            : Number(existing.is_active);

        let expiresAt = existing.expires_at;
        if (data.expires_at !== undefined) {
            if (!data.expires_at || !String(data.expires_at).trim()) {
                expiresAt = null;
            } else {
                const expMs = parseWibOrIsoToMs(data.expires_at);
                if (!expMs) {
                    const err = new Error('Format masa berlaku (expires_at) tidak valid.');
                    err.statusCode = 400;
                    throw err;
                }
                expiresAt = formatWibFromMs(expMs);
            }
        }

        const actorName = req?.session?.adminUser || 'Admin';
        const actorId = req?.session?.adminId ? String(req.session.adminId) : actorName;
        const clientIp = req ? resolveTrustedClientIp(req) : '127.0.0.1';
        const nowWib = formatWibNow();

        await dbRun(
            `UPDATE security_ip_whitelist
             SET ip_or_cidr = ?, entry_type = ?, network_name = ?, description = ?, category = ?,
                 is_active = ?, expires_at = ?, updated_by = ?, updated_at = ?
             WHERE id = ?`,
            [normalizedIpCidr, entryType, networkName, description, category, isActive, expiresAt, actorName, nowWib, whitelistId]
        );

        const updated = await dbGet(`SELECT * FROM security_ip_whitelist WHERE id = ?`, [whitelistId]);
        await this.reloadWhitelistCache();

        const historyAction = Number(existing.is_active) !== isActive && Object.keys(data).length <= 2
            ? (isActive ? 'ENABLED' : 'DISABLED')
            : 'UPDATED';

        await dbRun(
            `INSERT INTO security_ip_whitelist_history
             (whitelist_id, action, ip_or_cidr, category, network_name, actor_id, actor_name, ip_address, before_json, after_json, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [whitelistId, historyAction, normalizedIpCidr, category, networkName, actorId, actorName, clientIp, JSON.stringify(existing), JSON.stringify(updated), nowWib]
        );

        await this.recordSecurityEvent({
            req,
            eventType: CANONICAL_EVENTS.IP_WHITELIST_UPDATED,
            username: actorName,
            role: 'Admin',
            portal: 'admin',
            ipAddress: clientIp,
            endpoint: req?.originalUrl || `/admin/security/whitelist/${whitelistId}`,
            severity: 'INFO',
            authStatus: 'ADMIN_ACTION',
            reason: `Memperbarui IP Whitelist ${normalizedIpCidr} (${historyAction})`,
            isWhitelisted: Boolean(isActive),
            whitelistCategory: category,
            metadata: { whitelistId, action: historyAction, before: existing, after: updated }
        });

        if (req) {
            await auditService.logAdminAction(req, 'UPDATE', 'SECURITY', 'IP_WHITELIST', `Updated IP Whitelist ${normalizedIpCidr} (${historyAction})`, {
                beforeData: existing,
                afterData: updated
            });
        }

        return updated;
    }

    async removeWhitelist(id, req = null) {
        await this.ensureInitialized();
        const whitelistId = Number(id);
        const existing = await dbGet(`SELECT * FROM security_ip_whitelist WHERE id = ?`, [whitelistId]);
        if (!existing) {
            const err = new Error('Data IP Whitelist tidak ditemukan.');
            err.statusCode = 404;
            throw err;
        }

        const actorName = req?.session?.adminUser || 'Admin';
        const actorId = req?.session?.adminId ? String(req.session.adminId) : actorName;
        const clientIp = req ? resolveTrustedClientIp(req) : '127.0.0.1';
        const nowWib = formatWibNow();

        await dbRun(`DELETE FROM security_ip_whitelist WHERE id = ?`, [whitelistId]);
        await this.reloadWhitelistCache();

        await dbRun(
            `INSERT INTO security_ip_whitelist_history
             (whitelist_id, action, ip_or_cidr, category, network_name, actor_id, actor_name, ip_address, before_json, after_json, created_at)
             VALUES (?, 'REMOVED', ?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
            [whitelistId, existing.ip_or_cidr, existing.category, existing.network_name, actorId, actorName, clientIp, JSON.stringify(existing), nowWib]
        );

        await this.recordSecurityEvent({
            req,
            eventType: CANONICAL_EVENTS.IP_WHITELIST_REMOVED,
            username: actorName,
            role: 'Admin',
            portal: 'admin',
            ipAddress: clientIp,
            endpoint: req?.originalUrl || `/admin/security/whitelist/${whitelistId}`,
            severity: 'WARNING',
            authStatus: 'ADMIN_ACTION',
            reason: `Menghapus IP Whitelist ${existing.ip_or_cidr} (${existing.network_name})`,
            isWhitelisted: false,
            whitelistCategory: existing.category,
            metadata: { whitelistId, removed: existing }
        });

        if (req) {
            await auditService.logAdminAction(req, 'DELETE', 'SECURITY', 'IP_WHITELIST', `Removed IP Whitelist ${existing.ip_or_cidr}`, {
                beforeData: existing
            });
        }

        return { removed: true, entry: existing };
    }

    // =========================================================================
    // COUNTERS & TEMPORARY LOCKOUTS (Redis + SQLite + Memory Write-Through)
    // =========================================================================
    async _hydrateActiveLockouts() {
        try {
            const nowMs = Date.now();
            const rows = await dbAll(
                `SELECT * FROM security_lockouts WHERE is_active = 1 AND (expires_at_ms IS NULL OR expires_at_ms > ?)`,
                [nowMs]
            );
            this.lockoutCache.clear();
            for (const r of rows) {
                this.lockoutCache.set(r.lock_key, {
                    id: r.id,
                    lockKey: r.lock_key,
                    lockType: r.lock_type,
                    targetValue: r.target_value,
                    portal: r.portal,
                    reason: r.reason,
                    failureCount: Number(r.failure_count || 0),
                    lockedAt: r.locked_at,
                    expiresAt: r.expires_at,
                    expiresAtMs: r.expires_at_ms ? Number(r.expires_at_ms) : null,
                    createdBy: r.created_by
                });
            }
        } catch (_) {}
    }

    _getActiveLockFromCache(lockKey) {
        const entry = this.lockoutCache.get(lockKey);
        if (!entry) return null;
        if (entry.expiresAtMs && entry.expiresAtMs <= Date.now()) {
            this.lockoutCache.delete(lockKey);
            dbRun(`UPDATE security_lockouts SET is_active = 0 WHERE lock_key = ?`, [lockKey]).catch(() => {});
            return null;
        }
        return entry;
    }

    findManualEmergencyIpBlock(clientIp) {
        const cleanIp = normalizeIpAddress(clientIp);
        if (!cleanIp) return null;
        const nowMs = Date.now();
        for (const [key, entry] of this.lockoutCache.entries()) {
            if (entry.lockType !== 'IP_MANUAL_EMERGENCY') continue;
            if (entry.expiresAtMs && entry.expiresAtMs <= nowMs) {
                this.lockoutCache.delete(key);
                continue;
            }
            if (ipMatchesCidrOrSingle(cleanIp, entry.targetValue)) {
                return entry;
            }
        }
        return null;
    }

    async _incrementCounter(counterKey, bucketType, targetValue, portal, windowMs) {
        const now = Date.now();

        // 1. Try centralized Redis if configured & connected
        const redisCount = await this.redis.incrWithWindow(counterKey, windowMs);

        // 2. Always keep in-memory + SQLite counter synchronized for dashboard visibility & fallback
        let entry = this.counterCache.get(counterKey);
        if (!entry || entry.expiresMs <= now) {
            try {
                const dbRow = await dbGet(
                    `SELECT count, first_hit_ms, last_hit_ms, expires_ms FROM security_rate_counters WHERE counter_key = ?`,
                    [counterKey]
                );
                if (dbRow && Number(dbRow.expires_ms) > now) {
                    entry = {
                        count: Number(dbRow.count),
                        firstHitMs: Number(dbRow.first_hit_ms),
                        lastHitMs: Number(dbRow.last_hit_ms),
                        expiresMs: Number(dbRow.expires_ms)
                    };
                }
            } catch (_) {}
        }

        if (!entry || entry.expiresMs <= now) {
            entry = {
                count: 1,
                firstHitMs: now,
                lastHitMs: now,
                expiresMs: now + windowMs
            };
        } else {
            entry.count += 1;
            entry.lastHitMs = now;
        }

        if (redisCount !== null && redisCount > entry.count) {
            entry.count = redisCount;
        }

        this.counterCache.set(counterKey, entry);

        dbRun(
            `INSERT INTO security_rate_counters
             (counter_key, bucket_type, target_value, portal, count, first_hit_ms, last_hit_ms, expires_ms)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(counter_key) DO UPDATE SET
               count = excluded.count,
               last_hit_ms = excluded.last_hit_ms,
               expires_ms = excluded.expires_ms`,
            [counterKey, bucketType, targetValue || null, portal || 'all', entry.count, entry.firstHitMs, entry.lastHitMs, entry.expiresMs]
        ).catch(() => {});

        return entry.count;
    }

    async _getCounterValue(counterKey) {
        const now = Date.now();
        const redisVal = await this.redis.getCount(counterKey);
        if (redisVal !== null && redisVal > 0) return redisVal;

        const mem = this.counterCache.get(counterKey);
        if (mem && mem.expiresMs > now) return mem.count;

        try {
            const row = await dbGet(
                `SELECT count, expires_ms FROM security_rate_counters WHERE counter_key = ?`,
                [counterKey]
            );
            if (row && Number(row.expires_ms) > now) {
                return Number(row.count);
            }
        } catch (_) {}
        return 0;
    }

    async _resetCounter(counterKey) {
        this.counterCache.delete(counterKey);
        await this.redis.delKey(counterKey);
        await dbRun(`DELETE FROM security_rate_counters WHERE counter_key = ?`, [counterKey]).catch(() => {});
    }

    async _setLockout({ lockKey, lockType, targetValue, portal = 'all', reason, failureCount = 0, durationMs = null, createdBy = 'SYSTEM' }) {
        const nowMs = Date.now();
        const lockedAt = formatWibNow(new Date(nowMs));
        const expiresAtMs = durationMs ? nowMs + durationMs : null;
        const expiresAt = expiresAtMs ? formatWibFromMs(expiresAtMs) : null;

        const entry = {
            lockKey,
            lockType,
            targetValue,
            portal,
            reason,
            failureCount,
            lockedAt,
            expiresAt,
            expiresAtMs,
            createdBy
        };
        this.lockoutCache.set(lockKey, entry);

        await dbRun(
            `INSERT INTO security_lockouts
             (lock_key, lock_type, target_value, portal, reason, failure_count, is_active, locked_at, expires_at, expires_at_ms, created_by, unlocked_by, unlocked_at)
             VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, NULL, NULL)
             ON CONFLICT(lock_key) DO UPDATE SET
               lock_type = excluded.lock_type,
               target_value = excluded.target_value,
               portal = excluded.portal,
               reason = excluded.reason,
               failure_count = excluded.failure_count,
               is_active = 1,
               locked_at = excluded.locked_at,
               expires_at = excluded.expires_at,
               expires_at_ms = excluded.expires_at_ms,
               created_by = excluded.created_by,
               unlocked_by = NULL,
               unlocked_at = NULL`,
            [lockKey, lockType, targetValue, portal, reason, failureCount, lockedAt, expiresAt, expiresAtMs, createdBy]
        );

        return entry;
    }

    // =========================================================================
    // CLOUDFLARE TURNSTILE VERIFICATION (Section 7)
    // =========================================================================
    extractTurnstileToken(req) {
        if (!req) return '';
        return String(
            req.body?.['cf-turnstile-response'] ||
            req.body?.turnstileToken ||
            req.body?.captcha_token ||
            req.headers?.['cf-turnstile-response'] ||
            req.headers?.['x-turnstile-token'] ||
            ''
        ).trim();
    }

    async verifyTurnstileToken(token, clientIp, req = null) {
        const cfg = this.getTurnstileConfig();
        if (!cfg.active) {
            return { ok: true, skipped: true };
        }
        if (!token || token.length < 10 || token.length > 4096) {
            return { ok: false, code: 'MISSING_TOKEN', message: 'Silakan selesaikan verifikasi keamanan CAPTCHA terlebih dahulu.' };
        }

        // 1. Replay Prevention: ensure token hash was NEVER used before!
        const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
        const nowMs = Date.now();
        const existingUsed = await dbGet(
            `SELECT token_hash FROM security_used_captcha_tokens WHERE token_hash = ? AND expires_at_ms > ?`,
            [tokenHash, nowMs]
        );
        if (existingUsed) {
            return { ok: false, code: 'TOKEN_REPLAYED', message: 'Token CAPTCHA sudah pernah digunakan. Silakan muat ulang verifikasi CAPTCHA.' };
        }

        // 2. Backend verification to Cloudflare siteverify API
        const postBody = querystring.stringify({
            secret: cfg._secretKey,
            response: token,
            remoteip: clientIp
        });

        let cfResp;
        try {
            cfResp = await new Promise((resolve, reject) => {
                const request = https.request(
                    {
                        hostname: 'challenges.cloudflare.com',
                        port: 443,
                        path: '/turnstile/v0/siteverify',
                        method: 'POST',
                        headers: {
                            'Content-Type': 'application/x-www-form-urlencoded',
                            'Content-Length': Buffer.byteLength(postBody)
                        },
                        timeout: 6000
                    },
                    (res) => {
                        let raw = '';
                        res.on('data', (chunk) => { raw += chunk; });
                        res.on('end', () => {
                            try {
                                resolve(JSON.parse(raw));
                            } catch (e) {
                                reject(new Error('Invalid Turnstile JSON response'));
                            }
                        });
                    }
                );
                request.on('error', reject);
                request.on('timeout', () => {
                    request.destroy();
                    reject(new Error('Turnstile verification timeout'));
                });
                request.write(postBody);
                request.end();
            });
        } catch (netErr) {
            logger.error(`[TURNSTILE] Verification network error: ${netErr.message}`);
            return { ok: false, code: 'VERIFY_UNREACHABLE', message: 'Gagal memverifikasi CAPTCHA ke server keamanan. Silakan coba sekali lagi.' };
        }

        if (!cfResp || cfResp.success !== true) {
            return {
                ok: false,
                code: 'INVALID_CAPTCHA',
                errorCodes: cfResp?.['error-codes'] || [],
                message: 'Verifikasi CAPTCHA tidak valid atau kadaluarsa. Silakan ulangi tantangan CAPTCHA.'
            };
        }

        // 3. Hostname validation (when Cloudflare returns hostname)
        if (cfResp.hostname) {
            const returnedHost = String(cfResp.hostname).toLowerCase();
            const reqHost = String(req?.headers?.host || '').split(':')[0].trim().toLowerCase();
            const isCfTestHost = returnedHost === 'example.com' && cfg.siteKey.startsWith('1x00000000000000000000');

            if (!isCfTestHost) {
                const allowed = new Set(cfg.allowedHostnames);
                if (reqHost) allowed.add(reqHost);
                if (allowed.size > 0 && !allowed.has(returnedHost)) {
                    return {
                        ok: false,
                        code: 'HOSTNAME_MISMATCH',
                        message: 'Hostname verifikasi CAPTCHA tidak sesuai dengan domain server.'
                    };
                }
            }
        }

        // 4. Consume token hash for 15 minutes so it can NEVER be reused!
        await dbRun(
            `INSERT OR REPLACE INTO security_used_captcha_tokens (token_hash, ip_address, portal, used_at_ms, expires_at_ms)
             VALUES (?, ?, ?, ?, ?)`,
            [tokenHash, clientIp, 'auth', nowMs, nowMs + 15 * 60 * 1000]
        ).catch(() => {});

        return { ok: true, hostname: cfResp.hostname || null };
    }

    // =========================================================================
    // PROGRESSIVE DELAY & PRE-AUTH GATE (Section 3, 4, 5, 7)
    // =========================================================================
    computeProgressiveDelayMs(failureCount) {
        const policy = this.getPolicy();
        if (!policy.progressiveDelayEnabled || failureCount <= 1) return 0;
        if (failureCount === 2) return 500;
        if (failureCount === 3) return 1100;
        if (failureCount === 4) return 2000;
        return 3000;
    }

    async isCaptchaRequiredForRequest(req, portal, rawAccountIdentifier = '') {
        await this.ensureInitialized();
        const turnstile = this.getTurnstileConfig();
        if (!turnstile.active) {
            return { required: false, configured: turnstile.configured, active: false, siteKey: '' };
        }

        const ipInfo = this.getTrustedIpInfo(req);
        const ipFailures = await this._getCounterValue(`fail:ip:${ipInfo.ip}`);
        let accFailures = 0;
        if (rawAccountIdentifier) {
            const accKey = this.normalizeAccountKey(portal, rawAccountIdentifier);
            if (accKey) {
                accFailures = await this._getCounterValue(`fail:acc:${accKey}`);
            }
        }

        const effectiveFailures = Math.max(accFailures, ipFailures);
        const required = effectiveFailures >= turnstile.threshold;
        return {
            required,
            configured: true,
            active: true,
            siteKey: turnstile.siteKey,
            threshold: turnstile.threshold,
            failureCount: effectiveFailures
        };
    }

    /**
     * Evaluate ALL pre-authentication security gates in exact Section 4 priority order:
     * 1. Resolve Direct Trusted IP
     * 2. Check Manual Emergency IP Block (applies EVEN to whitelisted IPs!)
     * 3. Check IP Whitelist
     * 4. Check Account-based Temporary Lockout (ACTIVE even for whitelisted IPs!)
     * 5. Check IP-based Temporary Restriction (exempted ONLY for active whitelisted IPs; NAT-aware for customers)
     * 6. Apply Progressive Delay (ACTIVE even for whitelisted IPs!)
     * 7. Enforce Adaptive Cloudflare Turnstile CAPTCHA when threshold reached (ACTIVE even for whitelisted IPs!)
     */
    async evaluatePreLoginGate({ req, portal, role = null, rawUsername = '', endpoint = '' }) {
        await this.ensureInitialized();
        const policy = this.getPolicy();
        const ipInfo = await this._resolveIpWithFreshWhitelist(req);
        const targetEndpoint = endpoint || req?.originalUrl || `/login`;
        const cleanUser = String(rawUsername || '').trim().slice(0, 120);
        const accountKey = this.normalizeAccountKey(portal, cleanUser);
        const roleLabel = role || this._portalToRole(portal);

        // Track rapid burst frequency per IP
        this._recordBurstAndCheckSuspicious({ req, ipInfo, portal, roleLabel, cleanUser, targetEndpoint });

        // 1. Emergency Manual IP Block (applies to ALL IPs including whitelisted!)
        const manualBlock = this.findManualEmergencyIpBlock(ipInfo.ip);
        if (manualBlock) {
            const remMin = manualBlock.expiresAtMs
                ? Math.max(1, Math.ceil((manualBlock.expiresAtMs - Date.now()) / 60000))
                : null;
            const msg = remMin
                ? `Akses dari IP Anda diblokir sementara oleh Administrator selama ${remMin} menit.`
                : 'Akses dari alamat IP Anda telah diblokir oleh Administrator Keamanan.';
            await this.recordSecurityEvent({
                req,
                eventType: CANONICAL_EVENTS.IP_RATE_LIMITED,
                username: cleanUser || null,
                role: roleLabel,
                portal,
                ipAddress: ipInfo.ip,
                ipScope: ipInfo.scope,
                isWhitelisted: ipInfo.isWhitelisted,
                whitelistCategory: ipInfo.whitelistEntry?.category || null,
                endpoint: targetEndpoint,
                severity: 'CRITICAL',
                authStatus: 'LOCKED',
                reason: `Emergency/Manual IP Block aktif: ${manualBlock.reason || 'Blocked by Admin'}`
            });
            return {
                allowed: false,
                httpStatus: 403,
                code: 'IP_MANUALLY_BLOCKED',
                retryAfterSec: remMin ? remMin * 60 : 900,
                message: msg,
                ipInfo
            };
        }

        // 2. Account-based Temporary Lockout (ALWAYS enforced, even on IP Whitelist & Shared NAT!)
        if (accountKey) {
            const accLock = this._getActiveLockFromCache(`account:${accountKey}`);
            if (accLock) {
                const remSec = Math.max(1, Math.ceil(((accLock.expiresAtMs || (Date.now() + 900000)) - Date.now()) / 1000));
                const remMin = Math.max(1, Math.ceil(remSec / 60));
                await this.recordSecurityEvent({
                    req,
                    eventType: CANONICAL_EVENTS.LOGIN_RATE_LIMITED,
                    username: cleanUser,
                    role: roleLabel,
                    portal,
                    ipAddress: ipInfo.ip,
                    ipScope: ipInfo.scope,
                    isWhitelisted: ipInfo.isWhitelisted,
                    whitelistCategory: ipInfo.whitelistEntry?.category || null,
                    endpoint: targetEndpoint,
                    severity: portal === 'admin' ? 'HIGH' : 'WARNING',
                    authStatus: 'LOCKED',
                    reason: `Akun sedang dalam masa temporary lockout (${remMin} menit tersisa)`
                });
                return {
                    allowed: false,
                    httpStatus: 429,
                    code: 'ACCOUNT_TEMPORARILY_LOCKED',
                    retryAfterSec: remSec,
                    message: `Terlalu banyak percobaan login gagal pada akun ini. Silakan coba kembali dalam ${remMin} menit.`,
                    ipInfo
                };
            }
        }

        // 3. IP-based Temporary Restriction (Whitelisted IPs are exempted and logged!)
        const ipLock = this._getActiveLockFromCache(`ip:${ipInfo.ip}`);
        const accFailures = accountKey ? await this._getCounterValue(`fail:acc:${accountKey}`) : 0;
        const ipFailures = await this._getCounterValue(`fail:ip:${ipInfo.ip}`);

        if (ipLock) {
            if (ipInfo.isWhitelisted) {
                // Section 4: IP Whitelist exempts ordinary IP-based temporary lockout!
                await this._logWhitelistExemptionOnce({ req, ipInfo, cleanUser, roleLabel, portal, targetEndpoint, ipFailures });
            } else {
                const remSec = Math.max(1, Math.ceil(((ipLock.expiresAtMs || (Date.now() + 900000)) - Date.now()) / 1000));
                const remMin = Math.max(1, Math.ceil(remSec / 60));
                await this.recordSecurityEvent({
                    req,
                    eventType: CANONICAL_EVENTS.IP_RATE_LIMITED,
                    username: cleanUser || null,
                    role: roleLabel,
                    portal,
                    ipAddress: ipInfo.ip,
                    ipScope: ipInfo.scope,
                    isWhitelisted: false,
                    endpoint: targetEndpoint,
                    severity: 'HIGH',
                    authStatus: 'RATE_LIMITED',
                    reason: `Alamat IP dalam masa pembatasan sementara (${remMin} menit tersisa)`
                });
                return {
                    allowed: false,
                    httpStatus: 429,
                    code: 'IP_RATE_LIMITED',
                    retryAfterSec: remSec,
                    message: `Terlalu banyak percobaan login gagal dari jaringan/IP ini. Silakan tunggu ${remMin} menit atau hubungi Admin.`,
                    ipInfo
                };
            }
        }

        // 4. Progressive Delay (ALWAYS active, even on IP Whitelist!)
        const delayBasis = Math.max(accFailures, ipInfo.isWhitelisted ? accFailures : Math.floor(ipFailures / 2));
        const delayMs = this.computeProgressiveDelayMs(delayBasis);
        if (delayMs > 0 && process.env.SECURITY_SKIP_DELAY_FOR_TEST !== '1') {
            await new Promise((r) => setTimeout(r, delayMs));
        }

        // 5. Adaptive Cloudflare Turnstile CAPTCHA (ALWAYS active when configured & enabled, even on IP Whitelist!)
        const turnstile = this.getTurnstileConfig();
        const effectiveFailForCaptcha = Math.max(accFailures, ipFailures);
        if (turnstile.active && effectiveFailForCaptcha >= turnstile.threshold) {
            const token = this.extractTurnstileToken(req);
            if (!token) {
                await this.recordSecurityEvent({
                    req,
                    eventType: CANONICAL_EVENTS.CAPTCHA_REQUIRED,
                    username: cleanUser || null,
                    role: roleLabel,
                    portal,
                    ipAddress: ipInfo.ip,
                    ipScope: ipInfo.scope,
                    isWhitelisted: ipInfo.isWhitelisted,
                    whitelistCategory: ipInfo.whitelistEntry?.category || null,
                    endpoint: targetEndpoint,
                    severity: 'WARNING',
                    authStatus: 'CAPTCHA_REQUIRED',
                    reason: `CAPTCHA Turnstile diwajibkan setelah ${effectiveFailForCaptcha} percobaan gagal`
                });
                return {
                    allowed: false,
                    httpStatus: 403,
                    code: 'CAPTCHA_REQUIRED',
                    captchaRequired: true,
                    turnstileSiteKey: turnstile.siteKey,
                    message: 'Demi keamanan akun, silakan selesaikan verifikasi CAPTCHA terlebih dahulu.',
                    ipInfo
                };
            }

            const verifyRes = await this.verifyTurnstileToken(token, ipInfo.ip, req);
            if (!verifyRes.ok) {
                await this.recordSecurityEvent({
                    req,
                    eventType: CANONICAL_EVENTS.CAPTCHA_FAILED,
                    username: cleanUser || null,
                    role: roleLabel,
                    portal,
                    ipAddress: ipInfo.ip,
                    ipScope: ipInfo.scope,
                    isWhitelisted: ipInfo.isWhitelisted,
                    whitelistCategory: ipInfo.whitelistEntry?.category || null,
                    endpoint: targetEndpoint,
                    severity: 'HIGH',
                    authStatus: 'CAPTCHA_FAILED',
                    reason: `Verifikasi CAPTCHA gagal (${verifyRes.code})`,
                    metadata: { code: verifyRes.code, errorCodes: verifyRes.errorCodes }
                });
                return {
                    allowed: false,
                    httpStatus: 403,
                    code: 'CAPTCHA_FAILED',
                    captchaRequired: true,
                    turnstileSiteKey: turnstile.siteKey,
                    message: verifyRes.message,
                    ipInfo
                };
            }
        }

        return {
            allowed: true,
            ipInfo,
            appliedDelayMs: delayMs,
            accFailures,
            ipFailures
        };
    }

    /**
     * Record a failed authentication attempt:
     * - Increments per-account failure counter -> locks account for 15m at 5 failures
     * - Increments per-IP failure counter (NAT-aware: once a single account is locked, further spam on that locked account
     *   is caught in evaluatePreLoginGate BEFORE calling recordLoginFailure, protecting shared MikroTik NAT neighbors!)
     * - Runs Automated Attack Detection (username spray, distributed IPs, fuzzing, admin targeting)
     * - Returns `{ captchaRequired, turnstileSiteKey, accountLocked, ipLocked, remainingAccountAttempts }`
     */
    async recordLoginFailure({ req, portal, role = null, rawUsername = '', reason = 'Kredensial tidak valid', endpoint = '' }) {
        await this.ensureInitialized();
        const policy = this.getPolicy();
        const turnstile = this.getTurnstileConfig();
        const ipInfo = await this._resolveIpWithFreshWhitelist(req);
        const cleanUser = String(rawUsername || '').trim().slice(0, 120);
        const accountKey = this.normalizeAccountKey(portal, cleanUser);
        const roleLabel = role || this._portalToRole(portal);
        const targetEndpoint = endpoint || req?.originalUrl || '/login';

        const accWindowMs = policy.accountWindowMinutes * 60 * 1000;
        const ipWindowMs = policy.ipWindowMinutes * 60 * 1000;

        let accFailures = 0;
        if (accountKey) {
            accFailures = await this._incrementCounter(`fail:acc:${accountKey}`, 'ACCOUNT', cleanUser, portal, accWindowMs);
        }

        // Shared NAT smart protection (Section 5):
        // If sharedNatProtectionEnabled is true and this failure is on a single account that ALREADY had >= 3 failures
        // from this IP while NO other accounts are failing from this IP, only count up to 4 towards the shared IP bucket
        // so 1 forgetful customer behind MikroTik NAT never locks out 19 neighbors!
        const distinctUsersOnIp = this._trackAnomalyAndGetDistinctCounts(ipInfo.ip, accountKey || cleanUser);
        let ipFailures = await this._getCounterValue(`fail:ip:${ipInfo.ip}`);
        const isSingleUserMistypeBehindNat = Boolean(
            policy.sharedNatProtectionEnabled &&
            accountKey &&
            distinctUsersOnIp.distinctAccountsOnIp <= 1 &&
            accFailures >= 4 &&
            portal === 'customer'
        );

        if (!isSingleUserMistypeBehindNat) {
            ipFailures = await this._incrementCounter(`fail:ip:${ipInfo.ip}`, 'IP', ipInfo.ip, portal, ipWindowMs);
        }

        // Log canonical LOGIN_FAILED event
        await this.recordSecurityEvent({
            req,
            eventType: CANONICAL_EVENTS.LOGIN_FAILED,
            username: cleanUser || 'unknown',
            role: roleLabel,
            portal,
            ipAddress: ipInfo.ip,
            ipScope: ipInfo.scope,
            isWhitelisted: ipInfo.isWhitelisted,
            whitelistCategory: ipInfo.whitelistEntry?.category || null,
            endpoint: targetEndpoint,
            severity: portal === 'admin' && accFailures >= 3 ? 'HIGH' : 'WARNING',
            authStatus: 'FAILED',
            reason,
            metadata: { accFailures, ipFailures, distinctAccountsOnIp: distinctUsersOnIp.distinctAccountsOnIp }
        });

        let accountLocked = false;
        let ipLocked = false;

        // Check Account Lockout Threshold (default: 5 attempts in 10 min -> 15 min lockout)
        if (accountKey && accFailures >= policy.accountMaxAttempts) {
            accountLocked = true;
            const lockDurationMs = policy.accountLockoutMinutes * 60 * 1000;
            await this._setLockout({
                lockKey: `account:${accountKey}`,
                lockType: 'ACCOUNT_TEMP',
                targetValue: cleanUser,
                portal,
                reason: `Melewati batas ${policy.accountMaxAttempts} kegagalan login dalam ${policy.accountWindowMinutes} menit`,
                failureCount: accFailures,
                durationMs: lockDurationMs
            });

            const sev = portal === 'admin' ? 'CRITICAL' : 'HIGH';
            await this.recordSecurityEvent({
                req,
                eventType: CANONICAL_EVENTS.ACCOUNT_TEMPORARILY_LOCKED,
                username: cleanUser,
                role: roleLabel,
                portal,
                ipAddress: ipInfo.ip,
                ipScope: ipInfo.scope,
                isWhitelisted: ipInfo.isWhitelisted,
                whitelistCategory: ipInfo.whitelistEntry?.category || null,
                endpoint: targetEndpoint,
                severity: sev,
                authStatus: 'LOCKED',
                reason: `Akun dikunci sementara selama ${policy.accountLockoutMinutes} menit setelah ${accFailures} kegagalan login`
            });

            if (portal === 'admin' || portal === 'noc') {
                await this.notifySecurityAlert({
                    dedupKey: `admin_lock:${accountKey}`,
                    title: `Peringatan Keamanan: Akun ${roleLabel} Terkunci Sementara`,
                    message: `Akun ${roleLabel} "${cleanUser}" dikunci sementara (${policy.accountLockoutMinutes} menit) setelah ${accFailures}x gagal login dari IP ${ipInfo.ip}.`
                });
            }
        }

        // Check IP Restriction Threshold (default: 10 attempts in 10 min -> 15 min restriction)
        if (ipFailures >= policy.ipMaxAttempts) {
            if (ipInfo.isWhitelisted) {
                await this._logWhitelistExemptionOnce({ req, ipInfo, cleanUser, roleLabel, portal, targetEndpoint, ipFailures });
            } else {
                ipLocked = true;
                const ipLockMs = policy.ipLockoutMinutes * 60 * 1000;
                await this._setLockout({
                    lockKey: `ip:${ipInfo.ip}`,
                    lockType: 'IP_TEMP',
                    targetValue: ipInfo.ip,
                    portal: 'all',
                    reason: `Melewati batas ${policy.ipMaxAttempts} kegagalan login dari IP dalam ${policy.ipWindowMinutes} menit`,
                    failureCount: ipFailures,
                    durationMs: ipLockMs
                });

                await this.recordSecurityEvent({
                    req,
                    eventType: CANONICAL_EVENTS.IP_RATE_LIMITED,
                    username: cleanUser || null,
                    role: roleLabel,
                    portal,
                    ipAddress: ipInfo.ip,
                    ipScope: ipInfo.scope,
                    isWhitelisted: false,
                    endpoint: targetEndpoint,
                    severity: 'HIGH',
                    authStatus: 'RATE_LIMITED',
                    reason: `IP dibatasi sementara selama ${policy.ipLockoutMinutes} menit setelah ${ipFailures} kegagalan login`
                });

                await this.notifySecurityAlert({
                    dedupKey: `ip_lock:${ipInfo.ip}`,
                    title: 'Indikasi Brute Force: Pembatasan IP Otomatis',
                    message: `Alamat IP ${ipInfo.ip} dibatasi sementara (${policy.ipLockoutMinutes} menit) karena ${ipFailures}x gagal login pada portal ${portal.toUpperCase()}.`
                });
            }
        }

        // Evaluate Automated Suspicious Patterns (Section 11)
        await this._evaluateSuspiciousPatterns({
            req,
            ipInfo,
            portal,
            roleLabel,
            cleanUser,
            targetEndpoint,
            accFailures,
            ipFailures,
            distinctAccountsOnIp: distinctUsersOnIp.distinctAccountsOnIp,
            distinctIpsOnAccount: distinctUsersOnIp.distinctIpsOnAccount
        });

        const nextFailCount = Math.max(accFailures, ipFailures);
        const captchaRequired = Boolean(turnstile.active && nextFailCount >= turnstile.threshold);

        return {
            accFailures,
            ipFailures,
            accountLocked,
            ipLocked,
            captchaRequired,
            turnstileSiteKey: captchaRequired ? turnstile.siteKey : '',
            remainingAccountAttempts: Math.max(0, policy.accountMaxAttempts - accFailures)
        };
    }

    /**
     * Record a successful authentication:
     * - Resets the per-account failure counter & temporary account lockout
     * - NEVER auto-whitelists the IP (Section 4 strict rule!)
     * - Logs canonical LOGIN_SUCCESS event
     */
    async recordLoginSuccess({ req, portal, role = null, rawUsername = '', endpoint = '', loginMethod = 'password' }) {
        await this.ensureInitialized();
        const ipInfo = await this._resolveIpWithFreshWhitelist(req);
        const cleanUser = String(rawUsername || '').trim().slice(0, 120);
        const accountKey = this.normalizeAccountKey(portal, cleanUser);
        const roleLabel = role || this._portalToRole(portal);
        const targetEndpoint = endpoint || req?.originalUrl || '/login';

        if (accountKey) {
            await this._resetCounter(`fail:acc:${accountKey}`);
            if (this.lockoutCache.has(`account:${accountKey}`)) {
                this.lockoutCache.delete(`account:${accountKey}`);
                await dbRun(`UPDATE security_lockouts SET is_active = 0 WHERE lock_key = ?`, [`account:${accountKey}`]).catch(() => {});
            }
        }

        await this.recordSecurityEvent({
            req,
            eventType: CANONICAL_EVENTS.LOGIN_SUCCESS,
            username: cleanUser || 'unknown',
            role: roleLabel,
            portal,
            ipAddress: ipInfo.ip,
            ipScope: ipInfo.scope,
            isWhitelisted: ipInfo.isWhitelisted,
            whitelistCategory: ipInfo.whitelistEntry?.category || null,
            endpoint: targetEndpoint,
            severity: 'INFO',
            authStatus: 'SUCCESS',
            reason: `Autentikasi berhasil (${loginMethod})`,
            skipIncidentMirror: true
        });
    }

    // =========================================================================
    // SPECIALIZED ENDPOINT PROTECTORS (OTP, Registration, Password Reset, OAuth)
    // =========================================================================
    async checkActionRateLimit({
        req,
        actionType, // 'OTP_SEND' | 'OTP_VERIFY' | 'REGISTRATION' | 'PASSWORD_RESET' | 'OAUTH' | 'SENSITIVE_API'
        portal = 'all',
        targetIdentifier = '',
        maxPerTarget = 5,
        maxPerIp = 12,
        windowMinutes = 10
    }) {
        await this.ensureInitialized();
        const ipInfo = await this._resolveIpWithFreshWhitelist(req);
        const endpoint = req?.originalUrl || '/';
        const windowMs = windowMinutes * 60 * 1000;

        // Manual emergency block always wins
        const manualBlock = this.findManualEmergencyIpBlock(ipInfo.ip);
        if (manualBlock) {
            return {
                allowed: false,
                httpStatus: 403,
                retryAfterSec: 900,
                message: 'Akses dari alamat IP Anda telah diblokir oleh Administrator Keamanan.'
            };
        }

        const eventTypeMap = {
            OTP_SEND: CANONICAL_EVENTS.OTP_RATE_LIMITED,
            OTP_VERIFY: CANONICAL_EVENTS.OTP_RATE_LIMITED,
            REGISTRATION: CANONICAL_EVENTS.REGISTRATION_RATE_LIMITED,
            PASSWORD_RESET: CANONICAL_EVENTS.PASSWORD_RESET_RATE_LIMITED,
            OAUTH: CANONICAL_EVENTS.LOGIN_RATE_LIMITED,
            SENSITIVE_API: CANONICAL_EVENTS.LOGIN_RATE_LIMITED
        };
        const canonicalEvent = eventTypeMap[actionType] || CANONICAL_EVENTS.LOGIN_RATE_LIMITED;

        const cleanTarget = targetIdentifier ? this.normalizeAccountKey(portal, targetIdentifier) : '';
        if (cleanTarget && maxPerTarget > 0) {
            const targetCount = await this._incrementCounter(
                `act:${actionType}:tgt:${cleanTarget}`,
                actionType,
                String(targetIdentifier).slice(0, 120),
                portal,
                windowMs
            );
            if (targetCount > maxPerTarget) {
                await this.recordSecurityEvent({
                    req,
                    eventType: canonicalEvent,
                    username: String(targetIdentifier).slice(0, 120),
                    role: this._portalToRole(portal),
                    portal,
                    ipAddress: ipInfo.ip,
                    ipScope: ipInfo.scope,
                    isWhitelisted: ipInfo.isWhitelisted,
                    whitelistCategory: ipInfo.whitelistEntry?.category || null,
                    endpoint,
                    severity: 'WARNING',
                    authStatus: 'RATE_LIMITED',
                    reason: `Batas ${actionType} per akun/target terlampaui (${targetCount}/${maxPerTarget} dalam ${windowMinutes}m)`
                });
                return {
                    allowed: false,
                    httpStatus: 429,
                    retryAfterSec: windowMinutes * 60,
                    message: `Terlalu banyak permintaan untuk akun ini. Silakan tunggu ${windowMinutes} menit.`
                };
            }
        }

        // Per-IP ceiling for action endpoints (whitelisted IPs get 3x higher ceiling so API protection remains active per Section 4!)
        const effectiveIpMax = ipInfo.isWhitelisted ? maxPerIp * 3 : maxPerIp;
        const ipCount = await this._incrementCounter(
            `act:${actionType}:ip:${portal}:${ipInfo.ip}`,
            actionType,
            ipInfo.ip,
            portal,
            windowMs
        );
        if (ipCount > effectiveIpMax) {
            await this.recordSecurityEvent({
                req,
                eventType: canonicalEvent,
                username: targetIdentifier ? String(targetIdentifier).slice(0, 120) : null,
                role: this._portalToRole(portal),
                portal,
                ipAddress: ipInfo.ip,
                ipScope: ipInfo.scope,
                isWhitelisted: ipInfo.isWhitelisted,
                whitelistCategory: ipInfo.whitelistEntry?.category || null,
                endpoint,
                severity: 'HIGH',
                authStatus: 'RATE_LIMITED',
                reason: `Batas ${actionType} per IP terlampaui (${ipCount}/${effectiveIpMax} dalam ${windowMinutes}m)`
            });
            return {
                allowed: false,
                httpStatus: 429,
                retryAfterSec: windowMinutes * 60,
                message: `Terlalu banyak permintaan dari jaringan Anda. Silakan coba kembali dalam ${windowMinutes} menit.`
            };
        }

        return { allowed: true, ipInfo };
    }

    // =========================================================================
    // AUTOMATED ATTACK DETECTION (Section 11) & COOLDOWN NOTIFICATIONS (Section 16)
    // =========================================================================
    _trackAnomalyAndGetDistinctCounts(ip, accountKey) {
        const now = Date.now();
        const cutoff = now - 10 * 60 * 1000;

        if (!this.ipAccountsMap.has(ip)) this.ipAccountsMap.set(ip, new Map());
        const accMap = this.ipAccountsMap.get(ip);
        for (const [k, ts] of accMap.entries()) {
            if (ts < cutoff) accMap.delete(k);
        }
        if (accountKey) accMap.set(accountKey, now);

        let distinctIpsOnAccount = 1;
        if (accountKey) {
            if (!this.accountIpsMap.has(accountKey)) this.accountIpsMap.set(accountKey, new Map());
            const ipMap = this.accountIpsMap.get(accountKey);
            for (const [k, ts] of ipMap.entries()) {
                if (ts < cutoff) ipMap.delete(k);
            }
            ipMap.set(ip, now);
            distinctIpsOnAccount = ipMap.size;
        }

        if (this.ipAccountsMap.size > 5000) this.ipAccountsMap.clear();
        if (this.accountIpsMap.size > 5000) this.accountIpsMap.clear();

        return {
            distinctAccountsOnIp: accMap.size,
            distinctIpsOnAccount
        };
    }

    _recordBurstAndCheckSuspicious({ req, ipInfo, portal, roleLabel, cleanUser, targetEndpoint }) {
        const now = Date.now();
        const window15s = now - 15000;
        const list = (this.ipBurstTimestamps.get(ipInfo.ip) || []).filter((t) => t > window15s);
        list.push(now);
        this.ipBurstTimestamps.set(ipInfo.ip, list);

        const ua = String(req?.headers?.['user-agent'] || '');
        const scannerMatch = /(sqlmap|nikto|hydra|medusa|patator|gobuster|ffuf|nuclei|dirbuster|masscan|zgrab)/i.exec(ua);

        if (scannerMatch) {
            this.recordSecurityEvent({
                req,
                eventType: CANONICAL_EVENTS.SUSPICIOUS_LOGIN_ACTIVITY,
                username: cleanUser || null,
                role: roleLabel,
                portal,
                ipAddress: ipInfo.ip,
                ipScope: ipInfo.scope,
                isWhitelisted: ipInfo.isWhitelisted,
                whitelistCategory: ipInfo.whitelistEntry?.category || null,
                endpoint: targetEndpoint,
                severity: 'CRITICAL',
                authStatus: 'FAILED',
                reason: `Automated security scanner User-Agent terdeteksi (${scannerMatch[1]})`
            }).catch(() => {});
        } else if (list.length === 8) {
            this.recordSecurityEvent({
                req,
                eventType: CANONICAL_EVENTS.SUSPICIOUS_LOGIN_ACTIVITY,
                username: cleanUser || null,
                role: roleLabel,
                portal,
                ipAddress: ipInfo.ip,
                ipScope: ipInfo.scope,
                isWhitelisted: ipInfo.isWhitelisted,
                whitelistCategory: ipInfo.whitelistEntry?.category || null,
                endpoint: targetEndpoint,
                severity: 'HIGH',
                authStatus: 'FAILED',
                reason: `Frekuensi request autentikasi otomatis tidak wajar (${list.length} percobaan dalam 15 detik)`
            }).catch(() => {});
        }
    }

    async _evaluateSuspiciousPatterns({
        req,
        ipInfo,
        portal,
        roleLabel,
        cleanUser,
        targetEndpoint,
        accFailures,
        ipFailures,
        distinctAccountsOnIp,
        distinctIpsOnAccount
    }) {
        const reasons = [];
        let severity = 'WARNING';

        // 1. Credential Stuffing / Username Spraying from 1 IP (NAT-conscious: >= 5 distinct accounts failing in 10m)
        if (distinctAccountsOnIp >= 5) {
            reasons.push(`Credential stuffing / banyak akun berbeda dicoba dari satu IP (${distinctAccountsOnIp} akun dalam 10 menit)`);
            severity = distinctAccountsOnIp >= 9 ? 'CRITICAL' : 'HIGH';
        }

        // 2. Distributed Brute Force: 1 account attacked from >= 4 distinct IPs
        if (distinctIpsOnAccount >= 4) {
            reasons.push(`Distributed brute force: akun "${cleanUser}" dicoba dari ${distinctIpsOnAccount} alamat IP berbeda`);
            severity = portal === 'admin' ? 'CRITICAL' : 'HIGH';
        }

        // 3. Injection / Random fuzzed username probe
        if (cleanUser && (/('|--|;|<script|union\s+select|\$\{|\.\.\/)/i.test(cleanUser) || (cleanUser.length >= 20 && !cleanUser.includes('@') && /[0-9]/.test(cleanUser) && /[a-z]/i.test(cleanUser) && /[^a-z0-9_.@+-]/i.test(cleanUser)))) {
            reasons.push(`Pola input identitas mencurigakan / fuzzing pada endpoint autentikasi`);
            if (severity !== 'CRITICAL') severity = 'HIGH';
        }

        // 4. Targeted attack on Admin account
        if ((portal === 'admin' || portal === 'noc') && accFailures >= 3) {
            reasons.push(`Percobaan gagal berulang (${accFailures}x) pada akun privilese ${roleLabel} "${cleanUser}"`);
            if (severity === 'WARNING') severity = 'HIGH';
        }

        if (reasons.length === 0) return;

        const combinedReason = reasons.join('; ');
        await this.recordSecurityEvent({
            req,
            eventType: CANONICAL_EVENTS.SUSPICIOUS_LOGIN_ACTIVITY,
            username: cleanUser || null,
            role: roleLabel,
            portal,
            ipAddress: ipInfo.ip,
            ipScope: ipInfo.scope,
            isWhitelisted: ipInfo.isWhitelisted,
            whitelistCategory: ipInfo.whitelistEntry?.category || null,
            endpoint: targetEndpoint,
            severity,
            authStatus: 'FAILED',
            reason: combinedReason,
            metadata: { accFailures, ipFailures, distinctAccountsOnIp, distinctIpsOnAccount }
        });

        if (severity === 'HIGH' || severity === 'CRITICAL') {
            await this.notifySecurityAlert({
                dedupKey: `suspicious:${portal}:${ipInfo.ip}:${distinctIpsOnAccount >= 4 ? cleanUser : 'ip'}`,
                title: `[${severity}] Aktivitas Login Mencurigakan Terdeteksi`,
                message: `${combinedReason} (Portal: ${portal.toUpperCase()}, IP: ${ipInfo.ip}).`
            });
        }
    }

    async notifySecurityAlert({ dedupKey, title, message }) {
        const policy = this.getPolicy();
        if (!policy.notificationsEnabled) return false;

        const now = Date.now();
        const cooldownUntil = this.alertCooldownMap.get(dedupKey) || 0;
        if (now < cooldownUntil) {
            return false; // Deduplicated within cooldown window!
        }

        this.alertCooldownMap.set(dedupKey, now + policy.notificationCooldownMinutes * 60 * 1000);

        try {
            await adminNotificationService.addNotification('security', title, message);
        } catch (err) {
            logger.warn(`[AUTH-SECURITY] Admin notification insert skipped: ${err.message}`);
        }
        return true;
    }

    async _logWhitelistExemptionOnce({ req, ipInfo, cleanUser, roleLabel, portal, targetEndpoint, ipFailures }) {
        const now = Date.now();
        const until = this.exemptLogCooldown.get(ipInfo.ip) || 0;
        if (now < until) return;
        this.exemptLogCooldown.set(ipInfo.ip, now + 5 * 60 * 1000);

        await this.recordSecurityEvent({
            req,
            eventType: CANONICAL_EVENTS.IP_WHITELIST_BLOCK_EXEMPTED,
            username: cleanUser || null,
            role: roleLabel,
            portal,
            ipAddress: ipInfo.ip,
            ipScope: ipInfo.scope,
            isWhitelisted: true,
            whitelistCategory: ipInfo.whitelistEntry?.category || null,
            endpoint: targetEndpoint,
            severity: 'INFO',
            authStatus: 'EXEMPTED',
            reason: `IP ${ipInfo.ip} dikecualikan dari IP-based lockout biasa karena terdaftar pada Whitelist (${ipInfo.whitelistEntry?.network_name || ipInfo.whitelistEntry?.category}); proteksi per-akun tetap aktif.`,
            metadata: { ipFailures, whitelistId: ipInfo.whitelistEntry?.id, ipOrCidr: ipInfo.whitelistEntry?.ip_or_cidr }
        });
    }

    // =========================================================================
    // STANDARDIZED WIB SECURITY EVENT LOGGING (Section 12)
    // Never logs passwords, OTPs, tokens, or secrets!
    // =========================================================================
    async recordSecurityEvent({
        req = null,
        eventType,
        username = null,
        role = null,
        portal = 'all',
        ipAddress = null,
        ipScope = null,
        isWhitelisted = false,
        whitelistCategory = null,
        endpoint = null,
        severity = 'INFO',
        authStatus = 'INFO',
        reason = '',
        metadata = null,
        skipIncidentMirror = false
    }) {
        try {
            await this.ensureInitialized();
            const ip = ipAddress || (req ? resolveTrustedClientIp(req) : '0.0.0.0');
            const scope = ipScope || classifyIpScope(ip);
            const ua = req?.headers?.['user-agent']
                ? String(req.headers['user-agent']).replace(/[\r\n]+/g, ' ').slice(0, 400)
                : null;
            const ep = endpoint || req?.originalUrl || null;
            const wib = formatWibNow();

            // Scrub any accidental secret fields from metadata
            let safeMetaJson = null;
            if (metadata && typeof metadata === 'object') {
                const clone = {};
                for (const [k, v] of Object.entries(metadata)) {
                    if (/(password|passwd|pwd|secret|token|otp|pin|cookie|authorization)/i.test(k)) continue;
                    clone[k] = v;
                }
                safeMetaJson = JSON.stringify(clone).slice(0, 3000);
            }

            await dbRun(
                `INSERT INTO security_auth_events
                 (timestamp_wib, event_type, username, role, portal, ip_address, ip_scope, is_whitelisted, whitelist_category,
                  user_agent, endpoint, severity, auth_status, reason, metadata_json)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                [
                    wib,
                    eventType,
                    username ? String(username).slice(0, 120) : null,
                    role ? String(role).slice(0, 40) : null,
                    portal ? String(portal).slice(0, 40) : null,
                    ip,
                    scope,
                    isWhitelisted ? 1 : 0,
                    whitelistCategory || null,
                    ua,
                    ep ? String(ep).slice(0, 255) : null,
                    severity,
                    authStatus,
                    reason ? String(reason).slice(0, 500) : null,
                    safeMetaJson
                ]
            );

            // Mirror non-trivial security events into Monitoring Center's immutable hash-chained security_events table!
            if (!skipIncidentMirror && eventType !== CANONICAL_EVENTS.LOGIN_SUCCESS) {
                const riskMap = { INFO: 20, WARNING: 45, HIGH: 75, CRITICAL: 95 };
                await auditService.logSecurityIncident({
                    req,
                    eventType,
                    severity,
                    riskScore: riskMap[severity] || 50,
                    actorType: 'human',
                    actorRole: role || this._portalToRole(portal),
                    actorId: username ? String(username).slice(0, 120) : null,
                    actorName: username ? String(username).slice(0, 120) : (role || 'Anonymous'),
                    ipAddress: ip,
                    userAgent: ua,
                    targetResource: ep || `portal:${portal}`,
                    description: reason || eventType,
                    details: {
                        portal,
                        ipScope: scope,
                        isWhitelisted: Boolean(isWhitelisted),
                        whitelistCategory,
                        authStatus,
                        ...(metadata || {})
                    },
                    status: authStatus === 'ADMIN_ACTION' ? 'OPEN' : 'BLOCKED',
                    skipActivityMirror: true
                }).catch(() => {});
            }
        } catch (err) {
            logger.warn(`[AUTH-SECURITY] Failed writing security_auth_events: ${err.message}`);
        }
    }

    // =========================================================================
    // ADMIN SECURITY DASHBOARD QUERIES & MANUAL CONTROLS (Section 13)
    // =========================================================================
    async unlockAccountOrLockout(lockIdOrKey, req = null) {
        await this.ensureInitialized();
        const row = /^\d+$/.test(String(lockIdOrKey))
            ? await dbGet(`SELECT * FROM security_lockouts WHERE id = ?`, [Number(lockIdOrKey)])
            : await dbGet(`SELECT * FROM security_lockouts WHERE lock_key = ?`, [String(lockIdOrKey)]);

        if (!row) {
            const err = new Error('Data lockout/blokir tidak ditemukan.');
            err.statusCode = 404;
            throw err;
        }

        const adminName = req?.session?.adminUser || 'Admin';
        const nowWib = formatWibNow();
        this.lockoutCache.delete(row.lock_key);
        await dbRun(
            `UPDATE security_lockouts SET is_active = 0, unlocked_by = ?, unlocked_at = ? WHERE id = ?`,
            [adminName, nowWib, row.id]
        );

        if (row.lock_type === 'ACCOUNT_TEMP') {
            const accKey = row.lock_key.replace(/^account:/, '');
            await this._resetCounter(`fail:acc:${accKey}`);
        } else if (row.lock_type === 'IP_TEMP') {
            await this._resetCounter(`fail:ip:${row.target_value}`);
        }

        if (req) {
            await auditService.logAdminAction(
                req,
                'UPDATE',
                'SECURITY',
                'UNLOCK',
                `Unlocked ${row.lock_type} for ${row.target_value}`,
                { beforeData: row }
            );
        }

        return { unlocked: true, row };
    }

    /**
     * Penjaga scanning (services/scanGuard.js). Hanya mengenali blokir yang dibuat oleh SCAN_GUARD,
     * sehingga blokir manual admin tidak ikut memengaruhi akses situs secara umum.
     */
    getScanBlock(clientIp) {
        const ip = normalizeIpAddress(clientIp);
        if (!ip) return null;
        const entry = this._getActiveLockFromCache(`manual_ip:${ip}`);
        return entry && entry.createdBy === 'SCAN_GUARD' ? entry : null;
    }

    async autoBlockIpFromScan({ ip, reason, durationMs, details = {} }) {
        await this.ensureInitialized();
        const clean = normalizeIpAddress(ip);
        if (!clean) return null;
        const existing = this._getActiveLockFromCache(`manual_ip:${clean}`);
        // Jangan menimpa blokir manual buatan admin
        if (existing && existing.createdBy !== 'SCAN_GUARD') return existing;
        const entry = await this._setLockout({
            lockKey: `manual_ip:${clean}`,
            lockType: 'IP_MANUAL_EMERGENCY',
            targetValue: clean,
            portal: 'all',
            reason: String(reason || 'Scan otomatis terdeteksi').slice(0, 300),
            failureCount: 0,
            durationMs: durationMs || null,
            createdBy: 'SCAN_GUARD'
        });
        await this.recordSecurityEvent({
            eventType: CANONICAL_EVENTS.IP_RATE_LIMITED,
            username: 'SCAN_GUARD',
            role: 'System',
            portal: 'all',
            ipAddress: clean,
            endpoint: null,
            severity: 'HIGH',
            authStatus: 'BLOCKED',
            reason: `Blokir otomatis (scan): ${String(reason || '').slice(0, 200)}`,
            metadata: { blockedTarget: clean, ...details }
        });
        return entry;
    }

    async manualBlockIp({ ipOrCidr, reason = 'Diblokir manual oleh Administrator', durationMinutes = 0 }, req = null) {
        await this.ensureInitialized();
        const parsed = parseAndNormalizeIpOrCidr(ipOrCidr);
        if (!parsed.valid) {
            const err = new Error(parsed.message);
            err.statusCode = 400;
            throw err;
        }

        // Prevent Admin from accidentally locking out their own live IP!
        const callerIp = req ? resolveTrustedClientIp(req) : null;
        if (callerIp && ipMatchesCidrOrSingle(callerIp, parsed.normalized)) {
            const err = new Error(`Tidak dapat memblokir IP/jaringan Anda sendiri (${callerIp}) untuk mencegah kehilangan akses.`);
            err.statusCode = 400;
            throw err;
        }

        const adminName = req?.session?.adminUser || 'Admin';
        const durMin = Number(durationMinutes || 0);
        const durationMs = durMin > 0 ? durMin * 60 * 1000 : null;
        const lockKey = `manual_ip:${parsed.normalized}`;

        const entry = await this._setLockout({
            lockKey,
            lockType: 'IP_MANUAL_EMERGENCY',
            targetValue: parsed.normalized,
            portal: 'all',
            reason: String(reason || 'Manual Security Block').trim().slice(0, 300),
            failureCount: 0,
            durationMs,
            createdBy: adminName
        });

        await this.recordSecurityEvent({
            req,
            eventType: CANONICAL_EVENTS.IP_RATE_LIMITED,
            username: adminName,
            role: 'Admin',
            portal: 'admin',
            ipAddress: callerIp || '127.0.0.1',
            endpoint: req?.originalUrl || '/admin/security/ip-block',
            severity: 'HIGH',
            authStatus: 'ADMIN_ACTION',
            reason: `Blokir darurat/manual IP ${parsed.normalized}: ${reason}`,
            metadata: { blockedTarget: parsed.normalized, durationMinutes: durMin || 'until_unblocked' }
        });

        if (req) {
            await auditService.logAdminAction(
                req,
                'CREATE',
                'SECURITY',
                'MANUAL_IP_BLOCK',
                `Manually blocked IP/CIDR ${parsed.normalized}`,
                { afterData: entry }
            );
        }

        return entry;
    }

    async getDashboardAnalytics({ hours = 24 } = {}) {
        await this.ensureInitialized();
        const safeHours = Math.max(1, Math.min(720, Number(hours) || 24));
        const sinceWib = formatWibFromMs(Date.now() - safeHours * 3600 * 1000);
        const nowMs = Date.now();

        const [
            totalsRow,
            portalRows,
            topIps,
            topUsernames,
            captchaRows,
            ipBlockHistory,
            activeLockouts,
            whitelists,
            recentEvents
        ] = await Promise.all([
            dbGet(
                `SELECT
                    SUM(CASE WHEN event_type = 'LOGIN_SUCCESS' THEN 1 ELSE 0 END) AS login_success,
                    SUM(CASE WHEN event_type = 'LOGIN_FAILED' THEN 1 ELSE 0 END) AS login_failed,
                    SUM(CASE WHEN event_type IN ('LOGIN_RATE_LIMITED','IP_RATE_LIMITED','ACCOUNT_TEMPORARILY_LOCKED','OTP_RATE_LIMITED','REGISTRATION_RATE_LIMITED','PASSWORD_RESET_RATE_LIMITED') THEN 1 ELSE 0 END) AS rate_limited,
                    SUM(CASE WHEN event_type = 'SUSPICIOUS_LOGIN_ACTIVITY' THEN 1 ELSE 0 END) AS suspicious,
                    SUM(CASE WHEN event_type IN ('CAPTCHA_REQUIRED','CAPTCHA_FAILED') THEN 1 ELSE 0 END) AS captcha_events,
                    SUM(CASE WHEN event_type = 'IP_WHITELIST_BLOCK_EXEMPTED' THEN 1 ELSE 0 END) AS whitelist_exemptions
                 FROM security_auth_events
                 WHERE timestamp_wib >= ?`,
                [sinceWib]
            ),
            dbAll(
                `SELECT COALESCE(portal, 'unknown') AS portal,
                        SUM(CASE WHEN event_type = 'LOGIN_SUCCESS' THEN 1 ELSE 0 END) AS success_count,
                        SUM(CASE WHEN event_type = 'LOGIN_FAILED' THEN 1 ELSE 0 END) AS failed_count,
                        COUNT(*) AS total_events
                 FROM security_auth_events
                 WHERE timestamp_wib >= ?
                 GROUP BY COALESCE(portal, 'unknown')
                 ORDER BY total_events DESC`,
                [sinceWib]
            ),
            dbAll(
                `SELECT ip_address, ip_scope, MAX(is_whitelisted) AS is_whitelisted,
                        COUNT(*) AS total_attempts,
                        SUM(CASE WHEN event_type = 'LOGIN_FAILED' THEN 1 ELSE 0 END) AS failed_attempts,
                        MAX(timestamp_wib) AS last_seen
                 FROM security_auth_events
                 WHERE timestamp_wib >= ? AND event_type IN ('LOGIN_FAILED','LOGIN_SUCCESS','LOGIN_RATE_LIMITED','IP_RATE_LIMITED','SUSPICIOUS_LOGIN_ACTIVITY')
                 GROUP BY ip_address
                 ORDER BY failed_attempts DESC, total_attempts DESC
                 LIMIT 10`,
                [sinceWib]
            ),
            dbAll(
                `SELECT username, portal,
                        COUNT(*) AS total_attempts,
                        SUM(CASE WHEN event_type = 'LOGIN_FAILED' THEN 1 ELSE 0 END) AS failed_attempts,
                        MAX(timestamp_wib) AS last_seen
                 FROM security_auth_events
                 WHERE timestamp_wib >= ? AND username IS NOT NULL AND TRIM(username) != ''
                   AND event_type IN ('LOGIN_FAILED','ACCOUNT_TEMPORARILY_LOCKED','LOGIN_RATE_LIMITED')
                 GROUP BY username, portal
                 ORDER BY failed_attempts DESC
                 LIMIT 10`,
                [sinceWib]
            ),
            dbAll(
                `SELECT id, timestamp_wib, event_type, username, portal, ip_address, reason
                 FROM security_auth_events
                 WHERE event_type IN ('CAPTCHA_REQUIRED','CAPTCHA_FAILED')
                 ORDER BY id DESC LIMIT 25`
            ),
            dbAll(
                `SELECT * FROM security_lockouts
                 WHERE lock_type IN ('IP_TEMP','IP_MANUAL_EMERGENCY')
                 ORDER BY id DESC LIMIT 30`
            ),
            dbAll(
                `SELECT * FROM security_lockouts
                 WHERE is_active = 1 AND (expires_at_ms IS NULL OR expires_at_ms > ?)
                 ORDER BY id DESC`,
                [nowMs]
            ),
            this.listWhitelists(),
            dbAll(
                `SELECT * FROM security_auth_events ORDER BY id DESC LIMIT 100`
            )
        ]);

        return {
            windowHours: safeHours,
            sinceWib,
            metrics: {
                loginSuccess: Number(totalsRow?.login_success || 0),
                loginFailed: Number(totalsRow?.login_failed || 0),
                rateLimited: Number(totalsRow?.rate_limited || 0),
                suspicious: Number(totalsRow?.suspicious || 0),
                captchaEvents: Number(totalsRow?.captcha_events || 0),
                whitelistExemptions: Number(totalsRow?.whitelist_exemptions || 0),
                activeAccountLocks: activeLockouts.filter((l) => l.lock_type === 'ACCOUNT_TEMP').length,
                activeIpBlocks: activeLockouts.filter((l) => l.lock_type !== 'ACCOUNT_TEMP').length,
                activeWhitelists: whitelists.filter((w) => w.effective_active).length
            },
            portalDistribution: portalRows,
            topIps,
            topUsernames,
            captchaHistory: captchaRows,
            ipBlockHistory,
            activeLockouts,
            whitelists,
            recentEvents,
            policy: this.getPolicy(),
            turnstile: this.getPublicTurnstileConfig(),
            storageBackend: this.redis.getStatus()
        };
    }

    async querySecurityEvents({ eventType = '', portal = '', severity = '', ip = '', username = '', limit = 100 } = {}) {
        await this.ensureInitialized();
        const clauses = ['1=1'];
        const params = [];

        if (eventType) {
            clauses.push('event_type = ?');
            params.push(String(eventType).trim());
        }
        if (portal) {
            clauses.push('portal = ?');
            params.push(String(portal).trim().toLowerCase());
        }
        if (severity) {
            clauses.push('severity = ?');
            params.push(String(severity).trim().toUpperCase());
        }
        if (ip) {
            clauses.push('ip_address LIKE ?');
            params.push(`%${String(ip).trim()}%`);
        }
        if (username) {
            clauses.push('username LIKE ?');
            params.push(`%${String(username).trim()}%`);
        }

        const safeLimit = Math.max(1, Math.min(500, Number(limit) || 100));
        params.push(safeLimit);

        return dbAll(
            `SELECT * FROM security_auth_events WHERE ${clauses.join(' AND ')} ORDER BY id DESC LIMIT ?`,
            params
        );
    }

    async getEventById(id) {
        await this.ensureInitialized();
        const row = await dbGet(`SELECT * FROM security_auth_events WHERE id = ?`, [Number(id)]);
        if (row && row.metadata_json) {
            try {
                row.metadata = JSON.parse(row.metadata_json);
            } catch (_) {
                row.metadata = null;
            }
        }
        return row;
    }

    async cleanupExpiredState() {
        const now = Date.now();
        for (const [k, v] of this.counterCache.entries()) {
            if (v.expiresMs <= now) this.counterCache.delete(k);
        }
        for (const [k, v] of this.lockoutCache.entries()) {
            if (v.expiresAtMs && v.expiresAtMs <= now) this.lockoutCache.delete(k);
        }
        for (const [k, exp] of this.alertCooldownMap.entries()) {
            if (exp <= now) this.alertCooldownMap.delete(k);
        }
        await dbRun(`DELETE FROM security_rate_counters WHERE expires_ms <= ?`, [now]).catch(() => {});
        await dbRun(`UPDATE security_lockouts SET is_active = 0 WHERE is_active = 1 AND expires_at_ms IS NOT NULL AND expires_at_ms <= ?`, [now]).catch(() => {});
        await dbRun(`DELETE FROM security_used_captcha_tokens WHERE expires_at_ms <= ?`, [now]).catch(() => {});
    }

    async _resolveIpWithFreshWhitelist(req) {
        if (Date.now() - this.whitelistLoadedAt > 30000) {
            await this.reloadWhitelistCache();
        }
        return this.getTrustedIpInfo(req);
    }

    _portalToRole(portal) {
        const p = String(portal || '').toLowerCase();
        const map = {
            admin: 'Admin',
            noc: 'NOC',
            customer: 'Customer',
            collector: 'Collector',
            technician: 'Technician',
            cashier: 'Cashier',
            agent: 'Agent',
            oauth: 'OAuth'
        };
        return map[p] || 'User';
    }
}

const authSecurityService = new AuthSecurityService();

module.exports = {
    authSecurityService,
    CANONICAL_EVENTS,
    WHITELIST_CATEGORIES
};
