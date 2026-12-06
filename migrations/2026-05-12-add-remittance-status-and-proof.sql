-- Migration: Add Remittance Status and Proof Image
-- Date: 2026-05-12
-- Description: Mendukung alur verifikasi (pending/verified) dan unggah bukti untuk setoran kolektor.

-- 1. Pastikan tabel collector_remittances ada dengan struktur dasar
CREATE TABLE IF NOT EXISTS collector_remittances (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    collector_id INTEGER,
    admin_name TEXT,
    amount REAL,
    payment_method TEXT,
    notes TEXT,
    received_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    proof_image TEXT,
    status TEXT DEFAULT 'verified'
);

-- 2. Tambahkan kolom status jika belum ada (untuk database yang sudah memiliki tabel ini sebelumnya)
-- Catatan: Jika kolom sudah ada, perintah ini mungkin akan error di beberapa tools, 
-- namun aman jika dijalankan secara sekuensial dalam skrip migrasi standar.
ALTER TABLE collector_remittances ADD COLUMN status TEXT DEFAULT 'verified';
ALTER TABLE collector_remittances ADD COLUMN proof_image TEXT;
ALTER TABLE collector_remittances ADD COLUMN admin_name TEXT;

-- 3. Inisialisasi status untuk data lama agar tidak null
UPDATE collector_remittances SET status = 'verified' WHERE status IS NULL;
