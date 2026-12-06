-- =============================================================================
-- MediaTech Billing — Centralized Multi-Device FCM Management Schema
-- Non-destructive, idempotent migration creating fcm_devices,
-- fcm_notification_batches, fcm_notification_logs, and fcm_audit_logs.
-- =============================================================================

CREATE TABLE IF NOT EXISTS fcm_devices (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL,
    role TEXT NOT NULL,
    installation_id TEXT NOT NULL,
    device_name TEXT,
    device_model TEXT,
    manufacturer TEXT,
    platform TEXT NOT NULL DEFAULT 'android',
    app_name TEXT,
    package_name TEXT,
    app_version TEXT,
    fcm_token TEXT NOT NULL UNIQUE,
    token_hash TEXT NOT NULL UNIQUE,
    token_status TEXT NOT NULL DEFAULT 'active',
    notification_permission TEXT NOT NULL DEFAULT 'unknown',
    firebase_project_id TEXT,
    last_error_code TEXT,
    last_error_message TEXT,
    last_registered_at DATETIME DEFAULT (datetime('now', '+7 hours')),
    last_token_refresh_at DATETIME,
    last_seen_at DATETIME DEFAULT (datetime('now', '+7 hours')),
    last_notification_at DATETIME,
    created_at DATETIME DEFAULT (datetime('now', '+7 hours')),
    updated_at DATETIME DEFAULT (datetime('now', '+7 hours'))
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_fcm_devices_user_install
    ON fcm_devices(role, user_id, installation_id);
CREATE INDEX IF NOT EXISTS idx_fcm_devices_user_role
    ON fcm_devices(role, user_id, token_status);
CREATE INDEX IF NOT EXISTS idx_fcm_devices_installation
    ON fcm_devices(installation_id);
CREATE INDEX IF NOT EXISTS idx_fcm_devices_token_hash
    ON fcm_devices(token_hash);
CREATE INDEX IF NOT EXISTS idx_fcm_devices_status
    ON fcm_devices(token_status);
CREATE INDEX IF NOT EXISTS idx_fcm_devices_created
    ON fcm_devices(created_at);

CREATE TABLE IF NOT EXISTS fcm_notification_batches (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    batch_id TEXT NOT NULL UNIQUE,
    notification_type TEXT NOT NULL,
    target_role TEXT,
    target_user_id INTEGER,
    title TEXT,
    body_summary TEXT,
    total_devices INTEGER NOT NULL DEFAULT 0,
    success_count INTEGER NOT NULL DEFAULT 0,
    failed_count INTEGER NOT NULL DEFAULT 0,
    invalid_token_count INTEGER NOT NULL DEFAULT 0,
    skipped_count INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'Pending',
    triggered_by TEXT,
    started_at DATETIME DEFAULT (datetime('now', '+7 hours')),
    completed_at DATETIME,
    created_at DATETIME DEFAULT (datetime('now', '+7 hours'))
);

CREATE INDEX IF NOT EXISTS idx_fcm_batches_created
    ON fcm_notification_batches(created_at);
CREATE INDEX IF NOT EXISTS idx_fcm_batches_role_status
    ON fcm_notification_batches(target_role, status);

CREATE TABLE IF NOT EXISTS fcm_notification_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    notification_id TEXT NOT NULL,
    batch_id TEXT,
    user_id INTEGER,
    device_id INTEGER,
    role TEXT NOT NULL,
    notification_type TEXT NOT NULL,
    title TEXT NOT NULL,
    body TEXT,
    delivery_status TEXT NOT NULL DEFAULT 'Pending',
    telemetry_status TEXT NOT NULL DEFAULT 'pending',
    firebase_message_id TEXT,
    error_code TEXT,
    error_message TEXT,
    retry_count INTEGER NOT NULL DEFAULT 0,
    sent_at DATETIME,
    delivered_at DATETIME,
    opened_at DATETIME,
    created_at DATETIME DEFAULT (datetime('now', '+7 hours')),
    FOREIGN KEY (device_id) REFERENCES fcm_devices(id) ON DELETE SET NULL
);

CREATE INDEX IF NOT EXISTS idx_fcm_logs_user_role
    ON fcm_notification_logs(role, user_id);
CREATE INDEX IF NOT EXISTS idx_fcm_logs_device
    ON fcm_notification_logs(device_id);
CREATE INDEX IF NOT EXISTS idx_fcm_logs_batch
    ON fcm_notification_logs(batch_id);
CREATE INDEX IF NOT EXISTS idx_fcm_logs_status
    ON fcm_notification_logs(delivery_status);
CREATE INDEX IF NOT EXISTS idx_fcm_logs_type
    ON fcm_notification_logs(notification_type);
CREATE INDEX IF NOT EXISTS idx_fcm_logs_sent_at
    ON fcm_notification_logs(sent_at);
CREATE INDEX IF NOT EXISTS idx_fcm_logs_created_at
    ON fcm_notification_logs(created_at);

CREATE TABLE IF NOT EXISTS fcm_audit_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    actor_id TEXT,
    actor_name TEXT NOT NULL,
    actor_role TEXT NOT NULL,
    action_type TEXT NOT NULL,
    target_device_id INTEGER,
    target_user_id INTEGER,
    target_role TEXT,
    ip_address TEXT,
    summary TEXT NOT NULL,
    details_json TEXT,
    created_at DATETIME DEFAULT (datetime('now', '+7 hours'))
);

CREATE INDEX IF NOT EXISTS idx_fcm_audit_created
    ON fcm_audit_logs(created_at);
CREATE INDEX IF NOT EXISTS idx_fcm_audit_action
    ON fcm_audit_logs(action_type);
CREATE INDEX IF NOT EXISTS idx_fcm_audit_target_device
    ON fcm_audit_logs(target_device_id);
