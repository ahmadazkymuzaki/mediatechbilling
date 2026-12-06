-- Migration: Add admin_notes column to collector_payment_requests
ALTER TABLE collector_payment_requests ADD COLUMN admin_notes TEXT;
