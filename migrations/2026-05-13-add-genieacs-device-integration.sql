-- Migration: Add GenieACS Device Integration
-- Date: 2026-05-13

-- Add genieacs_id to onu_devices if it doesn't exist
ALTER TABLE onu_devices ADD COLUMN genieacs_id TEXT;
ALTER TABLE onu_devices ADD COLUMN last_rx_power TEXT;
ALTER TABLE onu_devices ADD COLUMN last_uptime TEXT;
ALTER TABLE onu_devices ADD COLUMN last_software_version TEXT;
ALTER TABLE onu_devices ADD COLUMN last_connected_devices INTEGER DEFAULT 0;

-- Create table for metrics history
CREATE TABLE IF NOT EXISTS device_metrics_history (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    onu_device_id INTEGER,
    rx_power TEXT,
    uptime TEXT,
    connected_devices INTEGER,
    timestamp DATETIME DEFAULT (datetime('now', '+7 hours')),
    FOREIGN KEY (onu_device_id) REFERENCES onu_devices(id) ON DELETE CASCADE
);

-- Add index for performance
CREATE INDEX IF NOT EXISTS idx_device_metrics_onu_id ON device_metrics_history(onu_device_id);
CREATE INDEX IF NOT EXISTS idx_device_metrics_timestamp ON device_metrics_history(timestamp);
