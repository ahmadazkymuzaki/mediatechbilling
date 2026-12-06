-- Migration: Fix Transactions Table Schema
-- Date: 2026-04-27
-- Description: Menambahkan kolom yang mungkin hilang di tabel transactions untuk mendukung laporan keuangan terbaru.

-- Tambahkan kolom yang dibutuhkan untuk relasi data
-- Skrip migrasi aplikasi akan mengabaikan error jika kolom sudah ada
ALTER TABLE transactions ADD COLUMN invoice_id INTEGER;
ALTER TABLE transactions ADD COLUMN customer_id INTEGER;
ALTER TABLE transactions ADD COLUMN expense_id INTEGER;
ALTER TABLE transactions ADD COLUMN income_id INTEGER;
ALTER TABLE transactions ADD COLUMN payment_id INTEGER;
ALTER TABLE transactions ADD COLUMN notes TEXT;

-- Pastikan index tersedia untuk performa laporan
CREATE INDEX IF NOT EXISTS idx_transactions_invoice_id ON transactions(invoice_id);
CREATE INDEX IF NOT EXISTS idx_transactions_customer_id ON transactions(customer_id);
CREATE INDEX IF NOT EXISTS idx_transactions_expense_id ON transactions(expense_id);
CREATE INDEX IF NOT EXISTS idx_transactions_income_id ON transactions(income_id);

-- Fix Invoices table missing columns
ALTER TABLE invoices ADD COLUMN base_amount DECIMAL(15,2);
ALTER TABLE invoices ADD COLUMN tax_rate DECIMAL(5,2) DEFAULT 11.00;
ALTER TABLE invoices ADD COLUMN discount DECIMAL(15,2) DEFAULT 0;
ALTER TABLE invoices ADD COLUMN discount_note TEXT;
ALTER TABLE invoices ADD COLUMN collector_id INTEGER;

