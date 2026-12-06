# Panduan Instalasi, Konfigurasi & Operasional NOC — MediaTech Billing

## 1. Pemisahan Ruang Kerja & Role (Admin Billing vs NOC)
MediaTech Billing memisahkan ruang kerja **Admin Billing** dan **NOC** secara tegas di database, session, middleware, API, dan UI:
- **Super Admin**: Mengelola seluruh aplikasi, mendelegasikan izin NOC ke Admin tertentu bila diperlukan, mengelola perangkat inti, dan menyetujui tindakan berisiko tinggi.
- **Admin**: Mengelola billing, pelanggan, pembayaran, dan operasional administrasi. **Tidak otomatis** memperoleh permission NOC kecuali didelegasikan secara eksplisit oleh Super Admin.
- **NOC (`noc_accounts`)**: Disimpan pada tabel terpisah `noc_accounts` (tidak masuk atau dihitung di User Management administrasi `/admin/users`), menggunakan session eksplisit `isNoc = true` dan cookie `noc_token` (tidak pernah diberi `isAdmin = true`). Saat login diarahkan ke `/noc/dashboard` dan diblokir dengan HTTP 403 dari `/admin/*`.

## 2. Pengelolaan Akun & Permission NOC
Buka menu **Administrasi → Akun & Permission NOC** (`/admin/noc-accounts`):
- Ringkasan KPI aktual: Total akun NOC, Akun aktif, Akun nonaktif, Petugas sedang login, dan Aktivitas terakhir.
- Tambah, edit, detail, aktifkan/nonaktifkan, dan reset password akun NOC.
- Riwayat login dan log aktivitas per petugas NOC.
- Pengaturan 26 permission granular role NOC serta delegasi akses NOC untuk akun Admin tertentu.
- Mendukung penuh autentikasi 2FA Google Authenticator maupun OTP WhatsApp.

## 3. Arsitektur Worker & Monitoring Aktual
- Background worker (`services/noc/nocMonitoringWorker.js`) berjalan terpisah dari request frontend dengan single-flight lock, retry terbatas, timeout per perangkat, dan menyimpan status di `noc_worker_state` serta snapshot di `noc_monitoring_snapshots`.
- Dashboard NOC hanya membaca hasil monitoring dari database (bukan melakukan koneksi langsung ke perangkat dari browser). Jika belum ada snapshot, grafik menampilkan pesan bahwa data monitoring belum tersedia (tanpa grafik palsu bernilai nol).

## 4. Menjalankan Pengujian End-to-End (23 Skenario Wajib)
```bash
node scripts/test-noc-module.js
```
