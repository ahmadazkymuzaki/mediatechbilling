# Arsitektur Database

Sistem MediaTech Digital menggunakan **SQLite3** untuk penyimpanan data yang efisien dan portabel. Integritas data dijaga melalui relasi kunci tamu (*Foreign Keys*) dan manajemen transaksi.

---

## 📊 Tabel Utama & Relasi (V2.1)

### 1. `users` (Pengguna & Hak Akses) - *NEW*
Tabel tunggal untuk mengelola seluruh staf (Admin, Kolektor, Teknisi).
- **Fields**: `username`, `password` (Bcrypt), `role`, `is_active`.

### 2. `routers` (MikroTik) - *NEW*
Menyimpan banyak koneksi router MikroTik.
- **Fields**: `name`, `ip_address`, `username`, `password`, `is_active`.

### 3. `customers` (Pelanggan)
- **Fields Penting**: `id`, `router_id` (FK), `username`, `phone`, `package_id`, `status`.
- **Relasi**:
    - `router_id` ➔ `routers.id`
    - `package_id` ➔ `packages.id`

### 4. `packages` (Paket Layanan)
- **Fields Penting**: `name`, `speed`, `price`, `pppoe_profile`.

### 5. `invoices` (Tagihan)
- **Fields Penting**: `customer_id`, `invoice_number`, `amount`, `status` (unpaid/paid).

---

## 🚀 Migration & Seeding System
Project ini sekarang menggunakan sistem migrasi otomatis untuk mempermudah deployment:
1. **`database/schema.sql`**: Definisi skema tabel lengkap.
2. **`database/seed.sql`**: Data bawaan (Super Admin & Web Settings).
3. **`database/migrate.js`**: Script eksekutor.

Gunakan `npm run migrate` untuk inisialisasi awal.

### 6. `web_settings` (Pengaturan Aplikasi)
Tabel untuk menyimpan pengaturan umum aplikasi.
| Field | Tipe Data | Deskripsi |
|---|---|---|
| `app_name` | TEXT | Nama Aplikasi |
| `company_name` | TEXT | Nama Perusahaan |
| `logo_url` | TEXT | URL Gasket Logo |
| `is_bot_active` | INTEGER | Status Aktif Bot AI (0/1) |
| `ai_sop_prompt` | TEXT | Instruksi / Persona untuk AI (Mita) |

> [!NOTE]
> Database utama terletak di `database.sqlite` (Root) untuk versi terbaru.
> File legacy mungkin masih berada di `data/billing.db`.
