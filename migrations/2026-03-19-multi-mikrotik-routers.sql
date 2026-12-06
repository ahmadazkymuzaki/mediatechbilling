-- Migration: Multi-MikroTik Router Support
-- Date: 2026-03-19
-- Description: Create routers table and link customers to specific routers

-- Table: routers
CREATE TABLE IF NOT EXISTS routers (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    ip_address TEXT NOT NULL,
    api_port INTEGER DEFAULT 8728,
    username TEXT NOT NULL,
    password TEXT NOT NULL,
    description TEXT,
    is_active BOOLEAN DEFAULT 1,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

-- Add router_id to customers table
-- SQLite doesn't support ADD COLUMN with FOREIGN KEY directly in some versions, 
-- but we can add the column and then the application logic handles the relationship.
ALTER TABLE customers ADD COLUMN router_id INTEGER REFERENCES routers(id);

-- Optional: Index for performance
CREATE INDEX IF NOT EXISTS idx_customers_router_id ON customers(router_id);
