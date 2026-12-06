# Panduan Lengkap Setup Google Drive Backup & Disaster Recovery — MediaTech Billing

Panduan ini ditulis mengikuti tampilan terbaru **Google Cloud Console (Google Auth Platform)** dan halaman **System Config → Backup & Restore** di MediaTech Billing, mencakup seluruh langkah dan titik yang sering membingungkan saat pertama kali setup.

---

## Metode Mana yang Harus Dipilih?

| Metode | Pilihan di Google Cloud Wizard | Cocok Untuk | Catatan Kuota |
| :--- | :--- | :--- | :--- |
| **OAuth2 (Disarankan)** | **`User data`** | Akun **Gmail pribadi / Google One** (15 GB – 5 TB) maupun Google Workspace | Menggunakan kuota Google Drive akun Anda sendiri |
| **Service Account** | **`Application data`** | **Google Workspace (Shared Drive)** | Service Account **tidak punya kuota My Drive pribadi**; wajib memakai Shared Drive yang di-share sebagai *Editor* |

---

## Cara 1: Setup OAuth2 (`User data`) — Langkah demi Langkah

### Langkah 1: Aktifkan Google Drive API & Buat Credentials
1. Buka [Google Cloud Console](https://console.cloud.google.com/) dan pilih/buat project (contoh: `Backup Billing Mediatech`).
2. Masuk ke **APIs & Services → Library** → cari **`Google Drive API`** → klik **Enable**.
3. Masuk ke **APIs & Services → Credentials → + CREATE CREDENTIALS** (wizard *Create credentials*):
   - **Select an API:** `Google Drive API`
   - **What data will you be accessing?:** pilih **`User data`** → klik **Next**.

### Langkah 2: Isi OAuth Consent Screen & Scopes
1. **App Information:**
   - **App name:** `MediaTech Billing Backup`
   - **User support email:** pilih email Gmail Anda.
   - **Developer contact email:** masukkan email Gmail Anda.
   - Klik **Save and Continue**.
2. **Scopes (optional):**
   - Klik **Add or remove scopes** → di kotak **Filter** paling atas, ketik **`Google Drive API`**.
   - Centang 1 item ini saja: **`.../auth/drive`** *(See, edit, create, and delete all of your Google Drive files)*.
   - Klik **Update** di bawah panel → lalu klik **Save and Continue**.
   - *(Catatan: boleh juga langsung dilewati karena aplikasi MediaTech Billing sudah meminta scope `.../auth/drive` otomatis saat login.)*

### Langkah 3: Buat OAuth Client ID (Domain Produksi Anda)
1. **Application type:** pilih **`Web application`**.
2. **Name:** `MediaTech Billing Backup`.
3. **Authorized JavaScript origins:** klik **+ Add URI** → isi domain aplikasi Anda, contoh:
   ```
   https://mediatechdigital.net
   ```
4. **Authorized redirect URIs:** klik **+ Add URI** → isi URL halaman Backup & Restore di domain Anda:
   ```
   https://mediatechdigital.net/admin/backup-restore
   ```
   *(Opsional: tambahkan `http://localhost:3000` jika suatu saat ingin tes di laptop lokal.)*
5. **Use this client for an AI-powered agent:** biarkan **TIDAK dicentang**.
6. Klik **Create**, lalu klik **Done**.

### Langkah 4: Cara Mengambil Client ID dan Client Secret (`GOCSPX-...`)
Setelah klik **Done** di akhir wizard, biasanya yang langsung terlihat hanya Client ID. Untuk mengambil **Client Secret**:
1. Di sidebar kiri Google Cloud Console, klik **APIs & Services → Credentials**.
2. Di tabel **OAuth 2.0 Client IDs**, klik nama client yang baru saja Anda buat.
3. Di panel sebelah kanan, salin kedua nilai berikut:
   - **Client ID** (akhiran `.apps.googleusercontent.com`)
   - **Client Secret** (di bawah bagian *Client secrets*, biasanya diawali **`GOCSPX-...`**)

### Langkah 5: Lengkapi Branding & Publish App (Agar Tidak Kena Error 403 & Tidak Expired 7 Hari)
Jika dilewati, Google akan memunculkan **`Error 403: access_denied (Aplikasi saat ini sedang diuji...)`**.

1. Buka menu **APIs & Services → OAuth consent screen** (di tampilan baru Google Auth Platform, gunakan sub-menu kiri **Branding** dan **Audience**).
2. Buka sub-menu **Branding → App domain**, lalu isi dengan URL resmi aplikasi billing Anda (halaman legal sudah tersedia otomatis di aplikasi):
   - **Application home page:** `https://mediatechdigital.net`
   - **Application privacy policy link:** `https://mediatechdigital.net/privacy`
   - **Application terms of service link:** `https://mediatechdigital.net/terms`
   - **Authorized domains:** klik **+ Add domain** → isi `mediatechdigital.net` (tanpa `https://`).
   - Klik **Save**.
3. Buka sub-menu **Audience → Publishing status**, lalu klik tombol **PUBLISH APP** → **Confirm** hingga status berubah menjadi **In production**.
   - *Manfaat:* Akun Anda langsung diizinkan login tanpa `Error 403`, dan **Refresh Token berlaku permanen** (tidak mati setiap 7 hari).

### Langkah 6: Hubungkan di Dashboard Admin MediaTech Billing
1. Login sebagai **Super Admin** di dashboard MediaTech Billing.
2. Buka menu **System Config → Backup & Restore** (`/admin/backup-restore`).
3. Pilih tab **`Google Drive Config`** → pastikan mode **`OAuth2 (My Drive / Workspace)`** terpilih.
4. Isi form:
   - **OAuth Client ID:** tempel Client ID dari Langkah 4.
   - **OAuth Client Secret:** tempel kode `GOCSPX-...` dari Langkah 4.
   - **Redirect URI:** ubah sesuai domain Anda, contoh `https://mediatechdigital.net/admin/backup-restore`.
   - **Root Folder ID:** boleh **dikosongkan** (sistem otomatis membuat folder privat `MediaTech Billing Backup` di Google Drive Anda).
5. Klik **`1. Buat Link Otorisasi Google (Dapatkan Authorization Code)`**, lalu buka link biru yang muncul.
6. Login ke akun Google Drive Anda:
   - Jika muncul layar kuning *"Aplikasi ini belum diverifikasi oleh Google"* → ini **normal dan aman** karena aplikasi buatan sendiri untuk penggunaan internal.
   - Klik **Lanjutan (Advanced)** → klik **Buka mediatechdigital.net (tidak aman)** → scroll ke bawah dan klik **Lanjutkan (Continue)** untuk menyetujui izin akses Google Drive.
7. Browser akan kembali ke halaman dashboard dengan URL seperti:
   ```
   https://mediatechdigital.net/admin/backup-restore?code=4/0AanRRrvXXXX...&scope=https://www.googleapis.com/auth/drive
   ```
8. **Salin kode di antara `code=` dan `&scope`** (mulai dari `4/0A...` sampai tepat sebelum `&scope`).
9. Tempel ke kolom **`Authorization Code`**, lalu klik **`Hubungkan & Enkripsi Token OAuth2`**.
10. Badge di atas halaman akan berubah hijau: **Google Drive Terhubung (email-anda@gmail.com)**.

---

## Cara 2: Setup Service Account (`Application data`) — Khusus Shared Drive

Gunakan cara ini hanya jika Anda memakai **Google Workspace Shared Drive**:
1. Di wizard Google Cloud Console, pilih **`Application data`** → **Next**.
2. Beri nama Service Account (misal `mediatech-backup-sa`) → klik **Create and Continue** → **Done**.
3. Masuk ke detail Service Account → tab **Keys → Add Key → Create new key → JSON** (file `.json` terunduh).
4. Buka Google Drive → buat/pilih folder di **Shared Drive** → klik **Share** → tambahkan `client_email` dari file JSON tadi sebagai **Editor** → salin **Folder ID** dari URL.
5. Di Dashboard Billing (**Backup & Restore → Google Drive Config → tab `Service Account`**), tempel **Shared Root Folder ID** dan isi JSON Service Account → klik **`Hubungkan Service Account`**.

---

## Pengaturan Enkripsi, Jadwal Otomatis & Cara Kerja Background

### 1. Backup Encryption Key (Sangat Penting!)
1. Buka tab **`Backup & Security Config`**.
2. Isi **`Atur / Perbarui Backup Encryption Key`** (minimal 12 karakter kuat) → klik **Simpan Konfigurasi Backup & Retensi**.
3. **WAJIB simpan salinan kunci ini di luar server** (Password Manager / brankas catatan pribadi). Tanpa kunci ini, file `.sql.gz.enc` tidak bisa didekripsi saat pemulihan di server baru.

### 2. Apakah Backup Terhenti Jika Pindah Halaman atau Tutup Browser?
**TIDAK.** Seluruh proses backup (snapshot database, kompresi, enkripsi AES-256-GCM, upload ribuan file pelanggan individual, pembuatan manifest, dan retensi) berjalan sepenuhnya di **background worker server Node.js (PM2)**, bukan di browser Anda.
- Anda bebas berpindah ke menu lain, menutup tab, logout, atau mematikan komputer — proses tetap berjalan hingga selesai dan terverifikasi.
- Ketika membuka kembali halaman **Backup & Restore**, banner progres akan otomatis menyambung kembali menampilkan status terkini.
- **Backup pertama** membutuhkan waktu lebih lama karena seluruh file lama (misal 3.000+ file KTP/bukti bayar) diunggah satu per satu pertama kali. **Backup berikutnya (pukul 02.30 WIB)** berjalan jauh lebih cepat karena mode **Incremental SHA-256** melewati seluruh file yang tidak berubah dan hanya mengunggah file baru atau yang berubah.

### 3. Struktur Folder Otomatis di Google Drive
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

| Pesan / Masalah | Penyebab | Solusi |
| :--- | :--- | :--- |
| **`Error 403: access_denied`** | Status OAuth Consent Screen masih *Testing* dan email belum didaftarkan | Lengkapi **Branding → App domain**, lalu buka **Audience → Publish App** (*In production*) |
| **Layar kuning *"Aplikasi ini belum diverifikasi oleh Google"*** | Normal untuk OAuth buatan sendiri (internal) | Klik **Lanjutan (Advanced)** → **Buka domain (tidak aman)** → **Lanjutkan (Continue)** |
| **`redirect_uri_mismatch`** | Redirect URI di Dashboard berbeda dengan di Google Cloud Console | Pastikan persis sama (termasuk `https://`, tanpa garis miring `/` ekstra di akhir) |
| **`invalid_grant` setelah 7 hari** | Aplikasi dibiarkan dalam mode *Testing* | Ubah status ke **In production (Publish App)** lalu hubungkan ulang sekali |
| **`Service Accounts do not have storage quota`** | Service Account dipakai pada My Drive pribadi | Gunakan **Cara 1 (OAuth2)** atau arahkan ke **Google Workspace Shared Drive** |

Untuk prosedur pemulihan penuh (*Full Disaster Recovery*) ketika server rusak atau pindah ke server Ubuntu baru, lihat [docs/DISASTER_RECOVERY_BOOTSTRAP.md](./docs/DISASTER_RECOVERY_BOOTSTRAP.md).
