# MediaTech Digital - Sistem Manajemen ISP & Billing (V2.1.1)

## 📝 Overview
**MediaTech Digital** adalah platform manajemen ISP terintegrasi yang dirancang untuk mengotomatisasi operasional penyedia layanan internet. Sistem ini mencakup seluruh siklus hidup pelanggan, mulai dari pendaftaran mandiri, manajemen jaringan (MikroTik & OLT), hingga sistem penagihan otomatis dan monitoring perangkat.

Sistem ini difokuskan pada efisiensi operasional dengan mengintegrasikan **Google Gemini AI** dan **WhatsApp Gateway** sebagai antarmuka utama bagi admin, teknisi, dan pelanggan.

---

## 🚀 Tech Stack
- **Backend**: Node.js & Express.js
- **Database**: SQLite3 (Bertenaga & Ringan)
- **AI Engine**: Google Gemini Pro
- **Messaging**: Baileys (WhatsApp) & Telegraf (Telegram)
- **Network**: MikroTik API (Binary & REST API v7+), SNMP/Telnet (OLT), TR-069 (GenieACS)
- **UI**: HTML5, Vanilla CSS, EJS Templating

---

## 📂 Struktur Dokumentasi
- [**Panduan Instalasi**](#-panduan-instalasi--setup) - Cara pasang di server baru.
- [**Daftar Fitur**](#-daftar-fitur-utama) - Review fungsi sistem.
- [**Alur Kerja (Workflows)**](WORKFLOWS.md) - Detail logika bisnis.
- [**Arsitektur Database**](DATABASE.md) - Skema tabel.
- [**Manajemen Akses (Roles)**](ROLES.md) - Hak akses Admin, Teknisi, & Kolektor.

---

## ✨ Daftar Fitur Utama

### 1. 🤖 Kecerdasan Buatan (AI)
- **CEO Insights (Izza Insights)**: Analisis data keuangan dan pertumbuhan bisnis otomatis menggunakan AI. Memberikan rekomendasi strategi berdasarkan tren pendapatan.
- **Asisten WhatsApp (Mita)**: Bot pintar yang dapat menjawab pertanyaan pelanggan secara natural (cek tagihan, lapor gangguan, info paket).
- **Automated SOP**: AI mampu memberikan panduan awal perbaikan gangguan kepada pelanggan berdasarkan SOP perusahaan.

### 2. 💰 Billing & Keuangan
- **Auto-Invoicing**: Invoice otomatis dibuat setiap bulan sesuai tanggal penagihan pelanggan.
- **Isolir Otomatis**: Pelanggan yang menunggak akan otomatis terisolir di MikroTik (PPPoE status berubah).
- **Multi-Payment Method**: Mendukung pembayaran via Kolektor, Transfer Bank (Manual Confirmation), dan Payment Gateway.
- **Kompensasi & Diskon**: Fitur pemberian diskon tagihan jika terjadi gangguan massal atau permintaan khusus.
- **Buku Kas & Akun Bank**: Pencatatan pemasukan/pengeluaran perusahaan secara real-time.
- **Gold Inventory**: Manajemen stok emas sebagai aset atau reward perusahaan.

### 3. 🌐 Manajemen Jaringan (NMS)
- **Multi-Router MikroTik**: Kelola banyak router dalam satu dashboard.
- **OLT Monitoring**: Pantau status ONU dan redaman (RX Power) secara real-time untuk brand HSGQ dan HIOSO.
- **ODP Mapping**: Visualisasi lokasi ODP dan jalur kabel di Google Maps.
- **Auto-Provisioning**: Pendaftaran pelanggan otomatis membuat User PPPoE/Hotspot di MikroTik.
- **Traffic Monitor**: Grafik penggunaan bandwidth real-time per interface.

### 4. 👥 Staff & Operasional
- **HRIS Lite**: Sistem absensi foto & lokasi (Geofencing), jadwal kerja, dan payroll (penggajian).
- **Job Teknisi**: Dashboard khusus teknisi untuk melihat daftar pemasangan baru atau perbaikan gangguan.
- **Sistem Kolektor**: Alat bantu petugas penagih lapangan untuk mencatat pembayaran tunai dan rute penagihan. Terintegrasi dengan **WhatsApp Alert ke Admin** saat input setoran dan **WhatsApp Receipt ke Pelanggan** saat verifikasi lunas.
- **Sistem Agent**: Penjualan paket via agent dengan sistem saldo dan cetak voucher.

---

## 📘 Panduan Penggunaan - Admin

### A. Dashboard & Analisis Bisnis
1. Login ke panel admin.
2. Pada halaman utama, lihat statistik pelanggan aktif, pendapatan MRR, dan total tunggakan.
3. Klik tombol **"Generate Report"** pada panel **Izza Insights** untuk mendapatkan analisis AI mengenai kesehatan bisnis Anda.
*[Screenshot Dashboard Placeholder]*

### B. Mendaftarkan Pelanggan Baru
1. Buka menu **Pelanggan > Tambah Pelanggan**.
2. Isi data identitas, pilih paket, dan tentukan router MikroTik tujuan.
3. Klik **Simpan**. Sistem akan otomatis membuat akun di MikroTik dan mengirim pesan WhatsApp selamat datang ke pelanggan.

### C. Manajemen Penagihan (Billing)
1. Invoice otomatis dibuat setiap bulan. Anda bisa melihatnya di menu **Finance > Invoices**.
2. Untuk pembayaran manual: Klik ikon detail pada invoice -> **Konfirmasi Pembayaran**.
3. Gunakan fitur **Bulk Generate** untuk membuat invoice masal di awal bulan jika diperlukan.

### D. Monitoring Jaringan
1. Buka menu **Network > OLT Management** untuk melihat daftar ONU yang online/offline.
2. Gunakan **Network > ODP Mapping** untuk melihat sebaran infrastruktur kabel Anda di peta.

---

## 📱 Panduan Pengguna - Pelanggan

### 1. Portal Pelanggan (Web)
Pelanggan dapat login ke dashboard mereka untuk:
- Melihat status langganan & masa aktif.
- Download invoice dalam format PDF.
- Melakukan konfirmasi pembayaran dengan mengunggah bukti transfer.
- Mengubah password Wi-Fi (jika router didukung).

### 2. Interaksi via WhatsApp (Bot Mita)
Pelanggan cukup mengirim pesan ke nomor WhatsApp Gateway:
- Ketik **"tagihan"**: Untuk melihat invoice yang belum dibayar.
- Ketik **"paket"**: Untuk informasi daftar layanan yang tersedia.
- Kirim pesan biasa (misal: "internet saya mati"): Asisten AI (Mita) akan membantu mendeteksi masalah dan memberikan panduan.

---

## ⚙️ Panduan Instalasi & Setup

### 1. Prasyarat (Prerequisites)
- **Node.js**: Versi 18.x atau yang lebih baru.
- **Git**: Untuk mendownload source code.

### 2. Jalankan Perintah
```bash
# Clone repository
git clone <url-repository>
cd Billing-fix

# Install libraries
npm install

# Setup Database & Dummy Data
npm run setup

# Jalankan Aplikasi
npm start
```

### 3. Konfigurasi Penting
Edit file `.env` untuk mengatur:
- `PORT`: Port aplikasi (default: 3000).
- `GEMINI_API_KEY`: Kunci API dari Google AI Studio (untuk fitur AI).
- `WHATSAPP_NUMBER`: Nomor yang digunakan untuk gateway.

### 4. Login Pertama Kali
- **URL**: `http://localhost:3000`
- **User**: `admin`
- **Pass**: `admin123`

---

## 🛠️ Perawatan & Troubleshooting
- **Database Backup**: Selalu backup folder `./data/` secara rutin.
- **Locked Database**: Jika muncul error `EBUSY`, matikan aplikasi (`npm stop` atau `ctrl+c`) sebelum menjalankan perintah migrasi.
- **WhatsApp Re-Auth**: Jika bot tidak merespon, buka menu **Settings > WhatsApp** dan scan ulang QR Code yang muncul.

---

## 📜 Lisensi & Kontribusi
Sistem ini dikembangkan untuk kebutuhan internal. Kontribusi perbaikan bug atau fitur baru sangat dipersilakan melalui sistem Pull Request.

**MediaTech Digital** - *Empowering your ISP Business with Intelligence.*
