-- Migration: Create Usage Tables
-- Date: 2026-04-09

CREATE TABLE IF NOT EXISTS customer_usage (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    customer_id INTEGER NOT NULL,
    year INTEGER NOT NULL,
    month INTEGER NOT NULL,
    download_mb REAL DEFAULT 0,
    upload_mb REAL DEFAULT 0,
    last_session_bytes_down BIGINT DEFAULT 0, -- For delta calculation
    last_session_bytes_up BIGINT DEFAULT 0,   -- For delta calculation
    last_updated TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (customer_id) REFERENCES customers(id) ON DELETE CASCADE,
    UNIQUE(customer_id, year, month)
);

CREATE INDEX IF NOT EXISTS idx_usage_lookup ON customer_usage(customer_id, year, month);
