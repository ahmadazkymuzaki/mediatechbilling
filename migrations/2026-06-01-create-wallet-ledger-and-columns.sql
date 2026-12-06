-- Migration: Add Wallet Balance, Amount Paid, and Wallet Ledger table
-- Targets: invoices, customers, wallet_ledger

-- Add amount_paid to invoices
ALTER TABLE invoices ADD COLUMN amount_paid DECIMAL(15,2) DEFAULT 0;

-- Add wallet_balance to customers
ALTER TABLE customers ADD COLUMN wallet_balance DECIMAL(10,2) DEFAULT 0;

-- Create wallet_ledger table
CREATE TABLE IF NOT EXISTS wallet_ledger (
    id             INTEGER PRIMARY KEY AUTOINCREMENT,
    customer_id    INTEGER NOT NULL,
    type           TEXT NOT NULL CHECK (type IN ('credit', 'debit')),
    amount         DECIMAL(10,2) NOT NULL,
    balance_before DECIMAL(10,2) DEFAULT 0,
    balance_after  DECIMAL(10,2) DEFAULT 0,
    source         TEXT NOT NULL,
    reference_id   INTEGER,
    reference_type TEXT,
    notes          TEXT,
    admin_id       INTEGER,
    created_at     DATETIME DEFAULT (datetime('now', '+7 hours')),
    FOREIGN KEY (customer_id) REFERENCES customers(id) ON DELETE CASCADE
);

-- Create Index for wallet_ledger
CREATE INDEX IF NOT EXISTS idx_wallet_ledger_customer ON wallet_ledger(customer_id);
