ALTER TABLE admins ADD COLUMN is_active INTEGER DEFAULT 1;
UPDATE admins SET is_active = 1 WHERE is_active IS NULL;
