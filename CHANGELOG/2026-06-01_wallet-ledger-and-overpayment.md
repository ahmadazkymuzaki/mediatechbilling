# Changelog — 2026-06-01

## Session: Overpayment to Wallet Flow & Detailed Wallet Ledger

**Tanggal:** 01 Juni 2026  
**Dikerjakan oleh:** Antigravity AI Assistant  
**Tipe:** Feature Implementation + Accounting Audit Trail

---

## Ringkasan Perubahan

Kami mengimplementasikan alur penanganan kelebihan pembayaran (overpayment) ke dalam saldo pelanggan (wallet) serta pembukuan mutasi saldo yang rapi menggunakan tabel ledger terpisah (`wallet_ledger`). Hal ini mencegah terjadinya pencatatan kas ganda pada buku kas utama (`transactions`) sambil tetap menjaga riwayat audit yang transparan untuk setiap perubahan saldo (baik masuk, keluar, auto-pay, maupun penyesuaian manual).

---

## Rincian Teknis Perubahan per Komponen

### Komponen 1: Migrasi Database & Pondasi Model

**File:** [`config/billing.js`](file:///d:/Billing-fix%20-%20Copy%20%283%29/config/billing.js)  

1. **Skema Tabel Baru (`wallet_ledger`):**
   Membuat tabel ledger untuk mencatat setiap mutasi kredit/debit saldo pelanggan:
   ```sql
   CREATE TABLE IF NOT EXISTS wallet_ledger (
       id             INTEGER PRIMARY KEY AUTOINCREMENT,
       customer_id    INTEGER NOT NULL,
       type           TEXT NOT NULL CHECK (type IN ('credit', 'debit')),
       amount         DECIMAL(10,2) NOT NULL,
       balance_before DECIMAL(10,2) DEFAULT 0,
       balance_after  DECIMAL(10,2) DEFAULT 0,
       source         TEXT NOT NULL,
       reference_id   INTEGER,
       reference_type TEXT,
       notes          TEXT,
       admin_id       INTEGER,
       created_at     DATETIME DEFAULT (datetime('now', '+7 hours')),
       FOREIGN KEY (customer_id) REFERENCES customers(id) ON DELETE CASCADE
   )
   ```

2. **Integrasi Ledger pada Mutasi Wallet:**
   - **`applyWalletBalance(invoiceId)`**: Pembayaran otomatis tagihan dari saldo. Menambahkan catatan debit ke `wallet_ledger` dengan `source: 'invoice_payment'`.
   - **`adjustCustomerWallet(customerId, amount, notes, adminId, ...)`**: Penyesuaian saldo manual (Top Up / Tarik). Ditambahkan parameter `skipTransaction` agar ketika pencatatan uang masuk sudah dicatat sebagai pembayaran langsung, ledger mencatat mutasi saldo tanpa memicu pencatatan berulang di kas utama (`transactions`). Menambahkan log credit/debit ke `wallet_ledger`.
   - **`getWalletLedger(customerId)`**: Menambahkan helper query untuk mengambil riwayat pergerakan saldo per pelanggan dengan relasi nama admin yang bertugas.

---

### Komponen 2: Alur Pembayaran & Approval Konfirmasi (Kelebihan Bayar -> Saldo)

**File:** [`routes/adminBilling.js`](file:///d:/Billing-fix%20-%20Copy%20%283%29/routes/adminBilling.js) & [`config/billing.js`](file:///d:/Billing-fix%20-%20Copy%20%283%29/config/billing.js)

1. **`POST /payments` (Input Pembayaran Langsung):**
   - Menghitung sisa kewajiban (`debt = totalAmount - discount - alreadyPaid`).
   - Jika nominal bayar > `debt`, sistem melunasi invoice tersebut, lalu menghitung `overpayment = amount - debt`.
   - Kelebihan bayar otomatis dimasukkan ke saldo wallet pelanggan menggunakan `adjustCustomerWallet` dengan `skipTransaction = true` (mencegah double-counting kas masuk).
   - Jika pembayaran kurang dari `debt`, status invoice ditandai `partial` dan `amount_paid` diperbarui.

2. **`approvePaymentConfirmation(confirmationId, adminId)`:**
   - Logika serupa diterapkan pada persetujuan bukti transfer manual yang diunggah pelanggan.
   - Nominal bukti bayar yang disetujui jika melebihi sisa tagihan akan dialokasikan ke saldo wallet pelanggan, dan status invoice diubah menjadi `paid`.

---

### Komponen 3: Auto-Apply Wallet pada Scheduler Bulanan

**File:** [`config/scheduler.js`](file:///d:/Billing-fix%20-%20Copy%20%283%29/config/scheduler.js)

- Ketika scheduler membuat tagihan bulanan baru via `generateMonthlyInvoices()`, sistem langsung mengecek apakah pelanggan memiliki `wallet_balance > 0`.
- Jika ada saldo, sistem memanggil `applyWalletBalance(newInvoice.id)` secara asinkron agar tagihan baru tersebut langsung terpotong atau lunas otomatis dari saldo yang mereka miliki.

---

### Komponen 4: Halaman Admin Riwayat Saldo (Wallet Ledger)

**File:**  
- **Route:** `GET /admin/billing/customers/:id/wallet` di [`routes/adminBilling.js`](file:///d:/Billing-fix%20-%20Copy%20%283%29/routes/adminBilling.js)
- **View:** [`views/admin/customers/customer-wallet.ejs`](file:///d:/Billing-fix%20-%20Copy%20%283%29/views/admin/customers/customer-wallet.ejs)
- **Integrasi Detail:** [`views/admin/customers/customer-detail.ejs`](file:///d:/Billing-fix%20-%20Copy%20%283%29/views/admin/customers/customer-detail.ejs)

**Detail Fitur Halaman:**
- Menampilkan kartu status saldo saat ini.
- Tabel riwayat pergerakan saldo dengan detail kolom: Tanggal & Waktu, Tipe (Masuk/Keluar), Jumlah Mutasi, Saldo Sebelum, Saldo Sesudah, Sumber (overpayment, topup manual, dll), Keterangan Catatan, dan Nama Admin penanggung jawab.
- Dilengkapi dengan modal interaktif modern:
  - **Tambah Saldo (Top Up Manual)**
  - **Hapus/Tarik Saldo (Manual Deduction)**
- Diintegrasikan ke halaman detail pelanggan melalui tombol "Riwayat Saldo" dan klik langsung pada kartu statistik "Saldo Wallet".

---

### Komponen 5: Transparansi Cetak Invoice (Dibayar via Saldo)

**File:**  
- [`views/admin/billing/invoice-print.ejs`](file:///d:/Billing-fix%20-%20Copy%20%283%29/views/admin/billing/invoice-print.ejs)
- [`views/customer/billing/invoice-print.ejs`](file:///d:/Billing-fix%20-%20Copy%20%283%29/views/customer/billing/invoice-print.ejs)

- Jika invoice dibayar menggunakan metode `Wallet Balance`, baris pembayaran di tabel footer akan otomatis menampilkan keterangan **"Dibayar via Saldo"** alih-alih teks default "Sudah Dibayar".

---

## Cara Verifikasi

1. **Uji Coba Kelebihan Bayar (Manual):**
   - Cari tagihan unpaid (misal total Rp 165.000).
   - Input pembayaran sebesar Rp 300.000.
   - Verifikasi bahwa sisa tagihan menjadi Rp 0 (lunas), dan saldo wallet pelanggan bertambah sebesar Rp 135.000.
   - Periksa menu **Riwayat Saldo** di profil pelanggan untuk melihat baris mutasi `credit` (kelebihan bayar) senilai Rp 135.000.
   
2. **Uji Coba Pengurangan Saldo (Auto-scheduler):**
   - Pastikan pelanggan memiliki saldo (misal Rp 135.000).
   - Jalankan scheduler bulanan untuk generate invoice baru sebesar Rp 165.000.
   - Verifikasi bahwa saldo wallet berkurang menjadi Rp 0, dan `amount_paid` pada invoice baru terisi Rp 135.000 dengan status `partial` (atau `paid` jika saldo melebihi tagihan).
   - Periksa **Riwayat Saldo** untuk melihat baris mutasi `debit` (bayar tagihan) senilai Rp 135.000.
