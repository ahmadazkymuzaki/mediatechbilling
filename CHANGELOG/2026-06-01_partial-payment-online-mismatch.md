# Changelog — 2026-06-01

## Session: Fix Online Payment Amount Mismatch for Partial Invoices

**Tanggal:** 01 Juni 2026  
**Dikerjakan oleh:** Antigravity AI Assistant  
**Tipe:** Bug Fix / Feature Alignment

---

## Masalah

Ketika seorang pelanggan melakukan pembayaran cicilan/sebagian (misalnya membayar Rp 50.000 dari total tagihan Rp 165.000), status invoice di database berubah menjadi `'partial'` dengan `amount_paid = 50000` (sisa tagihan Rp 115.000). 

Namun, ketika pelanggan tersebut masuk ke Portal PWA untuk melunasi sisa tagihan secara online (menggunakan Midtrans/Xendit/Tripay):
1. Tampilan antarmuka (UI) menampilkan sisa tagihan yang benar (Rp 115.000).
2. Tetapi saat tombol pembayaran online ditekan, backend mengirimkan nominal tagihan penuh (`invoice.amount` yaitu Rp 165.000) ke payment gateway. Akibatnya, link pembayaran yang terbentuk menagih nominal penuh semula, yang menyebabkan double-billing pada porsi yang sudah dibayarkan.

---

## Solusi / Perubahan

Kami menyelaraskan alur pembuatan pembayaran online agar hanya menagih sisa tagihan riil yang belum terbayar:

**File:** [`config/billing.js`](file:///d:/Billing-fix%20-%20Copy%20%283%29/config/billing.js)

1. **`createOnlinePayment` & `createOnlinePaymentWithMethod`**:
   - Menambahkan kalkulasi sisa saldo riil:  
     `const remainingAmount = Number(invoice.amount) - Number(invoice.discount || 0) - Number(invoice.amount_paid || 0);`
   - Mengubah properti `amount` yang dikirim ke modul integrasi payment gateway (`paymentData.amount`) dari `invoice.amount` menjadi `remainingAmount`.
   - Mengubah pencatatan log transaksi pending di tabel `payment_gateway_transactions` agar mencatat nominal `remainingAmount` secara akurat.

---

## Hasil Akhir

- **Pembayaran Parsial Pertama (misal Rp 50.000 via manual/admin)**: Invoice berubah status menjadi `'partial'`, sisa tagihan Rp 115.000.
- **Pelunasan Online Kedua (via PWA pelanggan)**: Link pembayaran online (Midtrans/Xendit) yang terbentuk akan menagih nominal tepat Rp 115.000.
- **Webhook Callback (Sukses)**: Ketika pembayaran online Rp 115.000 sukses, callback akan memanggil `updateInvoiceStatus(..., 'paid')` yang otomatis menutup tagihan tersebut secara lunas (`status = 'paid'`, `amount_paid = 165000`) dan mencatatkan kas masuk tambahan Rp 115.000 secara rapi di database.
