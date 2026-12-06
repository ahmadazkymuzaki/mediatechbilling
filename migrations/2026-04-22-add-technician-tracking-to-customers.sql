-- Migration: Add created_by_technician_id to customers table
-- Date: 2026-04-22
-- Description: Track which technician registered a customer for history purposes

-- Add created_by_technician_id column
ALTER TABLE customers ADD COLUMN created_by_technician_id INTEGER;

-- Optional: Add index for performance on filtering by technician
CREATE INDEX IF NOT EXISTS idx_customers_registered_by ON customers(created_by_technician_id);

-- Note: Existing customers will have NULL for this column
