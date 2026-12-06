-- Migration: Create whatsapp_templates table
-- Created: 2026-04-30

CREATE TABLE IF NOT EXISTS whatsapp_templates (
    id TEXT PRIMARY KEY,
    title TEXT,
    template TEXT NOT NULL,
    enabled INTEGER DEFAULT 1,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

-- Trigger to auto-update updated_at
CREATE TRIGGER IF NOT EXISTS update_whatsapp_templates_time 
AFTER UPDATE ON whatsapp_templates
FOR EACH ROW
BEGIN
    UPDATE whatsapp_templates SET updated_at = CURRENT_TIMESTAMP WHERE id = OLD.id;
END;
