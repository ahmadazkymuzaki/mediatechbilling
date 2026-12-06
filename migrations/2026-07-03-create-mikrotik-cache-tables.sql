-- Migration: Create MikroTik Users & Hotspot Users Cache Tables
-- Date: 2026-07-03
-- Purpose: Support local mirroring/caching for high-performance dashboards and statistics

CREATE TABLE IF NOT EXISTS mikrotik_users_cache (
    name TEXT PRIMARY KEY,
    password TEXT,
    profile TEXT,
    comment TEXT,
    active INTEGER DEFAULT 0,
    uptime TEXT,
    last_logged_out TEXT,
    remote_address TEXT,
    updated_at DATETIME DEFAULT (datetime('now', '+7 hours'))
);

CREATE TABLE IF NOT EXISTS hotspot_users_cache (
    name TEXT PRIMARY KEY,
    password TEXT,
    profile TEXT,
    comment TEXT,
    active INTEGER DEFAULT 0,
    uptime TEXT,
    bytes_in TEXT,
    bytes_out TEXT,
    updated_at DATETIME DEFAULT (datetime('now', '+7 hours'))
);
