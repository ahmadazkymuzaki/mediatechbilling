# Changelog - 2026-07-03

## 🌐 Penambahan Mode Koneksi MikroTik REST API (RouterOS v7+)
Menambahkan opsi koneksi REST API untuk MikroTik sebagai alternatif yang lebih stabil daripada API biner port 8728/8729 standar.

### Detail Perubahan:
1. **Backend Integration (`config/mikrotik.js`)**:
   - Menambahkan class `MikrotikRestClient` yang mewarisi `EventEmitter` agar kompatibel dengan sistem error handling asinkron di billing.
   - Menggunakan `axios` dan `https.Agent` dengan `rejectUnauthorized: false` untuk mengabaikan peringatan sertifikat SSL bawaan router (*self-signed*).
   - Mengembangkan parser parameter `parseRosArgs` untuk mengubah query CLI (seperti `?name=...` atau `=.proplist=...`) ke request JSON REST API standar (`#query`, `#proplist`).
   - Memodifikasi `connectToMikrotik` agar mendeteksi pengaturan `user_auth_mode` dan otomatis menginstansiasi client REST API jika dipilih.
2. **Settings UI (`views/admin/settings/adminSetting.ejs`)**:
   - Menambahkan opsi radio button **MikroTik REST API (v7+)** di form pengaturan metode autentikasi PPPoE.
   - Menambahkan penyesuaian dinamis saat render field setting dimuat dari data database.

---

## 💾 Pembuatan Migrasi Database untuk Cache Tables (`mikrotik_users_cache` & `hotspot_users_cache`)
Menyediakan migrasi database SQLite untuk tabel cache lokal yang digunakan oleh `mikrotikMirrorService`. Sebelumnya, tabel-tabel ini dipanggil oleh *mirror service* namun strukturnya belum didefinisikan di skema utama maupun file migrasi.

### Detail Perubahan:
1. **Skema Utama (`database/schema.sql`)**:
   - Menambahkan perintah `CREATE TABLE IF NOT EXISTS` untuk `mikrotik_users_cache` dan `hotspot_users_cache` tepat setelah tabel `routers` agar instalasi bersih (*fresh install*) langsung menyertakan tabel-tabel ini.
2. **File Migrasi Baru (`migrations/2026-07-03-create-mikrotik-cache-tables.sql`)**:
   - Membuat file migrasi SQL agar server yang melakukan pembaruan otomatis via *updater* (atau `npm run migrate`) mendeteksi tabel yang belum ada di database yang lama dan menambahkannya secara aman tanpa merusak data lain.
