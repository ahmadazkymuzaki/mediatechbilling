# Peran & Hak Akses (Roles)

Sistem ini memiliki 4 level akses utama dengan fitur yang disesuaikan untuk kebutuhan masing-masing entitas dalam ekosistem ISP.

---

## 👑 1. Admin (Superuser)
Memiliki kendali penuh atas seluruh aspek aplikasi dan infrastruktur.
- **Dashboard**: Melihat grafik pendapatan harian, bulanan, dan status server.
- **Manajemen User (V2)**: Menambah/Menghapus Staf (Admin, Teknisi, Kolektor) melalui tabel `users` tunggal.
- **Multi-Router Support**: Mengelola banyak host MikroTik dalam satu dashboard (Add, Edit, Sync).
- **Maintenance**: Menjalankan migrasi database via `npm run migrate` dan backup data.

## 🛠️ 2. Teknisi
Fokus pada aspek lapangan dan pemeliharaan jaringan.
- **Dashboard Teknisi**: Melihat daftar tugas (SPK) pemasangan baru atau perbaikan gangguan.
- **Alat Diagnostik**: Cek redaman (RX Power) pelanggan secara mandiri via bot atau web.
- **Pendaftaran Lapangan**: Mendaftarkan pelanggan baru langsung di lokasi menggunakan bot (WhatsApp/Telegram).
- **Manajemen Material**: Mencatat penggunaan kabel dan port ODP.

## 💰 3. Kolektor
Ditugaskan khusus untuk manajemen penarikan tagihan tunai di lapangan.
- **Rute Tagihan**: Melihat daftar pelanggan yang belum bayar berdasarkan area terdekat.
- **Input Pembayaran**: Melakukan pencatatan pembayaran tunai di tempat.
- **Setoran**: Menyerahkan dana yang terkumpul ke Admin melalui fitur "Setor Kas" di dashboard kolektor.
- **Riwayat**: Melihat daftar tagihan yang berhasil ditarik hari ini.

## 👤 4. Pelanggan (Customer)
Antarmuka mandiri untuk pengguna akhir layanan internet.
- **Dashboard Mandiri**: Cek status langganan dan paket aktif.
- **Billing**: Melihat tagihan berjalan dan riwayat pembayaran.
- **Lapor Gangguan**: Membuat tiket komplain secara mandiri.
- **Keamanan**: Login menggunakan verifikasi WhatsApp OTP (tanpa perlu menghafal password).

---

## 🔐 Ringkasan Hak Akses

| Fitur | Admin | Teknisi | Kolektor | Pelanggan |
| :--- | :---: | :---: | :---: | :---: |
| Edit Harga Paket | ✅ | ❌ | ❌ | ❌ |
| Approve Registrasi | ✅ | ❌ | ❌ | ❌ |
| Kelola Multi-Router| ✅ | ❌ | ❌ | ❌ |
| Jalankan Migrasi DB| ✅ | ❌ | ❌ | ❌ |
| Input Biaya Operasional | ✅ | ✅ | ❌ | ❌ |
| Bayar Tagihan Lapangan | ✅ | ❌ | ✅ | ❌ |
| Cek Redaman OLT | ✅ | ✅ | ❌ | ❌ |
| Buat Tiket Gangguan | ✅ | ✅ | ✅ | ✅ |
| Hapus Data Pelanggan | ✅ | ❌ | ❌ | ❌ |
