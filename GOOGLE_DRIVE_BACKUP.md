# Panduan Konfigurasi Google Drive Backup (OAuth2)

Fitur ini memungkinkan kamu untuk mencadangkan folder uploads secara otomatis ke Google Drive pribadi menggunakan kuota penyimpanan kamu sendiri (misal: 5TB).

## Langkah 1: Konfigurasi Google Cloud Console

1.  Buka [Google Cloud Console](https://console.cloud.google.com/).
2.  **Buat Project Baru** atau pilih project yang sudah ada.
3.  **Aktifkan Google Drive API**:
    - Pergi ke **Enabled APIs & Services**.
    - Klik **+ ENABLE APIS AND SERVICES**.
    - Cari "Google Drive API" dan klik **Enable**.
4.  **Konfigurasi OAuth Consent Screen**:
    - Buka menu **OAuth consent screen**.
    - Pilih User Type: **External**.
    - Isi data wajib (App name, User support email, Developer contact info).
    - Klik **Save and Continue** sampai selesai (tidak perlu tambah scopes manual).
5.  **Buat Credentials**:
    - Buka menu **Credentials**.
    - Klik **+ CREATE CREDENTIALS** -> **OAuth client ID**.
    - Application type: **Web application**.
    - Name: "Billing Backup".
    - Authorized redirect URIs: Tambahkan `http://localhost:3000`.
    - Klik **Create**.
    - Simpan **Client ID** dan **Client Secret** yang muncul.

---

## Langkah 2: Mendapatkan Refresh Token

Karena kamu menggunakan akun pribadi, kita butuh **Refresh Token** agar aplikasi bisa login selamanya tanpa gangguan.

1.  Buka terminal di folder aplikasi kamu.
2.  Jalankan perintah: 
    ```bash
    node scripts/google-auth-helper.js
    ```
3.  Masukkan **Client ID** dan **Client Secret** saat diminta.
4.  Buka link yang diberikan di browser.
5.  Login ke Gmail kamu dan klik **Izinkan** (Allow).
    - *Catatan: Jika muncul "Google hasn't verified this app", klik **Advanced** -> **Go to Billing Backup (unsafe)**.*
6.  Setelah diarahkan ke halaman localhost (mungkin error/kosong), perhatikan bar alamat browser.
7.  Copy bagian setelah `code=`, contohnya: `4/0AdQt8...`
8.  Masukkan kode tersebut ke terminal.
9.  Terminal akan menampilkan **Refresh Token**. Simpan token ini.

---

## Langkah 3: Konfigurasi di Dashboard

1.  Masuk ke dashboard Admin aplikasi kamu.
2.  Buka menu **File Manager**.
3.  Klik tombol **Backup Config**.
4.  Isi data berikut:
    - **Aktifkan Auto-Backup**: Centang (On).
    - **Jadwal Backup**: Contoh `0 2 * * *` (Jam 2 pagi setiap hari).
    - **Folder ID**: Ambil dari URL folder di Google Drive kamu (kode setelah `/folders/`).
    - **Client ID**: Masukkan Client ID kamu.
    - **Client Secret**: Masukkan Client Secret kamu.
    - **Refresh Token**: Masukkan Refresh Token hasil langkah 2.
5.  Klik **Simpan Pengaturan**.

---

## Langkah 4: Verifikasi

1.  Masih di modal **Backup Config**, klik tombol **Jalankan Manual**.
2.  Tunggu beberapa saat hingga muncul pesan sukses.
3.  Cek Google Drive kamu, seharusnya folder `backups` sudah terisi file `.zip` baru.
