# Alur Kerja & Logika Bisnis (Workflows)

Dokumen ini menjelaskan detail operasional dari fitur-fitur utama sistem MediaTech Digital.

---

## 1. Alur Pendaftaran Pelanggan

### A. Registrasi Mandiri (Self-Service)
1.  **Form Input**: Calon pelanggan masuk ke halaman `/register` dan mengisi data (Nama, WA, Alamat, Paket).
2.  **Verifikasi OTP**: Sistem mengirimkan kode OTP 6-digit via WhatsApp menggunakan Baileys.
3.  **Status Pending**: Setelah OTP diverifikasi, data disimpan dengan status `pending_approval`. Pelanggan dapat login ke dashboard namun dalam status "Menunggu Persetujuan".
4.  **Admin Approval**: Admin memeriksa data di panel admin. Jika disetujui:
    - **Router Selection**: Sistem akan otomatis memilih router berdasarkan ketersediaan atau admin memilih secara manual dari daftar router yang terdaftar.
    - **MikroTik**: Sistem otomatis memanggil API MikroTik pada router yang dipilih untuk membuat *PPPoE Secret* atau *Hotspot User*.
    - **Invoicing**: Sistem membuat invoice biaya pemasangan pertama secara otomatis.
    - **Notifikasi**: Pelanggan menerima pesan WhatsApp bahwa akun telah aktif beserta detail login.

### B. Registrasi via Bot (WhatsApp/Telegram)
Admin atau teknisi dapat menggunakan perintah `!daftar` atau `/daftar` untuk mendaftarkan pelanggan baru secara cepat dengan mengunggah foto KTP, rumah, dan lokasi langsung dari lapangan.

---

## 2. Alur Finance & Akuntansi

### A. Siklus Penagihan (Invoicing)
- **Billing Day**: Setiap pelanggan memiliki tanggal tagihan (default: tanggal 15).
- **Auto-Generate**: Sistem secara otomatis men-generate invoice beberapa hari sebelum jatuh tempo.
- **Status Invoice**: `unpaid` (belum bayar), `paid` (lunas), `void` (dibatalkan/hangus).

### B. Manajemen Pembayaran & Kolektor (WhatsApp Integrated)
1.  **Field Entry**: Kolektor menerima pembayaran tunai di lapangan dan menginputnya melalui dashboard mobile `/collector/payment`. 
2.  **Submit Request**: Pembayaran disimpan dengan status `pending` (Menunggu Verifikasi) agar tidak terjadi manipulasi data tanpa persetujuan Admin.
3.  **WhatsApp Alert (Admin)**: Sistem otomatis mengirim pesan WhatsApp ke Admin:
    - *Format: "🔔 PEMBAYARAN BARU MENUNGGU VERIFIKASI - Kolektor: [Nama] - Pelanggan: [Nama] - Jumlah: Rp [Nominal]"*
4.  **Admin Verification**: Admin meninjau rincian (termasuk foto bukti nota jika ada) dan menekan tombol **Approve**.
5.  **Finalization & Receipt**: 
    - Invoice pelanggan berubah status menjadi `paid` (Lunas).
    - **WhatsApp Konfirmasi (Pelanggan)**: Sistem otomatis mengirim tanda terima digital kepada pelanggan via WhatsApp.
    - **Thermal Print**: Kolektor dapat mencetak struk fisik menggunakan printer bluetooth.
6.  **Setoran Kas (Remittance)**: Secara periodik, kolektor menyetorkan akumulasi uang fisik ke Admin. Admin mencatatnya di menu **Finance > Collector Remittance** untuk memotong saldo kewajiban kolektor.


### C. Komisi & Biaya
- **Split Komisi**: Setiap pemasangan baru, sistem otomatis mencatat biaya teknisi (misal: Rp 120.000) sebagai pengeluaran (*Expense*) yang memotong keuntungan kotor pemasangan.

---

## 3. Alur Jaringan (NMS & Auto-Isolir)

### A. Manajemen OLT Terpusat
Sistem memungkinkan admin melakukan remote OLT langsung dari dashboard:
- **Cek Redaman**: Mengambil data RX Power ONU tanpa membuka terminal OLT.
- **Provisioning**: Mengatur VLAN dan Service Profile ONU baru.

### B. Integrasi MikroTik & Multi-Router
- **Multi-Router Selection**: Admin dapat memilih router spesifik saat melakukan registrasi atau sinkronisasi data.
- **Auto-Create**: Sinkronisasi database lokal dengan RouterOS pada router yang dituju secara real-time.
- **Auto-Isolir**: Jika pelanggan memiliki invoice `unpaid` melebihi masa tenggang (grace period), sistem otomatis mengubah profil PPPoE menjadi profil "ISOLIR" pada router masing-masing.
- **Re-Enable**: Setelah invoice dibayar, akses normal dipulihkan dalam hitungan detik.

### C. Monitoring TR-069 (GenieACS)
Otomatisasi konfigurasi perangkat ONT (PPPoE & Wi-Fi) dari jarak jauh ketika ONU pertama kali terkoneksi ke server ACS.

---

## 4. Alur Manajemen Database & Migrasi (V2)

### A. Fresh Installation
1. Jalankan `npm run migrate` untuk membuat file `database.sqlite`.
2. Sistem akan menjalankan `schema.sql` (struktur) dan `seed.sql` (data awal).
3. Gunakan akun default `admin` / `admin123` untuk masuk pertama kali.

### B. Backup & Restore
- Selalu lakukan backup file `database.sqlite` di root sebelum melakukan perubahan besar.
- Log audit sinkronisasi tersimpan di dashboard **Network > Sync**.

---

## 5. Alur Kompensasi & Diskon Tagihan

### A. Pemberian Kompensasi
1. **Identifikasi Gangguan**: Admin menerima laporan atau mendeteksi gangguan layanan yang dialami pelanggan.
2. **Apply Discount**: Admin membuka panel Invoice, menekan tombol **Beri Kompensasi** 🎁, dan menginput nominal serta alasan.
3. **Validasi**: Sistem memastikan nominal kompensasi tidak melebihi sisa tagihan (Total - Terbayar) untuk mencegah saldo negatif.

### B. Otomatisasi Sinkronisasi Keuangan
1. **Entry Expense**: Sistem otomatis mencatat nominal kompensasi sebagai **Pengeluaran** (*Expense*) perusahaan dengan kategori "Kompensasi".
2. **Verified Transaction**: Catatan pengeluaran tersebut langsung diposting ke **Buku Kas Utama** (*Cash Book*) dengan status `Verified`.
3. **Revenue Adjustment**: Laporan keuangan dan dashboard akan otomatis menyesuaikan pendapatan bersih (*Net Revenue*) dengan mengurangi total tagihan bruto dengan total kompensasi yang diberikan.

### C. Transparansi Pelanggan
1. **Invoice Update**: Saldo tagihan pelanggan berkurang seketika.
2. **Display**: Detail kompensasi (nominal & alasan) muncul di dashboard pelanggan dan struk cetak tagihan sebagai bentuk akuntabilitas layanan.
