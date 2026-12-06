-- Migration: Add Arrears and Broadcast Tracking Columns
-- Added on: 2026-05-08

-- 1. Add arrears_amount to invoices for carry-over logic
ALTER TABLE invoices ADD COLUMN arrears_amount DECIMAL(10,2) DEFAULT 0;

-- 2. Add last_broadcast_at to invoices for billing broadcast tracking
ALTER TABLE invoices ADD COLUMN last_broadcast_at DATETIME;

-- 3. Add last_broadcast_at to customers for suspension broadcast tracking
ALTER TABLE customers ADD COLUMN last_broadcast_at DATETIME;
