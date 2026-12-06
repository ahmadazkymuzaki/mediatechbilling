-- Migration: Update Push Templates Schema
-- Date: 2026-05-09
-- Description: Add is_active and target_role columns to push_templates table and seed more system templates

-- Add is_active column
ALTER TABLE push_templates ADD COLUMN is_active INTEGER DEFAULT 1;

-- Add target_role column
ALTER TABLE push_templates ADD COLUMN target_role TEXT DEFAULT 'Customer';

-- Ensure fcm_token columns exist in all role tables (just in case)
ALTER TABLE admins ADD COLUMN fcm_token TEXT;
ALTER TABLE technicians ADD COLUMN fcm_token TEXT;
ALTER TABLE collectors ADD COLUMN fcm_token TEXT;
ALTER TABLE customers ADD COLUMN fcm_token TEXT;
ALTER TABLE agents ADD COLUMN fcm_token TEXT;

-- Seed more templates (using INSERT OR IGNORE to avoid duplicates if migration is rerun)
INSERT OR IGNORE INTO push_templates (id, title, body, target_role, is_active) VALUES 
('system_new_registration', '👤 Pendaftaran Pelanggan Baru', 'Pelanggan baru {name} telah mendaftar mandiri melalui web. Silakan cek data untuk verifikasi.', 'Admin', 1),
('system_customer_activated', '🎉 Akun Aktif!', 'Halo {name}, pendaftaran Anda telah disetujui. Sekarang Anda bisa login dan menikmati layanan kami.', 'Customer', 1),
('system_new_trouble_ticket', '🚨 Laporan Gangguan Baru', 'Laporan baru dari {name}: {category}. Lokasi: {location}', 'Admin', 1),
('system_technician_assigned', '🛠️ Penugasan Tiket Baru', 'Anda telah ditugaskan untuk menangani tiket #{ticketId} atas nama {customerName} di {location}.', 'Technician', 1),
('system_trouble_status_update', '🛠️ Update Laporan Gangguan', 'Status laporan #{ticketId} Anda kini: {status}. Catatan: {notes}', 'Customer', 1),
('system_new_installation_job', '📅 Jadwal Instalasi Baru', 'Pekerjaan instalasi baru: #{jobNumber} untuk {customerName}. Jadwal: {date} {time}.', 'Technician', 1),
('system_installation_completed', '✅ Instalasi Selesai', 'Teknisi {technician} telah menyelesaikan instalasi #{jobNumber} untuk {customerName}.', 'Admin', 1),
('system_payment_success', '✅ Pembayaran Berhasil', 'Terima kasih {name}, pembayaran invoice {inv} sebesar Rp {amount} telah kami terima.', 'Customer', 1),
('system_collector_commission', '💰 Komisi Penagihan Masuk', 'Berhasil menagih {customerName}. Komisi sebesar Rp {commission} telah ditambahkan ke saldo Anda.', 'Collector', 1);

-- Update target_role for existing templates if any
UPDATE push_templates SET target_role = 'Admin' WHERE id IN ('system_new_registration', 'system_new_trouble_ticket', 'system_installation_completed');
UPDATE push_templates SET target_role = 'Technician' WHERE id IN ('system_technician_assigned', 'system_new_installation_job');
UPDATE push_templates SET target_role = 'Collector' WHERE id = 'system_collector_commission';
UPDATE push_templates SET target_role = 'Customer' WHERE id IN ('system_customer_activated', 'system_trouble_status_update', 'system_payment_success');
