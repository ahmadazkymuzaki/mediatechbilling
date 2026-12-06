# Changelog — 2026-07-08

Catatan perubahan sistem untuk stabilitas pencarian MikroTik, optimalisasi server-side tabel Keuangan (Expenses), otomatisasi pemulihan mandiri skema database (Self-Healing) Inventori, dan modernisasi desain UI Aset & Inventori.

---

## 1. Perbaikan Pencarian User PPPoE MikroTik (Server-Side DataTable)

*   **Penyaringan Server-Side Penuh**:
    *   Mengubah konfigurasi DataTable `#pppoeTable` pada [adminMikrotik.ejs](file:///d:/Billing-fix%20-%20Copy%20%283%29/views/admin/network/adminMikrotik.ejs) menjadi `serverSide: true` agar performa halaman tetap responsif meskipun data pelanggan berjumlah ribuan.
    *   Memperbarui route `/mikrotik/api/users` pada [adminMikrotik.js](file:///d:/Billing-fix%20-%20Copy%20%283%29/routes/adminMikrotik.js) untuk mengekstrak parameter filter pencarian dan sorting (pengurutan) secara dinamis, mendukung format parameter DataTables bersarang (`search.value`) maupun datar (`search[value]`).

## 2. Migrasi Server-Side DataTables Halaman Pengeluaran (Expenses)

*   **Endpoint dan Pagination Baru**:
    *   Menambahkan method `getExpensesPaginated` pada [financeService.js](file:///d:/Billing-fix%20-%20Copy%20%283%29/services/financeService.js) yang menangani pagination database SQLite secara langsung di backend, mendukung filter multi-kategori, pencarian kata kunci multi-kolom, dan sorting dinamis.
    *   Menambahkan route `/api/expenses-datalist` pada [adminFinance.js](file:///d:/Billing-fix%20-%20Copy%20%283%29/routes/adminFinance.js) untuk memproses permintaan AJAX dari client-side DataTables.
*   **Pembaruan Halaman Expenses**:
    *   Mengubah rendering statis EJS `safeExpenses.forEach` di `<tbody>` pada [expenses.ejs](file:///d:/Billing-fix%20-%20Copy%20%283%29/views/admin/finance/expenses.ejs) menjadi pemuatan asinkron via AJAX dengan `serverSide: true`.
    *   Memodifikasi fungsi client-side `editExpense(id)` di [expenses.ejs](file:///d:/Billing-fix%20-%20Copy%20%283%29/views/admin/finance/expenses.ejs) agar membaca data langsung dari cache internal DataTable (`table.rows().data()`) alih-alih data HTML statis awal, guna menghindari error jika item yang diedit berada di halaman pagination berikutnya.

## 3. Database Self-Healing pada Halaman Aset & Inventori (`/admin/inventory`)

*   **Koreksi Skema Otomatis (On-The-Fly)**:
    *   Mengatasi error `SQLITE_ERROR: no such column: price` dan `stock_quantity` saat memuat statistik dashboard inventori.
    *   Mengimplementasikan mekanisme *Self-Healing Schema* pada method `getDashboardStats()` di [inventoryService.js](file:///d:/Billing-fix%20-%20Copy%20%283%29/services/inventoryService.js). Jika query mendeteksi adanya kolom yang kurang di database lokal pelanggan (`data/billing.db`), sistem akan otomatis mendeteksi kolom mana saja yang tidak ada menggunakan perintah `PRAGMA table_info` dan menambahkannya secara dinamis menggunakan kueri `ALTER TABLE` saat halaman diakses.
    *   Menambahkan fungsi serupa `fixSchemaAnomalies` di [migrate.js](file:///d:/Billing-fix%20-%20Copy%20%283%29/database/migrate.js) agar database secara proaktif melengkapi kolom-kolom tabel `inventory_items` saat server pertama kali dijalankan.

## 4. Modernisasi UI & Perbaikan CSS Halaman Inventori

*   **Penyelarasan Kartu Statistik (Stats Card)**:
    *   Mengubah tata letak kartu statistik di halaman [index.ejs](file:///d:/Billing-fix%20-%20Copy%20%283%29/views/admin/inventory/index.ejs) menggunakan Flexbox Horizontal. Label teks dan nilainya kini tersusun tegak lurus (stacked) di sebelah kanan ikon, sehingga tidak lagi bertumpukan secara horizontal (cramped) pada resolusi layar yang berbeda.
*   **Modernisasi Dropdown & Tabel**:
    *   Merapikan pilihan dropdown filter Kategori dan Status menggunakan gaya rounded pill (`rounded-pill`) dan bayangan yang halus (`shadow-sm`).
    *   Mengintegrasikan desain tabel inventori menggunakan CSS kustom `.table-custom` agar memiliki tampilan baris renggang, hover lembut, badge status terpil (pill badge) transparan, dan pewarnaan modern yang konsisten dengan halaman dashboard/MikroTik lainnya.
    *   Menyesuaikan inisialisasi DataTables agar menggunakan lokalisasi bahasa Indonesia secara utuh dan memiliki kotak pencarian modern dengan placeholder.
