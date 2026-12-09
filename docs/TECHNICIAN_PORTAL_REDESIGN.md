# Redesign Portal Teknisi — MediaTech Digital

Dokumen ini mencatat kelanjutan redesign Portal Teknisi di atas pekerjaan sebelumnya
(commit `86df48b`, "Technician Portal redesign").

## 1. Kondisi awal (hasil inspeksi)

- Working tree bersih (hanya `CLAUDE.md` untracked). Pekerjaan Antigravity **sudah ter-commit** di `86df48b`; tidak ada perubahan yang belum di-commit dan tidak ada yang dikembalikan/ditimpa.
- Design system sudah ada: `public/css/technician-portal.css` (token `--tp-*`: navy, blue, neutral; selaras dengan Customer Portal), partial `topbar`, `sidebar_offcanvas` (sidebar berkelompok, tanpa scroll horizontal) dan `bottom_nav`.
- 17 view teknisi yang dirender oleh route sudah memakai `technician-portal.css`; login memakai `auth-unified.css`.

### Halaman yang sudah selesai sebelumnya
Login, Dashboard, Pengaturan/Profil, Notifikasi, Registrasi PSB, Riwayat Registrasi PSB, Tiket Instalasi, Laporan Gangguan (daftar/klaim/detail), Customer, Setoran, Monitoring, PPPoE Aktif, Index ONU, Mapping, ODP.

### Catatan cakupan
- **"Registrasi Teknisi"**: tidak ada pendaftaran mandiri teknisi (login via OTP WhatsApp untuk teknisi yang sudah dibuat Admin). Yang ada adalah **Registrasi PSB** (teknisi mendaftarkan pelanggan baru → status `PENDING_APPROVAL` → approval Admin). Alur dan halaman ini dipertahankan; tidak dibuat halaman baru.
- "Detail pekerjaan / pemeliharaan / upload foto" sudah tercakup di Tiket Instalasi, Detail Gangguan, dan form PSB (upload KTP/foto); tidak dibuat halaman baru.

## 2. Yang dikerjakan pada sesi ini

| Area | Perubahan |
|---|---|
| Dashboard | Bagian baru **"Pekerjaan Saya"**: hitungan Menunggu / Dikerjakan / Selesai dan 5 pekerjaan terbaru dengan badge status + prioritas (urut: belum selesai dulu, prioritas tinggi dulu). Ada empty state. Teks fallback "Belum tersedia" yang besar diganti `–`. |
| Tiket Instalasi | Kartu statistik dipadatkan (3 kolom di mobile, padding/ukuran font lebih kecil, tanpa shadow); tombol sukses tanpa gradient. |
| Penemuan Modem | Tidak lagi memuat `admin-style.css` (CSS admin lama). Tabel kini menjadi kartu di mobile. |
| Pengaturan, Mapping | Gradient dekoratif dihapus (diganti warna solid token). |
| Komponen reusable | `.tp-table-stack` (+ `data-label` pada `<td>`) = tabel → kartu di <768px; `.tp-job-*` untuk daftar pekerjaan dashboard. |

### File yang dimodifikasi
- `public/css/technician-portal.css` (komponen baru ditambahkan di akhir file)
- `views/technician/dashboard/dashboard.ejs`
- `views/technician/dashboard/settings.ejs`
- `views/technician/network/mapping.ejs`
- `views/technician/network/unconfigured.ejs`
- `views/technician/tickets/installations.ejs`
- `routes/technicianDashboard.js` — **perubahan backend kecil, additive & read-only**: `getTechnicianOperationalSummary` kini juga menjalankan 2 `SELECT` pada `installation_jobs` (hitungan per status dan 5 pekerjaan terbaru) untuk dashboard. Tidak ada perubahan schema, endpoint, auth, session, atau workflow. Perlu persetujuan Anda (lihat bagian 5).

## 3. Fitur yang dipertahankan
Semua route, nama field form, endpoint API, autentikasi (`technicianAuth`), alur approval PSB, upload dokumentasi, notifikasi, dan integrasi WhatsApp tidak diubah. Tombol "Register Hardware"/"Daftar" di Penemuan Modem tetap memakai handler dan URL yang sama.

## 4. Hasil pengujian

Metode: view dirender **offline** dengan EJS memakai data contoh (tanpa menjalankan aplikasi, tanpa menyentuh database/WhatsApp/MikroTik), lalu diperiksa di Browser pane.

- 18 view (termasuk login) dirender tanpa error EJS.
- Overflow horizontal pada lebar **375 px**: tidak ditemukan pada 18 halaman.
- Screenshot diperiksa: Dashboard (375 & 1280), Tiket Instalasi, Penemuan Modem (kosong & berisi), Detail Gangguan, Index ONU, PPPoE, Riwayat PSB, Registrasi PSB, Login (375).
- `node --check routes/technicianDashboard.js`: lolos.

- Overflow horizontal juga dicek pada **430, 768, dan 1440 px** (13 halaman utama): tidak ada overflow.
- Persetujuan ekstensi read-only `getTechnicianOperationalSummary` sudah diberikan pemilik proyek.

**Belum diverifikasi** (jujur): interaksi modal, dropdown, DataTables, upload, dan pengiriman form di aplikasi nyata; query baru dashboard terhadap server berjalan; konsol browser pada aplikasi nyata (di harness hanya ada 404 dari API yang memang tidak tersedia); lint/build (proyek tidak punya konfigurasi ESLint dan tidak ada proses build).

## 5. Masalah / pekerjaan tersisa
1. ~~Persetujuan ekstensi read-only `getTechnicianOperationalSummary`~~ — disetujui.
2. Sekitar 2.300 baris `<style>` inline masih ada di 14 view (terbesar: `customers`, `odp`, `mapping`, `monitoring`, `installations`) dengan variabel lama yang ditimpa lewat `!important` di `technician-portal.css`. Perlu dipindah ke CSS bersama secara bertahap, per halaman, dengan uji visual.
3. Topbar belum seragam: 9 halaman memakai header sendiri, bukan partial `topbar`.
4. File yatim (tidak dirender route mana pun, tidak dihapus tanpa persetujuan): `views/technician/tickets/registration_history.ejs` (berisi "Invalid Date" bila dirender), partial `mobile-navbar`, `technician-bottom-nav`, `technician-responsive-sidebar`.
5. `routes/technicianDashboard.js` mendefinisikan route yang sama dua kali (`/api/genieacs-stats`, `/api/customer-stats`, `/api/packages`, `/mobile/monitoring`, `/mobile/customers`); yang kedua tidak pernah tercapai. Bug/utang teknis backend — hanya dicatat.
6. Marker peta di `odp.ejs` masih memakai gradient (dinamis per status); dibiarkan karena bagian dari visual peta.
