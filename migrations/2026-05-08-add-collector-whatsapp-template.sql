-- Migration: Add Collector Payment WhatsApp Template
-- Date: 2026-05-08
-- Description: Menambahkan template default untuk notifikasi setoran kolektor ke admin.

INSERT OR IGNORE INTO whatsapp_templates (id, title, template, enabled)
VALUES (
    'collector_payment_received', 
    'Setoran Kolektor (Admin)', 
    '🔔 *SETORAN KOLEKTOR BARU*\n\nKolektor: *{collector_name}*\nPelanggan: *{customer_name}*\nJumlah: *Rp {amount}*\nMetode: *{payment_method}*\n\nSilakan cek dashboard admin untuk verifikasi.', 
    1
);
