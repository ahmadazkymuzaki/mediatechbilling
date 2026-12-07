# Panduan Konfigurasi Google OAuth (OpenID Connect) — MediaTech Billing

Dokumen ini menjelaskan langkah lengkap menyiapkan **Google Sign-Up (Customer)**, **Google Sign-In (Seluruh Role)**, dan **Account Linking (`Connected Accounts → Google Account`)** di Google Cloud Console dan panel Admin MediaTech Billing.

---

## 1. Perbedaan OAuth Login vs OAuth Google Drive Backup

Penting untuk membedakan dua penggunaan Google Cloud Console agar izin akses tetap minimal dan aman:

| Fitur | Scope yang Diminta | Status Publikasi Google Cloud |
| :--- | :--- | :--- |
| **Google Login & Sign-Up (Dokumen Ini)** | `openid`, `email`, `profile` *(Non-Sensitive Scopes)* | **Wajib `In Production` (Publish App)** agar seluruh pelanggan publik & staf dapat login tanpa dibatasi daftar Test Users. Karena hanya memakai scope non-sensitif, Google **tidak meminta audit verifikasi panjang**. |
| **Google Drive Backup (`/admin/backup-restore`)** | `https://www.googleapis.com/auth/drive` *(Restricted/Sensitive)* | Cukup `Testing` dengan 1 email akun Drive cadangan milik Admin. **Sebaiknya gunakan Project Google Cloud terpisah** dari OAuth Login pelanggan agar layar persetujuan (Consent Screen) pelanggan tidak terpengaruh scope Google Drive. |

> **Rekomendasi Terbaik:** Buat **Project Baru** khusus di Google Cloud Console (misalnya: `MediaTech Identity Auth`) khusus untuk Login & Registrasi Pelanggan supaya Anda bebas menekan **Publish App (`In Production`)** secara instan tanpa peringatan *"Aplikasi ini belum diverifikasi oleh Google"*.

---

## 2. Langkah Setup di Google Cloud Console

### Langkah A — Buat Project & Konfigurasi Branding (OAuth Consent Screen)
1. Buka [Google Cloud Console](https://console.cloud.google.com/).
2. Buat project baru (contoh: **`MediaTech Identity Auth`**) dan pastikan project tersebut terpilih di bagian atas.
3. Buka menu **Google Auth Platform** (atau **APIs & Services → OAuth consent screen**):
   - **App name**: `MediaTech Digital`
   - **User support email**: Pilih email resmi Anda.
   - **Audience / User Type**: Pilih **External**.
   - **App domain (Branding)**:
     - **Application home page**: `https://mediatechdigital.net`
     - **Application privacy policy link**: `https://mediatechdigital.net/privacy`
     - **Application terms of service link**: `https://mediatechdigital.net/terms`
   - **Authorized domains**: Tambahkan `mediatechdigital.net` (tanpa `https://`).
   - **Developer contact information**: Isi alamat email Anda, lalu klik **Save**.

### Langkah B — Konfigurasi Data Access / Scopes (Minimalis)
1. Buka menu **Data Access** (atau **Scopes**):
2. Klik **Add or remove scopes** dan centang **HANYA 3 scope dasar berikut**:
   - `openid`
   - `.../auth/userinfo.email` (`email`)
   - `.../auth/userinfo.profile` (`profile`)
3. Klik **Update** lalu **Save**. *(Jangan centang Google Drive atau API lain pada project Login ini).*

### Langkah C — Publikasikan ke Produksi (`Publish App`)
1. Buka menu **Audience** pada Google Auth Platform.
2. Pada bagian **Publishing status**, klik tombol **Publish App** → **Confirm**.
3. Karena aplikasi hanya memakai `openid`, `email`, dan `profile`, status langsung berubah menjadi **In production** dan **siapa saja** (Customer baru, Admin, Teknisi, Kolektor) dapat menggunakan tombol Google tanpa error `403: access_denied`.

### Langkah D — Buat OAuth 2.0 Client ID (`Web Application`)
1. Buka menu **Clients** (atau **APIs & Services → Credentials**).
2. Klik **+ Create Client** / **+ Create Credentials → OAuth client ID**.
3. Pilih **Application type**: **`Web application`**.
4. **Name**: `MediaTech Billing Web OIDC`.
5. **Authorized JavaScript origins** → Klik **+ Add URI**:
   - Produksi: `https://mediatechdigital.net`
   - Lokal (opsional untuk development): `http://localhost:4555`
6. **Authorized redirect URIs** → Klik **+ Add URI**:
   - Produksi (Utama — wajib sama persis):
     ```text
     https://mediatechdigital.net/auth/google/callback
     ```
   - Lokal (opsional untuk development):
     ```text
     http://localhost:4555/auth/google/callback
     ```
7. Klik **Create**, lalu salin nilai **Client ID** (`...apps.googleusercontent.com`) dan **Client Secret** (`GOCSPX-...`).

---

## 3. Konfigurasi pada Server MediaTech Billing

Anda dapat mengatur kredensial melalui **Panel Admin Web** *(direkomendasikan — Client Secret dienkripsi AES-256-GCM di database)* **ATAU** melalui file `.env`.

### Opsi 1: Melalui Panel Admin Web (`/admin/oauth-management`)
1. Login ke portal Admin menggunakan akun **Super Admin**.
2. Buka menu sidebar **Advanced Settings → Authentication & OAuth** (`/admin/oauth-management`).
3. Pada tab **OAuth Configuration**:
   - Aktifkan sakelar **Enable Google OAuth Global**.
   - Tempelkan **Google OAuth Client ID**.
   - Tempelkan **Google OAuth Client Secret** (`GOCSPX-...`).
   - Pastikan **Authorized Redirect URI** bernilai `https://mediatechdigital.net/auth/google/callback`.
   - Klik **Simpan Konfigurasi OAuth**, lalu klik **Uji Kesiapan OIDC** untuk memverifikasi konektivitas ke Google OpenID Discovery.
4. Pada tab **Role Access Policy**, atur izin per role:
   - **Allow Google Sign-Up (Customer Baru)**
   - **Google Login Customer**, **Admin & Super Admin**, **Teknisi**, **Kolektor**, serta **Kasir / Agen / NOC**.

### Opsi 2: Melalui Variabel Environment (`.env`)
```env
APP_URL=https://mediatechdigital.net
GOOGLE_OAUTH_ENABLED=true
GOOGLE_CLIENT_ID=1234567890-abcdefg.apps.googleusercontent.com
GOOGLE_CLIENT_SECRET=GOCSPX-your_client_secret_here
GOOGLE_REDIRECT_URI=https://mediatechdigital.net/auth/google/callback
```

> **Catatan Reverse Proxy (Nginx / Cloudflare):** Pastikan blok Nginx meneruskan header `X-Forwarded-Proto $scheme;` dan `Host $host;` agar sistem selalu mendeteksi skema `https://` secara akurat dan cookie sesi aman (`SameSite=Lax`) bekerja mulus saat kembali dari `accounts.google.com`.

---

## 4. Alur Penggunaan Berdasarkan Role

### A. Registrasi Pelanggan Baru (`/register`)
1. Calon pelanggan membuka `/register` dan menekan **Daftar dengan Google**.
2. Setelah memilih akun Google, sistem memvalidasi tanda tangan RSA `id_token`, `aud`, `iss`, `exp`, `nonce`, dan `email_verified`.
3. Sistem mengarahkan kembali ke `/register?google=1` dengan **Nama** (tetap dapat disesuaikan dengan KTP) dan **Email Terverifikasi** terisi otomatis.
4. Calon pelanggan tetap wajib melengkapi **Nomor WhatsApp (+ OTP)**, **Alamat Pemasangan**, dan **Paket Layanan**.
5. Setelah OTP terverifikasi, akun pelanggan dibuat dan relasi `sub` Google otomatis disimpan ke `user_oauth_accounts`.

### B. Menghubungkan Akun Eksisting (`Connected Accounts → Google Account`)
Demi mencegah pengambilalihan akun (*account takeover*), sistem **tidak pernah menghubungkan akun secara diam-diam hanya berdasarkan kesamaan email**. Seluruh akun existing (Customer lama, Admin, Super Admin, Teknisi, Kolektor, Kasir, Agen, NOC) menghubungkan Google dengan langkah berikut:
1. Login terlebih dahulu ke portal masing-masing menggunakan kredensial internal (WhatsApp/Username + Password/OTP/2FA).
2. Buka menu Profil / Keamanan Akun:
   - **Customer**: `/customer/billing/profile`
   - **Admin / Super Admin**: `/admin/security` atau `/admin/setup-2fa`
   - **Kolektor**: `/collector/profile`
   - **Teknisi**: `/technician/settings`
   - **Kasir**: `/cashier/profile`
   - **Agen**: `/agent/profile`
   - **NOC**: `/noc/dashboard` → tombol **Connected Accounts**
3. Pada kartu **Connected Accounts → Google Account**, klik **Connect Google**.
4. Pilih akun Google pribadi. Sistem memvalidasi bahwa Google `sub` tersebut belum dipakai akun lain, lalu menyimpan tautan.
5. Selanjutnya pengguna dapat masuk cukup dengan klik **Continue with Google** di halaman login portalnya!
   *(Khusus Admin yang mengaktifkan 2FA Authenticator/WA, verifikasi kode 2FA tetap dijalankan setelah Google Login demi keamanan berlapis).*
