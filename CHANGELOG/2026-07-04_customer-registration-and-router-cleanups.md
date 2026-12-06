# Changelog — 2026-07-04

Catatan perubahan sistem untuk stabilitas registrasi pelanggan, manajemen mode autentikasi per-router, pembersihan RADIUS, dan perbaikan sesi WhatsApp.

---

## 1. Peningkatan Stabilitas Registrasi Pelanggan (`/admin/billing/customers/register`)

*   **Pengecekan Koneksi Real-time (WhatsApp & MikroTik)**:
    *   Menambahkan baris status integrasi di bagian atas form registrasi.
    *   Mengintegrasikan check real-time status WhatsApp Gateway (`GET /admin/billing/whatsapp-settings/status`) secara asinkron saat halaman dibuka.
    *   Menambahkan check real-time status router MikroTik yang dipilih (`GET /admin/routers/:id/status`) pada page load dan saat opsi dropdown router diubah.
*   **Log Proses Detail & Penanganan Error Transparan**:
    *   Mengimplementasikan validasi duplikasi awal (username, phone, pppoe_username) sebelum database insert dijalankan.
    *   Menambahkan log langkah-demi-langkah (`step_logs`) di backend untuk mendeteksi tahapan proses yang gagal.
    *   Memodifikasi UI SweetAlert2:
        *   Jika registrasi sukses dengan warning (misal integrasi WhatsApp/Mikrotik gagal tapi DB masuk), tampilkan popup hijau dengan daftar warning.
        *   Jika gagal, tampilkan rincian pesan error ramah pengguna beserta collapsible `<details>` log tahapan proses.
*   **Auto-fill & Auto-gen PPPoE**:
    *   Menambahkan route `/admin/billing/customers/pppoe-search/:username` untuk mencari detail PPPoE yang ada di MikroTik (password, IP address, profile) secara langsung agar mempermudah prefill kredensial pada pendaftaran.

## 2. Pemisahan Pengaturan MikroTik & Autentikasi Global

*   **Global Auth Mode di Halaman Routers**:
    *   Membuat panel seting "Mode Autentikasi Default" di bagian atas halaman `/admin/routers` untuk memilih mode autentikasi global (`mikrotik` vs `mikrotik_rest`).
    *   Mengekspos route `POST /admin/routers/settings` untuk menyimpan pilihan langsung ke `settings.json`.
*   **Pembersihan Menu & Opsi RADIUS**:
    *   Menghapus pilihan mode "RADIUS Server" dari konfigurasi router modal dan dari radio button mode default karena fitur RADIUS tidak aktif/digunakan.
    *   Menghapus block kode EJS untuk tab RADIUS yang tidak terpakai dari `adminSetting.ejs`.
*   **Tampilan General Settings Lebih Rapi**:
    *   Menambahkan prefix `'mikrotik'` dan `'radius'` ke array `hiddenFields` pada `adminSetting.ejs` agar semua parameter konfigurasi MikroTik/RADIUS disembunyikan secara dinamis dari menu Pengaturan Umum.

## 3. Perbaikan Kegagalan Hapus Sesi WhatsApp (Windows File Lock Fix)

*   **Tindakan Self-Healing Sesi WhatsApp**:
    *   Memperbarui fungsi `deleteWhatsAppSession()` di `config/whatsapp.js` untuk mengatasi error `EPERM` / `EBUSY` (Access is denied) pada server bersistem operasi Windows.
    *   Proses hapus sesi sekarang akan memotong (truncate) isi file target utama `creds.json` menjadi objek kosong `{}` terlebih dahulu apabila proses hapus file diblokir oleh OS.
    *   Menambahkan error catch pada iterasi folder session secara modular agar kegagalan penghapusan folder rekursif tidak menghentikan flow pembuatan session QR yang baru.

## 4. Optimasi Performa Halaman Keuangan (Fix Lag / Lambat `/expenses`)

*   **Default Range Tanggal Otomatis**:
    *   Mengatur default `start_date` dan `end_date` pada halaman pengeluaran (`/admin/finance/expenses`) dan pemasukan lain (`/admin/finance/other-incomes`) ke **bulan berjalan** (tanggal 1 hingga hari ini) jika pengguna pertama kali memuat halaman. Hal ini mencegah query memuat seluruh database sejarah transaksi yang sangat besar secara bersamaan ke client-side.
    *   Pengguna tetap dapat melihat seluruh data (all-time) dengan mudah hanya dengan mengosongkan kolom tanggal filter dan mengklik "Terapkan Filter".
*   **Pembuatan Indeks Database Baru**:
    *   Menambahkan file migrasi `migrations/2026-07-04-add-financial-indexes.sql` yang secara otomatis membuat indeks pada kolom tanggal kunci:
        *   `idx_expenses_date` pada tabel `expenses(expense_date)`
        *   `idx_other_incomes_date` pada tabel `other_incomes(income_date)`
        *   `idx_transactions_timestamp` pada tabel `transactions(timestamp)`
    *   Penambahan indeks ini mempercepat performa sorting (`ORDER BY DESC`) dan query filter tanggal secara signifikan pada SQLite.

