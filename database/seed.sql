-- MediaTech Digital Billing - Default Seed Data
-- Last Updated: 2026-05-06

-- 1. Default Admin Account (Username: admin, Password: admin)
INSERT OR IGNORE INTO admins (username, password, phone_number, created_at, updated_at) 
VALUES ('admin', '$2b$10$43q.GBWFv2VIhmRPoHhkTupfVQNXp6C1bmXvI1BIKmsRugS4QfkbC', '08123456789', (datetime('now', '+7 hours')), (datetime('now', '+7 hours')));

-- 2. Default User Account (Username: admin, Password: admin)
INSERT OR IGNORE INTO users (username, password, role, name, phone_number, created_at, updated_at)
VALUES ('admin', '$2b$10$43q.GBWFv2VIhmRPoHhkTupfVQNXp6C1bmXvI1BIKmsRugS4QfkbC', 'admin', 'Super Admin', '08123456789', (datetime('now', '+7 hours')), (datetime('now', '+7 hours')));

-- 3. Default Web Settings
INSERT OR IGNORE INTO web_settings (id, app_name, company_name, active_theme, hero_title, hero_subtitle, about_us, is_bot_active, updated_at)
VALUES (1, 'MediaTech Digital Billing', 'MediaTech Digital', 'modern-dark', 'High Speed Fiber Internet', 'Nikmati koneksi internet tercepat dan stabil untuk keluarga dan bisnis Anda.', 'Kami adalah penyedia layanan internet terpercaya dengan jangkauan luas.', 1, (datetime('now', '+7 hours')));

-- 4. Default HRIS Settings
INSERT OR IGNORE INTO hris_settings (setting_key, setting_value, description) VALUES 
('office_latitude', '-6.1753924', 'Latitude Titik Pusat Kantor (Presensi)'),
('office_longitude', '106.8271528', 'Longitude Titik Pusat Kantor (Presensi)'),
('max_attendance_radius', '100', 'Radius Maksimal Presensi (Meter)');

-- 5. Default Finance Accounts
INSERT OR IGNORE INTO finance_accounts (name, type, category, current_balance, is_active) VALUES
('Kas Utama', 'cash', 'asset', 0, 1),
('Bank BCA', 'bank', 'asset', 0, 1),
('Bank Mandiri', 'bank', 'asset', 0, 1);
