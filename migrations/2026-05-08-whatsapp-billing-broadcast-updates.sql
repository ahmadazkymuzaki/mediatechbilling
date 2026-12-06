-- Migration: WhatsApp Billing Broadcast Enhancements
-- Date: 2026-05-08

-- 1. Create WhatsApp Templates table if it doesn't exist
CREATE TABLE IF NOT EXISTS whatsapp_templates (
    id TEXT PRIMARY KEY,
    title TEXT,
    template TEXT NOT NULL,
    enabled INTEGER DEFAULT 1,
    created_at DATETIME DEFAULT (datetime('now', '+7 hours')),
    updated_at DATETIME DEFAULT (datetime('now', '+7 hours'))
);

-- 2. Add broadcast tracking columns to invoices and customers
ALTER TABLE invoices ADD COLUMN last_broadcast_at DATETIME;
ALTER TABLE customers ADD COLUMN last_broadcast_at DATETIME;

-- 3. Ensure billing_day exists in customers (if not already added)
-- Note: SQLite doesn't support IF NOT EXISTS in ALTER TABLE, 
-- but these are here for reference or manual execution.
-- These are already handled in config/billing.js auto-migrations.
-- ALTER TABLE customers ADD COLUMN billing_day INTEGER DEFAULT 15;
-- ALTER TABLE invoices ADD COLUMN arrears_amount DECIMAL(10,2) DEFAULT 0;
