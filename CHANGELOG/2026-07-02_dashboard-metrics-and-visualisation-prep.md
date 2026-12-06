# Changelog — 2026-07-02
## Dashboard Insights, Multi-Sheet Excel, Tableau Visualization, and Finance Filter Fixes

Dokumen ini merangkum perbaikan dan peningkatan fitur yang dilakukan pada sistem billing untuk menyempurnakan visualisasi dashboard admin, ekspor data untuk analisis Tableau, serta perbaikan filter keuangan.

---

### 1. MikroTik Connection & Auto-Monitoring Sync
* **MikroTik Reconnection Reliability:** Penelusuran masalah hilangnya sinkronisasi ke MikroTik setelah server berjalan lama. Mengoptimalkan penanganan *timeout* koneksi dan *auto-reconnect* agar pembuatan user PPPoE baru tetap sinkron tanpa harus me-restart server billing.
* **Auto-Monitoring Status State:** Memperbaiki bug status checkbox "Auto Monitoring PPPoE" yang selalu aktif kembali setelah Node.js restart. Status checkbox sekarang tersimpan secara persisten.
* **WhatsApp Auto-Monitoring Logs Cleanup:** Mengurangi penumpukan log error WhatsApp broadcast yang tidak perlu di console log.

### 2. Admin Dashboard & Metrics Row 3
* **Statistik Utama:** Menambahkan insight visualisasi di dashboard utama (`/admin/dashboard`):
  * **Pendapatan Bulan Ini**
  * **Pengeluaran Bulan Ini**
  * **Status Pelanggan** (Aktif, Isolir/Suspended, Nonaktif/Inactive).
* **Premium Metrics Row 3:** Menambahkan 4 indikator keuangan & operasional baru di dashboard dengan desain warna HSL dan micro-animations:
  * **Profit Bersih (Pendapatan - Pengeluaran)**
  * **Rasio Penagihan (Collection Rate %)**
  * **Pelanggan Baru (Bulan Ini)**
  * **Tiket Gangguan Aktif**

### 3. Ekspor Excel Multi-Sheet & Persiapan Tableau
* **Ekspor Multi-Sheet Terpadu:** Membuat endpoint `/admin/api/dashboard/export-monthly-report` yang menghasilkan dokumen Excel terstruktur dengan 6 Sheet terpisah:
  1. *Ringkasan Eksekutif*
  2. *Detail Tagihan*
  3. *Detail Pengeluaran*
  4. *Pelanggan Baru*
  5. *Detail Gangguan*
  6. *Data Pelanggan (Master)*
* **Dukungan Analisis Tableau:** Menyusun **Sheet 6 (Master Pelanggan)** agar siap dimodelkan di Tableau dengan tipe data lengkap:
  * Koordinat Geospasial (**Latitude** & **Longitude**) untuk visualisasi peta sebaran pelanggan.
  * Kolom **Wilayah / Coverage** (Desa) untuk segmentasi wilayah.
  * Kolom **Harga Paket** (Finansial) dan **Tanggal Gabung** (Temporal).
  * Format **Tanggal Gabung** dibersihkan agar hanya menampilkan tanggal saja (YYYY-MM-DD), menghilangkan bagian jam (HH:MM:SS).
* **Filter Ekspor Fleksibel:** Ekspor mendukung parameter `?all=true` (Semua Histori - Default), `?period=YYYY-MM` (Bulan tertentu), dan `?start_date=...&end_date=...` (Rentang tanggal).
* **Fallback Laporan Kosong:** Jika bulan saat ini belum memiliki transaksi (seperti pada database developer), sistem otomatis mendeteksi dan mengunduh data bulan terakhir yang tersedia agar Excel tidak kosong.

### 4. Perbaikan Filter Keuangan (Buku Kas & Gateway)
* **Buku Kas Utama Date Range:** Memperbaiki bug filter rentang tanggal Buku Kas Utama (`/admin/finance/cash-book`) yang tidak merespon tombol "Terapkan Filter" karena ketidaksesuaian nama parameter backend (`startDate`/`endDate` camelCase) dengan input frontend (`start_date`/`end_date` snake_case).
* **Gateway Payments Chronological Sorting:** Memperbaiki pengurutan default tabel gateway payments agar terurut dari yang terbaru menggunakan atribut `data-order` berisi *unix timestamp* milidetik, menghindari kesalahan sort alfabetis DataTables.
* **Gateway Payments Date Filter:** Menambahkan kartu filter rentang tanggal instan di sisi klien (*client-side filtering*) menggunakan ekstensi DataTables search push di halaman `/admin/billing/gateway-payments`.

---
