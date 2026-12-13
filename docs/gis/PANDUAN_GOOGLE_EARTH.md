# Panduan: Menampilkan Data Billing di Google Earth

Panduan langkah demi langkah untuk admin MediaTech. Referensi teknis ada di dokumen `GIS_*.md` pada folder ini.

## Ringkasan: mana yang butuh API key?
| Tujuan | Butuh API key? |
|---|---|
| Google Earth **Pro** (aplikasi desktop, gratis) | **Tidak** |
| Google Earth **Web** / Google **My Maps** | **Tidak** (tidak ada API; hanya impor file manual) |
| Google **Maps JavaScript** (peta Google di halaman web) | **Ya** (lihat bagian D). Belum dipakai oleh halaman billing saat ini. |

---

## A. Persiapan (sekali saja)
1. Pastikan aplikasi billing sudah diperbarui dan **di-restart** (rute GIS baru aktif setelah restart).
2. (Server produksi) tambahkan di `.env`:
   ```
   GIS_PUBLIC_BASE_URL=https://mediatechdigital.net
   ```
   lalu restart. Ini membuat tautan Earth memakai alamat yang benar.
3. Login sebagai admin, buka **Admin > Infra & Mapping > GIS Integration**.
4. Klik **Sinkron dari Billing**. Ini hanya *membaca* billing dan mengisi data GIS. Hasilnya: jumlah objek per layer.
   - Pelanggan di titik default Jakarta atau tanpa koordinat **sengaja dilewati**. Perbaiki koordinatnya di billing bila ingin ikut tampil.

## B. Cara 1 - Ekspor file (paling mudah)
Cocok untuk melihat data sekali atau membagikan file ke teknisi.
1. Di bagian **Layer & Ekspor**, klik **KML** (atau **KMZ** untuk file lebih kecil).
2. Buka **Google Earth Pro**, pilih **File > Open**, lalu pilih file yang diunduh.
3. Data muncul per folder: Customers, ODC, ODP, Poles, Fiber Backbone/Feeder/Distribution, OLT, Access Point. Centang/hilangkan centang untuk menampilkan layer.

Catatan: ini salinan pada saat diunduh; tidak ikut berubah bila billing berubah. File ekspor tidak memuat telepon, alamat, PPPoE/ONU, kredensial, atau IP perangkat.

## C. Cara 2 - Tautan otomatis (NetworkLink)
Data di Earth Pro diperbarui sendiri (tiap 5 menit dan saat peta digeser). Hanya `super_admin` yang dapat membuat tautan.
1. Di bagian **Tautan Google Earth / Google Maps**:
   - **Nama**: misalnya "Tim lapangan".
   - **Untuk**: *Google Earth Pro*.
   - **Hari**: masa berlaku (maks 365).
   - **Layer**: pilih yang ingin dibagikan. Layer pelanggan tidak dicentang bawaan; bila dipilih, nama pelanggan tetap disamarkan menjadi "Pelanggan".
2. Klik **Buat tautan**, lalu **Salin**. **Tautan hanya tampil sekali.**
3. Di Google Earth Pro: **Add > Network Link**.
   - *Name*: bebas.
   - *Link*: tempel tautan tadi.
   - Klik **OK**.
4. Folder per layer muncul di panel kiri dan terisi otomatis.

Penting:
- Tautan dari `localhost:8855` hanya berfungsi di PC yang sama. Untuk komputer lain, buat tautan dari halaman **server produksi**.
- Siapa pun yang memegang tautan dapat melihat layer yang dipilih (hanya baca). **Jangan bagikan sembarangan.**
- Tautan bocor atau tidak dipakai lagi? Klik **Cabut** pada daftar tautan. Efeknya langsung.

## C2. Peta web untuk tim lapangan (buka di HP atau browser, tanpa login)
Cara paling praktis membagikan peta ke teknisi atau mitra.
1. Di halaman **GIS Integration**, bagian "Tautan", pilih **Untuk: Peta web untuk tim**.
2. Centang layer yang boleh dilihat (cukup ODC, ODP, Tiang, kabel; layer Pelanggan jangan dicentang untuk pihak luar). Klik **Buat tautan** dan salin hasilnya sekarang, karena tidak ditampilkan lagi.
3. Kirim tautan itu (bentuknya `https://domain-anda/gis/peta/...`). Penerima cukup membukanya, tanpa akun billing.
4. Di halaman itu penerima bisa: mencari nama/kode (mis. ODP-12), menyalakan atau mematikan layer, mengetuk objek untuk melihat info, **Navigasi** ke Google Maps, menyalin koordinat, dan memakai tombol lokasi saya. Data dimuat ulang otomatis tiap 5 menit.
5. Halaman bersifat baca-saja. Tautan bisa dicabut kapan saja di tabel Tautan (efeknya langsung: halaman menjadi 404).

Peta dasar: bila `GOOGLE_MAPS_API_KEY` terisi di `.env` server (bagian D), halaman memakai Google Maps. Bila kosong atau key ditolak Google, halaman otomatis memakai OpenStreetMap, jadi tetap berfungsi tanpa key.
Pastikan `GIS_PUBLIC_BASE_URL=https://domain-anda` terisi agar tautan memakai https.

## D. API key Google Maps (opsional, untuk Peta web)
Tidak diperlukan untuk Google Earth, dan tidak wajib untuk Peta web (ada OpenStreetMap sebagai cadangan). Bila ingin tampilan Google Maps:
1. Buka **console.cloud.google.com** dan buat project.
2. Aktifkan **Maps JavaScript API**.
3. Buat **API key** di menu Credentials.
4. **Batasi key**: *HTTP referrers* = `https://mediatechdigital.net/*`; *API restrictions* = hanya Maps JavaScript API.
5. Google biasanya mewajibkan akun penagihan (ada kuota gratis bulanan).
6. Simpan di `.env` **server** sebagai `GOOGLE_MAPS_API_KEY=...`. Jangan ditaruh di repo, chat, atau file yang dibagikan.

Key dibatasi per domain, jadi aman dipakai di halaman peta: server hanya menyisipkannya ke halaman yang tokennya valid, dan tidak pernah ada di repo.
Untuk pengembang: data mentah tersedia di `/api/gis/google-maps/geojson` (token dikirim lewat header `Authorization: Bearer`).

## E. Google Earth Web dan My Maps (tanpa API)
Google tidak menyediakan sinkron langsung. Alurnya lewat file:
1. Unduh KML (bagian B).
2. **Earth Web**: *Project > Import KML file*. **My Maps**: buat peta baru, lalu *Import*.
3. Bila diedit di sana lalu ingin dimasukkan kembali: ekspor dari Google, lalu di halaman GIS gunakan **Impor File**.
   - Klik **Preview** dulu (belum menyimpan apa pun).
   - Periksa ringkasan *Baru / Diperbarui / Konflik / Tidak valid*, lalu **Terapkan**.
   - Objek yang sudah ada dan revisinya tidak cocok menjadi **konflik**: Anda putuskan sendiri (pertahankan / terima data luar / abaikan). Tidak ada yang ditimpa atau dihapus otomatis.
   - Perubahan dari luar **tidak** mengubah data billing.

## F. Sinkron otomatis (opsional)
Agar data GIS selalu segar tanpa menekan tombol, jalankan worker (proses terpisah, tidak mengganggu billing/WhatsApp):
```bash
pm2 start ecosystem.gis.config.js
pm2 save
```
Atur interval lewat `GIS_SYNC_INTERVAL_MINUTES` (bawaan config PM2: 15 menit).

## G. Bila ada masalah
| Gejala | Solusi |
|---|---|
| Halaman GIS tidak ada / 404 | aplikasi belum di-restart setelah update |
| Objek GIS = 0 | klik **Sinkron dari Billing** |
| Pelanggan di GIS lebih sedikit dari billing | koordinat default/kosong dilewati; perbaiki koordinat di billing |
| Tautan Earth tidak memuat data | tautan dicabut/kedaluwarsa, layer belum dipilih, atau alamat tautan salah (cek `GIS_PUBLIC_BASE_URL`) |
| Impor ditolak | baca pesan: ekstensi tidak cocok isi file, terlalu besar (maks 20 MB), koordinat di luar rentang |
| Antrean "Menunggu" terus naik | worker tidak berjalan: `pm2 status` lalu `pm2 logs mediatech-gis-worker` |

Detail lain: `GIS_DEPLOYMENT.md` (deploy, backup, rollback), `GIS_SECURITY.md` (izin & keamanan), `GIS_TESTING_TROUBLESHOOTING.md`.
