# Changelog — 31 Agustus 2026

## Ringkasan Perubahan
1. **Otomatisasi Komisi Kolektor & Sinkronisasi Historis**: Integrasi otomatis pencatatan pengeluaran komisi saat setoran kolektor diverifikasi admin di `/admin/finance/collector-verifications`, penambahan filter komisi per kolektor, serta stat card statistik dinamis "Komisi Kolektor".
2. **Kategori "Bandwidth / Internet" & Edit Kategori Pengeluaran**: Penambahan opsi kategori `Bandwidth / Internet` pada filter, modal tambah, dan modal edit, serta kemampuan untuk mengubah kategori pengeluaran transaksi melalui modal edit.
3. **Perbaikan Tampilan Bukti Nota (Static Route Fix)**: Menambahkan rute statis `/public/uploads/expenses` di `app.js` yang mengarah ke `private_uploads/expenses` serta penanganan fallback URL pada fungsi `viewProof` JavaScript di `expenses.ejs`.
4. **Fitur Export PDF & Excel Terfilter**:
   - **Export PDF**: Pembuatan laporan PDF A4 rapih 5 kolom (`NO`, `TANGGAL`, `DESKRIPSI`, `KATEGORI`, `JUMLAH`), pembersihan karakter simbol glitch/emoji, serta penambahan baris rangkuman **TOTAL PENGELUARAN**.
   - **Export Excel**: Ekspor data terfilter presisi yang mengikuti seluruh kombinasi filter aktif beserta baris rangkuman total transaksi.

---

## Rincian Perubahan

### 1. Modifikasi File Kode

#### [app.js](file:///d:/Billing-fix%20-%20Copy%20%283%29/app.js)
- Menambahkan pemetaan rute statis:
  ```javascript
  app.use('/public/uploads/expenses', express.static(path.join(__dirname, 'private_uploads', 'expenses')));
  ```
  untuk melayani gambar bukti transaksi pengeluaran.

#### [routes/adminFinance.js](file:///d:/Billing-fix%20-%20Copy%20%283%29/routes/adminFinance.js)
- **POST `/collector-verifications/:id/approve`**: Menambahkan otomatisasi `INSERT INTO expenses` saat setoran kolektor disetujui.
- **GET `/expenses`**: Mengambil daftar kolektor aktif untuk mengisi dropdown filter komisi kolektor.
- **PUT `/api/expenses/:id`**: Memperbarui endpoint edit pengeluaran untuk mendukung perubahan kolom `category`.

#### [services/financeService.js](file:///d:/Billing-fix%20-%20Copy%20%283%29/services/financeService.js)
- **`getExpenses` & `getExpensesPaginated`**:
  - Menambahkan dukungan filter `collector_commission` (`exclude`, `all_commission`, `collector:<nama>`).
  - Menambahkan agregasi `commission_amount` pada `summarySql` untuk memasok data ke Stat Card komisi kolektor.

#### [views/admin/finance/expenses.ejs](file:///d:/Billing-fix%20-%20Copy%20%283%29/views/admin/finance/expenses.ejs)
- **UI Filter & Stat Cards**:
  - Menambahkan Stat Card ke-5: "Komisi Kolektor".
  - Menambahkan dropdown filter "Komisi Kolektor" dan opsi `Bandwidth / Internet` pada filter kategori.
- **Modal Tambah & Edit**:
  - Menambahkan opsi `Bandwidth / Internet` pada dropdown modal Tambah dan Edit.
  - Menambahkan field **Kategori** pada modal Edit Pengeluaran (`editExpense`).
- **Bukti Nota**:
  - Memperbarui handler `viewProof(filename)` dengan sanitasi URL dan fallback onerror.
- **Export PDF & Excel**:
  - Mengimpor library `jsPDF`, `jspdf-autotable`, dan `XLSX`.
  - Menambahkan tombol **Export PDF** (merah) dan **Export Excel** (hijau) di header.
  - Mengimplementasikan `getFilteredExpensesData()`, `exportPDF()`, dan `exportExcel()`.

#### [scripts/sync-missing-commission-expenses.js](file:///d:/Billing-fix%20-%20Copy%20%283%29/scripts/sync-missing-commission-expenses.js)
- Script utilitas untuk menyinkronkan data komisi kolektor historis yang terverifikasi ke tabel `expenses`.

---

## Verifikasi
- Pengujian interaktif dilakukan menggunakan browser agent untuk memverifikasi pencatatan komisi, filter komisi kolektor, edit kategori, pembukaan modal bukti nota, serta unduhan PDF & Excel terfilter.
