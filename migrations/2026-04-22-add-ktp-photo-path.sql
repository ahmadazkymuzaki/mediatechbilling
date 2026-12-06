-- Migration: Add ktp_photo_path to customers table
-- Created at: 2026-04-22

ALTER TABLE customers ADD COLUMN ktp_photo_path TEXT;
