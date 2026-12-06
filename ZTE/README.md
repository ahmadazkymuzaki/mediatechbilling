# ZTE OLT Management System (V3.0)

Sistem manajemen OLT ZTE C300/C320 terintegrasi dengan Google Maps (GIS), Telegram Bot, dan Billing System.

## Persyaratan Sistem
- Ubuntu 20.04 / 22.04 / 24.04
- Node.js (Rekomendasi v20 LTS atau v22 LTS)
- npm (v9+)
- Build Essential (untuk compile modul native)

## Panduan Instalasi di Server Ubuntu

### 1. Persiapan Environment
Pastikan server memiliki alat kompilasi untuk modul SQLite:
```bash
sudo apt-get update
sudo apt-get install -y build-essential
```

### 2. Download & Masuk ke Direktori
```bash
cd /www/wwwroot/ZTE
```

### 3. Instalasi Dependensi
Gunakan flag `--legacy-peer-deps` untuk menghindari konflik versi Vite, dan rakit ulang modul SQLite agar sesuai dengan sistem OS Anda:
```bash
# Instal modul umum
npm install --legacy-peer-deps

# Rakit ulang SQLite dari sumber (PENTING untuk menghindari GLIBC error)
npm install sqlite3 --build-from-source --legacy-peer-deps
```

### 4. Konfigurasi
Edit file `.env` untuk menyesuaikan IP, Port, dan kredensial:
```bash
nano .env
```
Isi minimal yang harus ada:
```env
# OLT CONFIG
OLT_IP="192.168.1.1"
OLT_PORT="23"
OLT_USER="zte"
OLT_PASS="zte"

# SERVER CONFIG
PORT=3003

# TELEGRAM CONFIG (Opsional)
TG_TOKEN="TOKEN_BOT_KAMU"
TG_ADMIN_ID="ID_TELEGRAM_KAMU"
```

### 5. Build Frontend
Karena aplikasi ini menggunakan React, Anda harus melakukan build file frontend sebelum dijalankan:
```bash
npm run build
```

### 6. Menjalankan Aplikasi
- **Mode Terminal (untuk tes):**
  ```bash
  npm start
  ```
- **Mode Production (Background):**
  Disarankan menggunakan **PM2** atau **Node.js Manager** di aaPanel. Jika menggunakan PM2:
  ```bash
  pm2 start server.js --name "ZTE-OLT-Manager"
  ```

## Troubleshooting
- **EADDRINUSE (Port sudah dipakai):** Jalankan `fuser -k 3003/tcp` untuk mematikan proses lama.
- **GLIBC Not Found:** Jalankan `npm install sqlite3 --build-from-source --legacy-peer-deps`.
- **Gagal Hubungkan ke Server (Login):** Pastikan sudah menjalankan `npm run build` setelah mengubah konfigurasi IP atau Port.

---
© 2024 MediaTech Digital. All rights reserved.
