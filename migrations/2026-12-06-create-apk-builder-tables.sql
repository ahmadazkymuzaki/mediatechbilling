-- =============================================================================
-- MediaTech Billing — MediaTech APK Builder Schema
-- Supports strict 1 Portal = 1 Build = 1 Signed APK isolation for
-- Customer, Admin, and Collector portals.
-- =============================================================================

CREATE TABLE IF NOT EXISTS apk_build_configs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    portal_type TEXT NOT NULL UNIQUE,
    app_name TEXT NOT NULL,
    package_name TEXT NOT NULL,
    portal_url TEXT NOT NULL,
    app_description TEXT,
    version_name TEXT NOT NULL DEFAULT '1.0.0',
    version_code INTEGER NOT NULL DEFAULT 1,
    primary_color TEXT NOT NULL DEFAULT '#0B5ED7',
    splash_bg_color TEXT NOT NULL DEFAULT '#FFFFFF',
    icon_path TEXT,
    logo_path TEXT,
    splash_path TEXT,
    min_sdk INTEGER NOT NULL DEFAULT 24,
    target_sdk INTEGER NOT NULL DEFAULT 36,
    notification_channel_id TEXT NOT NULL DEFAULT 'sibango_fcm_notifications',
    notification_channel_name TEXT NOT NULL DEFAULT 'MediaTech Push Notifications',
    permissions_json TEXT NOT NULL DEFAULT '{}',
    firebase_project_id TEXT,
    firebase_project_number TEXT,
    firebase_mobilesdk_app_id TEXT,
    firebase_package_name TEXT,
    firebase_config_path TEXT,
    firebase_updated_at DATETIME,
    signing_mode TEXT NOT NULL DEFAULT 'unconfigured',
    signing_keystore_path TEXT,
    signing_key_alias TEXT,
    signing_store_pass_enc TEXT,
    signing_key_pass_enc TEXT,
    signing_cert_sha256 TEXT,
    signing_updated_at DATETIME,
    build_enabled INTEGER NOT NULL DEFAULT 1,
    created_at DATETIME DEFAULT (datetime('now', '+7 hours')),
    updated_at DATETIME DEFAULT (datetime('now', '+7 hours'))
);

CREATE TABLE IF NOT EXISTS apk_firebase_configs_history (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    portal_type TEXT NOT NULL,
    firebase_project_id TEXT NOT NULL,
    firebase_project_number TEXT,
    package_name TEXT NOT NULL,
    file_sha256 TEXT NOT NULL,
    uploaded_by TEXT NOT NULL,
    created_at DATETIME DEFAULT (datetime('now', '+7 hours'))
);

CREATE INDEX IF NOT EXISTS idx_apk_fb_hist_portal
    ON apk_firebase_configs_history(portal_type, created_at);

CREATE TABLE IF NOT EXISTS apk_build_jobs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    build_id TEXT NOT NULL UNIQUE,
    portal_type TEXT NOT NULL,
    app_name TEXT NOT NULL,
    package_name TEXT NOT NULL,
    version_name TEXT NOT NULL,
    version_code INTEGER NOT NULL,
    build_status TEXT NOT NULL DEFAULT 'Queued',
    config_snapshot_json TEXT,
    log_summary TEXT,
    error_summary TEXT,
    build_started_at DATETIME,
    build_completed_at DATETIME,
    duration INTEGER,
    created_by TEXT NOT NULL,
    created_at DATETIME DEFAULT (datetime('now', '+7 hours'))
);

CREATE INDEX IF NOT EXISTS idx_apk_jobs_portal_created
    ON apk_build_jobs(portal_type, created_at);
CREATE INDEX IF NOT EXISTS idx_apk_jobs_status
    ON apk_build_jobs(build_status);

CREATE TABLE IF NOT EXISTS apk_build_artifacts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    build_job_id INTEGER NOT NULL,
    build_id TEXT NOT NULL,
    portal_type TEXT NOT NULL,
    app_name TEXT NOT NULL,
    file_name TEXT NOT NULL,
    file_path TEXT NOT NULL,
    file_size INTEGER NOT NULL,
    checksum TEXT NOT NULL,
    package_name TEXT NOT NULL,
    version_name TEXT NOT NULL,
    version_code INTEGER NOT NULL,
    firebase_project_id TEXT,
    signing_cert_sha256 TEXT,
    created_at DATETIME DEFAULT (datetime('now', '+7 hours')),
    FOREIGN KEY (build_job_id) REFERENCES apk_build_jobs(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_apk_artifacts_portal
    ON apk_build_artifacts(portal_type, created_at);

CREATE TABLE IF NOT EXISTS apk_build_audit_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id TEXT NOT NULL,
    actor_name TEXT,
    action TEXT NOT NULL,
    portal_type TEXT,
    description TEXT NOT NULL,
    ip_address TEXT,
    created_at DATETIME DEFAULT (datetime('now', '+7 hours'))
);

CREATE INDEX IF NOT EXISTS idx_apk_audit_portal_created
    ON apk_build_audit_logs(portal_type, created_at);
