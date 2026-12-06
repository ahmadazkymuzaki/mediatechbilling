-- Migration: Add auth_mode column to routers table
ALTER TABLE routers ADD COLUMN auth_mode TEXT DEFAULT 'mikrotik';
