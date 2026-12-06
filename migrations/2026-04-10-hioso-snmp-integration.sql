-- Migration to add SNMP support for Hioso OLTs
-- Created at: 2026-04-10

-- 1. Add SNMP columns to olts table
ALTER TABLE olts ADD COLUMN snmp_community TEXT DEFAULT 'public';
ALTER TABLE olts ADD COLUMN snmp_port INTEGER DEFAULT 161;

-- 2. Create olt_onus table for caching SNMP data
CREATE TABLE IF NOT EXISTS olt_onus (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  olt_id INTEGER NOT NULL,
  onu_index TEXT NOT NULL,
  name TEXT,
  sn TEXT,
  tx_power TEXT,
  rx_power TEXT,
  status TEXT,
  last_updated DATETIME DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (olt_id) REFERENCES olts(id) ON DELETE CASCADE
);

-- Index for faster lookups
CREATE INDEX IF NOT EXISTS idx_olt_onus_olt_id ON olt_onus(olt_id);
