-- Migration: Create Provisioning Tokens Table
-- Description: Creates the table for storing one-time use provisioning tokens for technicians

CREATE TABLE IF NOT EXISTS provisioning_tokens (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    token VARCHAR(10) UNIQUE NOT NULL,
    expires_at DATETIME NOT NULL,
    used INTEGER DEFAULT 0,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);
