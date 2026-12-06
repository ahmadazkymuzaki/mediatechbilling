-- Migration: Create Push Templates Table
-- Date: 2026-05-09
-- Description: Create a table for storing Push Notification templates (Title & Body)

CREATE TABLE IF NOT EXISTS push_templates (
    id TEXT PRIMARY KEY,
    title TEXT,
    body TEXT,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
);
