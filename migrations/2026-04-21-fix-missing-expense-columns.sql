-- Migration: Add missing tracking columns to expenses
-- Date: 2026-04-21
-- Description: Menambahkan kolom purchase_source dan proof_of_purchase ke tabel expenses untuk kompatibilitas fungsionalitas keuangan.

ALTER TABLE expenses ADD COLUMN purchase_source TEXT;
ALTER TABLE expenses ADD COLUMN proof_of_purchase TEXT;
