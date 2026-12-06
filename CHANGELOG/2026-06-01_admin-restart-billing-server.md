# Changelog — 2026-06-01

## Session: Manual Billing Server Restart from Admin Dashboard

**Tanggal:** 01 Juni 2026  
**Dikerjakan oleh:** Antigravity AI Assistant  
**Tipe:** Feature Implementation

---

## Deskripsi Fitur

Kami menambahkan tombol kontrol manual pada panel Admin untuk mematikan/me-restart service aplikasi billing MediaTech secara langsung dari dasbor web tanpa perlu login SSH/RDP ke server.

---

## Detail Perubahan Teknis

### 1. Antarmuka Pengguna (UI/UX)
**File:** [`views/admin/settings/update.ejs`](file:///d:/Billing-fix%20-%20Copy%20%283%29/views/admin/settings/update.ejs)
- **Server Control Card:** Menambahkan card baru berwarna merah premium `"Server Control"` di sebelah konsol monitor proses. Card ini memuat tombol `"Restart Billing Server"`.
- **Interaksi & Terminal Logs:**
  - Ketika tombol ditekan, admin dimintai konfirmasi.
  - Setelah dikonfirmasi, sistem mengirim POST request ke endpoint `/admin/update/restart` dan mencatat perkembangan status secara real-time pada monitor terminal web.
  - Menampilkan timer hitung mundur koneksi kembali (5 detik) sebelum me-reload halaman admin secara otomatis setelah server menyala kembali.

### 2. Router Endpoint (Backend)
**File:** [`routes/adminUpdate.js`](file:///d:/Billing-fix%20-%20Copy%20%283%29/routes/adminUpdate.js)
- Endpoint `POST /admin/update/restart` yang sebelumnya hanya dijalankan pasca-update otomatis, kini juga siap merespon trigger manual dari tombol admin. Endpoint ini memicu `process.exit(0)` dalam 2 detik agar process manager (PM2/Nodemon/systemd) secara otomatis mendeteksi matinya aplikasi dan me-restart program secara instan.

---

## Cara Penggunaan / Verifikasi
1. Masuk ke halaman **Admin** -> **System Update** (`/admin/update`).
2. Gulir ke bawah pada kolom kiri dan cari bagian **Server Control**.
3. Klik tombol **Restart Billing Server**.
4. Konfirmasi dialog box.
5. Perhatikan log monitor terminal kanan yang menampilkan hitung mundur proses koneksi ulang, lalu halaman akan memuat ulang secara otomatis.
