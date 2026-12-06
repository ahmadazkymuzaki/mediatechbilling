-- Add ktp_filename column to customers table if it doesn't exist
-- This column is used to store the path to the KTP photo for display in the admin panel

-- SQLite doesn't support IF NOT EXISTS for ADD COLUMN in older versions, 
-- but we can use a safe approach or just try it.
-- Based on previous knowledge, we might just try to add it.

ALTER TABLE customers ADD COLUMN ktp_filename TEXT;
