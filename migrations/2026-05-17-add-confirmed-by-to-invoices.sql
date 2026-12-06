-- Migrasi untuk menambahkan kolom confirmed_by pada tabel invoices
-- Kolom ini digunakan untuk melacak ID Admin yang memverifikasi atau mengkonfirmasi pembayaran

ALTER TABLE invoices ADD COLUMN confirmed_by INTEGER DEFAULT NULL;
