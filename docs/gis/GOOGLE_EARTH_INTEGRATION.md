# Integrasi Google Earth & Google Maps (GIS Bridge)

## Yang BISA dan TIDAK BISA (jujur)

| Fitur | Status |
|---|---|
| Google Earth **Pro** (desktop) membaca data otomatis lewat NetworkLink | **Bisa** (hanya-baca, refresh tiap 5 menit & saat peta digeser) |
| Google Earth **Web** | **Tidak ada API dua arah.** Hanya alur file: ekspor KML/KMZ dari sini, lalu impor manual ke Earth Web (Project > Import KML). Tidak ada sinkron live. |
| Google **My Maps** | **Tidak ada API resmi** untuk membaca/menulis peta. Hanya alur file: ekspor KML/CSV/GeoJSON, lalu Import di My Maps. Tidak ada sinkron live. |
| Google **Maps JavaScript API** (Data Layer) | **Bisa**, lewat endpoint GeoJSON. Perlu API key milik Anda (di `.env`/Google Cloud, bukan di repo). |
| Edit di Earth/My Maps otomatis masuk billing | **Tidak.** Perubahan dari luar harus lewat Impor (preview, dry-run, deteksi konflik, persetujuan). |

## Google Earth Pro (NetworkLink)
1. Admin membuat token: `POST /api/gis/tokens` body `{"label":"Tim lapangan","purpose":"google_earth","days":90}`.
   Respons memuat `network_link_url`. **Tampil sekali saja**; simpan.
2. Earth Pro: *File > Open* (atau *Add > Network Link*), tempel/buka tautan tersebut.
3. Setiap layer muncul sebagai folder yang bisa dinyalakan/dimatikan; data mengikuti area yang sedang dilihat (BBOX).

Keamanan tautan:
- Token acak 256-bit, hanya hash yang disimpan, kedaluwarsa (maks 365 hari), bisa dicabut (`DELETE /api/gis/tokens/:id`).
- Hanya-baca. Tanpa kredensial, telepon, alamat, atau ID internal billing.
- Layer pelanggan **tidak** ikut secara bawaan; bila dipilih, nama pelanggan tetap disamarkan menjadi "Pelanggan".
- Tautan yang bocor: cabut token, buat yang baru.
- Atur `GIS_PUBLIC_BASE_URL=https://domain-anda` di `.env` bila server di belakang proxy.

## Google Maps JavaScript API (Data Layer)
`GET /api/gis/google-maps/geojson?layer=odp,odc&status=active&bbox=w,s,e,n&updated_since=ISO&limit=500&cursor=N`
- Dari halaman admin (sesi login): tanpa token, data lengkap.
- Dari tempat lain: token `purpose=google_maps` lewat header `Authorization: Bearer ...` (disarankan) atau `?token=`.
  Dengan token: dibatasi layer token, nama pelanggan disamarkan.
- Paginasi: ikuti `next_cursor` sampai `null`.
- Contoh: `map.data.loadGeoJson('/api/gis/google-maps/geojson?layer=odp')`.
- Tiap titik membawa `navigate_url` (Google Maps directions) untuk teknisi.

## Alur file (Earth Web / My Maps)
1. Ekspor: `GET /api/gis/export?format=kml|kmz|geojson|csv&layer=odp,odc`.
2. Impor ke Earth Web / My Maps secara manual lewat antarmukanya.
3. Setelah diedit di sana, ekspor lagi lalu unggah lewat `POST /api/gis/import/preview` -> tinjau -> `apply`.
   File ekspor membawa `uuid` dan `revision`; bila revisi di file berbeda dari database, hasilnya **konflik** (tidak menimpa).

## Konfigurasi
| Variabel | Fungsi |
|---|---|
| `GIS_DATABASE_PATH` | (opsional) lokasi `mediatech_gis.sqlite` |
| `GIS_PUBLIC_BASE_URL` | (opsional) basis URL tautan token |
| `GOOGLE_MAPS_API_KEY` | (opsional, hanya jika memakai Maps JS di halaman) simpan di server, batasi per domain di Google Cloud |
