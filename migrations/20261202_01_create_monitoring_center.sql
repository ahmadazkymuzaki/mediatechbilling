-- MediaTechBilling Monitoring Center Schema (Append-Only + Hash-Chained)

CREATE TABLE IF NOT EXISTS monitoring_runtime_flags (
    flag_key TEXT PRIMARY KEY,
    flag_value TEXT NOT NULL DEFAULT '0',
    updated_at DATETIME NOT NULL DEFAULT (datetime('now', '+7 hours'))
);

INSERT OR IGNORE INTO monitoring_runtime_flags (flag_key, flag_value) VALUES ('allow_retention_purge', '0');

CREATE TABLE IF NOT EXISTS activity_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    timestamp DATETIME NOT NULL DEFAULT (datetime('now', '+7 hours')),
    actor_type TEXT NOT NULL DEFAULT 'human',
    actor_id TEXT,
    actor_name TEXT,
    actor_role TEXT NOT NULL DEFAULT 'System',
    action TEXT NOT NULL,
    module TEXT NOT NULL,
    resource_type TEXT,
    resource_id TEXT,
    description TEXT,
    ip_address TEXT,
    user_agent TEXT,
    request_id TEXT,
    status TEXT NOT NULL DEFAULT 'SUCCESS',
    severity TEXT NOT NULL DEFAULT 'INFO',
    is_security_event INTEGER NOT NULL DEFAULT 0,
    before_data TEXT,
    after_data TEXT,
    metadata TEXT,
    prev_hash TEXT NOT NULL,
    entry_hash TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_activity_logs_ts ON activity_logs(timestamp DESC);
CREATE INDEX IF NOT EXISTS idx_activity_logs_role_ts ON activity_logs(actor_role, timestamp DESC);
CREATE INDEX IF NOT EXISTS idx_activity_logs_module_ts ON activity_logs(module, timestamp DESC);
CREATE INDEX IF NOT EXISTS idx_activity_logs_action_ts ON activity_logs(action, timestamp DESC);
CREATE INDEX IF NOT EXISTS idx_activity_logs_status_sev ON activity_logs(status, severity, timestamp DESC);
CREATE INDEX IF NOT EXISTS idx_activity_logs_actor_id ON activity_logs(actor_id, timestamp DESC);
CREATE INDEX IF NOT EXISTS idx_activity_logs_ip ON activity_logs(ip_address, timestamp DESC);
CREATE INDEX IF NOT EXISTS idx_activity_logs_req ON activity_logs(request_id);
CREATE INDEX IF NOT EXISTS idx_activity_logs_res ON activity_logs(resource_type, resource_id);
CREATE INDEX IF NOT EXISTS idx_activity_logs_sec ON activity_logs(is_security_event, timestamp DESC);

CREATE TRIGGER IF NOT EXISTS trg_activity_logs_no_update
BEFORE UPDATE ON activity_logs
BEGIN
    SELECT RAISE(ABORT, 'activity_logs is append-only: UPDATE is prohibited');
END;

CREATE TRIGGER IF NOT EXISTS trg_activity_logs_no_delete
BEFORE DELETE ON activity_logs
WHEN COALESCE((SELECT flag_value FROM monitoring_runtime_flags WHERE flag_key = 'allow_retention_purge'), '0') != '1'
BEGIN
    SELECT RAISE(ABORT, 'activity_logs is append-only: DELETE is prohibited');
END;

CREATE TABLE IF NOT EXISTS system_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    timestamp DATETIME NOT NULL DEFAULT (datetime('now', '+7 hours')),
    service TEXT NOT NULL,
    category TEXT NOT NULL DEFAULT 'APPLICATION',
    event TEXT NOT NULL,
    severity TEXT NOT NULL DEFAULT 'INFO',
    error_code TEXT,
    message TEXT NOT NULL,
    request_id TEXT,
    duration_ms INTEGER,
    status TEXT NOT NULL DEFAULT 'OK',
    stack_trace TEXT,
    metadata TEXT,
    prev_hash TEXT NOT NULL,
    entry_hash TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_system_logs_ts ON system_logs(timestamp DESC);
CREATE INDEX IF NOT EXISTS idx_system_logs_service_ts ON system_logs(service, timestamp DESC);
CREATE INDEX IF NOT EXISTS idx_system_logs_cat_sev ON system_logs(category, severity, timestamp DESC);
CREATE INDEX IF NOT EXISTS idx_system_logs_sev_ts ON system_logs(severity, timestamp DESC);
CREATE INDEX IF NOT EXISTS idx_system_logs_code_ts ON system_logs(error_code, timestamp DESC);
CREATE INDEX IF NOT EXISTS idx_system_logs_req ON system_logs(request_id);

CREATE TRIGGER IF NOT EXISTS trg_system_logs_no_update
BEFORE UPDATE ON system_logs
BEGIN
    SELECT RAISE(ABORT, 'system_logs is append-only: UPDATE is prohibited');
END;

CREATE TRIGGER IF NOT EXISTS trg_system_logs_no_delete
BEFORE DELETE ON system_logs
WHEN COALESCE((SELECT flag_value FROM monitoring_runtime_flags WHERE flag_key = 'allow_retention_purge'), '0') != '1'
BEGIN
    SELECT RAISE(ABORT, 'system_logs is append-only: DELETE is prohibited');
END;

CREATE TABLE IF NOT EXISTS security_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    timestamp DATETIME NOT NULL DEFAULT (datetime('now', '+7 hours')),
    activity_log_id INTEGER,
    event_type TEXT NOT NULL,
    severity TEXT NOT NULL DEFAULT 'WARNING',
    risk_score INTEGER NOT NULL DEFAULT 50,
    actor_type TEXT NOT NULL DEFAULT 'human',
    actor_role TEXT NOT NULL DEFAULT 'Anonymous',
    actor_id TEXT,
    actor_name TEXT,
    ip_address TEXT,
    user_agent TEXT,
    request_id TEXT,
    target_resource TEXT,
    description TEXT NOT NULL,
    details TEXT,
    status TEXT NOT NULL DEFAULT 'BLOCKED',
    prev_hash TEXT NOT NULL,
    entry_hash TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_security_events_ts ON security_events(timestamp DESC);
CREATE INDEX IF NOT EXISTS idx_security_events_type_ts ON security_events(event_type, timestamp DESC);
CREATE INDEX IF NOT EXISTS idx_security_events_sev_ts ON security_events(severity, timestamp DESC);
CREATE INDEX IF NOT EXISTS idx_security_events_role_ts ON security_events(actor_role, timestamp DESC);
CREATE INDEX IF NOT EXISTS idx_security_events_ip ON security_events(ip_address, timestamp DESC);
CREATE INDEX IF NOT EXISTS idx_security_events_req ON security_events(request_id);

CREATE TRIGGER IF NOT EXISTS trg_security_events_no_update
BEFORE UPDATE ON security_events
BEGIN
    SELECT RAISE(ABORT, 'security_events is append-only: UPDATE is prohibited');
END;

CREATE TRIGGER IF NOT EXISTS trg_security_events_no_delete
BEFORE DELETE ON security_events
WHEN COALESCE((SELECT flag_value FROM monitoring_runtime_flags WHERE flag_key = 'allow_retention_purge'), '0') != '1'
BEGIN
    SELECT RAISE(ABORT, 'security_events is append-only: DELETE is prohibited');
END;

CREATE TABLE IF NOT EXISTS monitoring_alert_rules (
    rule_key TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    description TEXT,
    category TEXT NOT NULL,
    severity TEXT NOT NULL DEFAULT 'WARNING',
    enabled INTEGER NOT NULL DEFAULT 1,
    threshold_count INTEGER NOT NULL DEFAULT 5,
    window_minutes INTEGER NOT NULL DEFAULT 15,
    cooldown_minutes INTEGER NOT NULL DEFAULT 30,
    updated_by TEXT,
    updated_at DATETIME NOT NULL DEFAULT (datetime('now', '+7 hours'))
);

INSERT OR IGNORE INTO monitoring_alert_rules (rule_key, name, description, category, severity, enabled, threshold_count, window_minutes, cooldown_minutes) VALUES
('FAILED_LOGIN_SPIKE', 'Lonjakan Login Gagal', 'Mendeteksi lonjakan percobaan login gagal dari IP atau akun yang sama dalam jendela waktu singkat.', 'SECURITY', 'HIGH', 1, 5, 10, 20),
('ADMIN_BURST_ACTIVITY', 'Aktivitas Admin Tidak Biasa', 'Mendeteksi lonjakan perubahan/aksi oleh admin secara beruntun di luar batas normal.', 'ACTIVITY', 'WARNING', 1, 120, 15, 30),
('CROSS_ROLE_ATTEMPT', 'Percobaan Akses Lintas Role', 'Mendeteksi percobaan eskalasi hak akses atau penggunaan token lintas portal/role.', 'SECURITY', 'CRITICAL', 1, 2, 15, 15),
('UNUSUAL_INVOICE_EDITS', 'Perubahan Tagihan Tidak Biasa', 'Mendeteksi edit/hapus/penyesuaian invoice dalam jumlah tinggi pada periode singkat.', 'BILLING', 'HIGH', 1, 10, 15, 30),
('REPEATED_FAILED_PAYMENTS', 'Kegagalan Pembayaran Berulang', 'Mendeteksi kegagalan verifikasi/transaksi payment gateway berulang.', 'BILLING', 'HIGH', 1, 5, 15, 20),
('WA_FREQUENT_RECONNECTS', 'WhatsApp Baileys Sering Reconnect', 'Mendeteksi koneksi WhatsApp Baileys terputus atau reconnect berulang.', 'INTEGRATION', 'WARNING', 1, 4, 15, 20),
('MIKROTIK_DISCONNECT_SPIKE', 'MikroTik Sering Disconnect', 'Mendeteksi kegagalan atau putusnya koneksi ke router MikroTik API secara berulang.', 'INTEGRATION', 'HIGH', 1, 3, 15, 20),
('DB_ERROR_SPIKE', 'Lonjakan Error SQLite Database', 'Mendeteksi error database SQLite yang berulang dalam waktu singkat.', 'SYSTEM', 'CRITICAL', 1, 3, 10, 15),
('BACKGROUND_WORKER_STOPPED', 'Background Worker Berhenti', 'Mendeteksi background worker tidak aktif atau mengalami crash.', 'SYSTEM', 'CRITICAL', 1, 1, 5, 15),
('MISSED_CRON_JOB', 'Scheduled Cron Job Gagal/Terlewat', 'Mendeteksi scheduled job gagal dieksekusi atau mengalami error.', 'SYSTEM', 'HIGH', 1, 1, 15, 30);

CREATE TABLE IF NOT EXISTS monitoring_alerts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    rule_key TEXT NOT NULL,
    title TEXT NOT NULL,
    severity TEXT NOT NULL,
    cause_summary TEXT NOT NULL,
    event_count INTEGER NOT NULL DEFAULT 1,
    window_minutes INTEGER NOT NULL DEFAULT 15,
    related_actor TEXT,
    related_ip TEXT,
    related_service TEXT,
    status TEXT NOT NULL DEFAULT 'ACTIVE',
    triggered_at DATETIME NOT NULL DEFAULT (datetime('now', '+7 hours')),
    last_seen_at DATETIME NOT NULL DEFAULT (datetime('now', '+7 hours')),
    acknowledged_by TEXT,
    acknowledged_at DATETIME,
    resolved_by TEXT,
    resolved_at DATETIME,
    metadata TEXT
);

CREATE INDEX IF NOT EXISTS idx_monitoring_alerts_status ON monitoring_alerts(status, triggered_at DESC);
CREATE INDEX IF NOT EXISTS idx_monitoring_alerts_rule ON monitoring_alerts(rule_key, status, last_seen_at DESC);

CREATE TABLE IF NOT EXISTS service_health_checks (
    service_key TEXT PRIMARY KEY,
    service_name TEXT NOT NULL,
    category TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'Unknown',
    configured INTEGER NOT NULL DEFAULT 0,
    latency_ms INTEGER,
    last_checked_at DATETIME,
    last_online_at DATETIME,
    downtime_started_at DATETIME,
    last_downtime_duration_sec INTEGER DEFAULT 0,
    consecutive_failures INTEGER NOT NULL DEFAULT 0,
    status_message TEXT,
    details TEXT,
    updated_at DATETIME NOT NULL DEFAULT (datetime('now', '+7 hours'))
);

CREATE TABLE IF NOT EXISTS service_health_history (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    service_key TEXT NOT NULL,
    status TEXT NOT NULL,
    latency_ms INTEGER,
    status_message TEXT,
    checked_at DATETIME NOT NULL DEFAULT (datetime('now', '+7 hours'))
);

CREATE INDEX IF NOT EXISTS idx_health_history_svc_ts ON service_health_history(service_key, checked_at DESC);

CREATE TABLE IF NOT EXISTS monitoring_archives (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    table_name TEXT NOT NULL,
    archived_count INTEGER NOT NULL,
    first_id INTEGER,
    last_id INTEGER,
    first_prev_hash TEXT,
    last_entry_hash TEXT,
    cutoff_timestamp DATETIME NOT NULL,
    archive_file TEXT NOT NULL,
    archive_sha256 TEXT NOT NULL,
    created_by TEXT NOT NULL,
    created_at DATETIME NOT NULL DEFAULT (datetime('now', '+7 hours'))
);
