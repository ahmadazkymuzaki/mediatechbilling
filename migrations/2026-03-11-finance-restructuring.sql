-- Migration: Finance Module Restructuring
-- Date: 2026-03-11
-- Description: Add unified transactions and audit_logs tables, and add created_by to invoices.

-- Add created_by to invoices
ALTER TABLE invoices ADD COLUMN created_by INTEGER;

-- Create transactions table
CREATE TABLE IF NOT EXISTS transactions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    invoice_id INTEGER,
    type TEXT NOT NULL CHECK (type IN ('Income', 'Expense', 'Other')),
    category TEXT NOT NULL,
    amount DECIMAL(10,2) NOT NULL,
    payment_method TEXT NOT NULL,
    collector_id INTEGER,
    admin_id INTEGER,
    status TEXT DEFAULT 'Verified' CHECK (status IN ('Pending Setoran', 'Verified')),
    timestamp DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (invoice_id) REFERENCES invoices (id)
);

-- Create audit_logs table
CREATE TABLE IF NOT EXISTS audit_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    action TEXT NOT NULL CHECK (action IN ('Edit', 'Delete', 'Void')),
    table_name TEXT NOT NULL,
    record_id INTEGER NOT NULL,
    changed_by INTEGER,
    old_value TEXT,
    new_value TEXT,
    timestamp DATETIME DEFAULT CURRENT_TIMESTAMP
);

-- Indexes for fast querying
CREATE INDEX IF NOT EXISTS idx_transactions_invoice ON transactions(invoice_id);
CREATE INDEX IF NOT EXISTS idx_transactions_type ON transactions(type);
CREATE INDEX IF NOT EXISTS idx_transactions_status ON transactions(status);
CREATE INDEX IF NOT EXISTS idx_audit_logs_record ON audit_logs(table_name, record_id);
