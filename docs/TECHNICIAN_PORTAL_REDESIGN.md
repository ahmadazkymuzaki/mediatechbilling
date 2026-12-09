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

---

## 6. Putaran 2 — penyelesaian halaman yang tertinggal

Inventaris lengkap (route → view → status) ada di [TECHNICIAN_REDESIGN_TRACKER.md](TECHNICIAN_REDESIGN_TRACKER.md): 20 halaman aktif.

### Ditemukan dan diperbaiki
1. **Laporan Gangguan (daftar)** — `GET /technician/troubletickets` merender `views/admin/customers/troubleTechnician.ejs`, view bergaya lama (top bar sendiri, radius 20px, 297 baris CSS inline, tanpa `technician-portal.css`). Ditulis ulang dengan partial portal dan komponen `tp-*`. Pencarian, filter status/kategori, reset, tautan detail dan WhatsApp dipertahankan; ditambah state "tidak ada tiket yang cocok". Logika filter diuji di harness: filter status → 1 baris, pencarian tanpa hasil → pesan kosong tampil, reset → 4 baris. Skrip `jquery` dan `admin-main.js` yang tidak dipakai halaman ini dilepas.
2. **Topbar tidak seragam** — 9 halaman (`installations`, `customers`, `trouble-detail`, `settings`, `monitoring`, `odp`, `mapping`, `pppoe_active`, `all-onus`) memakai markup `<header class="top-bar">` sendiri. Semuanya diganti dengan partial `technician/partials/topbar` (judul halaman, tombol kembali di detail tiket/pengaturan, lonceng notifikasi dan avatar). Tidak ada JS yang mereferensikan header lama.
3. **Komponen reusable baru** di `technician-portal.css`: `.tp-stats-grid--4`, `.tp-filter` (bar pencarian + filter), selain `.tp-table-stack` dan `.tp-job-*` dari putaran 1.

### File yang dimodifikasi (putaran 2)
`views/admin/customers/troubleTechnician.ejs`, `public/css/technician-portal.css`, dan 9 view teknisi di atas (hanya penggantian blok header).

### Hasil verifikasi (harness offline, 20 halaman)
- Dirender tanpa error EJS.
- Pemeriksaan ketat elemen di luar viewport (selain wadah scroll yang sah) pada **375, 430, 768, 1280, dan 1440 px**: tidak ada overflow pada 18 halaman utama. Presensi dan Riwayat Presensi dicek visual pada 375 px.
- Screenshot diperiksa untuk halaman berstatus VERIFIED di tracker.

### Yang BELUM selesai / belum terverifikasi — jadi redesign ini belum 100%
- Sekitar 2.000 baris `<style>` inline masih tersisa di ±14 view, termasuk aturan `.top-bar` lama yang kini tidak terpakai di 9 halaman. Halaman tampil konsisten karena ditimpa `technician-portal.css`, tetapi sumber CSS belum dibersihkan.
- Halaman `customers`, `monitoring`, `odp`, `collectors`, `trouble-claim` berstatus REDESIGNED (belum diperiksa screenshot satu per satu).
- Interaksi yang butuh backend/perangkat belum diuji: submit form, upload dokumentasi/KTP, modal pemuat data, DataTables, kamera dan GPS presensi, konsol browser pada aplikasi hidup.
- Tampilan kartu stat di Tiket Instalasi masih memakai warna latar pastel bawaan view.
- Lint/build: tidak tersedia (tidak ada konfigurasi ESLint, tidak ada proses build).
