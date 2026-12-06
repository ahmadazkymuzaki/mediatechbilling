# Panduan Update Server (Deployment Guide)

Dokumen ini berisi panduan untuk meng-update (memperbarui) sistem aplikasi di server VPS / Production setiap kali ada perubahan kode di komputer lokal.

---

## 🔥 METODE PALING MUDAH & AMAN: Menggunakan Menu "System Update"
Aplikasi Anda ternyata sudah dilengkapi dengan sistem pembaruan cerdas yang secara otomatis melindungi *database* dan pengaturan Anda! Ini adalah cara yang paling direkomendasikan.

### Langkah-langkah Update via Web Panel:
1. **Buat File ZIP di Komputer Anda:**
   - Sorot semua file dan folder aplikasi hasil perubahan di dalam folder lokal Anda (seperti `routes/`, `views/`, `app.js`, `package.json`, dll).
   - **TIPS:** Anda boleh meng-*exclude* atau mengabaikan folder `node_modules/` dan `data/` agar ukuran file ZIP tidak terlalu besar.
   - Jadikan ke dalam satu file berformat **.zip**.
   
2. **Upload di Admin Panel:**
   - Buka aplikasi versi *Live Server* Anda di browser.
   - Masuk ke menu **System Update** (biasanya di `/admin/update`).
   - Pilih tab **Manual ZIP**.
   - Unggah (drag-and-drop) file ZIP yang baru saja Anda buat.
   - Klik tombol **Mulai Update & Ekstrak**.

3. **Keajaiban Proteksi Otomatis:**
   - Sistem akan mengekstrak file ZIP tersebut.
   - **(SANGAT AMAN):** Sistem sudah diprogram secara cerdas untuk **MENGABAIKAN** file konfigurasi rahasia Anda jika terlampir di dalam ZIP. Secara internal sistem akan mencadangkan (*back up*) file `data/billing.db`, `settings.json`, dan `.env` yang asli lalu memulihkannya secara otomatis setelah proses ekstrak selesai!
   - Sistem akan otomatis menjalankan ulang (*restart*) setelah selesai. Anda tinggal me-*refresh* (*hard reload*) browser Anda!

---

## 🛠 Metode Alternatif: Manual via FTP / File Manager
Jika Anda tidak bisa mengakses web panel, Anda masih bisa melakukan pembaruan manual (Klasik) langsung ke dalam direktori *server*.

### 1. Identifikasi File yang Berubah
Tanyakan atau catat *file* mana saja yang baru dibuat atau diubah setiap kali berkonsultasi mengenai perbaikan.
*Contoh Upload Manual:* Upload hanya file `routes/adminTraffic.js` dan `views/admin/network/traffic.ejs` kemudian timpa (*replace*) `app.js`.

### 2. Peringatan Keamanan Jalur Klasik 
**JANGAN PERNAH** menimpa (replace) folder `data/` jika Anda meng-upload seluruh *source code* secara *brute-force* manual via FileZilla/Cyberpanel, karena file `billing.db` (Database Pelanggan) akan ikut hangus tertimpa dengan versi lokal.

---
*Gunakan Metode Web Panel "System Update" sebisa mungkin karena tingkat proteksinya dijamin oleh rutinitas `adminUpdate.js`.*
