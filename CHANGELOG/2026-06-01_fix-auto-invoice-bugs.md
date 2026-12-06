# Changelog — 2026-06-01

## Session: Fix Auto-Invoice Duplication & Partial Payment Carry-over

**Tanggal:** 01 Juni 2026  
**Dikerjakan oleh:** Antigravity AI Assistant  
**Tipe:** Bug Fix + Feature Enhancement

---

## [BUG FIX] Duplikasi Invoice saat Generate Ulang

### Masalah
Ketika admin men-klik tombol "Generate" di halaman `/admin/billing/auto-invoice` lebih dari sekali
untuk bulan yang sama, invoice menjadi terduplikasi (dobel). Penyebabnya ada 4 hal:

---

### Fix #1 — Root Cause: Date Object vs String Mismatch di SQLite BETWEEN

**File:** `config/scheduler.js`  
**Baris sebelumnya:** ~454  
**Severity:** 🔴 CRITICAL

**Masalah:**  
Fungsi `generateMonthlyInvoices()` mengirim JavaScript `Date object` ke query SQLite
`BETWEEN`. SQLite mengkonversinya ke format ISO penuh dengan timezone offset
(`"2026-05-31T17:00:00.000Z"`) sedangkan kolom `due_date` di DB berformat `"2026-06-25"`.
Perbandingan string ini menghasilkan false negative → invoice yang sudah ada tidak terdeteksi
→ invoice dibuat ulang → **duplikat**.

**Fix:**  
Konversi eksplisit ke string `YYYY-MM-DD` sebelum dikirim ke query.

```diff
- const existingInvoices = await billingManager.getInvoicesByCustomerAndDueDateRange(customer.username, startOfMonth, endOfMonth);
+ const startDateStr = `${targetDate.getFullYear()}-${String(targetDate.getMonth() + 1).padStart(2, '0')}-01`;
+ const endDateStr = `${targetDate.getFullYear()}-${String(targetDate.getMonth() + 1).padStart(2, '0')}-${String(endOfMonth.getDate()).padStart(2, '0')}`;
+ const existingInvoices = await billingManager.getInvoicesByCustomerAndDueDateRange(customer.username, startDateStr, endDateStr);
```

---

### Fix #2 — Statistik Halaman Menggunakan `created_at` bukan `due_date`

**File:** `routes/adminBilling.js`  
**Baris sebelumnya:** ~3205  
**Severity:** 🟡 MEDIUM

**Masalah:**  
Counter "Tagihan Ready" di halaman auto-invoice dihitung berdasarkan `created_at` (kapan invoice
dibuat), bukan `due_date` (bulan jatuh tempo). Ketika admin memilih bulan selain bulan berjalan,
angkanya salah → admin mengira ada yang belum di-generate → klik generate lagi → duplikat.

**Fix:**  
Query langsung ke DB menggunakan `strftime('%Y-%m', due_date)` yang akurat untuk bulan manapun.

```diff
- const allInvoices = await billingManager.getInvoices();
- const targetMonthInvoicesCount = allInvoices.filter(invoice => {
-     const invoiceDate = new Date(invoice.created_at);
-     return invoiceDate >= startOfMonth && invoiceDate <= endOfMonth;
- }).length;
+ const monthStr = `${year}-${String(month + 1).padStart(2, '0')}`;
+ const targetMonthInvoicesCount = await new Promise((resolve, reject) => {
+     const billingDb = require('../config/billing').db;
+     billingDb.get(`SELECT COUNT(*) as count FROM invoices WHERE strftime('%Y-%m', due_date) = ?`, [monthStr], (err, row) => {
+         if (err) reject(err); else resolve(row ? row.count : 0);
+     });
+ });
```

---

### Fix #3 — Route `POST /auto-invoice/settings` Terdefinisi Dua Kali

**File:** `routes/adminBilling.js`  
**Baris sebelumnya:** ~3396–3429  
**Severity:** 🟢 LOW

**Masalah:**  
Ada dua definisi route `router.post('/auto-invoice/settings', ...)`. Yang kedua adalah dead code
yang hanya memanggil `logger.info` tanpa menyimpan data apapun.

**Fix:**  
Hapus blok route duplikat (26 baris dihapus).

---

### Fix #4 — Race Condition: Tidak Ada Proteksi Concurrent Request

**File:** `routes/adminBilling.js`  
**Baris sebelumnya:** ~3302  
**Severity:** 🟡 MEDIUM

**Masalah:**  
Tidak ada mekanisme untuk mencegah dua request generate berjalan bersamaan (double-click tombol
atau dua tab browser yang klik generate secara bersamaan).

**Fix:**  
Tambah flag `isGeneratingInvoices` dengan pattern `try/finally` untuk memastikan lock selalu
dilepas meskipun terjadi error.

```javascript
let isGeneratingInvoices = false;

router.post('/auto-invoice/generate', async (req, res) => {
    if (isGeneratingInvoices) {
        return res.status(429).json({
            success: false,
            message: 'Proses generate sedang berjalan. Mohon tunggu hingga selesai sebelum generate ulang.'
        });
    }
    isGeneratingInvoices = true;
    try {
        // ... proses generate
    } finally {
        isGeneratingInvoices = false; // selalu dilepas, bahkan jika error
    }
});
```

---

## [FEATURE] Penanganan Partial Payment di Generate Invoice Bulanan

### Latar Belakang
Ketika pelanggan hanya membayar sebagian tagihan bulan lalu (misal bayar Rp 100.000 dari
tagihan Rp 165.000), generate invoice bulan ini harus:
1. Memasukkan kekurangan (Rp 65.000) ke tagihan bulan ini → ✅ sudah dilakukan sebelumnya
2. Menutup invoice lama yang partial agar tidak terhitung dua kali → ❌ belum ada
3. Menampilkan rincian yang transparan di invoice cetak → ❌ belum ada

---

### Fix #5 — Fungsi Baru `settlePartialInvoicesOnCarryover()`

**File:** `config/billing.js`  
**Posisi:** Setelah fungsi `settlePreviousInvoices()` (baris ~3350)  
**Severity:** 🔴 CRITICAL (mencegah double-count arrears)

**Perubahan:**  
Tambah fungsi baru yang menutup semua invoice lama berstatus `partial/partially_paid/unpaid/overdue`
setelah kekurangannya dicarryover ke invoice baru. Invoice lama di-zero-out dengan menambahkan
`discount` sebesar sisa balance dan statusnya diubah ke `paid` dengan catatan audit di `discount_note`.

```javascript
async settlePartialInvoicesOnCarryover(customerId, newInvoiceId, newInvoiceNumber) {
    // Cari semua invoice partial lama milik customer ini
    // Nol-kan sisa balance dengan discount
    // Set status = 'paid'
    // Catat: "Sisa Rp X dilunasi via Carry-over ke Invoice #INV-XXX"
}
```

**Hasil:**
- Invoice Mei (partial) → otomatis berubah ke `paid` setelah generate Juni
- `getCustomerArrears()` tidak akan menghitung dua kali di bulan berikutnya
- Riwayat tetap bisa diaudit melalui `discount_note`

---

### Fix #6 — Panggil `settlePartialInvoicesOnCarryover` di Scheduler

**File:** `config/scheduler.js`  
**Posisi:** Setelah `billingManager.createInvoice()` berhasil  
**Severity:** 🔴 CRITICAL

**Perubahan:**  
Setelah invoice baru berhasil dibuat dan `arrears > 0`, panggil fungsi settle secara otomatis.
Error pada settle bersifat non-fatal (hanya di-log) agar tidak menggagalkan proses generate utama.

```javascript
if (arrears > 0) {
    try {
        await billingManager.settlePartialInvoicesOnCarryover(
            customer.id, newInvoice.id, newInvoice.invoice_number
        );
    } catch (settleError) {
        logger.error(`[CARRY-OVER] Failed to settle:`, settleError);
    }
}
```

---

### Fix #7 — Tampilkan "Kekurangan Bulan Lalu" di Invoice Cetak A4

**File:** `views/admin/billing/invoice-print.ejs`  
**Baris sebelumnya:** ~367–400  
**Severity:** 🟡 UX IMPROVEMENT

**Perubahan:**  
Tambah baris "Kekurangan Bulan Lalu" di tfoot tabel invoice. Sebelumnya hanya ada satu baris
"Total Layanan" yang menggabungkan semuanya, sekarang breakdown menjadi transparan:

```
Total Layanan Bulan Ini    Rp 165.000
Kekurangan Bulan Lalu    + Rp  65.000   ← BARU
─────────────────────────────────────
Total Sisa Tagihan         Rp 230.000
```

Nilai "Total Layanan Bulan Ini" dihitung dari `base_amount × (1 + tax_rate)`, bukan dari
`amount` total (yang sudah include arrears).

---

### Fix #8 — Tampilkan Breakdown yang Sama di Admin Panel

**File:** `views/admin/billing/invoice-detail.ejs`  
**Baris sebelumnya:** ~173–201  
**Severity:** 🟡 UX IMPROVEMENT

**Perubahan:**  
Sama seperti Fix #7 — tambah baris "Kekurangan Bulan Lalu" di halaman detail invoice di panel
admin. Selain itu, perbaiki perhitungan "Sisa Tagihan" agar memperhitungkan `discount`:

```diff
- Rp <%= Math.round(parseFloat(invoice.amount) - parseFloat(invoice.amount_paid)).toLocaleString('id-ID') %>
+ Rp <%= Math.max(0, Math.round(parseFloat(invoice.amount) - (invoice.discount || 0) - parseFloat(invoice.amount_paid))).toLocaleString('id-ID') %>
```

---

## Ringkasan File yang Diubah

| No | File | Jenis Perubahan |
|----|------|-----------------|
| 1 | `config/scheduler.js` | Fix date string, tambah call carry-over settle |
| 2 | `config/billing.js` | Tambah fungsi `settlePartialInvoicesOnCarryover()` |
| 3 | `routes/adminBilling.js` | Fix statistik query, hapus route duplikat, tambah lock |
| 4 | `views/admin/billing/invoice-print.ejs` | Tambah baris arrears breakdown |
| 5 | `views/admin/billing/invoice-detail.ejs` | Tambah baris arrears breakdown + fix sisa calculation |

---

## Cara Verifikasi

1. **Test duplikasi:** Generate invoice bulan yang sama 2x → generate ke-2 harus return `0 created`
2. **Test double-click:** Klik Generate 2x cepat → request ke-2 harus ditolak dengan HTTP 429
3. **Test statistik:** Pilih bulan berbeda → counter akurat berdasarkan `due_date`
4. **Test carry-over:** Buat invoice partial → generate bulan berikut → invoice lama auto-close
5. **Test tampilan:** Invoice cetak harus tampilkan baris "Kekurangan Bulan Lalu" jika `arrears_amount > 0`
6. **Test anti double-count:** Setelah carry-over, `getCustomerArrears()` harus return `0`
