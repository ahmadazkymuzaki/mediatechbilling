/**
 * MediaTech APK Builder — Idempotent Schema Migration & Real Initial Portal Config Seed
 */
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const db = require('../services/database');
const logger = require('../config/logger');
const { getSetting } = require('../config/settingsManager');
const { getSessionSecret } = require('../utils/securityConfig');

let migrationPromise = null;

const PRIVATE_APK_ROOT = path.resolve(__dirname, '../private_uploads/apk-builder');

function ensureDir(dirPath) {
    if (!fs.existsSync(dirPath)) {
        fs.mkdirSync(dirPath, { recursive: true, mode: 0o700 });
    }
}

function getKeystoreEncryptionKey() {
    const secret = process.env.APK_SIGNING_MASTER_KEY || `mt-apk-keystore-v1:${getSessionSecret()}`;
    return crypto.createHash('sha256').update(secret).digest();
}

function encryptSecret(plainText) {
    if (!plainText) return null;
    const key = getKeystoreEncryptionKey();
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    const enc = Buffer.concat([cipher.update(String(plainText), 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    return `enc:v1:${iv.toString('hex')}:${tag.toString('hex')}:${enc.toString('hex')}`;
}

function decryptSecret(payload) {
    if (!payload || typeof payload !== 'string' || !payload.startsWith('enc:v1:')) return null;
    try {
        const parts = payload.split(':');
        if (parts.length !== 5) return null;
        const iv = Buffer.from(parts[2], 'hex');
        const tag = Buffer.from(parts[3], 'hex');
        const data = Buffer.from(parts[4], 'hex');
        const decipher = crypto.createDecipheriv('aes-256-gcm', getKeystoreEncryptionKey(), iv);
        decipher.setAuthTag(tag);
        return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
    } catch (_) {
        return null;
    }
}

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

function resolveBasePublicOrigin() {
    const rawDomain = getSetting('public_domain', '') || getSetting('app_url', '') || getSetting('server_host', '');
    if (rawDomain && /^https?:\/\//i.test(String(rawDomain).trim())) {
        return String(rawDomain).trim().replace(/\/+$/, '');
    }
    if (rawDomain && String(rawDomain).trim() && !/^(localhost|127\.0\.0\.1)$/i.test(String(rawDomain).trim())) {
        return `https://${String(rawDomain).trim().replace(/\/+$/, '')}`;
    }
    return 'https://sibango.net';
}

async function seedPortalConfigsIfMissing() {
    const origin = resolveBasePublicOrigin();

    // Check if the previously used signing keystore exists on this machine so existing APK installs can be updated seamlessly
    const legacyDebugKeystore = path.join(os.homedir(), '.android', 'debug.keystore');
    let preservedKeystore = null;
    if (fs.existsSync(legacyDebugKeystore)) {
        const destDir = path.join(PRIVATE_APK_ROOT, 'keystores', 'shared-legacy');
        ensureDir(destDir);
        const copiedPath = path.join(destDir, 'legacy-existing.keystore');
        if (!fs.existsSync(copiedPath)) {
            fs.copyFileSync(legacyDebugKeystore, copiedPath);
            try { fs.chmodSync(copiedPath, 0o600); } catch (_) {}
        }
        preservedKeystore = {
            mode: 'preserved_legacy',
            path: copiedPath,
            alias: 'androiddebugkey',
            storePassEnc: encryptSecret('android'),
            keyPassEnc: encryptSecret('android'),
            sha256: '7ca0c177c7c1b47aac00999177d961a2a13a502d75335b5e13bd921f1b042045'
        };
    }

    // Check if AndroidStudioProjects google-services.json exists to pre-import initial per-portal Firebase configs cleanly
    const asGoogleServices = path.join(os.homedir(), 'AndroidStudioProjects', 'MediaTechBilling', 'app', 'google-services.json');
    let parsedInitialGs = null;
    if (fs.existsSync(asGoogleServices)) {
        try {
            parsedInitialGs = JSON.parse(fs.readFileSync(asGoogleServices, 'utf8'));
        } catch (_) {}
    }

    const defaultPermissions = JSON.stringify({
        internet: true,
        post_notifications: true,
        camera: true,
        location: true,
        media_upload: true,
        record_audio: true,
        fcm_enabled: true,
        javascript_enabled: true,
        dom_storage: true,
        file_download: true
    });

    const portals = [
        {
            portal_type: 'customer',
            app_name: 'MediaTech Customer',
            package_name: 'com.sibango.net.customer',
            portal_url: `${origin}/customer/login`,
            app_description: 'Aplikasi resmi Portal Pelanggan MediaTech Billing untuk cek tagihan, pembayaran, modem WiFi, dan pengaduan layanan.',
            primary_color: '#0B5ED7'
        },
        {
            portal_type: 'admin',
            app_name: 'MediaTech Admin',
            package_name: 'com.sibango.net.admin',
            portal_url: `${origin}/admin/login`,
            app_description: 'Aplikasi operasional Admin MediaTech Billing untuk manajemen pelanggan, keuangan, jaringan, dan monitoring.',
            primary_color: '#1E293B'
        },
        {
            portal_type: 'collector',
            app_name: 'MediaTech Kolektor',
            package_name: 'com.sibango.net.collector',
            portal_url: `${origin}/collector/login`,
            app_description: 'Aplikasi petugas penagihan lapangan MediaTech Billing untuk pencatatan pembayaran, daftar nasabah, dan setoran kas.',
            primary_color: '#0B1220'
        }
    ];

    for (const p of portals) {
        const existing = await dbGet(`SELECT id FROM apk_build_configs WHERE portal_type = ?`, [p.portal_type]);
        if (existing) continue;

        let fbProjId = null;
        let fbProjNum = null;
        let fbAppId = null;
        let fbPkg = null;
        let fbPath = null;
        let fbUpdatedAt = null;

        if (parsedInitialGs && Array.isArray(parsedInitialGs.client)) {
            const matchedClient = parsedInitialGs.client.find(
                c => c?.client_info?.android_client_info?.package_name === p.package_name
            );
            if (matchedClient && parsedInitialGs.project_info?.project_id) {
                const portalFbDir = path.join(PRIVATE_APK_ROOT, 'firebase', p.portal_type);
                ensureDir(portalFbDir);
                const isolatedGs = {
                    project_info: parsedInitialGs.project_info,
                    client: [matchedClient],
                    configuration_version: parsedInitialGs.configuration_version || '1'
                };
                fbPath = path.join(portalFbDir, 'google-services.json');
                fs.writeFileSync(fbPath, JSON.stringify(isolatedGs, null, 2), { mode: 0o600 });
                fbProjId = parsedInitialGs.project_info.project_id;
                fbProjNum = parsedInitialGs.project_info.project_number || null;
                fbAppId = matchedClient.client_info?.mobilesdk_app_id || null;
                fbPkg = p.package_name;
                fbUpdatedAt = new Date(Date.now() + 7 * 3600 * 1000).toISOString().replace('T', ' ').slice(0, 19);
            }
        }

        await dbRun(
            `INSERT INTO apk_build_configs (
                portal_type, app_name, package_name, portal_url, app_description,
                version_name, version_code, primary_color, splash_bg_color,
                min_sdk, target_sdk, notification_channel_id, notification_channel_name,
                permissions_json,
                firebase_project_id, firebase_project_number, firebase_mobilesdk_app_id,
                firebase_package_name, firebase_config_path, firebase_updated_at,
                signing_mode, signing_keystore_path, signing_key_alias,
                signing_store_pass_enc, signing_key_pass_enc, signing_cert_sha256, signing_updated_at
            ) VALUES (?, ?, ?, ?, ?, '1.0.0', 1, ?, '#FFFFFF', 24, 36, 'sibango_fcm_notifications', 'MediaTech Push Notifications', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
                p.portal_type,
                p.app_name,
                p.package_name,
                p.portal_url,
                p.app_description,
                p.primary_color,
                defaultPermissions,
                fbProjId,
                fbProjNum,
                fbAppId,
                fbPkg,
                fbPath,
                fbUpdatedAt,
                preservedKeystore ? preservedKeystore.mode : 'unconfigured',
                preservedKeystore ? preservedKeystore.path : null,
                preservedKeystore ? preservedKeystore.alias : null,
                preservedKeystore ? preservedKeystore.storePassEnc : null,
                preservedKeystore ? preservedKeystore.keyPassEnc : null,
                preservedKeystore ? preservedKeystore.sha256 : null,
                preservedKeystore ? fbUpdatedAt : null
            ]
        );
    }
}

async function _executeApkBuilderMigration() {
    ensureDir(PRIVATE_APK_ROOT);
    ensureDir(path.join(PRIVATE_APK_ROOT, 'firebase'));
    ensureDir(path.join(PRIVATE_APK_ROOT, 'keystores'));
    ensureDir(path.join(PRIVATE_APK_ROOT, 'branding'));
    ensureDir(path.join(PRIVATE_APK_ROOT, 'workspaces'));
    ensureDir(path.join(PRIVATE_APK_ROOT, 'artifacts'));

    const sqlPath = path.join(__dirname, '2026-12-06-create-apk-builder-tables.sql');
    const ddl = fs.readFileSync(sqlPath, 'utf8');
    await new Promise((resolve, reject) => {
        db.exec(ddl, (err) => (err ? reject(err) : resolve()));
    });

    await seedPortalConfigsIfMissing();
    return true;
}

function runApkBuilderMigration() {
    if (!migrationPromise) {
        migrationPromise = _executeApkBuilderMigration().catch((err) => {
            migrationPromise = null;
            logger.error(`[APK-BUILDER-MIGRATION] Error: ${err.message}`);
            throw err;
        });
    }
    return migrationPromise;
}

module.exports = {
    runApkBuilderMigration,
    encryptSecret,
    decryptSecret,
    PRIVATE_APK_ROOT,
    ensureDir
};
