-- Migration: Add missing description column to voucher_pricing
-- This runs before create_voucher_pricing_system.sql to ensure the column exists
-- If the table doesn't exist yet, this will safely throw a 'no such table' warning and proceed.
-- If the column already exists, this will safely throw a 'duplicate column' warning and proceed.

ALTER TABLE voucher_pricing ADD COLUMN description TEXT;
