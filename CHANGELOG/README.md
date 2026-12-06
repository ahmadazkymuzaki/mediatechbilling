# CHANGELOG — Billing System

Folder ini berisi catatan semua perubahan (bug fix, fitur baru, peningkatan) yang dilakukan
pada sistem billing, diurutkan berdasarkan tanggal.

## Format Nama File

```
YYYY-MM-DD_deskripsi-singkat.md
```

## Daftar Perubahan

| Tanggal | File | Ringkasan |
|---------|------|-----------|
| 2026-08-31 | [2026-08-31_expense-management-commissions-and-exports.md](./2026-08-31_expense-management-commissions-and-exports.md) | Otomatisasi Komisi Kolektor & Sinkronisasi Historis, Kategori "Bandwidth / Internet" & Edit Kategori, Fix Route Statis Bukti Nota (404 Modal Fix), serta Export PDF (5 Kolom Rapih) & Excel Terfilter |
| 2026-07-13 | [2026-07-13_monthly-summary-ui-and-excel-export-updates.md](./2026-07-13_monthly-summary-ui-and-excel-export-updates.md) | Polishing UI Monthly Summary (Dropdown contrast & Growth badges), Pivot Excel sheet "Analisis Per Pelanggan", dan Fix Bug Validasi Duplikat Approval |
| 2026-07-04 | [2026-07-04_customer-registration-and-router-cleanups.md](./2026-07-04_customer-registration-and-router-cleanups.md) | Indikator Status & Log Detail Registrasi Pelanggan, Opsi Default Auth Mode di Manajemen Router, & Fix Windows File Lock Hapus Sesi WhatsApp |
| 2026-07-03 | [2026-07-03_mikrotik-rest-api-and-cache-tables.md](./2026-07-03_mikrotik-rest-api-and-cache-tables.md) | Opsi Koneksi MikroTik REST API (v7+) & Pembuatan Migrasi Database SQLite untuk Cache Tables |
| 2026-07-02 | [2026-07-02_dashboard-metrics-and-visualisation-prep.md](./2026-07-02_dashboard-metrics-and-visualisation-prep.md) | Insight Dashboard Utama, Ekspor Excel Multi-Sheet (Dukungan Tableau), & Fix Filter Keuangan (Buku Kas & Gateway) |
| 2026-06-01 | [2026-06-01_fix-auto-invoice-bugs.md](./2026-06-01_fix-auto-invoice-bugs.md) | Fix duplikasi auto-invoice (4 bug) + Penanganan partial payment carry-over (4 perubahan) |

---

> Setiap perubahan kode yang signifikan harus dicatat di sini dengan format yang konsisten.
