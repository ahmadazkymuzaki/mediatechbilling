-- MediaTech Billing — Backup & Disaster Recovery Database Schema
-- Migration: 2026-12-07-create-backup-dr-tables.sql

CREATE TABLE IF NOT EXISTS backup_jobs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    backup_id TEXT NOT NULL UNIQUE,
    backup_type TEXT NOT NULL, -- 'database' | 'customer_files' | 'full' | 'weekly_snapshot' | 'monthly_snapshot'
    backup_mode TEXT NOT NULL DEFAULT 'incremental', -- 'incremental' | 'full'
    tier TEXT NOT NULL DEFAULT 'daily', -- 'daily' | 'weekly' | 'monthly' | 'manual'
    status TEXT NOT NULL DEFAULT 'Queued', -- 'Queued' | 'Preparing' | 'Running' | 'Compressing' | 'Uploading' | 'Verifying' | 'Completed' | 'Failed'
    started_at TEXT,
    completed_at TEXT,
    duration INTEGER DEFAULT 0,
    total_files INTEGER DEFAULT 0,
    uploaded_files INTEGER DEFAULT 0,
    skipped_files INTEGER DEFAULT 0,
    total_size INTEGER DEFAULT 0,
    db_snapshot_id TEXT,
    db_drive_file_id TEXT,
    manifest_drive_file_id TEXT,
    is_pinned INTEGER NOT NULL DEFAULT 0,
    checkpoint_json TEXT,
    error_message TEXT,
    triggered_by TEXT DEFAULT 'scheduler',
    created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_backup_jobs_status ON backup_jobs(status);
CREATE INDEX IF NOT EXISTS idx_backup_jobs_type ON backup_jobs(backup_type, tier);
CREATE INDEX IF NOT EXISTS idx_backup_jobs_created ON backup_jobs(created_at DESC);

CREATE TABLE IF NOT EXISTS backup_manifests (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    backup_id TEXT NOT NULL UNIQUE,
    manifest_path TEXT,
    drive_file_id TEXT,
    checksum TEXT NOT NULL,
    backup_timestamp TEXT NOT NULL,
    backup_type TEXT NOT NULL,
    tier TEXT NOT NULL DEFAULT 'daily',
    database_snapshot_id TEXT,
    db_drive_file_id TEXT,
    db_file_name TEXT,
    db_checksum TEXT,
    db_size INTEGER DEFAULT 0,
    encrypted INTEGER NOT NULL DEFAULT 1,
    total_files INTEGER DEFAULT 0,
    total_size INTEGER DEFAULT 0,
    schema_version TEXT,
    app_version TEXT,
    is_pinned INTEGER NOT NULL DEFAULT 0,
    manifest_status TEXT NOT NULL DEFAULT 'verified',
    created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_backup_manifests_ts ON backup_manifests(backup_timestamp DESC);
CREATE INDEX IF NOT EXISTS idx_backup_manifests_status ON backup_manifests(manifest_status, tier);

CREATE TABLE IF NOT EXISTS backup_file_records (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    backup_id TEXT NOT NULL,
    category TEXT NOT NULL,
    storage_scope TEXT NOT NULL,
    original_path TEXT NOT NULL,
    file_name TEXT NOT NULL,
    customer_ref TEXT,
    drive_file_id TEXT,
    drive_folder_id TEXT,
    file_size INTEGER NOT NULL DEFAULT 0,
    uploaded_size INTEGER NOT NULL DEFAULT 0,
    checksum TEXT NOT NULL,
    encrypted_checksum TEXT,
    is_encrypted INTEGER NOT NULL DEFAULT 0,
    last_modified TEXT,
    change_type TEXT NOT NULL DEFAULT 'new', -- 'new' | 'modified' | 'unchanged' | 'deleted_locally'
    upload_status TEXT NOT NULL DEFAULT 'uploaded', -- 'uploaded' | 'reused_incremental' | 'deleted_locally' | 'failed'
    created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_bfr_backup_id ON backup_file_records(backup_id);
CREATE INDEX IF NOT EXISTS idx_bfr_orig_path ON backup_file_records(original_path);
CREATE INDEX IF NOT EXISTS idx_bfr_checksum ON backup_file_records(checksum);
CREATE INDEX IF NOT EXISTS idx_bfr_drive_id ON backup_file_records(drive_file_id);

CREATE TABLE IF NOT EXISTS backup_drive_configs (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    auth_mode TEXT NOT NULL DEFAULT 'oauth2', -- 'oauth2' | 'service_account'
    drive_account TEXT,
    drive_email TEXT,
    root_folder_id TEXT,
    root_folder_name TEXT DEFAULT 'MediaTech Billing Backup',
    folder_map_json TEXT,
    encrypted_credentials TEXT,
    connection_status TEXT NOT NULL DEFAULT 'disconnected',
    quota_total INTEGER DEFAULT 0,
    quota_used INTEGER DEFAULT 0,
    last_verified_at TEXT,
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS recovery_jobs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    recovery_id TEXT NOT NULL UNIQUE,
    backup_id TEXT NOT NULL,
    manifest_drive_file_id TEXT,
    recovery_type TEXT NOT NULL, -- 'database_only' | 'all_files' | 'selected_files' | 'category_files' | 'system_config' | 'full_dr'
    execution_mode TEXT NOT NULL DEFAULT 'staged_only', -- 'staged_only' | 'apply_production'
    target_database TEXT,
    target_directory TEXT,
    pre_restore_backup_path TEXT,
    files_total INTEGER DEFAULT 0,
    files_restored INTEGER DEFAULT 0,
    files_verified INTEGER DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'Preparing',
    error_message TEXT,
    summary_json TEXT,
    started_at TEXT,
    completed_at TEXT,
    duration INTEGER DEFAULT 0,
    created_by TEXT NOT NULL,
    created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_recovery_jobs_created ON recovery_jobs(created_at DESC);

CREATE TABLE IF NOT EXISTS backup_audit_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id TEXT NOT NULL,
    actor_name TEXT,
    action TEXT NOT NULL,
    backup_id TEXT,
    recovery_id TEXT,
    description TEXT NOT NULL,
    ip_address TEXT,
    created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_backup_audit_created ON backup_audit_logs(created_at DESC);
