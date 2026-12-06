# Changelog — 2026-06-01

## Session: Deferred Carryover Settlement UI & Status Badge Integration

**Tanggal:** 01 Juni 2026  
**Dikerjakan oleh:** Antigravity AI Assistant  
**Tipe:** Feature UI/UX Implementation

---

## Ringkasan Perubahan

Kami mengimplementasikan penyelarasan antarmuka (UI/UX) penuh untuk status tagihan baru `'carried_over'` (Dipindahkan). Tagihan bulan lalu yang memiliki sisa tunggakan tidak langsung ditandai sebagai Lunas, melainkan diberi status `'carried_over'` dan hanya akan dilunasi otomatis ketika tagihan baru bulan berjalan dibayar lunas. Perubahan ini tersebar di 6 file template EJS baik untuk portal Admin maupun portal Pelanggan (Customer).

---

## Rincian Perubahan per File

### 1. [`views/admin/billing/invoice-detail.ejs`](file:///d:/Billing-fix%20-%20Copy%20%283%29/views/admin/billing/invoice-detail.ejs)
- **Status Badge:** Menambahkan badge abu-abu `"Dipindahkan"` untuk status `'carried_over'` dan badge biru info `"Cicilan"` untuk status `'partial'` / `'partially_paid'`.
- **Aksi Pembayaran:** Menonaktifkan input pembayaran manual serta pembuatan link pembayaran online (Midtrans/Xendit) jika tagihan berstatus `'carried_over'`, digantikan dengan kotak informasi penjelas (slate info card).

### 2. [`views/admin/billing/dashboard.ejs`](file:///d:/Billing-fix%20-%20Copy%20%283%29/views/admin/billing/dashboard.ejs)
- **Tabel Tagihan Terbaru:** Menambahkan logika penampilan badge status `"Dipindahkan"` (`carried_over`) dan `"Cicilan"` (`partial`/`partially_paid`).

### 3. [`views/admin/billing/invoice-list.ejs`](file:///d:/Billing-fix%20-%20Copy%20%283%29/views/admin/billing/invoice-list.ejs)
- **Tabel List Tagihan:** Memperbaiki rendering badge untuk status `'partial'` / `'partially_paid'` agar di-render konsisten menggunakan badge `"Cicilan"` berwarna biru info.

### 4. [`views/admin/billing/invoice-print.ejs`](file:///d:/Billing-fix%20-%20Copy%20%283%29/views/admin/billing/invoice-print.ejs)
- **Cetak Invoice Admin:** Menambahkan styling class `.badge-carried-over` dan menampilkan badge `"Dipindahkan"` pada cetakan invoice fisik.

### 5. [`views/customer/billing/invoices.ejs`](file:///d:/Billing-fix%20-%20Copy%20%283%29/views/customer/billing/invoices.ejs)
- **Daftar Tagihan Pelanggan:** Menambahkan badge status `"DIPINDAHKAN"` (abu-abu) dan `"CICILAN"` (biru).
- **Warning Segera Bayar:** Menghindari efek kedip "Segera Bayar" jika status tagihan sudah dipindahkan ke invoice bulan berjalan.

### 6. [`views/customer/billing/invoice-detail.ejs`](file:///d:/Billing-fix%20-%20Copy%20%283%29/views/customer/billing/invoice-detail.ejs)
- **Detail Tagihan Pelanggan PWA:** Menambahkan status badge dan menonaktifkan pembuat link pembayaran online jika statusnya `'carried_over'`. Menampilkan instruksi bahwa pelanggan cukup melunasi tagihan terbaru yang telah mencakup arrears tersebut.

### 7. [`views/customer/billing/invoice-print.ejs`](file:///d:/Billing-fix%20-%20Copy%20%283%29/views/customer/billing/invoice-print.ejs)
- **Cetak Invoice Pelanggan:** Menambahkan styling CSS `.badge-carried-over` dan menampilkan badge `"Dipindahkan"` yang serasi pada cetakan invoice dari portal PWA pelanggan.

---

## Verifikasi
Semua file template EJS telah divalidasi struktur tag EJS-nya untuk menjamin tidak ada error sintaks saat halaman dimuat.
