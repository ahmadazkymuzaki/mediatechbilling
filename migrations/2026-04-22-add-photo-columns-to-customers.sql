-- Migration: Add photo columns to customers table
-- Created at: 2026-04-22

ALTER TABLE customers ADD COLUMN foto_rumah TEXT;
ALTER TABLE customers ADD COLUMN foto_modem TEXT;
