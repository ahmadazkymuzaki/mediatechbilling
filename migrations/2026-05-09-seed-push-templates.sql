-- Migration: Seed System Push Templates
-- Date: 2026-05-09

INSERT OR IGNORE INTO push_templates (id, title, body) VALUES 
('system_new_registration', 'Registrasi Pelanggan Baru 🆕', 'Pelanggan baru {name} telah mendaftar dan menunggu persetujuan.'),
('system_new_trouble_ticket', 'Laporan Gangguan Baru 🛠️', 'Laporan gangguan dari {name}: {category}. Segera cek dashboard.'),
('system_technician_assigned', 'Tugas Baru Diterima 📋', 'Halo {technician}, Anda telah ditugaskan untuk menangani gangguan di {location}.'),
('system_payment_success', 'Pembayaran Lunas ✅', 'Terima kasih {name}, pembayaran tagihan bulan {month} telah kami terima.'),
('system_collector_commission', 'Komisi Baru Masuk 💰', 'Selamat! Anda mendapatkan komisi dari pembayaran pelanggan {name}.');
