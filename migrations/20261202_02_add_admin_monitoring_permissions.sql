-- Add granular monitoring permissions column for admins
ALTER TABLE admins ADD COLUMN permissions TEXT DEFAULT '["monitoring_view","monitoring_export","monitoring_verify","monitoring_alerts_config"]';
