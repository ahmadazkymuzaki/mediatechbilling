ALTER TABLE admins ADD COLUMN role TEXT DEFAULT 'admin';
UPDATE admins SET role = 'super_admin' WHERE id = (SELECT MIN(id) FROM admins);
