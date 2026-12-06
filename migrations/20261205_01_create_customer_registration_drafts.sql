-- Migration: Create customer_registration_drafts table for Multi-Step Registration Wizard
-- Stores encrypted draft form payloads, temporary private upload references, and idempotency tracking.

CREATE TABLE IF NOT EXISTS customer_registration_drafts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    draft_token TEXT NOT NULL UNIQUE,
    created_by INTEGER,
    created_by_user TEXT NOT NULL,
    pending_customer_id INTEGER,
    current_step INTEGER NOT NULL DEFAULT 1,
    completed_steps TEXT NOT NULL DEFAULT '[]',
    form_data TEXT NOT NULL DEFAULT '{}',
    upload_references TEXT NOT NULL DEFAULT '{}',
    status TEXT NOT NULL DEFAULT 'draft',
    idempotency_key TEXT,
    submitted_customer_id INTEGER,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    expires_at DATETIME NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_reg_drafts_owner_status
    ON customer_registration_drafts (created_by, created_by_user, status);

CREATE INDEX IF NOT EXISTS idx_reg_drafts_expires_at
    ON customer_registration_drafts (expires_at);

CREATE UNIQUE INDEX IF NOT EXISTS idx_reg_drafts_idempotency
    ON customer_registration_drafts (idempotency_key)
    WHERE idempotency_key IS NOT NULL;
