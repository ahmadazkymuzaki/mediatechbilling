-- Migration: Seed default HRIS settings for office coordinates
-- Date: 2026-04-27
-- Description: Inserts default coordinates and radius for technician attendance. If they already exist, it ignores them.

INSERT OR IGNORE INTO hris_settings (setting_key, setting_value, description) VALUES 
('office_latitude', '-6.1753924', 'Latitude Titik Pusat Kantor (Presensi)'),
('office_longitude', '106.8271528', 'Longitude Titik Pusat Kantor (Presensi)'),
('max_attendance_radius', '100', 'Radius Maksimal Presensi (Meter)');
