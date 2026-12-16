/**
 * MediaTech Billing — Centralized Multi-Device FCM Management & Dispatch Engine
 *
 * Handles:
 *  - Multi-device token registration, token refresh, ownership transfer & logout unlinking
 *  - Multicast FCM dispatching (up to 500 tokens/chunk) with per-device logging & exponential backoff
 *  - Automatic invalid-token deactivation without affecting sibling devices on the same account
 *  - Delivery / Open telemetry tracking
 *  - Server-side paginated monitoring, device diagnostics, test notifications & DB maintenance
 *  - Strict token masking & append-only administrative audit logging
 */
const crypto = require('crypto');
const db = require('./database');
const fcmService = require('./fcmService');
const logger = require('../config/logger');
const { runFcmMigration, sha256Hex } = require('../migrations/fcm_schema');
const { getSetting, updateSetting } = require('../config/settingsManager');

const MULTICAST_CHUNK_SIZE = 500;
const PERMANENT_INVALID_TOKEN_CODES = new Set([
    'messaging/registration-token-not-registered',
    'messaging/invalid-registration-token'
]);
const TRANSIENT_RETRYABLE_CODES = new Set([
    'messaging/unavailable',
    'messaging/internal-error',
    'messaging/server-unavailable',
    'messaging/quota-exceeded'
]);

const ROLE_TABLE_MAP = {
    customer: { table: 'customers', nameExpr: "COALESCE(name, username, 'Pelanggan')", legacyFcmCol: true, defaultApp: 'Portal Customer', defaultUrl: '/customer/notifications' },
    admin: { table: 'admins', nameExpr: "COALESCE(name, username, 'Admin')", legacyFcmCol: true, defaultApp: 'Admin MediaTech', defaultUrl: '/admin/notifications' },
    collector: { table: 'collectors', nameExpr: "COALESCE(name, 'Kolektor')", legacyFcmCol: true, defaultApp: 'Portal Kolektor', defaultUrl: '/collector/notifications' },
    technician: { table: 'technicians', nameExpr: "COALESCE(name, 'Teknisi')", legacyFcmCol: true, defaultApp: 'Portal Teknisi', defaultUrl: '/technician/dashboard' },
    agent: { table: 'agents', nameExpr: "COALESCE(name, username, 'Agen')", legacyFcmCol: true, defaultApp: 'Portal Agen', defaultUrl: '/agent/dashboard' },
    noc: { table: 'noc_accounts', nameExpr: "COALESCE(name, username, 'NOC')", legacyFcmCol: false, defaultApp: 'NOC MediaTech', defaultUrl: '/noc/dashboard' }
};

function dbRun(sql, params = []) {
    return new Promise((resolve, reject) => {
        db.run(sql, params, function (err) {
            return err ? reject(err) : resolve(this);
        });
    });
}

function dbGet(sql, params = []) {
    return new Promise((resolve, reject) => {
        db.get(sql, params, (err, row) => {
            return err ? reject(err) : resolve(row || null);
        });
    });
}

function dbAll(sql, params = []) {
    return new Promise((resolve, reject) => {
        db.all(sql, params, (err, rows) => {
            return err ? reject(err) : resolve(rows || []);
        });
    });
}

function nowJakartaSql() {
    const d = new Date(Date.now() + 7 * 3600 * 1000);
    return d.toISOString().replace('T', ' ').slice(0, 19);
}

function normalizeRole(rawRole) {
    const r = String(rawRole || '').trim().toLowerCase();
    if (r === 'customer' || r === 'pelanggan') return 'customer';
    if (r === 'admin' || r === 'super_admin' || r === 'superadmin' || r === 'owner') return 'admin';
    if (r === 'collector' || r === 'kolektor') return 'collector';
    if (r === 'technician' || r === 'teknisi') return 'technician';
    if (r === 'agent' || r === 'agen') return 'agent';
    if (r === 'noc') return 'noc';
    return r || 'customer';
}

function displayRoleLabel(role) {
    const map = {
        customer: 'Customer',
        admin: 'Admin',
        collector: 'Kolektor',
        technician: 'Teknisi',
        agent: 'Agen',
        noc: 'NOC'
    };
    return map[normalizeRole(role)] || String(role || '');
}

/**
 * Strictly mask FCM token so full tokens are NEVER exposed in UI, APIs, or logs (Section 7.B & 11).
 */
function maskToken(token) {
    if (!token) return '-';
    const s = String(token).trim();
    if (s.length <= 20) return `${s.slice(0, 4)}••••••••${s.slice(-4)}`;
    return `${s.slice(0, 10)}••••••••••••${s.slice(-8)}`;
}

/**
 * Sanitize error strings before storing in database or returning to UI.
 */
function sanitizeErrorMessage(rawMsg) {
    if (!rawMsg) return null;
    let s = String(rawMsg)
        .replace(/-----BEGIN[\s\S]*?-----/g, '[REDACTED_KEY]')
        .replace(/[A-Za-z0-9_-]{80,}/g, '[MASKED_TOKEN]')
        .trim();
    if (s.length > 350) s = s.slice(0, 350) + '...';
    return s;
}

/**
 * Parse basic device model & platform hints from User-Agent when legacy APK only sends raw token.
 */
function parseUserAgentHints(userAgent = '') {
    const ua = String(userAgent || '');
    let platform = 'web';
    let deviceModel = '';
    let manufacturer = '';

    if (/android/i.test(ua)) {
        platform = 'android';
        const m = ua.match(/Android\s+([0-9.]+);\s*([^;)]+)/i);
        if (m) {
            const modelRaw = m[2].replace(/\s*Build\/.*$/i, '').trim();
            deviceModel = modelRaw.slice(0, 64);
            if (/^SM-|SAMSUNG/i.test(modelRaw)) manufacturer = 'Samsung';
            else if (/REDMI|POCO|MI\s|XIAOMI|2\d{4}[A-Z0-9]+/i.test(modelRaw)) manufacturer = 'Xiaomi';
            else if (/CPH|OPPO/i.test(modelRaw)) manufacturer = 'OPPO';
            else if (/V\d{4}|VIVO/i.test(modelRaw)) manufacturer = ' vivo';
            else if (/RMX|REALME/i.test(modelRaw)) manufacturer = 'realme';
            else if (/INFINIX/i.test(modelRaw)) manufacturer = 'Infinix';
            else manufacturer = 'Android';
        }
    } else if (/iphone|ipad|ipod/i.test(ua)) {
        platform = 'ios';
        deviceModel = /ipad/i.test(ua) ? 'iPad' : 'iPhone';
        manufacturer = 'Apple';
    } else if (/windows/i.test(ua)) {
        platform = 'web';
        deviceModel = 'Windows Browser';
    } else if (/macintosh/i.test(ua)) {
        platform = 'web';
        deviceModel = 'macOS Browser';
    } else if (/linux/i.test(ua)) {
        platform = 'web';
        deviceModel = 'Linux Browser';
    }

    return {
        platform,
        deviceModel: deviceModel || (platform === 'android' ? 'Android Device' : 'Web Browser'),
        manufacturer: (manufacturer || '').trim() || (platform === 'android' ? 'Android' : 'Browser')
    };
}

function sanitizeShortText(val, maxLen = 100, fallback = null) {
    if (val === undefined || val === null) return fallback;
    const s = String(val).replace(/[\u0000-\u001f<>]/g, '').trim();
    if (!s) return fallback;
    return s.slice(0, maxLen);
}

function sanitizeInstallationId(rawId, tokenHash) {
    if (rawId && typeof rawId === 'string') {
        const cleaned = rawId.trim().replace(/[^A-Za-z0-9._:-]/g, '').slice(0, 96);
        if (cleaned.length >= 8) return cleaned;
    }
    // Deterministic per-token fallback so legacy APKs on HP #1 and HP #2 NEVER collide!
    return `apk-inst-${tokenHash.slice(0, 16)}`;
}

function sanitizePermissionState(rawPerm) {
    const p = String(rawPerm || '').trim().toLowerCase();
    if (['granted', 'denied', 'default', 'prompt', 'unknown'].includes(p)) {
        return p === 'prompt' ? 'default' : p;
    }
    return 'granted'; // Token generation on Android SDK 33+ or pre-33 implies notification channel capability unless reported denied
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class FCMDeviceService {
    async ensureReady() {
        await runFcmMigration();
    }

    maskToken(token) {
        return maskToken(token);
    }

    normalizeRole(role) {
        return normalizeRole(role);
    }

    /**
     * Append-only FCM administrative & lifecycle audit log (Section 3.E & 11).
     */
    async writeAuditLog({
        actorId = 'system',
        actorName = 'System',
        actorRole = 'system',
        actionType,
        targetDeviceId = null,
        targetUserId = null,
        targetRole = null,
        ipAddress = null,
        summary,
        details = null
    }) {
        try {
            await this.ensureReady();
            await dbRun(
                `INSERT INTO fcm_audit_logs (
                    actor_id, actor_name, actor_role, action_type,
                    target_device_id, target_user_id, target_role,
                    ip_address, summary, details_json, created_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                [
                    String(actorId || 'system'),
                    sanitizeShortText(actorName, 80, 'System'),
                    sanitizeShortText(actorRole, 40, 'system'),
                    sanitizeShortText(actionType, 50, 'FCM_EVENT'),
                    targetDeviceId ? Number(targetDeviceId) : null,
                    targetUserId ? Number(targetUserId) : null,
                    targetRole ? normalizeRole(targetRole) : null,
                    sanitizeShortText(ipAddress, 64, null),
                    sanitizeShortText(summary, 300, 'Aktivitas FCM'),
                    details ? JSON.stringify(details) : null,
                    nowJakartaSql()
                ]
            );
        } catch (err) {
            logger.warn(`[FCM-AUDIT] Non-fatal audit write error: ${err.message}`);
        }
    }

    /**
     * Update legacy single-column fcm_token mirror for backward compatibility with older read queries.
     */
    async _syncLegacyColumnMirror(role, userId, latestToken = null) {
        const cfg = ROLE_TABLE_MAP[role];
        if (!cfg || !cfg.legacyFcmCol || !userId) return;
        try {
            let tok = latestToken;
            if (!tok) {
                const row = await dbGet(
                    `SELECT fcm_token FROM fcm_devices WHERE role = ? AND user_id = ? AND token_status = 'active' ORDER BY updated_at DESC LIMIT 1`,
                    [role, Number(userId)]
                );
                tok = row ? row.fcm_token : null;
            }
            await dbRun(`UPDATE ${cfg.table} SET fcm_token = ? WHERE id = ?`, [tok, Number(userId)]);
        } catch (_) {}
    }

    /**
     * Register or refresh a device FCM token for an authenticated user (Section 4 & 9).
     *
     * Guarantees:
     *  - Multi-device: HP #1 and HP #2 with different installation_id/tokens coexist as active rows.
     *  - Idempotent: Repeated sync of the same token updates last_seen_at without creating duplicates.
     *  - Token refresh: Same (role, user_id, installation_id) receiving a new token updates that row in place.
     *  - Account switch: Same physical token logging into a new account transfers cleanly without leaking notifications to previous account.
     */
    async registerDeviceToken({
        userId,
        role,
        token,
        installationId = null,
        deviceName = null,
        deviceModel = null,
        manufacturer = null,
        platform = null,
        appName = null,
        packageName = null,
        appVersion = null,
        notificationPermission = null,
        firebaseProjectId = null,
        userAgent = '',
        ipAddress = null
    }) {
        await this.ensureReady();

        const normRole = normalizeRole(role);
        const uid = Number(userId);
        if (!uid || Number.isNaN(uid) || uid <= 0) {
            const err = new Error('User ID sesi tidak valid');
            err.statusCode = 401;
            throw err;
        }

        const cleanToken = String(token || '').trim();
        if (cleanToken.length < 20 || cleanToken.length > 4096 || /\s/.test(cleanToken)) {
            const err = new Error('Format FCM token tidak valid');
            err.statusCode = 400;
            throw err;
        }

        const tokenHash = sha256Hex(cleanToken);
        const uaHints = parseUserAgentHints(userAgent);
        const resolvedInstallId = sanitizeInstallationId(installationId, tokenHash);
        const resolvedPlatform = sanitizeShortText(platform, 24, uaHints.platform).toLowerCase();
        const resolvedModel = sanitizeShortText(deviceModel, 80, uaHints.deviceModel);
        const resolvedMfg = sanitizeShortText(manufacturer, 60, uaHints.manufacturer);
        const resolvedName = sanitizeShortText(
            deviceName,
            80,
            resolvedMfg && resolvedModel && !resolvedModel.toLowerCase().startsWith(resolvedMfg.toLowerCase())
                ? `${resolvedMfg} ${resolvedModel}`
                : resolvedModel
        );
        const roleCfg = ROLE_TABLE_MAP[normRole] || ROLE_TABLE_MAP.customer;
        const resolvedAppName = sanitizeShortText(appName, 64, roleCfg.defaultApp);
        let defaultPkgBase = 'com.mediatechdigital.net';
        try {
            const { getSetting } = require('../config/settingsManager');
            const rawSite = String(process.env.PUBLIC_BASE_URL || getSetting('company_website', '') || '').trim();
            const host = rawSite ? new URL(/^https?:\/\//i.test(rawSite) ? rawSite : `https://${rawSite}`).hostname.replace(/^www\./i, '') : '';
            if (host && host.includes('.') && host !== 'localhost') {
                defaultPkgBase = `com.${host.toLowerCase()}`;
            }
        } catch (_) {}
        const resolvedPkg = sanitizeShortText(packageName, 120, resolvedPlatform === 'android' ? `${defaultPkgBase}.${normRole === 'technician' ? 'teknisi' : normRole}` : 'web.portal');
        const resolvedVersion = sanitizeShortText(appVersion, 32, '1.0');
        const resolvedPerm = sanitizePermissionState(notificationPermission);
        const activeBackendProj = fcmService.getStatus().projectId || null;
        const resolvedProj = sanitizeShortText(firebaseProjectId, 80, activeBackendProj);
        const now = nowJakartaSql();

        // 1. Check if this exact fcm_token (by token_hash) already exists
        const existingByToken = await dbGet(`SELECT * FROM fcm_devices WHERE token_hash = ?`, [tokenHash]);

        let deviceId = null;
        let registrationAction = 'heartbeat';

        if (existingByToken) {
            const sameOwner = Number(existingByToken.user_id) === uid && existingByToken.role === normRole;

            if (sameOwner) {
                // Upgrade legacy-* or apk-inst-* installation_id if real UUID is now provided (and doesn't collide)
                let nextInstallId = existingByToken.installation_id;
                if (
                    installationId &&
                    (String(nextInstallId).startsWith('legacy-') || String(nextInstallId).startsWith('apk-inst-')) &&
                    resolvedInstallId !== nextInstallId
                ) {
                    const conflict = await dbGet(
                        `SELECT id FROM fcm_devices WHERE role = ? AND user_id = ? AND installation_id = ? AND id != ?`,
                        [normRole, uid, resolvedInstallId, existingByToken.id]
                    );
                    if (!conflict) nextInstallId = resolvedInstallId;
                }

                const wasInactive = existingByToken.token_status !== 'active';
                await dbRun(
                    `UPDATE fcm_devices SET
                        installation_id = ?,
                        device_name = COALESCE(?, device_name),
                        device_model = COALESCE(?, device_model),
                        manufacturer = COALESCE(?, manufacturer),
                        platform = ?,
                        app_name = COALESCE(?, app_name),
                        package_name = COALESCE(?, package_name),
                        app_version = COALESCE(?, app_version),
                        token_status = 'active',
                        notification_permission = ?,
                        firebase_project_id = COALESCE(?, firebase_project_id),
                        last_error_code = NULL,
                        last_error_message = NULL,
                        last_registered_at = CASE WHEN token_status != 'active' THEN ? ELSE last_registered_at END,
                        last_seen_at = ?,
                        updated_at = ?
                     WHERE id = ?`,
                    [
                        nextInstallId,
                        resolvedName,
                        resolvedModel,
                        resolvedMfg,
                        resolvedPlatform,
                        resolvedAppName,
                        resolvedPkg,
                        resolvedVersion,
                        resolvedPerm,
                        resolvedProj,
                        now,
                        now,
                        now,
                        existingByToken.id
                    ]
                );
                deviceId = existingByToken.id;
                registrationAction = wasInactive ? 'reactivated' : 'synced';

                if (wasInactive) {
                    await this.writeAuditLog({
                        actorId: `${normRole}:${uid}`,
                        actorName: `${displayRoleLabel(normRole)} #${uid}`,
                        actorRole: normRole,
                        actionType: 'DEVICE_REGISTER',
                        targetDeviceId: deviceId,
                        targetUserId: uid,
                        targetRole: normRole,
                        ipAddress,
                        summary: `Perangkat diaktifkan ulang setelah login (${resolvedName})`
                    });
                }
            } else {
                // Token belonged to a previous user on this physical device -> reassign safely to new logged-in account!
                // Remove any colliding (normRole, uid, resolvedInstallId) stale row first to preserve unique index
                await dbRun(
                    `DELETE FROM fcm_devices WHERE role = ? AND user_id = ? AND installation_id = ? AND id != ?`,
                    [normRole, uid, resolvedInstallId, existingByToken.id]
                );

                await dbRun(
                    `UPDATE fcm_devices SET
                        user_id = ?,
                        role = ?,
                        installation_id = ?,
                        device_name = ?,
                        device_model = ?,
                        manufacturer = ?,
                        platform = ?,
                        app_name = ?,
                        package_name = ?,
                        app_version = ?,
                        token_status = 'active',
                        notification_permission = ?,
                        firebase_project_id = ?,
                        last_error_code = NULL,
                        last_error_message = NULL,
                        last_registered_at = ?,
                        last_seen_at = ?,
                        updated_at = ?
                     WHERE id = ?`,
                    [
                        uid,
                        normRole,
                        resolvedInstallId,
                        resolvedName,
                        resolvedModel,
                        resolvedMfg,
                        resolvedPlatform,
                        resolvedAppName,
                        resolvedPkg,
                        resolvedVersion,
                        resolvedPerm,
                        resolvedProj,
                        now,
                        now,
                        now,
                        existingByToken.id
                    ]
                );
                deviceId = existingByToken.id;
                registrationAction = 'reassigned';

                await this._syncLegacyColumnMirror(existingByToken.role, existingByToken.user_id, null);
                await this.writeAuditLog({
                    actorId: `${normRole}:${uid}`,
                    actorName: `${displayRoleLabel(normRole)} #${uid}`,
                    actorRole: normRole,
                    actionType: 'DEVICE_REGISTER',
                    targetDeviceId: deviceId,
                    targetUserId: uid,
                    targetRole: normRole,
                    ipAddress,
                    summary: `Token perangkat dipindahkan ke akun ${displayRoleLabel(normRole)} #${uid} (${resolvedName})`
                });
            }
        } else {
            // 2. Token is new! Check if same (role, user_id, installation_id) exists -> Token Refresh!
            const existingByInstall = await dbGet(
                `SELECT * FROM fcm_devices WHERE role = ? AND user_id = ? AND installation_id = ?`,
                [normRole, uid, resolvedInstallId]
            );

            if (existingByInstall) {
                await dbRun(
                    `UPDATE fcm_devices SET
                        fcm_token = ?,
                        token_hash = ?,
                        device_name = ?,
                        device_model = ?,
                        manufacturer = ?,
                        platform = ?,
                        app_name = ?,
                        package_name = ?,
                        app_version = ?,
                        token_status = 'active',
                        notification_permission = ?,
                        firebase_project_id = ?,
                        last_error_code = NULL,
                        last_error_message = NULL,
                        last_token_refresh_at = ?,
                        last_seen_at = ?,
                        updated_at = ?
                     WHERE id = ?`,
                    [
                        cleanToken,
                        tokenHash,
                        resolvedName,
                        resolvedModel,
                        resolvedMfg,
                        resolvedPlatform,
                        resolvedAppName,
                        resolvedPkg,
                        resolvedVersion,
                        resolvedPerm,
                        resolvedProj,
                        now,
                        now,
                        now,
                        existingByInstall.id
                    ]
                );
                deviceId = existingByInstall.id;
                registrationAction = 'refreshed';

                await this.writeAuditLog({
                    actorId: `${normRole}:${uid}`,
                    actorName: `${displayRoleLabel(normRole)} #${uid}`,
                    actorRole: normRole,
                    actionType: 'TOKEN_REFRESH',
                    targetDeviceId: deviceId,
                    targetUserId: uid,
                    targetRole: normRole,
                    ipAddress,
                    summary: `FCM token diperbarui otomatis pada perangkat ${resolvedName} (${maskToken(cleanToken)})`
                });
            } else {
                // 3. Brand new device for this user (e.g. HP kedua / ketiga / tablet)!
                const ins = await dbRun(
                    `INSERT INTO fcm_devices (
                        user_id, role, installation_id, device_name, device_model, manufacturer,
                        platform, app_name, package_name, app_version, fcm_token, token_hash,
                        token_status, notification_permission, firebase_project_id,
                        last_registered_at, last_seen_at, created_at, updated_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?, ?)`,
                    [
                        uid,
                        normRole,
                        resolvedInstallId,
                        resolvedName,
                        resolvedModel,
                        resolvedMfg,
                        resolvedPlatform,
                        resolvedAppName,
                        resolvedPkg,
                        resolvedVersion,
                        cleanToken,
                        tokenHash,
                        resolvedPerm,
                        resolvedProj,
                        now,
                        now,
                        now,
                        now
                    ]
                );
                deviceId = ins.lastID;
                registrationAction = 'registered';

                await this.writeAuditLog({
                    actorId: `${normRole}:${uid}`,
                    actorName: `${displayRoleLabel(normRole)} #${uid}`,
                    actorRole: normRole,
                    actionType: 'DEVICE_REGISTER',
                    targetDeviceId: deviceId,
                    targetUserId: uid,
                    targetRole: normRole,
                    ipAddress,
                    summary: `Perangkat baru terdaftar: ${resolvedName} (${maskToken(cleanToken)})`
                });
            }
        }

        await this._syncLegacyColumnMirror(normRole, uid, cleanToken);

        const totalActiveRow = await dbGet(
            `SELECT COUNT(*) AS cnt FROM fcm_devices WHERE role = ? AND user_id = ? AND token_status = 'active'`,
            [normRole, uid]
        );

        return {
            success: true,
            deviceId,
            action: registrationAction,
            installationId: resolvedInstallId,
            maskedToken: maskToken(cleanToken),
            activeDevicesForAccount: totalActiveRow ? totalActiveRow.cnt : 1,
            firebaseProjectId: activeBackendProj
        };
    }

    /**
     * Unlink ONLY the logging-out device without affecting any other devices of the same user (Section 9).
     */
    async unlinkDeviceOnLogout({ userId, role, installationId = null, token = null, ipAddress = null }) {
        await this.ensureReady();
        const normRole = normalizeRole(role);
        const uid = Number(userId);
        if (!uid) return { unlinked: 0 };

        const now = nowJakartaSql();
        let res = { changes: 0 };

        if (installationId) {
            res = await dbRun(
                `UPDATE fcm_devices SET token_status = 'unlinked', updated_at = ?
                 WHERE role = ? AND user_id = ? AND installation_id = ? AND token_status = 'active'`,
                [now, normRole, uid, String(installationId).trim()]
            );
        } else if (token) {
            const th = sha256Hex(String(token).trim());
            res = await dbRun(
                `UPDATE fcm_devices SET token_status = 'unlinked', updated_at = ?
                 WHERE role = ? AND user_id = ? AND token_hash = ? AND token_status = 'active'`,
                [now, normRole, uid, th]
            );
        }

        if (res.changes > 0) {
            await this._syncLegacyColumnMirror(normRole, uid, null);
            await this.writeAuditLog({
                actorId: `${normRole}:${uid}`,
                actorName: `${displayRoleLabel(normRole)} #${uid}`,
                actorRole: normRole,
                actionType: 'DEVICE_LOGOUT',
                targetUserId: uid,
                targetRole: normRole,
                ipAddress,
                summary: `Perangkat dilepas saat logout (${res.changes} perangkat; perangkat lain tetap aktif)`
            });
        }

        return { unlinked: res.changes || 0 };
    }

    /**
     * Record device-side delivery or notification-open telemetry if reported by client/APK (Section 3.B).
     */
    async recordTelemetry({ notificationId, event = 'delivered', token = null, installationId = null }) {
        await this.ensureReady();
        if (!notificationId) return { updated: 0 };

        const now = nowJakartaSql();
        let deviceRow = null;
        if (token) {
            deviceRow = await dbGet(`SELECT id FROM fcm_devices WHERE token_hash = ?`, [sha256Hex(token)]);
        } else if (installationId) {
            deviceRow = await dbGet(`SELECT id FROM fcm_devices WHERE installation_id = ? ORDER BY updated_at DESC LIMIT 1`, [String(installationId)]);
        }

        const isOpened = String(event).toLowerCase() === 'opened';
        const colUpdate = isOpened
            ? `telemetry_status = 'user_opened', opened_at = COALESCE(opened_at, ?), delivered_at = COALESCE(delivered_at, ?)`
            : `telemetry_status = CASE WHEN telemetry_status = 'user_opened' THEN 'user_opened' ELSE 'device_delivered' END, delivered_at = COALESCE(delivered_at, ?)`;

        const params = isOpened ? [now, now, String(notificationId)] : [now, String(notificationId)];
        let sql = `UPDATE fcm_notification_logs SET ${colUpdate} WHERE notification_id = ?`;
        if (deviceRow) {
            sql += ` AND device_id = ?`;
            params.push(deviceRow.id);
            await dbRun(`UPDATE fcm_devices SET last_seen_at = ? WHERE id = ?`, [now, deviceRow.id]).catch(() => {});
        }

        const res = await dbRun(sql, params);
        return { updated: res.changes || 0 };
    }

    /**
     * Core Multi-Device Notification Dispatcher (Section 5).
     * Dispatches to an array of fcm_devices rows in chunks of 500, with exponential backoff on transient errors,
     * per-device logging in fcm_notification_logs, batch tracking in fcm_notification_batches,
     * and surgical invalid-token deactivation.
     */
    async _dispatchToDeviceRows(deviceRows, {
        notificationType = 'general',
        targetRole = null,
        targetUserId = null,
        title,
        body,
        data = {},
        triggeredBy = 'system'
    }) {
        await this.ensureReady();

        const startedAt = nowJakartaSql();
        const batchId = `batch_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
        const notificationId = `ntf_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
        const safeTitle = String(title || 'MediaTech Billing').slice(0, 160);
        const safeBody = String(body || '').slice(0, 1000);

        // Deduplicate by token_hash so one physical device never receives duplicate push in one dispatch
        const uniqueDevices = [];
        const seenHashes = new Set();
        for (const d of (deviceRows || [])) {
            if (!d || !d.fcm_token) continue;
            const h = d.token_hash || sha256Hex(d.fcm_token);
            if (seenHashes.has(h)) continue;
            seenHashes.add(h);
            uniqueDevices.push(d);
        }

        // If target had 0 active devices, log a single 'Skipped' diagnostic entry if targetUserId was specified
        if (uniqueDevices.length === 0) {
            if (targetUserId && targetRole) {
                await dbRun(
                    `INSERT INTO fcm_notification_logs (
                        notification_id, batch_id, user_id, device_id, role, notification_type,
                        title, body, delivery_status, telemetry_status, error_code, error_message, created_at
                    ) VALUES (?, NULL, ?, NULL, ?, ?, ?, ?, 'Skipped', 'skipped', 'NO_ACTIVE_DEVICE', 'Pengguna belum memiliki perangkat aktif yang terdaftar di fcm_devices', ?)`,
                    [notificationId, Number(targetUserId), normalizeRole(targetRole), notificationType, safeTitle, safeBody, startedAt]
                );
            }
            return {
                success: false,
                skipped: true,
                notificationId,
                batchId: null,
                totalDevices: 0,
                successCount: 0,
                failedCount: 0,
                invalidTokenCount: 0
            };
        }

        const createBatchRow = uniqueDevices.length > 1 || !targetUserId || notificationType.startsWith('broadcast') || notificationType.startsWith('test');
        if (createBatchRow) {
            await dbRun(
                `INSERT INTO fcm_notification_batches (
                    batch_id, notification_type, target_role, target_user_id, title, body_summary,
                    total_devices, status, triggered_by, started_at, created_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, 'Processing', ?, ?, ?)`,
                [
                    batchId,
                    notificationType,
                    targetRole ? normalizeRole(targetRole) : 'multi',
                    targetUserId ? Number(targetUserId) : null,
                    safeTitle,
                    safeBody.slice(0, 240),
                    uniqueDevices.length,
                    triggeredBy,
                    startedAt,
                    startedAt
                ]
            );
        }

        const fcmStatus = fcmService.getStatus();
        let successCount = 0;
        let failedCount = 0;
        let invalidTokenCount = 0;
        let skippedCount = 0;
        const perDeviceResults = [];

        if (!fcmStatus.initialized) {
            const initErrMsg = sanitizeErrorMessage(fcmStatus.lastError?.message || 'Firebase Admin SDK belum dikonfigurasi / belum aktif');
            for (const dev of uniqueDevices) {
                await dbRun(
                    `INSERT INTO fcm_notification_logs (
                        notification_id, batch_id, user_id, device_id, role, notification_type,
                        title, body, delivery_status, telemetry_status, error_code, error_message, created_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'Failed', 'failed', 'FCM_NOT_INITIALIZED', ?, ?)`,
                    [
                        notificationId,
                        createBatchRow ? batchId : null,
                        dev.user_id,
                        dev.id,
                        dev.role,
                        notificationType,
                        safeTitle,
                        safeBody,
                        initErrMsg,
                        startedAt
                    ]
                );
                failedCount++;
                perDeviceResults.push({ deviceId: dev.id, status: 'Failed', errorCode: 'FCM_NOT_INITIALIZED' });
            }
        } else {
            // Process in chunks of up to 500 devices
            for (let offset = 0; offset < uniqueDevices.length; offset += MULTICAST_CHUNK_SIZE) {
                const chunk = uniqueDevices.slice(offset, offset + MULTICAST_CHUNK_SIZE);
                await this._sendChunkWithBackoff(chunk, {
                    notificationId,
                    batchId: createBatchRow ? batchId : null,
                    notificationType,
                    title: safeTitle,
                    body: safeBody,
                    data
                }, (outcome) => {
                    if (outcome.status === 'Sent') successCount++;
                    else if (outcome.status === 'Invalid Token') {
                        invalidTokenCount++;
                        failedCount++;
                    } else if (outcome.status === 'Skipped') skippedCount++;
                    else failedCount++;
                    perDeviceResults.push(outcome);
                });
            }
        }

        const completedAt = nowJakartaSql();
        if (createBatchRow) {
            const finalStatus = successCount === uniqueDevices.length
                ? 'Completed'
                : (successCount > 0 ? 'Partial' : 'Failed');

            await dbRun(
                `UPDATE fcm_notification_batches SET
                    success_count = ?,
                    failed_count = ?,
                    invalid_token_count = ?,
                    skipped_count = ?,
                    status = ?,
                    completed_at = ?
                 WHERE batch_id = ?`,
                [successCount, failedCount, invalidTokenCount, skippedCount, finalStatus, completedAt, batchId]
            );
        }

        return {
            success: successCount > 0,
            notificationId,
            batchId: createBatchRow ? batchId : null,
            totalDevices: uniqueDevices.length,
            successCount,
            failedCount,
            invalidTokenCount,
            skippedCount,
            results: perDeviceResults
        };
    }

    /**
     * Send one multicast chunk (<=500 devices) with exponential backoff for transient errors ONLY.
     * Never retries invalid tokens!
     */
    async _sendChunkWithBackoff(devicesChunk, meta, onDeviceOutcome) {
        let pending = devicesChunk.map(d => ({ device: d, retryCount: 0 }));
        const maxRetries = 2;
        const backoffDelays = [600, 1500];

        while (pending.length > 0) {
            const tokens = pending.map(p => p.device.fcm_token);
            const defaultRoleCfg = ROLE_TABLE_MAP[pending[0].device.role] || ROLE_TABLE_MAP.customer;
            const targetUrl = meta.data?.url || meta.data?.target_url || defaultRoleCfg.defaultUrl;

            const multicastRes = await fcmService.sendToMultiple(tokens, {
                title: meta.title,
                body: meta.body,
                data: {
                    ...meta.data,
                    notification_id: meta.notificationId,
                    notification_type: meta.notificationType,
                    url: targetUrl,
                    target_url: targetUrl,
                    click_action: 'FLUTTER_NOTIFICATION_CLICK'
                }
            });

            const sentAt = nowJakartaSql();
            const nextRetryQueue = [];

            if (!multicastRes.success || !multicastRes.response || !Array.isArray(multicastRes.response.responses)) {
                const topCode = String(multicastRes.code || 'FCM_SEND_FAILED');
                const topErr = sanitizeErrorMessage(multicastRes.error || 'Gagal menghubungi server Google FCM');
                const isRetryableTop = TRANSIENT_RETRYABLE_CODES.has(topCode.toLowerCase());

                for (const item of pending) {
                    if (isRetryableTop && item.retryCount < maxRetries) {
                        nextRetryQueue.push({ device: item.device, retryCount: item.retryCount + 1 });
                    } else {
                        await this._recordDeviceSendOutcome(item.device, {
                            ...meta,
                            deliveryStatus: 'Failed',
                            telemetryStatus: 'failed',
                            firebaseMessageId: null,
                            errorCode: topCode,
                            errorMessage: topErr,
                            retryCount: item.retryCount,
                            sentAt
                        });
                        onDeviceOutcome({ deviceId: item.device.id, status: 'Failed', errorCode: topCode, errorMessage: topErr });
                    }
                }
            } else {
                const responses = multicastRes.response.responses;
                for (let idx = 0; idx < pending.length; idx++) {
                    const item = pending[idx];
                    const dev = item.device;
                    const r = responses[idx];

                    if (r && r.success) {
                        await this._recordDeviceSendOutcome(dev, {
                            ...meta,
                            deliveryStatus: 'Sent',
                            telemetryStatus: 'fcm_accepted',
                            firebaseMessageId: r.messageId || null,
                            errorCode: null,
                            errorMessage: null,
                            retryCount: item.retryCount,
                            sentAt
                        });
                        onDeviceOutcome({ deviceId: dev.id, status: 'Sent', messageId: r.messageId });
                    } else {
                        const errCode = String(r?.error?.code || 'messaging/unknown-error');
                        const errMsg = sanitizeErrorMessage(r?.error?.message || 'Pengiriman ditolak oleh FCM');
                        const isInvalidTok = PERMANENT_INVALID_TOKEN_CODES.has(errCode);
                        const isRetryable = !isInvalidTok && TRANSIENT_RETRYABLE_CODES.has(errCode.toLowerCase());

                        if (isRetryable && item.retryCount < maxRetries) {
                            nextRetryQueue.push({ device: dev, retryCount: item.retryCount + 1 });
                            continue;
                        }

                        const statusLabel = isInvalidTok ? 'Invalid Token' : 'Failed';
                        await this._recordDeviceSendOutcome(dev, {
                            ...meta,
                            deliveryStatus: statusLabel,
                            telemetryStatus: 'failed',
                            firebaseMessageId: null,
                            errorCode: errCode,
                            errorMessage: errMsg,
                            retryCount: item.retryCount,
                            sentAt,
                            deactivateAsInvalid: isInvalidTok
                        });
                        onDeviceOutcome({ deviceId: dev.id, status: statusLabel, errorCode: errCode, errorMessage: errMsg });
                    }
                }
            }

            if (nextRetryQueue.length > 0) {
                const attemptIdx = Math.min(nextRetryQueue[0].retryCount - 1, backoffDelays.length - 1);
                await sleep(backoffDelays[Math.max(0, attemptIdx)]);
            }
            pending = nextRetryQueue;
        }
    }

    /**
     * Persist per-device send log and update fcm_devices health state without touching sibling devices.
     */
    async _recordDeviceSendOutcome(dev, {
        notificationId,
        batchId,
        notificationType,
        title,
        body,
        deliveryStatus,
        telemetryStatus,
        firebaseMessageId,
        errorCode,
        errorMessage,
        retryCount = 0,
        sentAt,
        deactivateAsInvalid = false
    }) {
        await dbRun(
            `INSERT INTO fcm_notification_logs (
                notification_id, batch_id, user_id, device_id, role, notification_type,
                title, body, delivery_status, telemetry_status, firebase_message_id,
                error_code, error_message, retry_count, sent_at, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
                notificationId,
                batchId || null,
                dev.user_id,
                dev.id,
                dev.role,
                notificationType,
                title,
                body,
                deliveryStatus,
                telemetryStatus,
                firebaseMessageId || null,
                errorCode || null,
                errorMessage || null,
                retryCount,
                deliveryStatus === 'Sent' ? sentAt : null,
                sentAt
            ]
        );

        if (deliveryStatus === 'Sent') {
            await dbRun(
                `UPDATE fcm_devices SET
                    last_notification_at = ?,
                    last_error_code = NULL,
                    last_error_message = NULL,
                    updated_at = ?
                 WHERE id = ?`,
                [sentAt, sentAt, dev.id]
            );
        } else if (deactivateAsInvalid) {
            await dbRun(
                `UPDATE fcm_devices SET
                    token_status = 'invalid',
                    last_error_code = ?,
                    last_error_message = ?,
                    updated_at = ?
                 WHERE id = ?`,
                [errorCode, errorMessage, sentAt, dev.id]
            );
            await this._syncLegacyColumnMirror(dev.role, dev.user_id, null);
            await this.writeAuditLog({
                actorId: 'fcm-dispatcher',
                actorName: 'FCM Dispatcher',
                actorRole: 'system',
                actionType: 'TOKEN_INVALIDATED',
                targetDeviceId: dev.id,
                targetUserId: dev.user_id,
                targetRole: dev.role,
                summary: `Token dinonaktifkan otomatis karena respons Firebase: ${errorCode} (${maskToken(dev.fcm_token)})`
            });
        } else {
            await dbRun(
                `UPDATE fcm_devices SET
                    last_error_code = ?,
                    last_error_message = ?,
                    updated_at = ?
                 WHERE id = ?`,
                [errorCode, errorMessage, sentAt, dev.id]
            );
        }
    }

    async _mirrorToInAppNotifications(devices, { title, body, data = {} }) {
        try {
            // Skip if caller already created an in-app notification row
            if (data && (data.in_app_notification_id || data.admin_notification_id)) return;
            if (!Array.isArray(devices) || devices.length === 0 || !title) return;

            const roleLabelMap = {
                technician: 'Teknisi',
                customer: 'Customer',
                collector: 'Collector',
                agent: 'Agent'
            };

            const seen = new Set();
            for (const dev of devices) {
                const normRole = normalizeRole(dev.role);
                const userRoleLabel = roleLabelMap[normRole];
                const uid = Number(dev.user_id);
                if (!userRoleLabel || !uid) continue;

                const key = `${userRoleLabel}:${uid}`;
                if (seen.has(key)) continue;
                seen.add(key);

                await dbRun(
                    `INSERT INTO user_notifications (user_id, user_role, title, message, status) VALUES (?, ?, ?, ?, 'unread')`,
                    [uid, userRoleLabel, String(title).slice(0, 180), String(body || '').slice(0, 1000)]
                ).catch(() => {});
            }
        } catch (err) {
            logger.warn(`[FCM-MIRROR] Non-fatal in-app history mirror error: ${err.message}`);
        }
    }

    /**
     * Dispatch notification to ALL active devices registered to a single user + role.
     */
    async dispatchToUser(userId, role, { title, body, notificationType = 'user_notification', data = {}, triggeredBy = 'system' }) {
        await this.ensureReady();
        const normRole = normalizeRole(role);
        const uid = Number(userId);
        if (!uid) return { success: false, totalDevices: 0, successCount: 0 };

        const devices = await dbAll(
            `SELECT * FROM fcm_devices WHERE role = ? AND user_id = ? AND token_status = 'active' ORDER BY updated_at DESC`,
            [normRole, uid]
        );

        await this._mirrorToInAppNotifications(devices, { title, body, data });

        return this._dispatchToDeviceRows(devices, {
            notificationType,
            targetRole: normRole,
            targetUserId: uid,
            title,
            body,
            data: { ...data, role: displayRoleLabel(normRole) },
            triggeredBy
        });
    }

    /**
     * Dispatch notification to ALL active devices belonging to an entire role (e.g. all Admins on operational alerts).
     */
    async dispatchToRole(role, { title, body, notificationType = 'role_broadcast', data = {}, triggeredBy = 'system' }) {
        await this.ensureReady();
        const normRole = normalizeRole(role);
        const devices = await dbAll(
            `SELECT * FROM fcm_devices WHERE role = ? AND token_status = 'active' ORDER BY updated_at DESC`,
            [normRole]
        );

        await this._mirrorToInAppNotifications(devices, { title, body, data });

        return this._dispatchToDeviceRows(devices, {
            notificationType,
            targetRole: normRole,
            targetUserId: null,
            title,
            body,
            data: { ...data, role: displayRoleLabel(normRole) },
            triggeredBy
        });
    }

    /**
     * Dispatch notification to a single specific device row (e.g. Admin Test Notification to Device #X).
     */
    async dispatchToDevice(deviceId, { title, body, notificationType = 'test_device', data = {}, triggeredBy = 'admin' }) {
        await this.ensureReady();
        const dev = await dbGet(`SELECT * FROM fcm_devices WHERE id = ?`, [Number(deviceId)]);
        if (!dev) {
            const err = new Error('Perangkat tidak ditemukan di database FCM');
            err.statusCode = 404;
            throw err;
        }

        await this._mirrorToInAppNotifications([dev], { title, body, data });

        return this._dispatchToDeviceRows([dev], {
            notificationType,
            targetRole: dev.role,
            targetUserId: dev.user_id,
            title,
            body,
            data: { ...data, role: displayRoleLabel(dev.role) },
            triggeredBy
        });
    }

    // =========================================================================
    // ADMIN MONITORING CENTER — QUERIES, ANALYTICS, DIAGNOSTICS & MAINTENANCE
    // =========================================================================

    _userDisplayJoinCte() {
        return `
            LEFT JOIN customers u_cust ON d.role = 'customer' AND d.user_id = u_cust.id
            LEFT JOIN admins u_adm ON d.role = 'admin' AND d.user_id = u_adm.id
            LEFT JOIN collectors u_col ON d.role = 'collector' AND d.user_id = u_col.id
            LEFT JOIN technicians u_tech ON d.role = 'technician' AND d.user_id = u_tech.id
            LEFT JOIN agents u_ag ON d.role = 'agent' AND d.user_id = u_ag.id
        `;
    }

    _userNameCoalesceExpr() {
        return `COALESCE(
            u_cust.name, u_cust.username,
            u_adm.name, u_adm.username,
            u_col.name,
            u_tech.name,
            u_ag.name, u_ag.username,
            UPPER(SUBSTR(d.role, 1, 1)) || SUBSTR(d.role, 2) || ' #' || d.user_id
        )`;
    }

    /**
     * Section 7.A — Real-time FCM Overview KPIs & Charts from actual SQLite tables.
     */
    async getOverviewAnalytics(days = 14) {
        await this.ensureReady();
        const safeDays = Math.min(90, Math.max(7, parseInt(days, 10) || 14));
        const todayPrefix = nowJakartaSql().slice(0, 10);

        const [
            deviceTotals,
            roleBreakdown,
            todayLogs,
            deliveryTrend,
            deviceGrowth
        ] = await Promise.all([
            dbGet(`
                SELECT
                    COUNT(*) AS totalDevices,
                    SUM(CASE WHEN token_status = 'active' THEN 1 ELSE 0 END) AS activeDevices,
                    SUM(CASE WHEN token_status IN ('inactive', 'unlinked') THEN 1 ELSE 0 END) AS inactiveDevices,
                    SUM(CASE WHEN token_status = 'invalid' THEN 1 ELSE 0 END) AS invalidDevices
                FROM fcm_devices
            `),
            dbAll(`
                SELECT role,
                       COUNT(*) AS total,
                       SUM(CASE WHEN token_status = 'active' THEN 1 ELSE 0 END) AS active
                FROM fcm_devices
                GROUP BY role
            `),
            dbGet(`
                SELECT
                    COUNT(*) AS totalToday,
                    SUM(CASE WHEN delivery_status = 'Sent' THEN 1 ELSE 0 END) AS sentToday,
                    SUM(CASE WHEN delivery_status IN ('Failed', 'Invalid Token') THEN 1 ELSE 0 END) AS failedToday,
                    SUM(CASE WHEN delivery_status = 'Invalid Token' THEN 1 ELSE 0 END) AS invalidToday,
                    SUM(CASE WHEN delivery_status = 'Skipped' THEN 1 ELSE 0 END) AS skippedToday
                FROM fcm_notification_logs
                WHERE SUBSTR(created_at, 1, 10) = ?
            `, [todayPrefix]),
            dbAll(`
                SELECT
                    SUBSTR(created_at, 1, 10) AS day,
                    SUM(CASE WHEN delivery_status = 'Sent' THEN 1 ELSE 0 END) AS sent,
                    SUM(CASE WHEN delivery_status IN ('Failed', 'Invalid Token') THEN 1 ELSE 0 END) AS failed,
                    SUM(CASE WHEN delivery_status = 'Invalid Token' THEN 1 ELSE 0 END) AS invalid_token
                FROM fcm_notification_logs
                WHERE created_at >= datetime('now', '+7 hours', ?)
                GROUP BY SUBSTR(created_at, 1, 10)
                ORDER BY day ASC
            `, [`-${safeDays} days`]),
            dbAll(`
                SELECT
                    SUBSTR(created_at, 1, 10) AS day,
                    COUNT(*) AS registered
                FROM fcm_devices
                WHERE created_at >= datetime('now', '+7 hours', ?)
                GROUP BY SUBSTR(created_at, 1, 10)
                ORDER BY day ASC
            `, [`-${safeDays} days`])
        ]);

        const roleCounts = { customer: 0, admin: 0, collector: 0, technician: 0, agent: 0, noc: 0 };
        const roleActiveCounts = { customer: 0, admin: 0, collector: 0, technician: 0, agent: 0, noc: 0 };
        for (const r of roleBreakdown) {
            const k = normalizeRole(r.role);
            roleCounts[k] = (roleCounts[k] || 0) + (r.total || 0);
            roleActiveCounts[k] = (roleActiveCounts[k] || 0) + (r.active || 0);
        }

        return {
            sdkStatus: fcmService.getStatus(),
            kpis: {
                totalDevices: deviceTotals?.totalDevices || 0,
                activeDevices: deviceTotals?.activeDevices || 0,
                inactiveDevices: deviceTotals?.inactiveDevices || 0,
                invalidDevices: deviceTotals?.invalidDevices || 0,
                customerDevices: roleCounts.customer || 0,
                adminDevices: roleCounts.admin || 0,
                collectorDevices: roleCounts.collector || 0,
                technicianDevices: roleCounts.technician || 0,
                agentDevices: roleCounts.agent || 0,
                totalToday: todayLogs?.totalToday || 0,
                sentToday: todayLogs?.sentToday || 0,
                failedToday: todayLogs?.failedToday || 0,
                invalidToday: todayLogs?.invalidToday || 0,
                skippedToday: todayLogs?.skippedToday || 0
            },
            charts: {
                deliveryTrend,
                roleBreakdown: Object.entries(roleCounts).map(([role, count]) => ({
                    role: displayRoleLabel(role),
                    roleKey: role,
                    total: count,
                    active: roleActiveCounts[role] || 0
                })),
                deviceGrowth
            }
        };
    }

    /**
     * Section 7.B — Server-side paginated Device Database query (strictly masked tokens!).
     */
    async queryDevices({
        search = '',
        role = '',
        appName = '',
        tokenStatus = '',
        platform = '',
        sortBy = 'updated_at',
        sortDir = 'DESC',
        page = 1,
        limit = 20
    } = {}) {
        await this.ensureReady();

        const safePage = Math.max(1, parseInt(page, 10) || 1);
        const safeLimit = Math.min(100, Math.max(5, parseInt(limit, 10) || 20));
        const offset = (safePage - 1) * safeLimit;

        const allowedSorts = {
            updated_at: 'd.updated_at',
            last_registered_at: 'd.last_registered_at',
            last_seen_at: 'd.last_seen_at',
            created_at: 'd.created_at',
            role: 'd.role',
            token_status: 'd.token_status',
            user_id: 'd.user_id'
        };
        const orderCol = allowedSorts[sortBy] || 'd.updated_at';
        const orderDir = String(sortDir).toUpperCase() === 'ASC' ? 'ASC' : 'DESC';

        const where = [];
        const params = [];

        if (role) {
            where.push('d.role = ?');
            params.push(normalizeRole(role));
        }
        if (tokenStatus) {
            where.push('d.token_status = ?');
            params.push(String(tokenStatus).trim().toLowerCase());
        }
        if (platform) {
            where.push('d.platform = ?');
            params.push(String(platform).trim().toLowerCase());
        }
        if (appName) {
            where.push('d.app_name = ?');
            params.push(String(appName).trim());
        }
        if (search && String(search).trim()) {
            const q = `%${String(search).trim()}%`;
            where.push(`(
                ${this._userNameCoalesceExpr()} LIKE ?
                OR CAST(d.user_id AS TEXT) LIKE ?
                OR COALESCE(d.device_name, '') LIKE ?
                OR COALESCE(d.device_model, '') LIKE ?
                OR COALESCE(d.package_name, '') LIKE ?
                OR COALESCE(d.installation_id, '') LIKE ?
            )`);
            params.push(q, q, q, q, q, q);
        }

        const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
        const joins = this._userDisplayJoinCte();

        const countRow = await dbGet(
            `SELECT COUNT(*) AS total FROM fcm_devices d ${joins} ${whereSql}`,
            params
        );
        const total = countRow?.total || 0;

        const rows = await dbAll(
            `SELECT
                d.id, d.user_id, d.role, d.installation_id, d.device_name, d.device_model,
                d.manufacturer, d.platform, d.app_name, d.package_name, d.app_version,
                d.fcm_token, d.token_status, d.notification_permission, d.firebase_project_id,
                d.last_error_code, d.last_error_message, d.last_registered_at,
                d.last_token_refresh_at, d.last_seen_at, d.last_notification_at,
                d.created_at, d.updated_at,
                ${this._userNameCoalesceExpr()} AS user_name
             FROM fcm_devices d
             ${joins}
             ${whereSql}
             ORDER BY ${orderCol} ${orderDir}
             LIMIT ? OFFSET ?`,
            [...params, safeLimit, offset]
        );

        const sanitizedItems = rows.map(({ fcm_token, ...rest }) => ({
            ...rest,
            role_label: displayRoleLabel(rest.role),
            masked_token: maskToken(fcm_token)
        }));

        const distinctApps = await dbAll(`SELECT DISTINCT app_name FROM fcm_devices WHERE app_name IS NOT NULL AND app_name != '' ORDER BY app_name ASC`);

        return {
            items: sanitizedItems,
            distinctApps: distinctApps.map(a => a.app_name),
            pagination: {
                page: safePage,
                limit: safeLimit,
                total,
                totalPages: Math.max(1, Math.ceil(total / safeLimit))
            }
        };
    }

    /**
     * Section 7.C — Single Device Detail + Delivery & Error History (masked token only!).
     */
    async getDeviceDetail(deviceId) {
        await this.ensureReady();
        const joins = this._userDisplayJoinCte();
        const row = await dbGet(
            `SELECT
                d.*,
                ${this._userNameCoalesceExpr()} AS user_name,
                COALESCE(u_cust.phone, u_col.phone, u_tech.phone, u_ag.phone, '') AS user_phone
             FROM fcm_devices d
             ${joins}
             WHERE d.id = ?`,
            [Number(deviceId)]
        );
        if (!row) return null;

        const [recentLogs, errorHistory, siblingCountRow] = await Promise.all([
            dbAll(
                `SELECT id, notification_id, batch_id, notification_type, title, body,
                        delivery_status, telemetry_status, firebase_message_id,
                        error_code, error_message, retry_count, sent_at, delivered_at, opened_at, created_at
                 FROM fcm_notification_logs
                 WHERE device_id = ?
                 ORDER BY id DESC
                 LIMIT 25`,
                [row.id]
            ),
            dbAll(
                `SELECT id, notification_id, notification_type, delivery_status, error_code, error_message, created_at
                 FROM fcm_notification_logs
                 WHERE device_id = ? AND delivery_status IN ('Failed', 'Invalid Token')
                 ORDER BY id DESC
                 LIMIT 15`,
                [row.id]
            ),
            dbGet(
                `SELECT COUNT(*) AS cnt FROM fcm_devices WHERE role = ? AND user_id = ? AND token_status = 'active'`,
                [row.role, row.user_id]
            )
        ]);

        const { fcm_token, ...safeRow } = row;
        return {
            ...safeRow,
            role_label: displayRoleLabel(row.role),
            masked_token: maskToken(fcm_token),
            activeSiblingDevices: siblingCountRow?.cnt || 0,
            recentLogs,
            errorHistory
        };
    }

    /**
     * Administrative Device State Actions (Deactivate, Reactivate, Unlink/Remove Relationship) with Audit Log.
     */
    async updateDeviceStatusByAdmin({ deviceId, action, actor, ipAddress }) {
        await this.ensureReady();
        const dev = await dbGet(`SELECT * FROM fcm_devices WHERE id = ?`, [Number(deviceId)]);
        if (!dev) {
            const err = new Error('Perangkat tidak ditemukan');
            err.statusCode = 404;
            throw err;
        }

        const now = nowJakartaSql();
        let nextStatus = dev.token_status;
        let auditAction = 'DEVICE_UPDATE';
        let summary = '';

        if (action === 'deactivate') {
            nextStatus = 'inactive';
            auditAction = 'DEVICE_DEACTIVATE';
            summary = `Admin menonaktifkan perangkat #${dev.id} (${dev.device_name || dev.device_model || 'Device'}) milik ${displayRoleLabel(dev.role)} #${dev.user_id}`;
            await dbRun(`UPDATE fcm_devices SET token_status = 'inactive', updated_at = ? WHERE id = ?`, [now, dev.id]);
        } else if (action === 'activate') {
            if (dev.token_status === 'invalid') {
                const err = new Error('Token berstatus Invalid dari Firebase tidak dapat diaktifkan paksa; pengguna perlu membuka aplikasi agar token baru terdaftar.');
                err.statusCode = 400;
                throw err;
            }
            nextStatus = 'active';
            auditAction = 'DEVICE_REACTIVATE';
            summary = `Admin mengaktifkan kembali perangkat #${dev.id} milik ${displayRoleLabel(dev.role)} #${dev.user_id}`;
            await dbRun(`UPDATE fcm_devices SET token_status = 'active', updated_at = ? WHERE id = ?`, [now, dev.id]);
        } else if (action === 'unlink') {
            nextStatus = 'deleted';
            auditAction = 'DEVICE_UNLINK';
            summary = `Admin menghapus hubungan perangkat #${dev.id} (${maskToken(dev.fcm_token)}) dari akun ${displayRoleLabel(dev.role)} #${dev.user_id}`;
            await dbRun(`DELETE FROM fcm_devices WHERE id = ?`, [dev.id]);
        } else {
            const err = new Error('Tindakan tidak dikenal');
            err.statusCode = 400;
            throw err;
        }

        await this._syncLegacyColumnMirror(dev.role, dev.user_id, null);
        await this.writeAuditLog({
            actorId: actor?.id || 'admin',
            actorName: actor?.name || 'Admin',
            actorRole: actor?.role || 'admin',
            actionType: auditAction,
            targetDeviceId: dev.id,
            targetUserId: dev.user_id,
            targetRole: dev.role,
            ipAddress,
            summary
        });

        return { success: true, deviceId: dev.id, status: nextStatus, message: summary };
    }

    /**
     * Section 7.D — Paginated Notification Logs with filters & detail view.
     */
    async queryNotificationLogs({
        fromDate = '',
        toDate = '',
        role = '',
        notificationType = '',
        status = '',
        search = '',
        page = 1,
        limit = 25
    } = {}) {
        await this.ensureReady();
        const safePage = Math.max(1, parseInt(page, 10) || 1);
        const safeLimit = Math.min(100, Math.max(5, parseInt(limit, 10) || 25));
        const offset = (safePage - 1) * safeLimit;

        const where = [];
        const params = [];

        if (fromDate) {
            where.push('SUBSTR(l.created_at, 1, 10) >= ?');
            params.push(String(fromDate).slice(0, 10));
        }
        if (toDate) {
            where.push('SUBSTR(l.created_at, 1, 10) <= ?');
            params.push(String(toDate).slice(0, 10));
        }
        if (role) {
            where.push('l.role = ?');
            params.push(normalizeRole(role));
        }
        if (notificationType) {
            where.push('l.notification_type = ?');
            params.push(String(notificationType).trim());
        }
        if (status) {
            where.push('l.delivery_status = ?');
            params.push(String(status).trim());
        }
        if (search && String(search).trim()) {
            const q = `%${String(search).trim()}%`;
            where.push(`(
                l.title LIKE ?
                OR COALESCE(l.body, '') LIKE ?
                OR CAST(l.user_id AS TEXT) LIKE ?
                OR COALESCE(l.firebase_message_id, '') LIKE ?
                OR COALESCE(d.device_name, '') LIKE ?
                OR COALESCE(u_cust.name, u_adm.username, u_col.name, u_tech.name, '') LIKE ?
            )`);
            params.push(q, q, q, q, q, q);
        }

        const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
        const joins = `
            LEFT JOIN fcm_devices d ON l.device_id = d.id
            LEFT JOIN customers u_cust ON l.role = 'customer' AND l.user_id = u_cust.id
            LEFT JOIN admins u_adm ON l.role = 'admin' AND l.user_id = u_adm.id
            LEFT JOIN collectors u_col ON l.role = 'collector' AND l.user_id = u_col.id
            LEFT JOIN technicians u_tech ON l.role = 'technician' AND l.user_id = u_tech.id
            LEFT JOIN agents u_ag ON l.role = 'agent' AND l.user_id = u_ag.id
        `;

        const countRow = await dbGet(`SELECT COUNT(*) AS total FROM fcm_notification_logs l ${joins} ${whereSql}`, params);
        const total = countRow?.total || 0;

        const items = await dbAll(
            `SELECT
                l.*,
                d.device_name, d.device_model, d.platform, d.package_name,
                COALESCE(u_cust.name, u_adm.name, u_adm.username, u_col.name, u_tech.name, u_ag.name, UPPER(l.role) || ' #' || COALESCE(l.user_id, '-')) AS recipient_name
             FROM fcm_notification_logs l
             ${joins}
             ${whereSql}
             ORDER BY l.id DESC
             LIMIT ? OFFSET ?`,
            [...params, safeLimit, offset]
        );

        const distinctTypes = await dbAll(`SELECT DISTINCT notification_type FROM fcm_notification_logs ORDER BY notification_type ASC`);

        return {
            items: items.map(it => ({ ...it, role_label: displayRoleLabel(it.role) })),
            distinctTypes: distinctTypes.map(t => t.notification_type).filter(Boolean),
            pagination: {
                page: safePage,
                limit: safeLimit,
                total,
                totalPages: Math.max(1, Math.ceil(total / safeLimit))
            }
        };
    }

    /**
     * Section 7.E — Paginated Batch History & Per-Device Batch Drilldown.
     */
    async queryBatches({ role = '', status = '', page = 1, limit = 20 } = {}) {
        await this.ensureReady();
        const safePage = Math.max(1, parseInt(page, 10) || 1);
        const safeLimit = Math.min(100, Math.max(5, parseInt(limit, 10) || 20));
        const offset = (safePage - 1) * safeLimit;

        const where = [];
        const params = [];
        if (role) {
            where.push('target_role = ?');
            params.push(normalizeRole(role));
        }
        if (status) {
            where.push('status = ?');
            params.push(String(status).trim());
        }
        const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';

        const countRow = await dbGet(`SELECT COUNT(*) AS total FROM fcm_notification_batches ${whereSql}`, params);
        const total = countRow?.total || 0;

        const items = await dbAll(
            `SELECT * FROM fcm_notification_batches ${whereSql} ORDER BY id DESC LIMIT ? OFFSET ?`,
            [...params, safeLimit, offset]
        );

        return {
            items,
            pagination: {
                page: safePage,
                limit: safeLimit,
                total,
                totalPages: Math.max(1, Math.ceil(total / safeLimit))
            }
        };
    }

    async getBatchDetail(batchId) {
        await this.ensureReady();
        const batch = await dbGet(`SELECT * FROM fcm_notification_batches WHERE batch_id = ?`, [String(batchId)]);
        if (!batch) return null;

        const logs = await dbAll(
            `SELECT l.*, d.device_name, d.device_model, d.platform, d.package_name, d.fcm_token
             FROM fcm_notification_logs l
             LEFT JOIN fcm_devices d ON l.device_id = d.id
             WHERE l.batch_id = ?
             ORDER BY l.id ASC`,
            [batch.batch_id]
        );

        return {
            batch,
            items: logs.map(({ fcm_token, ...rest }) => ({
                ...rest,
                role_label: displayRoleLabel(rest.role),
                masked_token: fcm_token ? maskToken(fcm_token) : '-'
            }))
        };
    }

    /**
     * Section 8 — Comprehensive FCM Diagnostics for a specific User or Device.
     */
    async runDiagnostics({ deviceId = null, role = '', userId = null }) {
        await this.ensureReady();
        const sdkStatus = fcmService.getStatus();
        const issues = [];
        const recommendations = [];

        if (!sdkStatus.configured || !sdkStatus.initialized) {
            issues.push({
                severity: 'critical',
                code: 'SDK_NOT_INITIALIZED',
                message: 'Firebase Admin SDK di server belum aktif atau file service-account.json tidak valid.'
            });
            recommendations.push('Unggah atau periksa kredensial Service Account JSON pada menu Pengaturan Notifikasi.');
        }

        if (sdkStatus.projectId && sdkStatus.googleServicesProjectId && sdkStatus.projectId !== sdkStatus.googleServicesProjectId) {
            issues.push({
                severity: 'warning',
                code: 'GOOGLE_SERVICES_PROJECT_MISMATCH',
                message: `Project ID Service Account (${sdkStatus.projectId}) berbeda dengan fcm/google-services.json (${sdkStatus.googleServicesProjectId}).`
            });
        }

        let devices = [];
        if (deviceId) {
            const d = await this.getDeviceDetail(deviceId);
            if (d) devices = [d];
        } else if (role && userId) {
            const normRole = normalizeRole(role);
            const list = await dbAll(
                `SELECT * FROM fcm_devices WHERE role = ? AND user_id = ? ORDER BY updated_at DESC`,
                [normRole, Number(userId)]
            );
            devices = await Promise.all(list.map(it => this.getDeviceDetail(it.id)));
            devices = devices.filter(Boolean);
        }

        if (devices.length === 0) {
            issues.push({
                severity: 'high',
                code: 'NO_REGISTERED_DEVICE',
                message: 'Tidak ada perangkat terdaftar di tabel fcm_devices untuk target ini.'
            });
            recommendations.push('Pastikan pengguna telah login di aplikasi Android/Portal terbaru dengan koneksi internet aktif.');
        } else {
            const activeDevs = devices.filter(d => d.token_status === 'active');
            if (activeDevs.length === 0) {
                issues.push({
                    severity: 'high',
                    code: 'NO_ACTIVE_TOKENS',
                    message: `Terdapat ${devices.length} perangkat tercatat, tetapi tidak ada yang berstatus Active.`
                });
            }
            for (const dev of devices) {
                if (dev.notification_permission === 'denied') {
                    issues.push({
                        severity: 'high',
                        code: 'PERMISSION_DENIED_ON_DEVICE',
                        message: `Perangkat "${dev.device_name}" melaporkan izin notifikasi DITOLAK (POST_NOTIFICATIONS denied).`
                    });
                    recommendations.push(`Aktifkan izin Notifikasi di Pengaturan Android untuk paket ${dev.package_name || 'aplikasi'}.`);
                }
                if (dev.firebase_project_id && sdkStatus.projectId && dev.firebase_project_id !== sdkStatus.projectId) {
                    issues.push({
                        severity: 'critical',
                        code: 'APK_FIREBASE_PROJECT_MISMATCH',
                        message: `Perangkat "${dev.device_name}" menggunakan Firebase Project "${dev.firebase_project_id}", sedangkan server menggunakan "${sdkStatus.projectId}" (SenderId mismatch!).`
                    });
                    recommendations.push(`Samakan file google-services.json pada build APK (${dev.package_name}) dengan project "${sdkStatus.projectId}".`);
                }
                if (dev.last_error_code === 'messaging/mismatched-credential') {
                    issues.push({
                        severity: 'critical',
                        code: 'SENDER_ID_MISMATCH',
                        message: `Firebase menolak pengiriman ke "${dev.device_name}" karena SenderId mismatch (APK dibangun dengan google-services.json dari project Firebase berbeda).`
                    });
                    recommendations.push(`Unduh google-services.json dari Firebase Console project "${sdkStatus.projectId}" untuk semua package_name APK lalu build ulang APK.`);
                }
                if (dev.token_status === 'invalid') {
                    issues.push({
                        severity: 'warning',
                        code: 'TOKEN_INVALID',
                        message: `Token pada "${dev.device_name}" sudah tidak terdaftar di Google FCM (${dev.last_error_code || 'unregistered'}).`
                    });
                    recommendations.push('Minta pengguna membuka kembali aplikasi agar token baru disinkronkan.');
                }
            }
        }

        return {
            checkedAt: nowJakartaSql(),
            backendFirebaseProject: sdkStatus.projectId || '(belum dikonfigurasi)',
            sdkInitialized: sdkStatus.initialized,
            devicesCount: devices.length,
            activeDevicesCount: devices.filter(d => d.token_status === 'active').length,
            healthy: issues.length === 0 && devices.some(d => d.token_status === 'active'),
            issues,
            recommendations: [...new Set(recommendations)],
            devices
        };
    }

    /**
     * Section 8 — Production-Path Test Notification with mandatory [TEST] label & audit log.
     */
    async sendAdminTestNotification({
        targetType, // 'device' | 'user' | 'role'
        deviceId = null,
        userId = null,
        role = null,
        title = '',
        body = '',
        actor,
        ipAddress
    }) {
        await this.ensureReady();

        const rawTitle = sanitizeShortText(title, 120, 'Uji Koneksi Push Notification');
        const testTitle = rawTitle.startsWith('[TEST]') ? rawTitle : `[TEST] ${rawTitle}`;
        const testBody = sanitizeShortText(
            body,
            400,
            `Pesan uji coba dari FCM Management Center (${nowJakartaSql()} WIB).`
        );

        const triggeredBy = `${actor?.role || 'admin'}:${actor?.name || 'Admin'}`;
        let dispatchRes;
        let summaryTarget = '';

        if (targetType === 'device') {
            if (!deviceId) throw new Error('Pilih perangkat tujuan terlebih dahulu');
            dispatchRes = await this.dispatchToDevice(Number(deviceId), {
                title: testTitle,
                body: testBody,
                notificationType: 'test_notification',
                triggeredBy
            });
            summaryTarget = `Perangkat #${deviceId}`;
        } else if (targetType === 'user') {
            if (!userId || !role) throw new Error('Pilih role dan ID pengguna tujuan');
            dispatchRes = await this.dispatchToUser(Number(userId), role, {
                title: testTitle,
                body: testBody,
                notificationType: 'test_notification',
                triggeredBy
            });
            summaryTarget = `Semua perangkat ${displayRoleLabel(role)} #${userId}`;
        } else if (targetType === 'role') {
            if (!role) throw new Error('Pilih role tujuan terlebih dahulu');
            dispatchRes = await this.dispatchToRole(role, {
                title: testTitle,
                body: testBody,
                notificationType: 'test_notification',
                triggeredBy
            });
            summaryTarget = `Seluruh perangkat aktif role ${displayRoleLabel(role)}`;
        } else {
            throw new Error('Mode pengiriman Test Notification tidak valid');
        }

        await this.writeAuditLog({
            actorId: actor?.id || 'admin',
            actorName: actor?.name || 'Admin',
            actorRole: actor?.role || 'admin',
            actionType: 'TEST_NOTIFICATION',
            targetDeviceId: deviceId ? Number(deviceId) : null,
            targetUserId: userId ? Number(userId) : null,
            targetRole: role ? normalizeRole(role) : null,
            ipAddress,
            summary: `Mengirim Test Notification ke ${summaryTarget} (Berhasil: ${dispatchRes.successCount}/${dispatchRes.totalDevices})`,
            details: {
                notificationId: dispatchRes.notificationId,
                batchId: dispatchRes.batchId,
                totalDevices: dispatchRes.totalDevices,
                successCount: dispatchRes.successCount,
                failedCount: dispatchRes.failedCount
            }
        });

        return dispatchRes;
    }

    /**
     * Section 7.F & 12 — FCM Database Maintenance Metrics, Safe Retention Cleanup & CSV Export.
     */
    getRetentionDays() {
        const val = parseInt(getSetting('fcm_log_retention_days', 60), 10);
        return Number.isNaN(val) ? 60 : Math.min(365, Math.max(7, val));
    }

    async updateRetentionPolicy({ retentionDays, actor, ipAddress }) {
        const days = Math.min(365, Math.max(7, parseInt(retentionDays, 10) || 60));
        updateSetting('fcm_log_retention_days', days);
        await this.writeAuditLog({
            actorId: actor?.id || 'admin',
            actorName: actor?.name || 'Admin',
            actorRole: actor?.role || 'admin',
            actionType: 'CONFIG_UPDATE',
            ipAddress,
            summary: `Memperbarui kebijakan retensi log FCM menjadi ${days} hari`
        });
        return { success: true, retentionDays: days };
    }

    async getMaintenanceSummary({ fromDate = '', toDate = '' } = {}) {
        await this.ensureReady();
        const retentionDays = this.getRetentionDays();

        const [
            devicesCount,
            activeCount,
            invalidCount,
            logsCount,
            batchesCount,
            auditCount,
            expiredLogsCount,
            pageCountRow,
            pageSizeRow
        ] = await Promise.all([
            dbGet(`SELECT COUNT(*) AS c FROM fcm_devices`),
            dbGet(`SELECT COUNT(*) AS c FROM fcm_devices WHERE token_status = 'active'`),
            dbGet(`SELECT COUNT(*) AS c FROM fcm_devices WHERE token_status = 'invalid'`),
            dbGet(`SELECT COUNT(*) AS c FROM fcm_notification_logs`),
            dbGet(`SELECT COUNT(*) AS c FROM fcm_notification_batches`),
            dbGet(`SELECT COUNT(*) AS c FROM fcm_audit_logs`),
            dbGet(
                `SELECT COUNT(*) AS c FROM fcm_notification_logs WHERE created_at < datetime('now', '+7 hours', ?)`,
                [`-${retentionDays} days`]
            ),
            dbGet(`PRAGMA page_count`),
            dbGet(`PRAGMA page_size`)
        ]);

        // Optional dbstat per-table size if compiled into SQLite build
        let tableSizes = {};
        try {
            const sizeRows = await dbAll(
                `SELECT name, SUM(pgsize) AS bytes
                 FROM dbstat
                 WHERE name IN ('fcm_devices', 'fcm_notification_logs', 'fcm_notification_batches', 'fcm_audit_logs')
                 GROUP BY name`
            );
            for (const r of sizeRows) tableSizes[r.name] = r.bytes;
        } catch (_) {}

        let rangeSummary = null;
        if (fromDate || toDate) {
            const w = [];
            const p = [];
            if (fromDate) { w.push('SUBSTR(created_at, 1, 10) >= ?'); p.push(String(fromDate).slice(0, 10)); }
            if (toDate) { w.push('SUBSTR(created_at, 1, 10) <= ?'); p.push(String(toDate).slice(0, 10)); }
            const wSql = w.length ? `WHERE ${w.join(' AND ')}` : '';
            const [rLogs, rBatches] = await Promise.all([
                dbGet(`SELECT COUNT(*) AS c FROM fcm_notification_logs ${wSql}`, p),
                dbGet(`SELECT COUNT(*) AS c FROM fcm_notification_batches ${wSql}`, p)
            ]);
            rangeSummary = {
                fromDate,
                toDate,
                logsInRange: rLogs?.c || 0,
                batchesInRange: rBatches?.c || 0
            };
        }

        const recentAudits = await dbAll(
            `SELECT * FROM fcm_audit_logs ORDER BY id DESC LIMIT 30`
        );

        const totalSqliteBytes = (pageCountRow?.page_count || 0) * (pageSizeRow?.page_size || 4096);

        return {
            retentionDays,
            tables: {
                fcm_devices: { rows: devicesCount?.c || 0, bytes: tableSizes.fcm_devices || null },
                fcm_notification_logs: { rows: logsCount?.c || 0, bytes: tableSizes.fcm_notification_logs || null },
                fcm_notification_batches: { rows: batchesCount?.c || 0, bytes: tableSizes.fcm_notification_batches || null },
                fcm_audit_logs: { rows: auditCount?.c || 0, bytes: tableSizes.fcm_audit_logs || null }
            },
            activeDevices: activeCount?.c || 0,
            invalidDevices: invalidCount?.c || 0,
            expiredLogsEligibleForCleanup: expiredLogsCount?.c || 0,
            totalDatabaseSizeMB: +(totalSqliteBytes / (1024 * 1024)).toFixed(2),
            rangeSummary,
            recentAudits
        };
    }

    /**
     * Clean up old notification & batch logs strictly older than retentionDays.
     * NEVER touches active devices or fcm_audit_logs!
     */
    async cleanupOldLogs({ retentionDays = null, actor, ipAddress }) {
        await this.ensureReady();
        const days = retentionDays !== null
            ? Math.min(365, Math.max(7, parseInt(retentionDays, 10) || this.getRetentionDays()))
            : this.getRetentionDays();

        const delLogs = await dbRun(
            `DELETE FROM fcm_notification_logs WHERE created_at < datetime('now', '+7 hours', ?)`,
            [`-${days} days`]
        );
        const delBatches = await dbRun(
            `DELETE FROM fcm_notification_batches WHERE created_at < datetime('now', '+7 hours', ?)`,
            [`-${days} days`]
        );

        await this.writeAuditLog({
            actorId: actor?.id || 'admin',
            actorName: actor?.name || 'Admin',
            actorRole: actor?.role || 'admin',
            actionType: 'RETENTION_CLEANUP',
            ipAddress,
            summary: `Pembersihan log FCM lebih lama dari ${days} hari (${delLogs.changes || 0} log pengiriman, ${delBatches.changes || 0} batch dihapus)`
        });

        return {
            success: true,
            retentionDays: days,
            deletedLogs: delLogs.changes || 0,
            deletedBatches: delBatches.changes || 0
        };
    }

    /**
     * Purge ONLY permanently invalid tokens (token_status = 'invalid'). NEVER deletes active devices!
     */
    async purgeInvalidTokens({ actor, ipAddress }) {
        await this.ensureReady();
        const res = await dbRun(`DELETE FROM fcm_devices WHERE token_status = 'invalid'`);

        await this.writeAuditLog({
            actorId: actor?.id || 'admin',
            actorName: actor?.name || 'Admin',
            actorRole: actor?.role || 'admin',
            actionType: 'DB_MAINTENANCE',
            ipAddress,
            summary: `Membersihkan ${res.changes || 0} record perangkat berstatus Invalid Token`
        });

        return {
            success: true,
            deletedInvalidDevices: res.changes || 0
        };
    }

    /**
     * Safe CSV Export for Devices (masked tokens only!), Notification Logs, or Batches.
     */
    async exportCsv({ dataset = 'devices', filters = {}, actor, ipAddress }) {
        await this.ensureReady();
        const esc = (v) => {
            let s = String(v ?? '').replace(/\r?\n/g, ' ').trim();
            if (/^[=+\-@]/.test(s)) s = `'${s}`; // Prevent CSV formula injection
            if (/[",]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
            return s;
        };

        let headers = [];
        let rows = [];

        if (dataset === 'logs') {
            const res = await this.queryNotificationLogs({ ...filters, page: 1, limit: 100 });
            // Fetch up to 5000 rows directly for export
            const where = [];
            const params = [];
            if (filters.fromDate) { where.push('SUBSTR(created_at, 1, 10) >= ?'); params.push(String(filters.fromDate).slice(0, 10)); }
            if (filters.toDate) { where.push('SUBSTR(created_at, 1, 10) <= ?'); params.push(String(filters.toDate).slice(0, 10)); }
            if (filters.role) { where.push('role = ?'); params.push(normalizeRole(filters.role)); }
            if (filters.status) { where.push('delivery_status = ?'); params.push(String(filters.status)); }
            const wSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
            const rawLogs = await dbAll(
                `SELECT id, created_at, sent_at, role, user_id, device_id, notification_type, title, delivery_status, telemetry_status, firebase_message_id, error_code, error_message
                 FROM fcm_notification_logs ${wSql} ORDER BY id DESC LIMIT 5000`,
                params
            );
            headers = ['ID', 'Created At', 'Sent At', 'Role', 'User ID', 'Device ID', 'Type', 'Title', 'Delivery Status', 'Telemetry', 'Firebase Message ID', 'Error Code', 'Error Message'];
            rows = rawLogs.map(r => [
                r.id, r.created_at, r.sent_at, displayRoleLabel(r.role), r.user_id, r.device_id,
                r.notification_type, r.title, r.delivery_status, r.telemetry_status, r.firebase_message_id, r.error_code, r.error_message
            ]);
        } else if (dataset === 'batches') {
            const rawBatches = await dbAll(
                `SELECT batch_id, created_at, completed_at, notification_type, target_role, total_devices, success_count, failed_count, invalid_token_count, status, triggered_by
                 FROM fcm_notification_batches ORDER BY id DESC LIMIT 2000`
            );
            headers = ['Batch ID', 'Started At', 'Completed At', 'Type', 'Target Role', 'Total Devices', 'Success', 'Failed', 'Invalid Token', 'Status', 'Triggered By'];
            rows = rawBatches.map(b => [
                b.batch_id, b.created_at, b.completed_at, b.notification_type, b.target_role,
                b.total_devices, b.success_count, b.failed_count, b.invalid_token_count, b.status, b.triggered_by
            ]);
        } else {
            const joins = this._userDisplayJoinCte();
            const rawDevs = await dbAll(
                `SELECT d.id, d.user_id, ${this._userNameCoalesceExpr()} AS user_name, d.role, d.device_name, d.device_model, d.platform, d.app_name, d.package_name, d.app_version, d.fcm_token, d.token_status, d.notification_permission, d.last_registered_at, d.last_seen_at
                 FROM fcm_devices d ${joins} ORDER BY d.updated_at DESC LIMIT 5000`
            );
            headers = ['Device ID', 'User ID', 'User Name', 'Role', 'Device Name', 'Model', 'Platform', 'App Name', 'Package Name', 'App Version', 'Masked Token', 'Token Status', 'Permission', 'Last Registered', 'Last Seen'];
            rows = rawDevs.map(d => [
                d.id, d.user_id, d.user_name, displayRoleLabel(d.role), d.device_name, d.device_model,
                d.platform, d.app_name, d.package_name, d.app_version, maskToken(d.fcm_token),
                d.token_status, d.notification_permission, d.last_registered_at, d.last_seen_at
            ]);
        }

        await this.writeAuditLog({
            actorId: actor?.id || 'admin',
            actorName: actor?.name || 'Admin',
            actorRole: actor?.role || 'admin',
            actionType: 'CSV_EXPORT',
            ipAddress,
            summary: `Mengekspor CSV data FCM (${dataset}: ${rows.length} baris)`
        });

        const csvLines = [
            headers.map(esc).join(','),
            ...rows.map(r => r.map(esc).join(','))
        ];
        return '\uFEFF' + csvLines.join('\r\n');
    }
}

module.exports = new FCMDeviceService();
