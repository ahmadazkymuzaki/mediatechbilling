-- Migration: Create Cashier (Kasir) portal system
-- Date: 2026-09-22
-- Description: Tambah tabel kasir, transaksi kasir, dan kolom cashier_id di payments/transactions

-- =====================================================
-- TABLE: cashiers
-- =====================================================
CREATE TABLE IF NOT EXISTS cashiers (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    username TEXT UNIQUE NOT NULL,
    password TEXT NOT NULL,
    phone TEXT,
    email TEXT,
    status TEXT DEFAULT 'active' CHECK(status IN ('active', 'inactive')),
    created_at DATETIME DEFAULT (datetime('now', '+7 hours')),
    updated_at DATETIME DEFAULT (datetime('now', '+7 hours'))
);

-- =====================================================
-- Indexes
-- =====================================================
CREATE INDEX IF NOT EXISTS idx_cashiers_username ON cashiers(username);
CREATE INDEX IF NOT EXISTS idx_cashiers_status ON cashiers(status);

-- =====================================================
-- Triggers
-- =====================================================
CREATE TRIGGER IF NOT EXISTS update_cashiers_updated_at
    AFTER UPDATE ON cashiers
    FOR EACH ROW
BEGIN
    UPDATE cashiers SET updated_at = datetime('now', '+7 hours') WHERE id = NEW.id;
END;

-- =====================================================
-- Add cashier_id column to existing tables (safe, nullable)
-- =====================================================
ALTER TABLE payments ADD COLUMN cashier_id INTEGER REFERENCES cashiers(id);
ALTER TABLE transactions ADD COLUMN cashier_id INTEGER REFERENCES cashiers(id);
ALTER TABLE invoices ADD COLUMN cashier_id INTEGER REFERENCES cashiers(id);
