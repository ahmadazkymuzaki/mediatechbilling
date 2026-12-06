# Changelog — 13 Juli 2026

## Ringkasan Perubahan
1. **Peningkatan UI & Desain Portal (Monthly Summary)**: Penampilan drop-down Month/Year selektor kontras tinggi, card KPIs/Metrics visual modis glassmorphic, dan indikator persentase pertumbuhan.
2. **Tabulasi Analisis Bulanan Pelanggan Excel (Sheet 4)**: Menambahkan sheet baru `"Analisis Per Pelanggan"` pada ekspor Excel untuk visualisasi pivot pendapatan terbayar runut waktu (kronologis) dan terurut abjad per nama pelanggan.
3. **Fix Bug Approval Pendaftaran Teknisi**: Menyelesaikan bug validasi duplikat pendaftaran yang memblokir approval admin dengan mengecualikan ID pendaftaran itu sendiri dari pengecekan DB.

---

## Rincian Perubahan

### 1. Modifikasi File Kode

#### [views/admin/billing/monthly-summary.ejs](file:///d:/Billing-fix%20-%20Copy%20%283%29/views/admin/billing/monthly-summary.ejs)
- Menambahkan style class CSS kustom untuk container kpi card dan select selector options (untuk dark & light mode).
- Mengintegrasikan indikator grafik persentase pertumbuhan menggunakan pill badge berwarna sesuai status growth rate.

#### [routes/adminBilling.js](file:///d:/Billing-fix%20-%20Copy%20%283%29/routes/adminBilling.js)
- **POST `/customers/register`**:
  - Mengambil/mendestruktur `pending_id` sejak awal parsing data parameter.
  - Memperbarui query validasi pengecekan duplikasi `username`, `phone`, dan `pppoe_username` dengan klausul `AND id != ?` jika pendaftaran berasal dari database pending.
- **GET `/export/monthly-summary.xlsx`**:
  - Menyisipkan worksheet `"Analisis Per Pelanggan"`.
  - Mengambil data total tagihan `is_paid` yang dipivot ke format kolom berbasis bulan (kronologis) dan baris berbasis nama pelanggan (alfabetis).
  - Menerapkan format visual (Header fill warna indigo, border tipis abu, serta format uang Rupiah `#,##0`).

---

## Verifikasi
- Struktur Excel pivot dikonfirmasi melalui program simulasi pembentukan lembar kerja, dan download server berjalan lancar pada port `8855`.
- Validasi bypass duplikasi pendaftar diuji menggunakan script query mock database; terbukti data input tidak lagi tumpang-tindih dengan record miliknya sendiri.
