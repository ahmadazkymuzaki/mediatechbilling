-- Migration: Add NIK and other missing registration columns to customers table
-- Date: 2026-04-23

-- Add NIK column if not exists
ALTER TABLE customers ADD COLUMN nik TEXT;

-- Add other potentially missing columns for technician registration
ALTER TABLE customers ADD COLUMN registration_source TEXT DEFAULT 'manual';
ALTER TABLE customers ADD COLUMN pppoe_password TEXT;
ALTER TABLE customers ADD COLUMN ktp_photo_path TEXT;
ALTER TABLE customers ADD COLUMN join_date DATETIME DEFAULT CURRENT_TIMESTAMP;
