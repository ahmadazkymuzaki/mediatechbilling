-- =============================================================================
-- MediaTech Billing — Global Security Hardening & Anti-Brute Force Schema
-- Compatible with existing SQLite / WAL database (non-destructive)
-- =============================================================================

CREATE TABLE IF NOT EXISTS security_ip_whitelist (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ip_or_cidr TEXT NOT NULL UNIQUE,
    entry_type TEXT NOT NULL DEFAULT 'SINGLE_IP',
    network_name TEXT NOT NULL,
    description TEXT,
    category TEXT NOT NULL DEFAULT 'CUSTOMER_NETWORK',
    is_active INTEGER NOT NULL DEFAULT 1,
    expires_at TEXT,
    created_by TEXT,
    updated_by TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now', '+7 hours')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now', '+7 hours'))
);

CREATE INDEX IF NOT EXISTS idx_sec_whitelist_active ON security_ip_whitelist(is_active, category);

CREATE TABLE IF NOT EXISTS security_ip_whitelist_history (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    whitelist_id INTEGER,
    action TEXT NOT NULL,
    ip_or_cidr TEXT NOT NULL,
    category TEXT,
    network_name TEXT,
    actor_id TEXT,
    actor_name TEXT,
    ip_address TEXT,
    before_json TEXT,
    after_json TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now', '+7 hours'))
);

CREATE INDEX IF NOT EXISTS idx_sec_whitelist_hist_created ON security_ip_whitelist_history(created_at DESC);

CREATE TABLE IF NOT EXISTS security_lockouts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    lock_key TEXT NOT NULL UNIQUE,
    lock_type TEXT NOT NULL,
    target_value TEXT NOT NULL,
    portal TEXT DEFAULT 'all',
    reason TEXT,
    failure_count INTEGER NOT NULL DEFAULT 0,
    is_active INTEGER NOT NULL DEFAULT 1,
    locked_at TEXT NOT NULL DEFAULT (datetime('now', '+7 hours')),
    expires_at TEXT,
    expires_at_ms INTEGER,
    created_by TEXT DEFAULT 'SYSTEM',
    unlocked_by TEXT,
    unlocked_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_sec_lockouts_active ON security_lockouts(is_active, lock_type, expires_at_ms);
CREATE INDEX IF NOT EXISTS idx_sec_lockouts_target ON security_lockouts(target_value, is_active);

CREATE TABLE IF NOT EXISTS security_rate_counters (
    counter_key TEXT PRIMARY KEY,
    bucket_type TEXT NOT NULL,
    target_value TEXT,
    portal TEXT,
    count INTEGER NOT NULL DEFAULT 0,
    first_hit_ms INTEGER NOT NULL,
    last_hit_ms INTEGER NOT NULL,
    expires_ms INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_sec_counters_expires ON security_rate_counters(expires_ms);

CREATE TABLE IF NOT EXISTS security_auth_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    timestamp_wib TEXT NOT NULL DEFAULT (datetime('now', '+7 hours')),
    event_type TEXT NOT NULL,
    username TEXT,
    role TEXT,
    portal TEXT,
    ip_address TEXT,
    ip_scope TEXT,
    is_whitelisted INTEGER NOT NULL DEFAULT 0,
    whitelist_category TEXT,
    user_agent TEXT,
    endpoint TEXT,
    severity TEXT NOT NULL DEFAULT 'INFO',
    auth_status TEXT NOT NULL,
    reason TEXT,
    metadata_json TEXT
);

CREATE INDEX IF NOT EXISTS idx_sec_events_time ON security_auth_events(timestamp_wib DESC);
CREATE INDEX IF NOT EXISTS idx_sec_events_type ON security_auth_events(event_type, timestamp_wib DESC);
CREATE INDEX IF NOT EXISTS idx_sec_events_ip ON security_auth_events(ip_address, timestamp_wib DESC);
CREATE INDEX IF NOT EXISTS idx_sec_events_user ON security_auth_events(username, timestamp_wib DESC);
CREATE INDEX IF NOT EXISTS idx_sec_events_portal ON security_auth_events(portal, timestamp_wib DESC);

CREATE TABLE IF NOT EXISTS security_used_captcha_tokens (
    token_hash TEXT PRIMARY KEY,
    ip_address TEXT,
    portal TEXT,
    used_at_ms INTEGER NOT NULL,
    expires_at_ms INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_sec_captcha_expires ON security_used_captcha_tokens(expires_at_ms);
