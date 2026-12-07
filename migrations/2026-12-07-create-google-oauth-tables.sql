-- MediaTech Billing — Centralized Google OAuth & Account Linking Schema
-- Migration: 2026-12-07-create-google-oauth-tables.sql

CREATE TABLE IF NOT EXISTS user_oauth_accounts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id TEXT NOT NULL, -- Canonical typed key e.g. 'customer:15', 'admin:1', 'collector:4', 'technician:2'
    role_type TEXT NOT NULL, -- 'customer' | 'super_admin' | 'admin' | 'technician' | 'collector' | 'cashier' | 'agent' | 'noc'
    entity_id INTEGER NOT NULL, -- Primary key in the authoritative role table
    provider TEXT NOT NULL DEFAULT 'GOOGLE',
    provider_user_id TEXT NOT NULL, -- Google OpenID Connect 'sub' (unique immutable subject identifier)
    provider_email TEXT,
    provider_email_verified INTEGER NOT NULL DEFAULT 0,
    provider_name TEXT,
    provider_avatar TEXT,
    linked_at TEXT NOT NULL DEFAULT (datetime('now', '+7 hours')),
    last_login_at TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now', '+7 hours')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now', '+7 hours')),
    UNIQUE(provider, provider_user_id),
    UNIQUE(provider, user_id)
);

CREATE INDEX IF NOT EXISTS idx_uoa_provider_sub ON user_oauth_accounts(provider, provider_user_id);
CREATE INDEX IF NOT EXISTS idx_uoa_role_entity ON user_oauth_accounts(role_type, entity_id);
CREATE INDEX IF NOT EXISTS idx_uoa_email ON user_oauth_accounts(provider_email);

CREATE TABLE IF NOT EXISTS oauth_login_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id TEXT,
    username TEXT,
    provider TEXT NOT NULL DEFAULT 'GOOGLE',
    role TEXT NOT NULL,
    action TEXT NOT NULL DEFAULT 'login', -- 'login' | 'signup' | 'link' | 'unlink'
    login_status TEXT NOT NULL, -- 'success' | 'failed'
    failure_reason TEXT,
    ip_address TEXT,
    user_agent TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now', '+7 hours'))
);

CREATE INDEX IF NOT EXISTS idx_oauth_logs_created ON oauth_login_logs(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_oauth_logs_status ON oauth_login_logs(login_status, role);
