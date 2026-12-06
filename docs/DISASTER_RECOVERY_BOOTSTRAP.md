# Prosedur Disaster Recovery Bootstrap — MediaTech Billing (Server Baru / Bare-Metal)

Dokumen ini menjelaskan prosedur pemulihan penuh (*Full Disaster Recovery*) ketika server lama rusak total, kehilangan data, atau MediaTech Billing harus dipasang ulang pada server Ubuntu baru dari nol.

> **PERINGATAN KRITIS — PENYIMPANAN KUNCI DI LUAR SERVER (OFF-SERVER VAULT):**
> Google Drive saja **TIDAK CUKUP** apabila file backup dienkripsi dan kunci enkripsi ikut hilang bersama server lama.
> Super Admin **WAJIB** menyimpan salinan berikut di luar server (misal Bitwarden / 1Password / brankas fisik):
> 1. **`BACKUP_ENCRYPTION_KEY`** (passphrase dekripsi AES-256-GCM minimal 12 karakter).
> 2. **Kredensial Google Drive** (OAuth2 `Client ID`, `Client Secret`, & `Refresh Token` **ATAU** file JSON `Service Account` + `Root Folder ID`).
> 3. **Kredensial Eksternal Opsional**: Android Signing Keystore (`.jks`) + password, serta Firebase Admin Service Account JSON.

---

## Tahapan Pemulihan 13 Langkah pada Server Ubuntu Baru

### 1. Instalasi Kebutuhan Runtime Sistem
```bash
sudo apt update && sudo apt install -y curl git build-essential sqlite3 unzip
curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash -
sudo apt install -y nodejs
sudo npm install -g pm2
```

### 2. Clone Repository & Instalasi Dependency Aplikasi
```bash
git clone https://github.com/ahmadazkymuzaki/mediatechbilling.git /opt/mediatech-billing
cd /opt/mediatech-billing
npm install
```

### 3. Konfigurasi Database Kosong Awal
```bash
cp .env.example .env
mkdir -p data private_uploads public/uploads logs
npm run migrate
```

### 4 & 5. Penyediaan Encryption Key & Konfigurasi Google Drive
Tambahkan `BACKUP_ENCRYPTION_KEY` dan `SESSION_SECRET` pada file `.env` di server baru:
```env
NODE_ENV=production
SESSION_SECRET=ganti_dengan_secret_acak_kuat_minimal_32_karakter
BACKUP_ENCRYPTION_KEY=masukkan_backup_encryption_key_asli_anda
```
Jalankan aplikasi sementara (`pm2 start app.js --name mediatech-billing`), login sebagai Super Admin, buka menu **System Config → Backup & Restore → Google Drive Config**, lalu hubungkan kembali OAuth2 atau Service Account ke folder `MediaTech Billing Backup` yang sama.

*(Alternatif via CLI tanpa membuka browser: gunakan `node scripts/dr-bootstrap-cli.js --help`.)*

### 6 & 7. Pembacaan Manifest & Pemilihan Snapshot Konsisten
1. Buka tab **Disaster Recovery**, klik **Browse Google Drive Backup**.
2. Sistem akan membaca folder `Manifests/` langsung dari Google Drive (tanpa membutuhkan database dari server lama).
3. Pilih snapshot terakhir yang sehat, lalu klik **Preview & Validate Backup** untuk memverifikasi kelengkapan snapshot database, jumlah file pelanggan, dan kecocokan SHA-256 checksum.

### 8, 9, & 10. Pemulihan Bertahap (Database, File Pelanggan, & Konfigurasi Aplikasi)
1. Pilih cakupan **Full Disaster Recovery** (menggunakan snapshot database, file pelanggan, dan `settings.json` dari **satu sesi manifest yang sama** agar relasi tetap 100% konsisten).
2. Klik **Jalankan Staged Restore & Verifikasi Checksum**.
3. Sistem akan mengunduh, mendekripsi (`MTBKP01` AES-256-GCM), mengekstrak `.sql.gz`, memeriksa `PRAGMA integrity_check` pada `billing_recovered.db`, dan memverifikasi SHA-256 setiap file KTP / bukti bayar di folder isolasi `private_uploads/backup-dr/recovery-staging/<recovery_id>/`.

### 11 & 12. Penyesuaian Permission Direktori & Promosi ke Produksi
1. Buka tab **Recovery History & Audit**, pastikan status job adalah **`Staged_Verified`**.
2. Klik **Promote Produksi**, lalu ketik konfirmasi eksplisit `RESTORE PRODUCTION`.
3. Jika memulihkan `settings.json` dari staging secara manual:
   ```bash
   cp private_uploads/backup-dr/recovery-staging/<RECOVERY_ID>/config/settings.recovered.json ./settings.json
   ```
4. Pastikan permission direktori aman untuk user aplikasi:
   ```bash
   chmod 600 data/billing.db settings.json .env
   chmod -R u+rwX,go-rwx private_uploads
   chmod -R u+rwX,go+rX public/uploads
   ```

### 13. Restart & Verifikasi Operasional Aplikasi
```bash
pm2 restart mediatech-billing --update-env
pm2 logs mediatech-billing --lines 50
```
Periksa halaman Dashboard Admin, Data Pelanggan (beserta preview foto KTP & dokumen), Riwayat Tagihan, dan status Scheduler Backup berikutnya.

---

## Prosedur Dekripsi & Pemulihan Manual (Darurat via Terminal Tanpa Aplikasi)

Jika diperlukan dekripsi manual terhadap file `.enc` (`MTBKP01` format: `8B Header + 16B Salt + 12B IV + Ciphertext + 16B GCM Tag`):
```bash
node scripts/dr-bootstrap-cli.js --decrypt-file <path_input.sql.gz.enc> <path_output.sql.gz>
gunzip -k <path_output.sql.gz>
sqlite3 data/recovered_manual.db < <path_output.sql>
sqlite3 data/recovered_manual.db "PRAGMA integrity_check;"
```
