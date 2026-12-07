/**
 * MediaTech APK Builder — Automated Single-Portal Web-to-APK Build Engine
 *
 * Core Principle: 1 PORTAL = 1 ISOLATED WORKSPACE = 1 BUILD = 1 SIGNED APK.
 * Portals supported: 'customer' | 'admin' | 'collector'
 *
 * Security Guarantees:
 *  - Zero shell interpolation (spawns JAVA_HOME/bin/java directly with shell: false)
 *  - Strict allowlisted Gradle task per portal (:app:assembleCustomerRelease, etc.)
 *  - Signing passwords AES-256-GCM encrypted at rest & passed strictly via child env vars (never CLI args or logs)
 *  - Strict google-services.json schema & package_name match validation (blocks Service Account JSON uploads!)
 *  - Per-build isolated workspace directory; never mutates sibling portal configs or source template
 */
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const db = require('./database');
const logger = require('../config/logger');
const fcmService = require('./fcmService');
const {
    runApkBuilderMigration,
    encryptSecret,
    decryptSecret,
    PRIVATE_APK_ROOT,
    ensureDir
} = require('../migrations/apk_builder_schema');
const { resizeImageToPngFile } = require('../utils/apkImageHelper');

const ALLOWED_PORTALS = new Set(['customer', 'admin', 'collector']);

const PORTAL_META = {
    customer: {
        label: 'Customer APK',
        roleLabel: 'Customer',
        gradleTask: ':app:assembleCustomerRelease',
        flavorDir: 'customer'
    },
    admin: {
        label: 'Admin APK',
        roleLabel: 'Admin',
        gradleTask: ':app:assembleAdminRelease',
        flavorDir: 'admin'
    },
    collector: {
        label: 'Kolektor APK',
        roleLabel: 'Kolektor',
        gradleTask: ':app:assembleCollectorRelease',
        flavorDir: 'collector'
    }
};

const LEGACY_DEBUG_CERT_SHA256 = '7ca0c177c7c1b47aac00999177d961a2a13a502d75335b5e13bd921f1b042045';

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
    return new Date(Date.now() + 7 * 3600 * 1000).toISOString().replace('T', ' ').slice(0, 19);
}

function assertValidPortal(portalType) {
    const p = String(portalType || '').trim().toLowerCase();
    if (!ALLOWED_PORTALS.has(p)) {
        const err = new Error(`Portal APK tidak valid: "${portalType}". Pilihan valid: customer, admin, collector.`);
        err.statusCode = 400;
        throw err;
    }
    return p;
}

function sanitizeLogText(rawText, secretsToRedact = []) {
    let s = String(rawText || '');
    for (const sec of secretsToRedact) {
        if (sec && String(sec).length >= 4) {
            s = s.split(String(sec)).join('[REDACTED]');
        }
    }
    s = s
        .replace(/MT_KEYSTORE_PASSWORD=[^\s]+/gi, 'MT_KEYSTORE_PASSWORD=[REDACTED]')
        .replace(/MT_KEY_PASSWORD=[^\s]+/gi, 'MT_KEY_PASSWORD=[REDACTED]')
        .replace(/-----BEGIN[\s\S]*?-----/g, '[REDACTED_KEY]');
    return s;
}

function copyDirRecursiveSync(src, dest) {
    if (!fs.existsSync(src)) return;
    const stat = fs.statSync(src);
    if (stat.isDirectory()) {
        const base = path.basename(src);
        if (base === 'build' || base === '.gradle' || base === '.idea' || base === '.kotlin') return;
        if (!fs.existsSync(dest)) fs.mkdirSync(dest, { recursive: true });
        for (const entry of fs.readdirSync(src)) {
            copyDirRecursiveSync(path.join(src, entry), path.join(dest, entry));
        }
    } else {
        fs.copyFileSync(src, dest);
    }
}

function findFilesByExt(dir, ext, results = []) {
    if (!fs.existsSync(dir)) return results;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) findFilesByExt(full, ext, results);
        else if (entry.isFile() && entry.name.toLowerCase().endsWith(ext)) results.push(full);
    }
    return results;
}

function darkenHexColor(hex, factor = 0.8) {
    const clean = String(hex || '#0B5ED7').replace('#', '');
    if (!/^[0-9a-fA-F]{6}$/.test(clean)) return '#084298';
    const r = Math.max(0, Math.min(255, Math.round(parseInt(clean.slice(0, 2), 16) * factor)));
    const g = Math.max(0, Math.min(255, Math.round(parseInt(clean.slice(2, 4), 16) * factor)));
    const b = Math.max(0, Math.min(255, Math.round(parseInt(clean.slice(4, 6), 16) * factor)));
    return '#' + [r, g, b].map(v => v.toString(16).padStart(2, '0')).join('').toUpperCase();
}

class ApkBuilderService {
    constructor() {
        this.buildQueue = [];
        this.isWorkerRunning = false;
        this.liveJobLogs = new Map(); // buildId -> string (in-memory live log stream while running)
    }

    async ensureReady() {
        await runApkBuilderMigration();
    }

    /**
     * Detect local JDK, Android SDK, Build-Tools, and Template Source readiness.
     */
    detectBuildEnvironment() {
        const isWin = process.platform === 'win32';
        const javaBinName = isWin ? 'java.exe' : 'java';
        const keytoolName = isWin ? 'keytool.exe' : 'keytool';

        // 1. Resolve JAVA_HOME
        const javaCandidates = [
            process.env.APK_BUILDER_JAVA_HOME,
            process.env.JAVA_HOME,
            isWin ? 'C:\\Program Files\\Android\\Android Studio\\jbr' : null,
            isWin ? 'C:\\Program Files\\Eclipse Adoptium\\jdk-21' : null,
            '/usr/lib/jvm/java-21-openjdk-amd64',
            '/usr/lib/jvm/java-17-openjdk-amd64',
            '/usr/lib/jvm/default-java'
        ].filter(Boolean);

        let javaHome = null;
        let javaExec = null;
        for (const cand of javaCandidates) {
            const bin = path.join(cand, 'bin', javaBinName);
            if (fs.existsSync(bin)) {
                javaHome = cand;
                javaExec = bin;
                break;
            }
        }

        // 2. Resolve ANDROID_HOME / Android SDK
        const sdkCandidates = [
            process.env.APK_BUILDER_ANDROID_SDK,
            process.env.ANDROID_HOME,
            process.env.ANDROID_SDK_ROOT,
            isWin ? path.join(os.homedir(), 'AppData', 'Local', 'Android', 'Sdk') : null,
            path.join(os.homedir(), 'Android', 'Sdk'),
            '/opt/android-sdk',
            '/usr/lib/android-sdk'
        ].filter(Boolean);

        let androidSdk = null;
        let buildToolsVersion = null;
        let apksignerJar = null;

        for (const cand of sdkCandidates) {
            if (fs.existsSync(cand) && fs.existsSync(path.join(cand, 'build-tools'))) {
                androidSdk = cand;
                const versions = fs.readdirSync(path.join(cand, 'build-tools'))
                    .filter(v => fs.statSync(path.join(cand, 'build-tools', v)).isDirectory())
                    .sort()
                    .reverse();
                if (versions.length > 0) {
                    buildToolsVersion = versions[0];
                    const jarCandidate = path.join(cand, 'build-tools', buildToolsVersion, 'lib', 'apksigner.jar');
                    if (fs.existsSync(jarCandidate)) apksignerJar = jarCandidate;
                }
                break;
            }
        }

        // 3. Resolve Android WebView Source Template
        const templateCandidates = [
            process.env.APK_TEMPLATE_SOURCE_DIR,
            path.resolve(__dirname, '../android-template'),
            path.join(os.homedir(), 'AndroidStudioProjects', 'MediaTechBilling')
        ].filter(Boolean);

        let templateDir = null;
        for (const cand of templateCandidates) {
            if (
                fs.existsSync(path.join(cand, 'app', 'build.gradle.kts')) &&
                fs.existsSync(path.join(cand, 'gradle', 'wrapper', 'gradle-wrapper.jar'))
            ) {
                templateDir = cand;
                break;
            }
        }

        const keytoolExec = javaHome && fs.existsSync(path.join(javaHome, 'bin', keytoolName))
            ? path.join(javaHome, 'bin', keytoolName)
            : null;

        const ready = Boolean(javaExec && androidSdk && templateDir);
        const missing = [];
        if (!javaExec) missing.push('JDK 17/21 (JAVA_HOME / APK_BUILDER_JAVA_HOME)');
        if (!androidSdk) missing.push('Android SDK & Build-Tools (ANDROID_HOME / APK_BUILDER_ANDROID_SDK)');
        if (!templateDir) missing.push('Android WebView Source Template (android-template/)');

        return {
            ready,
            platform: process.platform,
            javaHome,
            javaExec,
            keytoolExec,
            androidSdk,
            buildToolsVersion,
            apksignerJar,
            templateDir,
            backendFirebaseProjectId: fcmService.getStatus().projectId || null,
            missingComponents: missing
        };
    }

    /**
     * Audit log helper (`apk_build_audit_logs`).
     */
    async writeAuditLog({ userId = 'admin', actorName = 'Admin', action, portalType = null, description, ipAddress = null }) {
        try {
            await this.ensureReady();
            await dbRun(
                `INSERT INTO apk_build_audit_logs (user_id, actor_name, action, portal_type, description, ip_address, created_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?)`,
                [
                    String(userId),
                    String(actorName || 'Admin'),
                    String(action),
                    portalType || null,
                    String(description || '').slice(0, 500),
                    ipAddress ? String(ipAddress).slice(0, 64) : null,
                    nowJakartaSql()
                ]
            );
        } catch (err) {
            logger.warn(`[APK-BUILDER-AUDIT] Non-fatal error: ${err.message}`);
        }
    }

    /**
     * Format portal configuration safely for client UI (NEVER returns encrypted/raw keystore passwords or disk paths!).
     */
    _sanitizeConfigRow(row, latestJob = null, latestArtifact = null) {
        if (!row) return null;
        let permissions = {};
        try {
            permissions = JSON.parse(row.permissions_json || '{}');
        } catch (_) {}

        const backendFcmProject = fcmService.getStatus().projectId || null;
        const firebaseProjectMatchBackend = Boolean(
            row.firebase_project_id && (!backendFcmProject || row.firebase_project_id === backendFcmProject)
        );

        const isNewCertVsLegacy = Boolean(
            row.signing_cert_sha256 &&
            row.signing_cert_sha256.toLowerCase() !== LEGACY_DEBUG_CERT_SHA256
        );

        return {
            id: row.id,
            portal_type: row.portal_type,
            portal_label: PORTAL_META[row.portal_type]?.label || row.portal_type,
            app_name: row.app_name,
            package_name: row.package_name,
            portal_url: row.portal_url,
            app_description: row.app_description || '',
            version_name: row.version_name,
            version_code: row.version_code,
            primary_color: row.primary_color || '#0B5ED7',
            splash_bg_color: row.splash_bg_color || '#FFFFFF',
            has_custom_icon: Boolean(row.icon_path && fs.existsSync(row.icon_path)),
            has_custom_logo: Boolean(row.logo_path && fs.existsSync(row.logo_path)),
            has_custom_splash: Boolean(row.splash_path && fs.existsSync(row.splash_path)),
            min_sdk: row.min_sdk || 24,
            target_sdk: row.target_sdk || 36,
            notification_channel_id: row.notification_channel_id || 'sibango_fcm_notifications',
            notification_channel_name: row.notification_channel_name || 'MediaTech Push Notifications',
            permissions,
            firebase: {
                configured: Boolean(row.firebase_config_path && fs.existsSync(row.firebase_config_path) && row.firebase_project_id),
                project_id: row.firebase_project_id || null,
                project_number: row.firebase_project_number || null,
                mobilesdk_app_id: row.firebase_mobilesdk_app_id || null,
                package_name: row.firebase_package_name || null,
                package_matches_app: Boolean(row.firebase_package_name && row.firebase_package_name === row.package_name),
                matches_backend_fcm: firebaseProjectMatchBackend,
                backend_fcm_project_id: backendFcmProject,
                updated_at: row.firebase_updated_at || null
            },
            signing: {
                configured: Boolean(row.signing_keystore_path && fs.existsSync(row.signing_keystore_path) && row.signing_key_alias),
                mode: row.signing_mode || 'unconfigured',
                key_alias: row.signing_key_alias || null,
                cert_sha256: row.signing_cert_sha256 || null,
                updated_at: row.signing_updated_at || null,
                upgrade_warning: isNewCertVsLegacy
                    ? 'Keystore ini menggunakan sertifikat berbeda dari APK awal. Perangkat yang sudah menginstal APK lama harus meng-uninstall aplikasi lama terlebih dahulu sebelum menginstal APK ini.'
                    : (!row.signing_keystore_path
                        ? 'Keystore belum diatur. Unggah keystore produksi (.jks/.keystore) terlebih dahulu sebelum melakukan build.'
                        : null)
            },
            build_enabled: Boolean(row.build_enabled),
            updated_at: row.updated_at,
            latest_job: latestJob || null,
            latest_artifact: latestArtifact ? this._sanitizeArtifactRow(latestArtifact) : null
        };
    }

    _sanitizeArtifactRow(a) {
        if (!a) return null;
        return {
            id: a.id,
            build_job_id: a.build_job_id,
            build_id: a.build_id,
            portal_type: a.portal_type,
            app_name: a.app_name,
            file_name: a.file_name,
            file_size: a.file_size,
            file_size_mb: +(Number(a.file_size || 0) / (1024 * 1024)).toFixed(2),
            checksum: a.checksum,
            package_name: a.package_name,
            version_name: a.version_name,
            version_code: a.version_code,
            firebase_project_id: a.firebase_project_id,
            signing_cert_sha256: a.signing_cert_sha256,
            file_available: Boolean(a.file_path && fs.existsSync(a.file_path)),
            created_at: a.created_at
        };
    }

    /**
     * Get dashboard overview for all 3 portals + build environment readiness.
     */
    async getAllPortalSummaries() {
        await this.ensureReady();
        const env = this.detectBuildEnvironment();
        const rows = await dbAll(`SELECT * FROM apk_build_configs ORDER BY CASE portal_type WHEN 'customer' THEN 1 WHEN 'admin' THEN 2 WHEN 'collector' THEN 3 ELSE 4 END`);

        const portals = [];
        for (const row of rows) {
            if (!ALLOWED_PORTALS.has(row.portal_type)) continue;
            const [latestJob, latestArtifact] = await Promise.all([
                dbGet(`SELECT id, build_id, portal_type, version_name, version_code, build_status, build_started_at, build_completed_at, duration, error_summary, created_by, created_at FROM apk_build_jobs WHERE portal_type = ? ORDER BY id DESC LIMIT 1`, [row.portal_type]),
                dbGet(`SELECT * FROM apk_build_artifacts WHERE portal_type = ? ORDER BY id DESC LIMIT 1`, [row.portal_type])
            ]);
            portals.push(this._sanitizeConfigRow(row, latestJob, latestArtifact));
        }

        const recentAudits = await dbAll(`SELECT * FROM apk_build_audit_logs ORDER BY id DESC LIMIT 25`);

        return {
            environment: env,
            portals,
            recentAudits
        };
    }

    /**
     * Get full detail for one portal (config + Firebase history + build history + artifacts).
     */
    async getPortalDetail(portalType) {
        await this.ensureReady();
        const portal = assertValidPortal(portalType);
        const row = await dbGet(`SELECT * FROM apk_build_configs WHERE portal_type = ?`, [portal]);
        if (!row) {
            const err = new Error('Konfigurasi portal tidak ditemukan');
            err.statusCode = 404;
            throw err;
        }

        const [firebaseHistory, jobs, artifacts] = await Promise.all([
            dbAll(`SELECT * FROM apk_firebase_configs_history WHERE portal_type = ? ORDER BY id DESC LIMIT 15`, [portal]),
            dbAll(`SELECT id, build_id, portal_type, app_name, package_name, version_name, version_code, build_status, build_started_at, build_completed_at, duration, error_summary, created_by, created_at FROM apk_build_jobs WHERE portal_type = ? ORDER BY id DESC LIMIT 25`, [portal]),
            dbAll(`SELECT * FROM apk_build_artifacts WHERE portal_type = ? ORDER BY id DESC LIMIT 20`, [portal])
        ]);

        const artifactByJobId = new Map();
        for (const a of artifacts) artifactByJobId.set(a.build_job_id, this._sanitizeArtifactRow(a));

        const enrichedJobs = jobs.map(j => ({
            ...j,
            artifact: artifactByJobId.get(j.id) || null
        }));

        return {
            environment: this.detectBuildEnvironment(),
            config: this._sanitizeConfigRow(row, jobs[0] || null, artifacts[0] || null),
            firebaseHistory,
            buildHistory: enrichedJobs,
            artifacts: artifacts.map(a => this._sanitizeArtifactRow(a))
        };
    }

    /**
     * Update General, Branding Colors, or Android Configuration for a single portal (isolated!).
     */
    async updatePortalConfig(portalType, payload, actor, ipAddress) {
        await this.ensureReady();
        const portal = assertValidPortal(portalType);
        const current = await dbGet(`SELECT * FROM apk_build_configs WHERE portal_type = ?`, [portal]);
        if (!current) throw new Error('Konfigurasi portal tidak ditemukan');

        const appName = payload.app_name !== undefined ? String(payload.app_name).trim().slice(0, 50) : current.app_name;
        if (!appName || appName.length < 2) {
            const err = new Error('Nama aplikasi minimal 2 karakter');
            err.statusCode = 400;
            throw err;
        }

        let packageName = current.package_name;
        if (payload.package_name !== undefined && String(payload.package_name).trim() !== current.package_name) {
            const nextPkg = String(payload.package_name).trim();
            if (!/^[a-zA-Z][a-zA-Z0-9_]*(\.[a-zA-Z][a-zA-Z0-9_]*){2,}$/.test(nextPkg)) {
                const err = new Error('Format Package Name Android tidak valid (contoh: com.sibango.net.customer)');
                err.statusCode = 400;
                throw err;
            }
            if (!payload.confirm_package_change) {
                const err = new Error('Perubahan Package Name membutuhkan konfirmasi eksplisit karena Android akan menganggapnya sebagai aplikasi baru.');
                err.statusCode = 400;
                throw err;
            }
            packageName = nextPkg;
        }

        const portalUrl = payload.portal_url !== undefined ? String(payload.portal_url).trim() : current.portal_url;
        if (!/^https?:\/\/[^\s/$.?#].[^\s]*$/i.test(portalUrl)) {
            const err = new Error('Portal URL harus berupa URL HTTP/HTTPS yang valid');
            err.statusCode = 400;
            throw err;
        }

        const versionName = payload.version_name !== undefined ? String(payload.version_name).trim() : current.version_name;
        if (!/^\d+\.\d+(\.\d+)?(-[a-zA-Z0-9.]+)?$/.test(versionName)) {
            const err = new Error('Format Version Name tidak valid (gunakan semver seperti 1.0.1)');
            err.statusCode = 400;
            throw err;
        }

        const versionCode = payload.version_code !== undefined ? parseInt(payload.version_code, 10) : current.version_code;
        if (Number.isNaN(versionCode) || versionCode < 1 || versionCode > 2100000000) {
            const err = new Error('Version Code harus berupa bilangan bulat positif (>= 1)');
            err.statusCode = 400;
            throw err;
        }

        const primaryColor = payload.primary_color && /^#[0-9a-fA-F]{6}$/.test(payload.primary_color)
            ? payload.primary_color.toUpperCase()
            : current.primary_color;
        const splashBgColor = payload.splash_bg_color && /^#[0-9a-fA-F]{6}$/.test(payload.splash_bg_color)
            ? payload.splash_bg_color.toUpperCase()
            : current.splash_bg_color;

        const minSdk = payload.min_sdk !== undefined ? Math.min(35, Math.max(23, parseInt(payload.min_sdk, 10) || 24)) : current.min_sdk;
        const targetSdk = payload.target_sdk !== undefined ? Math.min(36, Math.max(minSdk, parseInt(payload.target_sdk, 10) || 36)) : current.target_sdk;

        const notifChannelId = payload.notification_channel_id
            ? String(payload.notification_channel_id).replace(/[^a-zA-Z0-9_.-]/g, '').slice(0, 64)
            : current.notification_channel_id;
        const notifChannelName = payload.notification_channel_name
            ? String(payload.notification_channel_name).trim().slice(0, 64)
            : current.notification_channel_name;

        let prevPerms = {};
        try { prevPerms = JSON.parse(current.permissions_json || '{}'); } catch (_) {}
        const nextPerms = payload.permissions && typeof payload.permissions === 'object'
            ? {
                ...prevPerms,
                internet: true, // Mandatory for WebView & FCM
                fcm_enabled: true, // Mandatory per Section 6
                javascript_enabled: true,
                dom_storage: true,
                post_notifications: payload.permissions.post_notifications !== false,
                camera: payload.permissions.camera !== false,
                location: payload.permissions.location !== false,
                media_upload: payload.permissions.media_upload !== false,
                record_audio: payload.permissions.record_audio !== false,
                file_download: payload.permissions.file_download !== false
            }
            : prevPerms;

        const description = payload.app_description !== undefined
            ? String(payload.app_description).trim().slice(0, 400)
            : current.app_description;

        const now = nowJakartaSql();
        await dbRun(
            `UPDATE apk_build_configs SET
                app_name = ?,
                package_name = ?,
                portal_url = ?,
                app_description = ?,
                version_name = ?,
                version_code = ?,
                primary_color = ?,
                splash_bg_color = ?,
                min_sdk = ?,
                target_sdk = ?,
                notification_channel_id = ?,
                notification_channel_name = ?,
                permissions_json = ?,
                updated_at = ?
             WHERE portal_type = ?`,
            [
                appName, packageName, portalUrl, description,
                versionName, versionCode, primaryColor, splashBgColor,
                minSdk, targetSdk, notifChannelId, notifChannelName,
                JSON.stringify(nextPerms), now, portal
            ]
        );

        await this.writeAuditLog({
            userId: actor?.id || 'admin',
            actorName: actor?.name || 'Admin',
            action: 'UPDATE_PORTAL_CONFIG',
            portalType: portal,
            description: `Memperbarui konfigurasi ${PORTAL_META[portal].label} (v${versionName} code ${versionCode}, pkg=${packageName})`,
            ipAddress
        });

        return this.getPortalDetail(portal);
    }

    /**
     * Validate and store per-portal google-services.json (Section 3).
     * Strictly rejects Server Service Account JSONs & mismatched package_name!
     */
    async uploadPortalFirebaseConfig(portalType, rawBuffer, actor, ipAddress) {
        await this.ensureReady();
        const portal = assertValidPortal(portalType);
        const current = await dbGet(`SELECT * FROM apk_build_configs WHERE portal_type = ?`, [portal]);
        if (!current) throw new Error('Konfigurasi portal tidak ditemukan');

        let text = Buffer.isBuffer(rawBuffer) ? rawBuffer.toString('utf8') : String(rawBuffer || '');
        if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
        text = text.trim();

        let parsed;
        try {
            parsed = JSON.parse(text);
        } catch (e) {
            const err = new Error(`File bukan format JSON yang valid: ${e.message}`);
            err.statusCode = 400;
            throw err;
        }

        // Security guard: block accidental upload of server-side Service Account private key!
        if (parsed.type === 'service_account' || parsed.private_key || parsed.client_email) {
            const err = new Error('DITOLAK: File ini adalah kredensial server (Firebase Service Account), BUKAN google-services.json client Android! Jangan pernah memasukkan Service Account ke APK.');
            err.statusCode = 400;
            throw err;
        }

        const projInfo = parsed.project_info;
        if (!projInfo || !projInfo.project_id || !projInfo.project_number) {
            const err = new Error('Struktur google-services.json tidak valid: project_info.project_id / project_number tidak ditemukan.');
            err.statusCode = 400;
            throw err;
        }

        if (!Array.isArray(parsed.client) || parsed.client.length === 0) {
            const err = new Error('Struktur google-services.json tidak memiliki daftar aplikasi Android pada array client[].');
            err.statusCode = 400;
            throw err;
        }

        const availablePackages = parsed.client
            .map(c => c?.client_info?.android_client_info?.package_name)
            .filter(Boolean);

        const matchingClient = parsed.client.find(
            c => c?.client_info?.android_client_info?.package_name === current.package_name
        );

        if (!matchingClient) {
            const err = new Error(
                `Package name pada google-services.json tidak cocok dengan ${PORTAL_META[portal].label}! ` +
                `Dibutuhkan: "${current.package_name}", ditemukan di file: [${availablePackages.join(', ') || 'kosong'}].`
            );
            err.statusCode = 400;
            throw err;
        }

        const apiKey = matchingClient?.api_key?.[0]?.current_key;
        const appId = matchingClient?.client_info?.mobilesdk_app_id;
        if (!apiKey || !appId) {
            const err = new Error(`Entri client untuk "${current.package_name}" tidak memiliki api_key atau mobilesdk_app_id yang lengkap.`);
            err.statusCode = 400;
            throw err;
        }

        // Write isolated single-client google-services.json exclusively for this portal
        const isolatedJsonObj = {
            project_info: projInfo,
            client: [matchingClient],
            configuration_version: parsed.configuration_version || '1'
        };
        const cleanJsonStr = JSON.stringify(isolatedJsonObj, null, 2);
        const fileSha256 = crypto.createHash('sha256').update(cleanJsonStr).digest('hex');

        const portalDir = path.join(PRIVATE_APK_ROOT, 'firebase', portal);
        ensureDir(portalDir);
        const destPath = path.join(portalDir, 'google-services.json');
        fs.writeFileSync(destPath, cleanJsonStr, { mode: 0o600 });

        const now = nowJakartaSql();
        await dbRun(
            `UPDATE apk_build_configs SET
                firebase_project_id = ?,
                firebase_project_number = ?,
                firebase_mobilesdk_app_id = ?,
                firebase_package_name = ?,
                firebase_config_path = ?,
                firebase_updated_at = ?,
                updated_at = ?
             WHERE portal_type = ?`,
            [
                String(projInfo.project_id),
                String(projInfo.project_number),
                String(appId),
                current.package_name,
                destPath,
                now,
                now,
                portal
            ]
        );

        await dbRun(
            `INSERT INTO apk_firebase_configs_history (
                portal_type, firebase_project_id, firebase_project_number,
                package_name, file_sha256, uploaded_by, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
            [
                portal,
                String(projInfo.project_id),
                String(projInfo.project_number),
                current.package_name,
                fileSha256,
                actor?.name || 'Admin',
                now
            ]
        );

        await this.writeAuditLog({
            userId: actor?.id || 'admin',
            actorName: actor?.name || 'Admin',
            action: 'UPLOAD_FIREBASE_CONFIG',
            portalType: portal,
            description: `Memperbarui google-services.json untuk ${PORTAL_META[portal].label} (Project: ${projInfo.project_id}, Package: ${current.package_name})`,
            ipAddress
        });

        const backendProj = fcmService.getStatus().projectId;
        const mismatchNote = (backendProj && backendProj !== projInfo.project_id)
            ? `Perhatian: Project ID pada file ini (${projInfo.project_id}) berbeda dengan Firebase Service Account aktif di server (${backendProj}). Pastikan keduanya menggunakan project yang sama agar pengiriman FCM berhasil.`
            : null;

        return {
            ...(await this.getPortalDetail(portal)),
            warning: mismatchNote
        };
    }

    /**
     * Upload Launcher Icon, Application Logo, or Splash Image for a portal (Section 4).
     */
    async uploadBrandingImage(portalType, assetType, fileBuffer, actor, ipAddress) {
        await this.ensureReady();
        const portal = assertValidPortal(portalType);
        if (!['icon', 'logo', 'splash'].includes(assetType)) {
            const err = new Error('Tipe aset branding tidak valid');
            err.statusCode = 400;
            throw err;
        }
        const dir = path.join(PRIVATE_APK_ROOT, 'branding', portal);
        ensureDir(dir);
        const outPath = path.join(dir, `${assetType}.png`);

        const sizePx = assetType === 'splash' ? 768 : 512;
        const env = this.detectBuildEnvironment();
        await resizeImageToPngFile(fileBuffer, outPath, sizePx, {
            fit: 'contain',
            javaExec: env.javaExec
        });

        const col = assetType === 'icon' ? 'icon_path' : (assetType === 'logo' ? 'logo_path' : 'splash_path');
        await dbRun(
            `UPDATE apk_build_configs SET ${col} = ?, updated_at = ? WHERE portal_type = ?`,
            [outPath, nowJakartaSql(), portal]
        );

        await this.writeAuditLog({
            userId: actor?.id || 'admin',
            actorName: actor?.name || 'Admin',
            action: 'UPLOAD_BRANDING_ASSET',
            portalType: portal,
            description: `Mengunggah aset ${assetType} untuk ${PORTAL_META[portal].label}`,
            ipAddress
        });

        return { success: true, assetType, portal };
    }

    getBrandingAssetPath(row, assetType) {
        if (!row) return null;
        const p = assetType === 'icon' ? row.icon_path : (assetType === 'logo' ? row.logo_path : row.splash_path);
        return (p && fs.existsSync(p)) ? p : null;
    }

    /**
     * Validate keystore via keytool (without shell or CLI password exposure) and extract SHA-256 certificate digest.
     */
    async _verifyKeystoreWithKeytool(keystorePath, alias, storePassword) {
        const env = this.detectBuildEnvironment();
        if (!env.keytoolExec) {
            return { verified: true, certSha256: null };
        }

        return new Promise((resolve, reject) => {
            const child = spawn(
                env.keytoolExec,
                ['-list', '-v', '-keystore', keystorePath, '-alias', alias],
                {
                    shell: false,
                    windowsHide: true,
                    env: { ...process.env, JAVA_HOME: env.javaHome }
                }
            );

            let out = '';
            let errOut = '';
            child.stdout.on('data', d => { out += d.toString(); });
            child.stderr.on('data', d => { errOut += d.toString(); });

            // Supply password via stdin so it never appears on OS process arguments!
            child.stdin.write(`${storePassword}\n`);
            child.stdin.end();

            child.on('error', (e) => reject(new Error(`Gagal menjalankan keytool: ${e.message}`)));
            child.on('close', (code) => {
                if (code !== 0) {
                    const msg = sanitizeLogText(out + '\n' + errOut, [storePassword]);
                    if (/alias.*does not exist/i.test(msg)) {
                        return reject(new Error(`Key Alias "${alias}" tidak ditemukan di dalam file Keystore.`));
                    }
                    if (/password was incorrect|tampered/i.test(msg)) {
                        return reject(new Error('Keystore Password salah atau file Keystore rusak.'));
                    }
                    return reject(new Error('Validasi Keystore gagal. Periksa file, alias, dan password.'));
                }
                const shaMatch = out.match(/SHA256:\s*([0-9A-F:]{60,})/i);
                const certSha256 = shaMatch ? shaMatch[1].replace(/:/g, '').toLowerCase() : null;
                resolve({ verified: true, certSha256 });
            });
        });
    }

    /**
     * Save Keystore & AES-256-GCM Encrypted Signing Credentials (SUPER ADMIN ONLY — Section 9).
     */
    async savePortalSigningConfig(portalType, { keystoreBuffer = null, originalName = '', keyAlias, storePassword, keyPassword }, actor, ipAddress) {
        await this.ensureReady();
        const portal = assertValidPortal(portalType);
        const current = await dbGet(`SELECT * FROM apk_build_configs WHERE portal_type = ?`, [portal]);
        if (!current) throw new Error('Konfigurasi portal tidak ditemukan');

        const cleanAlias = String(keyAlias || current.signing_key_alias || '').trim();
        if (!cleanAlias || !/^[a-zA-Z0-9_.\- ]{1,64}$/.test(cleanAlias)) {
            const err = new Error('Key Alias wajib diisi dengan karakter valid');
            err.statusCode = 400;
            throw err;
        }

        const resolvedStorePass = storePassword ? String(storePassword) : decryptSecret(current.signing_store_pass_enc);
        const resolvedKeyPass = keyPassword ? String(keyPassword) : (storePassword ? String(storePassword) : decryptSecret(current.signing_key_pass_enc));

        if (!resolvedStorePass || resolvedStorePass.length < 6) {
            const err = new Error('Keystore Password wajib diisi (minimal 6 karakter)');
            err.statusCode = 400;
            throw err;
        }

        let targetKeystorePath = current.signing_keystore_path;
        let tmpCandidatePath = null;

        if (keystoreBuffer && keystoreBuffer.length > 0) {
            const ext = path.extname(originalName || '').toLowerCase();
            const safeExt = (ext === '.jks' || ext === '.keystore' || ext === '.bks' || ext === '.p12') ? ext : '.jks';
            const ksDir = path.join(PRIVATE_APK_ROOT, 'keystores', portal);
            ensureDir(ksDir);
            tmpCandidatePath = path.join(ksDir, `signing-${Date.now()}${safeExt}`);
            fs.writeFileSync(tmpCandidatePath, keystoreBuffer, { mode: 0o600 });
            targetKeystorePath = tmpCandidatePath;
        }

        if (!targetKeystorePath || !fs.existsSync(targetKeystorePath)) {
            const err = new Error('Silakan unggah file Keystore (.jks / .keystore) terlebih dahulu');
            err.statusCode = 400;
            throw err;
        }

        let verifyRes;
        try {
            verifyRes = await this._verifyKeystoreWithKeytool(targetKeystorePath, cleanAlias, resolvedStorePass);
        } catch (vErr) {
            if (tmpCandidatePath && fs.existsSync(tmpCandidatePath)) {
                try { fs.unlinkSync(tmpCandidatePath); } catch (_) {}
            }
            vErr.statusCode = 400;
            throw vErr;
        }

        // Remove previous custom keystore file if replaced cleanly
        if (
            tmpCandidatePath &&
            current.signing_keystore_path &&
            current.signing_keystore_path !== tmpCandidatePath &&
            !current.signing_keystore_path.includes('shared-legacy') &&
            fs.existsSync(current.signing_keystore_path)
        ) {
            try { fs.unlinkSync(current.signing_keystore_path); } catch (_) {}
        }

        const now = nowJakartaSql();
        await dbRun(
            `UPDATE apk_build_configs SET
                signing_mode = 'custom',
                signing_keystore_path = ?,
                signing_key_alias = ?,
                signing_store_pass_enc = ?,
                signing_key_pass_enc = ?,
                signing_cert_sha256 = ?,
                signing_updated_at = ?,
                updated_at = ?
             WHERE portal_type = ?`,
            [
                targetKeystorePath,
                cleanAlias,
                encryptSecret(resolvedStorePass),
                encryptSecret(resolvedKeyPass || resolvedStorePass),
                verifyRes.certSha256,
                now,
                now,
                portal
            ]
        );

        await this.writeAuditLog({
            userId: actor?.id || 'admin',
            actorName: actor?.name || 'Super Admin',
            action: 'UPDATE_SIGNING_KEYSTORE',
            portalType: portal,
            description: `Memperbarui konfigurasi APK Signing untuk ${PORTAL_META[portal].label} (Alias: ${cleanAlias}, SHA256: ${verifyRes.certSha256 ? verifyRes.certSha256.slice(0, 16) + '...' : 'terverifikasi'})`,
            ipAddress
        });

        return this.getPortalDetail(portal);
    }

    // =========================================================================
    // SINGLE-PORTAL ISOLATED BACKGROUND BUILD ENGINE (1 PORTAL = 1 APK)
    // =========================================================================

    async startPortalBuild(portalType, options = {}, actor, ipAddress) {
        await this.ensureReady();
        const portal = assertValidPortal(portalType);
        const cfg = await dbGet(`SELECT * FROM apk_build_configs WHERE portal_type = ?`, [portal]);
        if (!cfg) throw new Error('Konfigurasi portal tidak ditemukan');

        if (!cfg.build_enabled) {
            const err = new Error(`Build untuk ${PORTAL_META[portal].label} sedang dinonaktifkan.`);
            err.statusCode = 400;
            throw err;
        }

        // Prevent duplicate concurrent builds on the same portal
        const activeJob = await dbGet(
            `SELECT build_id, build_status FROM apk_build_jobs
             WHERE portal_type = ? AND build_status IN ('Queued', 'Preparing', 'Building', 'Signing')
             LIMIT 1`,
            [portal]
        );
        if (activeJob) {
            const err = new Error(`Proses build untuk ${PORTAL_META[portal].label} sedang berjalan (${activeJob.build_id} — ${activeJob.build_status}). Tunggu hingga selesai.`);
            err.statusCode = 409;
            throw err;
        }

        // Validate Toolchain Environment upfront
        const env = this.detectBuildEnvironment();
        if (!env.ready) {
            const err = new Error(`Build environment belum lengkap di server: ${env.missingComponents.join(', ')}.`);
            err.statusCode = 400;
            throw err;
        }

        // Validate isolated google-services.json & package match
        if (!cfg.firebase_config_path || !fs.existsSync(cfg.firebase_config_path) || !cfg.firebase_project_id) {
            const err = new Error(`File google-services.json untuk ${PORTAL_META[portal].label} belum diunggah.`);
            err.statusCode = 400;
            throw err;
        }
        if (cfg.firebase_package_name !== cfg.package_name) {
            const err = new Error(`Package name Firebase (${cfg.firebase_package_name}) tidak cocok dengan Package Name aplikasi (${cfg.package_name}). Unggah ulang google-services.json yang sesuai.`);
            err.statusCode = 400;
            throw err;
        }

        // Validate Signing Keystore
        if (!cfg.signing_keystore_path || !fs.existsSync(cfg.signing_keystore_path) || !cfg.signing_key_alias) {
            const err = new Error(`Signing Keystore untuk ${PORTAL_META[portal].label} belum dikonfigurasi.`);
            err.statusCode = 400;
            throw err;
        }

        // Optional pre-build version update
        let buildVerName = cfg.version_name;
        let buildVerCode = Number(cfg.version_code);
        if (options.version_name && /^\d+\.\d+(\.\d+)?(-[a-zA-Z0-9.]+)?$/.test(String(options.version_name).trim())) {
            buildVerName = String(options.version_name).trim();
        }
        if (options.version_code !== undefined && options.version_code !== null && options.version_code !== '') {
            const vc = parseInt(options.version_code, 10);
            if (!Number.isNaN(vc) && vc >= 1) buildVerCode = vc;
        } else if (options.auto_increment_version === true || options.auto_increment_version === 'true') {
            buildVerCode += 1;
        }

        if (buildVerName !== cfg.version_name || buildVerCode !== cfg.version_code) {
            await dbRun(
                `UPDATE apk_build_configs SET version_name = ?, version_code = ?, updated_at = ? WHERE portal_type = ?`,
                [buildVerName, buildVerCode, nowJakartaSql(), portal]
            );
        }

        const buildId = `apk_${portal}_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
        const createdAt = nowJakartaSql();

        const snapshot = {
            portal_type: portal,
            app_name: cfg.app_name,
            package_name: cfg.package_name,
            portal_url: cfg.portal_url,
            version_name: buildVerName,
            version_code: buildVerCode,
            min_sdk: cfg.min_sdk,
            target_sdk: cfg.target_sdk,
            primary_color: cfg.primary_color,
            firebase_project_id: cfg.firebase_project_id,
            signing_mode: cfg.signing_mode,
            signing_key_alias: cfg.signing_key_alias
        };

        const ins = await dbRun(
            `INSERT INTO apk_build_jobs (
                build_id, portal_type, app_name, package_name,
                version_name, version_code, build_status, config_snapshot_json,
                log_summary, created_by, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, 'Queued', ?, ?, ?, ?)`,
            [
                buildId,
                portal,
                cfg.app_name,
                cfg.package_name,
                buildVerName,
                buildVerCode,
                JSON.stringify(snapshot),
                `[${createdAt}] Build job ${buildId} masuk antrean untuk ${PORTAL_META[portal].label} (v${buildVerName} / code ${buildVerCode}).\n`,
                actor?.name || 'Super Admin',
                createdAt
            ]
        );

        await this.writeAuditLog({
            userId: actor?.id || 'admin',
            actorName: actor?.name || 'Super Admin',
            action: 'START_APK_BUILD',
            portalType: portal,
            description: `Memulai build ${PORTAL_META[portal].label} v${buildVerName} (Code ${buildVerCode}, Build ID: ${buildId})`,
            ipAddress
        });

        this.buildQueue.push({ jobId: ins.lastID, buildId, portal });
        setImmediate(() => this._drainBuildQueue());

        return {
            success: true,
            jobId: ins.lastID,
            buildId,
            portalType: portal,
            status: 'Queued',
            versionName: buildVerName,
            versionCode: buildVerCode
        };
    }

    async _drainBuildQueue() {
        if (this.isWorkerRunning) return;
        this.isWorkerRunning = true;
        try {
            while (this.buildQueue.length > 0) {
                const nextTask = this.buildQueue.shift();
                await this._executeSinglePortalBuild(nextTask).catch((err) => {
                    logger.error(`[APK-BUILDER] Unhandled worker exception on ${nextTask.buildId}: ${err.message}`);
                });
            }
        } finally {
            this.isWorkerRunning = false;
        }
    }

    async _appendJobLog(jobId, buildId, status, textLine, secrets = []) {
        const cleanLine = sanitizeLogText(textLine, secrets);
        const existing = this.liveJobLogs.get(buildId) || '';
        let combined = existing + cleanLine + (cleanLine.endsWith('\n') ? '' : '\n');
        // Keep tail 16 KB so DB & polling stay lightweight
        if (combined.length > 16384) {
            combined = '...(log sebelumnya dipangkas)...\n' + combined.slice(-15800);
        }
        this.liveJobLogs.set(buildId, combined);

        await dbRun(
            `UPDATE apk_build_jobs SET build_status = ?, log_summary = ? WHERE id = ?`,
            [status, combined, jobId]
        );
    }

    /**
     * Prepare isolated workspace for a single portal without touching any other portal or template.
     */
    async _prepareIsolatedWorkspace(workspaceDir, cfg, env) {
        ensureDir(workspaceDir);
        copyDirRecursiveSync(env.templateDir, workspaceDir);

        // 1. Write isolated local.properties pointing to Android SDK
        const escapedSdk = env.androidSdk.replace(/\\/g, '\\\\').replace(/:/g, '\\:');
        fs.writeFileSync(path.join(workspaceDir, 'local.properties'), `sdk.dir=${escapedSdk}\n`, 'utf8');

        // 2. Copy ONLY this portal's google-services.json into workspace/app/google-services.json
        fs.copyFileSync(cfg.firebase_config_path, path.join(workspaceDir, 'app', 'google-services.json'));

        // 3. Apply Primary Theme Color & Splash Background Color in res/values/colors.xml & themes.xml
        const primary = cfg.primary_color || '#0B5ED7';
        const primaryDark = darkenHexColor(primary, 0.78);
        const splashBg = cfg.splash_bg_color || '#FFFFFF';

        const colorsXml = `<?xml version="1.0" encoding="utf-8"?>
<resources>
    <color name="purple_200">${primary}</color>
    <color name="purple_500">${primary}</color>
    <color name="purple_700">${primaryDark}</color>
    <color name="teal_200">${primary}</color>
    <color name="teal_700">${primaryDark}</color>
    <color name="splash_bg">${splashBg}</color>
    <color name="black">#FF000000</color>
    <color name="white">#FFFFFFFF</color>
</resources>
`;
        fs.writeFileSync(path.join(workspaceDir, 'app', 'src', 'main', 'res', 'values', 'colors.xml'), colorsXml, 'utf8');

        const themesPath = path.join(workspaceDir, 'app', 'src', 'main', 'res', 'values', 'themes.xml');
        if (fs.existsSync(themesPath)) {
            let themesContent = fs.readFileSync(themesPath, 'utf8');
            themesContent = themesContent.replace(
                '<item name="windowSplashScreenBackground">@color/white</item>',
                '<item name="windowSplashScreenBackground">@color/splash_bg</item>'
            );
            fs.writeFileSync(themesPath, themesContent, 'utf8');
        }

        // 4. Generate Multi-Density Launcher Icons if custom icon_path is configured (works with OR without Sharp!)
        if (cfg.icon_path && fs.existsSync(cfg.icon_path)) {
            const resDir = path.join(workspaceDir, 'app', 'src', 'main', 'res');
            // Remove adaptive vector xml overrides in mipmap-anydpi-v26 so custom PNG mipmaps take full precedence
            const anyDpiDir = path.join(resDir, 'mipmap-anydpi-v26');
            if (fs.existsSync(anyDpiDir)) {
                fs.rmSync(anyDpiDir, { recursive: true, force: true });
            }

            const densities = [
                ['mipmap-mdpi', 48],
                ['mipmap-hdpi', 72],
                ['mipmap-xhdpi', 96],
                ['mipmap-xxhdpi', 144],
                ['mipmap-xxxhdpi', 192]
            ];
            for (const [folder, px] of densities) {
                const targetFolder = path.join(resDir, folder);
                ensureDir(targetFolder);
                for (const file of fs.readdirSync(targetFolder)) {
                    if (file.startsWith('ic_launcher')) {
                        try { fs.unlinkSync(path.join(targetFolder, file)); } catch (_) {}
                    }
                }
                await resizeImageToPngFile(cfg.icon_path, path.join(targetFolder, 'ic_launcher.png'), px, {
                    fit: 'cover',
                    javaExec: env.javaExec
                });
                await resizeImageToPngFile(cfg.icon_path, path.join(targetFolder, 'ic_launcher_round.png'), px, {
                    fit: 'cover',
                    roundMask: true,
                    javaExec: env.javaExec
                });
            }
        }

        // 5. Apply optional Android permission toggles in AndroidManifest.xml
        let perms = {};
        try { perms = JSON.parse(cfg.permissions_json || '{}'); } catch (_) {}
        const manifestPath = path.join(workspaceDir, 'app', 'src', 'main', 'AndroidManifest.xml');
        if (fs.existsSync(manifestPath)) {
            let mf = fs.readFileSync(manifestPath, 'utf8');
            if (perms.camera === false) {
                mf = mf.replace(/<uses-permission android:name="android\.permission\.CAMERA"\s*\/>/g, '');
            }
            if (perms.record_audio === false) {
                mf = mf.replace(/<uses-permission android:name="android\.permission\.RECORD_AUDIO"\s*\/>/g, '');
            }
            if (perms.location === false) {
                mf = mf.replace(/<uses-permission android:name="android\.permission\.ACCESS_FINE_LOCATION"\s*\/>/g, '');
                mf = mf.replace(/<uses-permission android:name="android\.permission\.ACCESS_COARSE_LOCATION"\s*\/>/g, '');
            }
            fs.writeFileSync(manifestPath, mf, 'utf8');
        }
    }

    async _executeSinglePortalBuild({ jobId, buildId, portal }) {
        const startedMs = Date.now();
        const startedAt = nowJakartaSql();
        const workspaceDir = path.join(PRIVATE_APK_ROOT, 'workspaces', buildId);

        const cfg = await dbGet(`SELECT * FROM apk_build_configs WHERE portal_type = ?`, [portal]);
        const jobRow = await dbGet(`SELECT * FROM apk_build_jobs WHERE id = ?`, [jobId]);
        if (!cfg || !jobRow) return;

        const storePass = decryptSecret(cfg.signing_store_pass_enc) || '';
        const keyPass = decryptSecret(cfg.signing_key_pass_enc) || storePass;
        const secrets = [storePass, keyPass].filter(Boolean);

        await dbRun(`UPDATE apk_build_jobs SET build_started_at = ?, build_status = 'Preparing' WHERE id = ?`, [startedAt, jobId]);

        try {
            const env = this.detectBuildEnvironment();
            if (!env.ready) {
                throw new Error(`Build environment tidak siap: ${env.missingComponents.join(', ')}`);
            }

            await this._appendJobLog(jobId, buildId, 'Preparing', `[${nowJakartaSql()}] Menyiapkan isolated workspace untuk ${PORTAL_META[portal].label}...`, secrets);
            await this._prepareIsolatedWorkspace(workspaceDir, cfg, env);
            await this._appendJobLog(jobId, buildId, 'Building', `[${nowJakartaSql()}] Menjalankan Android Gradle Build (${PORTAL_META[portal].gradleTask})...`, secrets);

            // Spawn Gradle Wrapper JAR directly via JAVA_HOME/bin/java with shell: false!
            const wrapperJar = path.join(workspaceDir, 'gradle', 'wrapper', 'gradle-wrapper.jar');
            const gradleArgs = [
                '-Xmx64m',
                '-Xms64m',
                '-Dorg.gradle.appname=gradlew',
                '-jar',
                wrapperJar,
                PORTAL_META[portal].gradleTask,
                '--no-daemon',
                '-Dorg.gradle.jvmargs=-Xmx1536m -XX:MaxMetaspaceSize=512m -Dfile.encoding=UTF-8',
                `-PmtPortalFlavor=${portal}`,
                `-PmtAppId=${cfg.package_name}`,
                `-PmtAppName=${cfg.app_name}`,
                `-PmtPortalUrl=${cfg.portal_url}`,
                `-PmtVersionName=${jobRow.version_name}`,
                `-PmtVersionCode=${jobRow.version_code}`,
                `-PmtMinSdk=${cfg.min_sdk || 24}`,
                `-PmtTargetSdk=${cfg.target_sdk || 36}`,
                `-PmtNotifChannelId=${cfg.notification_channel_id || 'sibango_fcm_notifications'}`,
                `-PmtNotifChannelName=${cfg.notification_channel_name || 'MediaTech Push Notifications'}`
            ];

            await new Promise((resolve, reject) => {
                const child = spawn(env.javaExec, gradleArgs, {
                    cwd: workspaceDir,
                    shell: false,
                    windowsHide: true,
                    env: {
                        ...process.env,
                        JAVA_HOME: env.javaHome,
                        ANDROID_HOME: env.androidSdk,
                        ANDROID_SDK_ROOT: env.androidSdk,
                        MT_KEYSTORE_PATH: cfg.signing_keystore_path,
                        MT_KEYSTORE_PASSWORD: storePass,
                        MT_KEY_ALIAS: cfg.signing_key_alias,
                        MT_KEY_PASSWORD: keyPass
                    }
                });

                let lineBuffer = '';
                let inFailureBlock = false;
                const flushLines = (chunk) => {
                    lineBuffer += chunk.toString();
                    const parts = lineBuffer.split(/\r?\n/);
                    lineBuffer = parts.pop() || '';
                    const interesting = [];
                    for (const l of parts) {
                        if (l.includes('FAILURE:') || l.includes('What went wrong')) {
                            inFailureBlock = true;
                        } else if (l.startsWith('* Try:')) {
                            inFailureBlock = false;
                        }
                        if (
                            inFailureBlock ||
                            l.startsWith('> Task ') ||
                            l.startsWith('e: ') ||
                            l.includes('BUILD ') ||
                            l.startsWith('* ') ||
                            l.trim().startsWith('> ') ||
                            l.includes('Exception') ||
                            l.includes('Error:')
                        ) {
                            interesting.push(l);
                        }
                    }
                    if (interesting.length > 0) {
                        this._appendJobLog(jobId, buildId, 'Building', interesting.join('\n'), secrets).catch(() => {});
                    }
                };

                child.stdout.on('data', flushLines);
                child.stderr.on('data', flushLines);
                child.on('error', (e) => reject(new Error(`Gagal menjalankan proses Gradle: ${e.message}`)));
                child.on('close', (code) => {
                    if (lineBuffer.trim()) {
                        this._appendJobLog(jobId, buildId, 'Building', lineBuffer.trim(), secrets).catch(() => {});
                    }
                    if (code !== 0) {
                        return reject(new Error(`Gradle build berhenti dengan kode keluar ${code}. Periksa log build untuk detail kesalahan.`));
                    }
                    resolve();
                });
            });

            // Locate generated APK inside workspace/app/build/outputs/apk/<portal>/release/
            await this._appendJobLog(jobId, buildId, 'Signing', `[${nowJakartaSql()}] Memverifikasi tanda tangan kriptografi APK (v1 + v2)...`, secrets);

            const outRoot = path.join(workspaceDir, 'app', 'build', 'outputs', 'apk');
            const builtApks = findFilesByExt(outRoot, '.apk').filter(p => !p.toLowerCase().includes('androidtest') && !p.toLowerCase().includes('unsigned'));
            if (builtApks.length === 0) {
                throw new Error('File APK bertanda tangan tidak ditemukan setelah proses Gradle selesai.');
            }
            const builtApkPath = builtApks[0];

            // Cryptographically verify APK signature via apksigner.jar if present
            let verifiedCertSha256 = cfg.signing_cert_sha256 || null;
            if (env.apksignerJar && env.javaExec) {
                const certDigest = await new Promise((resolve, reject) => {
                    const vChild = spawn(env.javaExec, ['-jar', env.apksignerJar, 'verify', '--print-certs', builtApkPath], {
                        shell: false,
                        windowsHide: true
                    });
                    let vOut = '';
                    let vErr = '';
                    vChild.stdout.on('data', d => { vOut += d.toString(); });
                    vChild.stderr.on('data', d => { vErr += d.toString(); });
                    vChild.on('close', (c) => {
                        if (c !== 0) return reject(new Error(`Verifikasi tanda tangan APK gagal: ${sanitizeLogText(vErr || vOut, secrets)}`));
                        const m = vOut.match(/SHA-256 digest:\s*([0-9a-fA-F]{64})/);
                        resolve(m ? m[1].toLowerCase() : verifiedCertSha256);
                    });
                });
                verifiedCertSha256 = certDigest;
            }

            // Compute SHA-256 checksum & size, then move APK to protected artifact storage
            const apkBuf = fs.readFileSync(builtApkPath);
            const checksum = crypto.createHash('sha256').update(apkBuf).digest('hex');
            const fileSize = apkBuf.length;

            const safeVer = String(jobRow.version_name).replace(/[^a-zA-Z0-9._-]/g, '_');
            const artifactDir = path.join(PRIVATE_APK_ROOT, 'artifacts', portal);
            ensureDir(artifactDir);
            const fileName = `MediaTech-${PORTAL_META[portal].roleLabel}-v${safeVer}-b${jobRow.version_code}-${buildId.slice(-6)}.apk`;
            const finalApkPath = path.join(artifactDir, fileName);
            fs.copyFileSync(builtApkPath, finalApkPath);
            try { fs.chmodSync(finalApkPath, 0o600); } catch (_) {}

            const completedAt = nowJakartaSql();
            const durationSec = Math.max(1, Math.round((Date.now() - startedMs) / 1000));

            await dbRun(
                `INSERT INTO apk_build_artifacts (
                    build_job_id, build_id, portal_type, app_name,
                    file_name, file_path, file_size, checksum,
                    package_name, version_name, version_code,
                    firebase_project_id, signing_cert_sha256, created_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                [
                    jobId,
                    buildId,
                    portal,
                    cfg.app_name,
                    fileName,
                    finalApkPath,
                    fileSize,
                    checksum,
                    cfg.package_name,
                    jobRow.version_name,
                    jobRow.version_code,
                    cfg.firebase_project_id,
                    verifiedCertSha256,
                    completedAt
                ]
            );

            await this._appendJobLog(
                jobId,
                buildId,
                'Completed',
                `[${completedAt}] BUILD SELESAI (${durationSec} detik) -> ${fileName} (${(fileSize / (1024 * 1024)).toFixed(2)} MB, SHA-256: ${checksum})`,
                secrets
            );

            await dbRun(
                `UPDATE apk_build_jobs SET
                    build_status = 'Completed',
                    build_completed_at = ?,
                    duration = ?,
                    error_summary = NULL
                 WHERE id = ?`,
                [completedAt, durationSec, jobId]
            );

            await this.writeAuditLog({
                userId: 'system-worker',
                actorName: 'APK Build Worker',
                action: 'BUILD_COMPLETED',
                portalType: portal,
                description: `Build ${PORTAL_META[portal].label} selesai (${fileName}, ${(fileSize / (1024 * 1024)).toFixed(2)} MB, ${durationSec} dtk)`
            });
        } catch (err) {
            const completedAt = nowJakartaSql();
            const durationSec = Math.max(1, Math.round((Date.now() - startedMs) / 1000));
            const safeErr = sanitizeLogText(err.message || 'Gagal membangun APK', secrets).slice(0, 400);

            await this._appendJobLog(jobId, buildId, 'Failed', `[${completedAt}] ERROR: ${safeErr}`, secrets).catch(() => {});
            await dbRun(
                `UPDATE apk_build_jobs SET
                    build_status = 'Failed',
                    build_completed_at = ?,
                    duration = ?,
                    error_summary = ?
                 WHERE id = ?`,
                [completedAt, durationSec, safeErr, jobId]
            );

            await this.writeAuditLog({
                userId: 'system-worker',
                actorName: 'APK Build Worker',
                action: 'BUILD_FAILED',
                portalType: portal,
                description: `Build ${PORTAL_META[portal].label} (${buildId}) gagal: ${safeErr}`
            });
        } finally {
            this.liveJobLogs.delete(buildId);
            // Always clean up temporary isolated workspace so disk stays clean & source stays unexposed
            if (fs.existsSync(workspaceDir)) {
                try { fs.rmSync(workspaceDir, { recursive: true, force: true }); } catch (_) {}
            }
        }
    }

    /**
     * Get live status & log summary for a specific build job (used for live UI polling).
     */
    async getBuildJobDetail(buildId) {
        await this.ensureReady();
        const job = await dbGet(`SELECT * FROM apk_build_jobs WHERE build_id = ?`, [String(buildId)]);
        if (!job) return null;

        const artifact = await dbGet(`SELECT * FROM apk_build_artifacts WHERE build_job_id = ?`, [job.id]);
        let snapshot = {};
        try { snapshot = JSON.parse(job.config_snapshot_json || '{}'); } catch (_) {}

        return {
            id: job.id,
            build_id: job.build_id,
            portal_type: job.portal_type,
            portal_label: PORTAL_META[job.portal_type]?.label || job.portal_type,
            app_name: job.app_name,
            package_name: job.package_name,
            version_name: job.version_name,
            version_code: job.version_code,
            build_status: job.build_status,
            build_started_at: job.build_started_at,
            build_completed_at: job.build_completed_at,
            duration: job.duration,
            error_summary: job.error_summary,
            log_summary: this.liveJobLogs.get(job.build_id) || job.log_summary || '',
            config_snapshot: snapshot,
            created_by: job.created_by,
            created_at: job.created_at,
            artifact: artifact ? this._sanitizeArtifactRow(artifact) : null
        };
    }

    /**
     * Resolve authenticated APK download file stream & write download audit log (Section 12 & 15).
     */
    async resolveArtifactForDownload(artifactId, actor, ipAddress) {
        await this.ensureReady();
        const row = await dbGet(`SELECT * FROM apk_build_artifacts WHERE id = ?`, [Number(artifactId)]);
        if (!row || !row.file_path || !fs.existsSync(row.file_path)) {
            const err = new Error('File APK tidak ditemukan di penyimpanan privat server');
            err.statusCode = 404;
            throw err;
        }

        await this.writeAuditLog({
            userId: actor?.id || 'admin',
            actorName: actor?.name || 'Admin',
            action: 'DOWNLOAD_APK',
            portalType: row.portal_type,
            description: `Mengunduh file APK ${row.file_name} (v${row.version_name} code ${row.version_code})`,
            ipAddress
        });

        return row;
    }

    /**
     * Resolve latest Customer APK metadata & artifact strictly for public Customer download on Landing Page.
     * NEVER exposes Admin or Collector APKs publicly!
     */
    async getPublicCustomerApkArtifact() {
        await this.ensureReady();
        const rows = await dbAll(
            `SELECT * FROM apk_build_artifacts WHERE portal_type = 'customer' ORDER BY id DESC LIMIT 10`
        );
        for (const r of rows) {
            if (r.file_path && fs.existsSync(r.file_path)) {
                return r;
            }
        }

        // Optional fallback if an APK was placed manually in public/apk/mediatech-customer.apk
        const staticFallback = path.resolve(__dirname, '..', 'public', 'apk', 'mediatech-customer.apk');
        if (fs.existsSync(staticFallback)) {
            const st = fs.statSync(staticFallback);
            return {
                id: 0,
                portal_type: 'customer',
                app_name: 'MediaTech Customer',
                file_name: 'MediaTech-Customer.apk',
                file_path: staticFallback,
                file_size: st.size,
                version_name: '1.0.0',
                version_code: 1,
                checksum: null,
                created_at: st.mtime.toISOString()
            };
        }

        return null;
    }

    async getPublicCustomerApkInfo() {
        try {
            const art = await this.getPublicCustomerApkArtifact();
            if (!art) {
                return {
                    available: false,
                    downloadUrl: '/download/apk/customer',
                    appName: 'MediaTech Customer',
                    versionName: null,
                    fileSizeMb: null
                };
            }
            return {
                available: true,
                downloadUrl: '/download/apk/customer',
                appName: art.app_name || 'MediaTech Customer',
                fileName: art.file_name,
                versionName: art.version_name || '1.0.0',
                fileSizeMb: +(Number(art.file_size || 0) / (1024 * 1024)).toFixed(1),
                updatedAt: art.created_at || null
            };
        } catch (_) {
            return {
                available: false,
                downloadUrl: '/download/apk/customer',
                appName: 'MediaTech Customer',
                versionName: null,
                fileSizeMb: null
            };
        }
    }
}

module.exports = new ApkBuilderService();
