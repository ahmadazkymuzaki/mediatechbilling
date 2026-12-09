# Admin Filter Redesign — Komponen Filter Collapsible

## Komponen
| Bagian | File | Keterangan |
|---|---|---|
| Perilaku | `public/js/admin-filter-panel.js` (`window.AdmFilter`) | Buka/tutup panel, hitung filter aktif, chip filter aktif + tombol hapus per chip. **Tidak menyimpan state** dan tidak mengubah nilai kecuali saat chip dihapus (mengembalikan ke default HTML). |
| Gaya | `public/css/admin-style.css` (blok "ADMIN DATA COMPONENTS") | `.adm-kpis/.adm-kpi` (KPI ringkas), `.adm-panel`, `.adm-toolbar`, `.adm-search`, `.adm-filter-*`, `.adm-chip`. |
| Contoh | `views/admin/finance/invoices.ejs` | Implementasi pertama. |

## Markup
```html
<div class="adm-panel" data-adm-filter>            <!-- data-adm-filter="open" = default terbuka -->
  <div class="adm-toolbar">
    <div class="adm-search"><i class="bi bi-search"></i><input type="search" class="form-control"></div>
    <button type="button" class="btn btn-outline-secondary adm-filter-toggle" data-adm-filter-toggle aria-expanded="false" aria-controls="ID">
      <i class="bi bi-funnel"></i><span data-adm-filter-label>Tampilkan Filter</span><span class="adm-filter-count" data-adm-filter-count hidden>0</span>
    </button>
    <button type="button" class="btn btn-light border" data-adm-filter-reset onclick="resetFilters()">Reset</button>
  </div>
  <div class="adm-chips" data-adm-filter-chips hidden></div>
  <div class="adm-filter-panel" id="ID" data-adm-filter-panel>
    <div class="adm-filter-grid"><div class="adm-field"><label>Status</label><select …></select></div> …</div>
  </div>
  <div class="table-responsive"> …tabel… </div>
</div>
```
- Nama chip diambil dari `<label>` di `.adm-field`, atau `data-label` pada kontrol (mis. bulan/tahun).
- "Aktif" = nilai sekarang ≠ nilai default markup (`defaultSelected` / `defaultValue`). Multi-select aktif bila ada yang dipilih.
- Handler reset, submit, AJAX, penyimpanan filter (localStorage `invoice_filters`) tetap milik halaman — komponen hanya mengamati.
- Untuk 1–3 filter sederhana, tidak perlu komponen ini (tampilkan langsung).

## Tagihan Finance (`/admin/finance/invoices`)
- 12 filter existing dipertahankan seluruhnya (id & logika tidak diubah): status, bulan, tahun, area (multi, select2), kolektor, dikonfirmasi oleh, dari/sampai tanggal, konfirmasi dari/sampai, status pelanggan, tunggakan.
- Default **collapsed**; toolbar: cari (memanggil `table.search()` DataTables yang sama, debounce 350 ms) · Tampilkan/Sembunyikan Filter (+jumlah aktif) · Reset (memakai `resetFilters()` lama, kini juga mengosongkan kolom cari).
- KPI: 3 kartu besar + grafik 250px → 4 tile ringkas sebaris (grafik doughnut kecil dengan legenda di kanan). Kartu filter + kartu tabel digabung menjadi satu panel; tabel tidak lagi punya padding ganda.
- Header: tombol Export Excel/ZIP/PDF digabung ke dropdown "Ekspor" (fungsi `exportExcel/exportZIP/exportPDF` tidak diubah).

## Hasil uji (harness offline — bukan aplikasi produksi)
Diuji di Browser pane dengan render EJS offline (data kosong, API tidak ada):
- Panel collapsed secara default; klik toggle membuka (label → "Sembunyikan Filter"), menutup kembali.
- Mengisi status & tanggal → hitungan aktif = 2, chip tampil; menutup panel **tidak** mengubah nilai (tetap `Lunas|2026-12-01`), hitungan tetap 2.
- Hapus chip mengembalikan select ke default dan chip hilang.
- 375 px: tidak ada overflow horizontal (scrollWidth = clientWidth), cari satu baris penuh, grid filter 2 kolom; 1440 px: tidak overflow.
**Belum diuji:** hasil AJAX nyata (filter → data tabel), pagination/sorting, export, modal CRUD, dan reset dengan data server — butuh aplikasi berjalan dengan DB.

## Catatan penerapan di halaman lain
- Default "reset" mengikuti markup: pada halaman yang merender nilai filter dari server (`billing/invoices`, `finance/expenses`), nilai bawaan server dianggap default sehingga tidak dihitung sebagai filter aktif; filter yang dipulihkan dari localStorage/state halaman dihitung aktif dan muncul sebagai chip.
- `customers/customers`: komponen dipasang pada card yang ada (toggle di header card); kolom cari DataTables tidak dipindah.
- `finance/expenses`: tombol "Terapkan Filter" dan `onchange="applyFilter()"` lama dipertahankan; tombol Reset pindah ke toolbar (tetap memanggil `resetFilters()`).
- Uji (harness offline, 375 & 1280 px): toggle, hitungan, chip, tanpa overflow — lolos untuk 5 halaman filter. Alur AJAX/data nyata belum diuji.

## Atribut tambahan komponen (tahap 3)
- `data-adm-defaults="empty"` (root): nilai kosong/opsi pertama dianggap default — untuk halaman yang merender nilai filter dari server/query string.
- `data-adm-submit` (root/form): setelah chip dihapus atau Reset, form di-submit (`requestSubmit`). Dipakai di FCM (handler submit lama).
- `data-adm-filter-clear` (tombol): mengembalikan semua kontrol panel + kolom cari ke default.
- `data-adm-ignore` (kontrol): tidak dihitung sebagai filter (mis. dropdown urutan).
Diuji offline pada 375/1280 px: collector-verifications (2 filter → 2 chip benar) dan FCM Devices (Role aktif, Urutkan diabaikan, Reset → 0).
