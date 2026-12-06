-- Migration: Ensure All System Push Templates Exist
-- Date: 2026-05-12
-- Description: Replace and ensure all 9 system templates are present with correct roles

-- 1. Admin Templates
REPLACE INTO push_templates (id, title, body, target_role, is_active) VALUES 
('system_new_registration', '👤 Pendaftaran Pelanggan Baru', 'Pelanggan baru {name} telah mendaftar mandiri melalui web. Silakan cek data untuk verifikasi.', 'Admin', 1),
('system_new_trouble_ticket', '🚨 Laporan Gangguan Baru', 'Laporan gangguan dari {name}: {category}. Segera cek dashboard.', 'Admin', 1),
('system_installation_completed', '✅ Instalasi Selesai', 'Teknisi {technician} telah menyelesaikan instalasi #{jobNumber} untuk {customerName}.', 'Admin', 1);

-- 2. Technician Templates
REPLACE INTO push_templates (id, title, body, target_role, is_active) VALUES 
('system_new_installation_job', '📅 Jadwal Instalasi Baru', 'Pekerjaan instalasi baru: #{jobNumber} untuk {customerName}. Jadwal: {date} {time}.', 'Technician', 1),
('system_technician_assigned', '🛠️ Tugas Baru Diterima 📋', 'Anda telah ditugaskan untuk menangani tiket #{ticketId} atas nama {customerName}.', 'Technician', 1);

-- 3. Collector Templates
REPLACE INTO push_templates (id, title, body, target_role, is_active) VALUES 
('system_collector_commission', '💰 Komisi Baru Masuk 💰', 'Selamat! Anda mendapatkan komisi dari pembayaran pelanggan {customerName} sebesar Rp {commission}.', 'Collector', 1);

-- 4. Customer Templates
REPLACE INTO push_templates (id, title, body, target_role, is_active) VALUES 
('system_payment_success', '✅ Pembayaran Lunas ✅', 'Terima kasih {name}, pembayaran tagihan bulan {month} telah kami terima.', 'Customer', 1),
('system_customer_activated', '🎉 Akun Aktif!', 'Halo {name}, akun Anda telah aktif. Silakan login untuk menikmati layanan kami.', 'Customer', 1),
('system_trouble_status_update', '🛠️ Update Laporan Gangguan', 'Status laporan #{ticketId} Anda kini: {status}. Catatan: {notes}', 'Customer', 1);

-- Cleanup
DELETE FROM push_templates WHERE id IS NULL OR id = '';
