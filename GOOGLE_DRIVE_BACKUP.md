# Panduan Lengkap Setup Google Drive Backup & Disaster Recovery — MediaTech Billing

Panduan ini menjelaskan langkah demi langkah menghubungkan **MediaTech Billing** (`System Config → Backup & Restore`) dengan **Google Drive** untuk backup otomatis database, file individual pelanggan (KTP, foto pelanggan, bukti bayar, dokumen instalasi), enkripsi **AES-256-GCM**, hingga **Disaster Recovery**.

---

## Metode Mana yang Harus Dipilih?

| Metode | Pilihan di Google Cloud Wizard | Cocok Untuk | Catatan Kuota |
| :--- | :--- | :--- | :--- |
| **OAuth2 (Disarankan)** | **`User data`** | Akun **Gmail pribadi / Google One** (15 GB – 5 TB) maupun Google Workspace | Menggunakan kuota Google Drive akun Anda sendiri |
| **Service Account** | **`Application data`** | **Google Workspace (Shared Drive)** | Service Account **tidak punya kuota My Drive pribadi**; wajib memakai Shared Drive yang di-share sebagai *Editor* |

> **Rekomendasi:** Untuk sebagian besar ISP yang memakai akun Gmail / Google One pribadi, pilih **Cara 1: OAuth2 (`User data`)**.

---

## Cara 1: Setup OAuth2 (`User data`) — Disarankan

### Langkah 1: Buat OAuth Credentials di Google Cloud Console
1. Buka [Google Cloud Console](https://console.cloud.google.com/) dan pilih project Anda (misal: `Backup Billing Mediatech`).
2. Pastikan **Google Drive API** sudah aktif di menu **APIs & Services → Enabled APIs & services** (jika belum, buka **Library** → cari `Google Drive API` → klik **Enable**).
3. Masuk ke **APIs & Services → Credentials → + CREATE CREDENTIALS** (atau wizard `Create credentials`):
   - **Select an API:** `Google Drive API`
   - **What data will you be accessing?:** pilih **`User data`** → klik **Next**.
4. **OAuth Consent Screen (App Information):**
   - **App name:** `MediaTech Billing Backup`
   - **User support email:** pilih email Gmail Anda.
   - **Developer contact email:** masukkan email Gmail Anda.
   - Klik **Save and Continue**.
5. **Scopes:** klik **Save and Continue** saja (scope sudah diminta otomatis oleh sistem billing).
6. **OAuth Client ID:**
   - **Application type:** pilih **`Web application`**
   - **Name:** `MediaTech Billing Backup Client`
   - **Authorized redirect URIs:** klik **+ ADD URI**, masukkan persis:
     ```
     http://localhost:3000
     ```
   - Klik **Create**.
7. **Salin dan simpan:**
   - **Client ID** (akhiran `.apps.googleusercontent.com`)
   - **Client Secret** (klik *Done* lalu buka detail client bila perlu melihat ulang Client Secret).

### Langkah 2: Penting! Agar Token Tidak Expired Tiap 7 Hari
Di Google Cloud Console, buka menu **APIs & Services → OAuth consent screen → Audience (atau Test users)**:
- **Opsi A (Disarankan — Permanen):** Klik tombol **PUBLISH APP** (*Publishing status: In production*). Anda **tidak perlu** menjalani verifikasi Google karena aplikasi hanya dipakai sendiri (saat login nanti cukup klik *Advanced → Go to ... (unsafe)* satu kali saja). Dengan status *In production*, **Refresh Token berlaku permanen** dan tidak mati setiap 7 hari.
- **Opsi B (Testing mode):** Jika tetap di mode *Testing*, wajib tambahkan alamat Gmail Anda di bagian **Test users → + ADD USERS** (namun Refresh Token akan otomatis kadaluwarsa setiap 7 hari).

### Langkah 3: Hubungkan di Dashboard Admin MediaTech Billing
1. Login sebagai **Super Admin** di dashboard MediaTech Billing.
2. Buka menu **System Config → Backup & Restore** (`/admin/backup-restore`).
3. Pilih tab **`Google Drive Config`**, lalu pastikan tombol **`OAuth2 (My Drive / Workspace)`** aktif.
4. Isi:
   - **OAuth Client ID:** tempel Client ID dari Langkah 1.
   - **OAuth Client Secret:** tempel Client Secret dari Langkah 1.
   - **Redirect URI:** biarkan `http://localhost:3000`.
   - **Root Folder ID:** boleh **dikosongkan** (sistem akan otomatis membuat folder privat `MediaTech Billing Backup` di Google Drive Anda), atau tempel ID folder Google Drive yang sudah ada (kode di URL setelah `/folders/`).
5. Klik tautan **`1. Buat Link Otorisasi Google (Dapatkan Authorization Code)`**.
6. Klik link biru yang muncul → login ke akun Google Drive tujuan Anda:
   - Jika muncul layar *"Google hasn't verified this app"*, klik **Advanced** → klik **Go to MediaTech Billing Backup (unsafe)**.
   - Centang izin akses Google Drive → klik **Continue / Allow**.
7. Browser akan dialihkan ke `http://localhost:3000/?code=4/0A...&scope=...` (halaman memang tampil error *This site can't be reached* — **itu normal!**).
8. Lihat address bar browser, **salin hanya nilai setelah `code=` sampai sebelum `&scope`** (contoh: `4/0AanRRrv...`).
9. Kembali ke Dashboard Billing, tempel kode tersebut ke kolom **`Authorization Code`**, lalu klik **`Hubungkan & Enkripsi Token OAuth2`**.
10. Status koneksi di pojok kanan atas akan berubah menjadi hijau: **Google Drive Terhubung**.

---

## Cara 2: Setup Service Account (`Application data`) — Khusus Shared Drive

Gunakan cara ini hanya jika Anda memakai **Google Workspace Shared Drive**:
1. Di wizard Google Cloud Console, pilih **`Application data`** → **Next**.
2. Beri nama Service Account (misal `mediatech-backup-sa`) → klik **Create and Continue** → **Done**.
3. Masuk ke detail Service Account tersebut → tab **Keys** → **Add Key → Create new key → JSON** (file `.json` akan terunduh).
4. Buka Google Drive → buat/pilih folder di **Shared Drive** → klik **Share** → tambahkan `client_email` dari file JSON tadi dengan peran **Editor** → salin **Folder ID** dari URL browser.
5. Di Dashboard Billing (**Backup & Restore → Google Drive Config → tab `Service Account`**):
   - Tempel **Shared Root Folder ID**.
   - Tempel seluruh isi file JSON Service Account.
   - Klik **`Hubungkan Service Account`**.

---

## Langkah 4: Atur Backup Encryption Key & Jadwal Otomatis

1. Buka tab **`Backup & Security Config`**.
2. Isi **`Atur / Perbarui Backup Encryption Key`** (minimal 12 karakter kuat, misal kombinasi huruf besar, kecil, angka, simbol).
   > **WAJIB:** Simpan salinan Encryption Key ini di luar server (Password Manager / catatan pribadi aman). Tanpa kunci ini, file `.sql.gz.enc` tidak dapat didekripsi saat pemulihan di server baru!
3. Periksa jadwal default (**Asia/Jakarta / WIB**):
   - **Database Backup:** `0 2 * * *` (02.00 WIB setiap hari)
   - **Customer Files Incremental:** `30 2 * * *` (02.30 WIB setiap hari)
   - **Weekly Full Snapshot:** `0 3 * * 0` (Minggu 03.00 WIB)
   - **Monthly Full Snapshot:** `30 3 1 * *` (Tanggal 1 setiap bulan 03.30 WIB)
4. Klik **`Simpan Konfigurasi Backup & Retensi`**.

---

## Langkah 5: Uji Backup Pertama

1. Buka tab **`Manual Backup`**.
2. Klik **`Jalankan Full Backup`**.
3. Pantau progres *live* di bagian atas (`Preparing → Compressing → Uploading → Verifying → Completed`).
4. Setelah **Completed**, buka Google Drive Anda — struktur folder privat berikut akan terbentuk otomatis:
   ```text
   MediaTech Billing Backup/
   ├── Database/
   │   ├── Daily/      (mediatech_db_YYYY-MM-DD_HHMMSS.sql.gz.enc)
   │   ├── Weekly/
   │   └── Monthly/
   ├── Customer Files/
   │   ├── KTP/
   │   ├── Customer Photos/
   │   ├── Payment Proof/
   │   ├── Installation Documents/
   │   ├── Complaint Attachments/
   │   ├── Technician Documentation/
   │   └── Financial & Supporting/
   ├── System Configuration/
   ├── Manifests/      (manifest_bkp_*.json)
   └── Recovery Logs/
   ```

---

## Troubleshooting Umum

- **Error `403: access_denied` saat login Google OAuth:**
  - Aplikasi masih berstatus *Testing* dan email Gmail Anda belum ditambahkan di **OAuth consent screen → Test users**, atau klik **PUBLISH APP** agar langsung dapat digunakan akun Anda.
- **Error `invalid_grant` / koneksi putus setelah 7 hari:**
  - Ubah status OAuth consent screen dari *Testing* menjadi **In production (Publish App)**, lalu lakukan otorisasi ulang satu kali.
- **Error `Service Accounts do not have storage quota`:**
  - Service Account tidak bisa mengunggah ke My Drive pribadi. Gunakan **Cara 1 (OAuth2)** atau arahkan ke folder di **Google Workspace Shared Drive**.
- **Panduan Pemulihan di Server Baru (Bare-Metal):**
  - Lihat panduan lengkap 13 langkah pada `docs/DISASTER_RECOVERY_BOOTSTRAP.md`.
