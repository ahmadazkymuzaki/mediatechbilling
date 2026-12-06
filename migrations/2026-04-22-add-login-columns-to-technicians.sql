-- Migration: Add username and password columns to technicians table
-- Date: 2026-04-22
-- Description: Fix SQLITE_ERROR when adding technicians by adding required columns

-- Add username column
ALTER TABLE technicians ADD COLUMN username TEXT;

-- Add password column
ALTER TABLE technicians ADD COLUMN password TEXT;

-- Create index for username for faster login lookups
CREATE UNIQUE INDEX IF NOT EXISTS idx_technicians_username ON technicians(username);

-- Update existing technicians to set username as their phone number
UPDATE technicians SET username = phone WHERE username IS NULL;

-- Note: Password will remain NULL for existing technicians until set via admin panel
