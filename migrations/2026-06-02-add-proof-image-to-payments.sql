-- Migration: 2026-06-02-add-proof-image-to-payments.sql
-- Purpose: Menyimpan bukti bayar per cicilan (bukan hanya per invoice)
-- Setiap record di tabel payments kini bisa punya proof_image (path foto bukti).

ALTER TABLE payments ADD COLUMN proof_image TEXT DEFAULT NULL;
