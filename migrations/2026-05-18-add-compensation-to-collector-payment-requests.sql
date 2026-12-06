-- Migration: Add compensation column to collector_payment_requests
ALTER TABLE collector_payment_requests ADD COLUMN compensation DECIMAL(15,2) DEFAULT 0;
