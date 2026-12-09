# Admin UI Modernization — Laporan (status sementara)

Tanggal: 2026-12-09. Status keseluruhan: **IN PROGRESS** — belum seluruh halaman dikerjakan.

## Selesai
1. **Audit** — `docs/ADMIN_COMPONENT_AUDIT.md`: 146 view Admin diinventaris (route, jumlah card/tabel/filter, rekomendasi) secara otomatis. Heuristik regex, bukan peninjauan manual per halaman: 1 REDESIGNED, 16 NEEDS REDESIGN, sisanya NOT CHECKED.
2. **Komponen reusable** — KPI ringkas, toolbar data, filter collapsible dengan hitungan + chip aktif (`admin-filter-panel.js` + blok CSS di `admin-style.css`). Lihat `docs/ADMIN_FILTER_REDESIGN.md`.
3. **Tagihan Finance** — contoh implementasi pertama (filter collapsible, KPI+grafik ringkas, tabel mendapat ruang, ekspor jadi dropdown).
3a. **Diterapkan ke halaman lain (tahap 2):** Invoice Center `billing/invoices` (12 filter, KPI+grafik ringkas, toolbar+aksi digabung); Daftar Invoice `billing/invoice-list` (6 filter); Pengeluaran `finance/expenses` (7 filter + pilihan periode cepat di dalam panel, grafik 260→170px; tombol "Terapkan Filter" dipertahankan); Database Customer `customers/customers` (5 filter, pencarian DataTables dibiarkan di tempatnya karena kode lain membacanya); Paket Layanan `layanan/packages/index` (tabel tetap, baris mobile menjadi grid 2 kolom ±40% lebih pendek).
3c. **Tahap 3:** Verifikasi Setoran Kolektor `finance/collector-verifications` (4 filter + cari; filter AJAX lama dipertahankan, tanggal kini ikut auto-apply seperti select); FCM Management `monitoring-center/fcm-management` (dua form: Devices 5 filter, Logs 5 filter; dropdown "Urutkan" tidak dihitung sebagai filter; tombol Reset baru mengosongkan filter lalu submit).
3d. **Keputusan:** halaman dengan 1–3 filter (`finance/cash-book`, `finance/transactions`, `finance/collector-reports`, `finance/other-incomes`) sengaja **tidak** diubah sesuai aturan "1–3 filter boleh tampil langsung". `finance/cashflow` dan `finance/gold` tidak punya panel filter (gold memakai tombol kategori) sehingga tidak relevan.
3e. **Tinjauan halaman sisa (tahap 4):** seluruh 146 view diklasifikasi ulang di `ADMIN_COMPONENT_AUDIT.md` (heuristik card diperbaiki — versi sebelumnya salah hitung). Hanya halaman dengan ≥4 filter yang diberi filter collapsible (sudah semua dikerjakan); halaman dengan ≤3 filter dibiarkan inline sesuai standar.
3f. **KPI ringkas global:** `.main-content .stat-card` (admin-style.css) memadatkan ±36 halaman yang punya `.stat-card` sendiri: padding kecil, tanpa blur/hover-lift, ikon 2.4rem sejajar dengan teks (tinggi ±55–100px dari ±120px). Diuji tidak ada overflow pada 375/768px untuk 25 halaman; tampilan dibandingkan hanya lewat ukuran, belum visual per halaman.
3g. **`billing/monthly-summary` didesain ulang:** riwayat bulanan yang tadinya satu card per bulan berisi 8 stat-item bersarang kini satu tabel (satu baris per bulan: pelanggan, tagihan, voucher, revenue, tunggakan, total, % lunas, tombol regenerasi). Tombol regenerasi (`generateSummaryForMonth`) dan data tidak diubah. Diuji dengan fragmen EJS data contoh pada 375/768/1280/1440px: tanpa overflow halaman; di ≈1024px tabel bisa digeser horizontal. Grafik dan KPI bagian atas halaman tidak diubah. `billing/mobile-collector` tidak dapat dirender offline.
3b. **Global:** baris tabel mobile (`.table-custom`) dibuat lebih ringkas di semua halaman Admin (tanpa shadow/blur, padding lebih kecil).
4. Pekerjaan sebelumnya (belum di-commit): sistem layout/padding Admin global, sidebar baru, portal teknisi.

## Belum dikerjakan (jujur)
- Halaman berstatus NOT CHECKED (±83) belum dibuka satu per satu: detail/form, jaringan, pengaturan, HRIS, CMS, sistem. Heuristik tidak menemukan indikasi masalah card/filter, tetapi itu bukan pemeriksaan visual.
- Paket Layanan: tabel desktop tidak diubah (sudah tabel); layout mobile diverifikasi hanya dengan baris contoh (harness tidak punya data paket).
- Uji responsif 360–1920 untuk komponen baru di luar Tagihan Finance; uji regresi fungsional dengan aplikasi + DB nyata.
- Halaman pra-ada bermasalah: `settings/billing-settings.ejs` terpotong; include hilang di `network/devices`, `billing/payment-monitor`, `billing/mobile-collector`.

## File berubah pada tahap ini
`public/js/admin-filter-panel.js` (baru), `public/css/admin-style.css`, views: `finance/collector-verifications`, `monitoring-center/fcm-management`, `finance/invoices`, `billing/invoices`, `billing/invoice-list`, `finance/expenses`, `customers/customers`, `layanan/packages/index`, 3 dokumen di `docs/`.
Tidak ada perubahan database, route, API, permission, maupun logika bisnis.

## Addendum — Kartu statistik mobile (standar ringkas)

Masalah: banyak halaman punya override inline `@media` untuk `.stat-card` (min-height 130–140px, kolom, rata tengah, padding besar, sebagian `!important`), sehingga kartu KPI di mobile tinggi dan ikon/teks terpisah jauh (mis. Database Pelanggan, Overview Billing).

Perbaikan: satu blok `@media (max-width: 767.98px)` di `public/css/admin-style.css` (spesifisitas `.main-content .stat-card`) — kartu horizontal (ikon 2.1rem kiri, label+nilai kanan), rata kiri, padding `.7rem .8rem`, label 10px, nilai 17.6px; varian dengan pembungkus `.card-body` ikut dirapikan; kartu ganjil terakhir di grid 2 kolom dibuat selebar penuh.

Hasil ukur (harness, 375px, 41 halaman ber-stat-card): tinggi kartu dari ~105–145px menjadi ~44–70px (kartu dengan subteks/ikon samping 51–93px), tanpa overflow horizontal. Desktop tidak berubah. Belum diuji dengan data nyata di aplikasi.

## Addendum 2 — KPI `.adm-kpi` mobile & tombol export DataTables

- **Angka KPI pecah baris** (Daftar Tagihan / Finance Invoices): `.adm-kpi-value` memakai `overflow-wrap:anywhere` sehingga "Rp 283.435.000" terpotong per karakter. Di mobile kini grid 2 kolom, nilai 15.7px `nowrap`, label satu baris. Diuji dengan nilai `Rp 1.283.435.000` di 10+ halaman ber-KPI: tidak ada yang meluap atau pecah baris.
- **Tombol Excel/Migrasi/PDF/Print abu-abu** (Database Pelanggan dan halaman lain): `buttons.bootstrap5` menambahkan `.btn-secondary` bersama `.btn-outline-*` sehingga latar abu-abu menimpa varian outline. `admin-style.css` mengembalikan gaya outline semantik (hijau/kuning/merah/cyan) dan di mobile menatanya sebagai grid 2×2 seragam.
