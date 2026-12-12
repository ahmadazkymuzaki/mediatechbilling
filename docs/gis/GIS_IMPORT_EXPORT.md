# Impor & Ekspor (KML, KMZ, GeoJSON, CSV)

## Ekspor
Halaman GIS Integration -> Layer & Ekspor, atau `GET /api/gis/export?format=kml|kmz|geojson|csv&layer=odp,odc&status=&bbox=`.
Setiap objek membawa `uuid`, `layer`, `code`, `status`, `revision` (dipakai saat impor kembali). KML memuat gaya per layer dan satu folder per layer (Customers, ODC, ODP, Poles, Fiber Backbone/Feeder/Distribution, POP, OLT, Access Point).

## Impor (aman, bertahap)
1. **Preview** — file dianalisis, **tidak ada yang disimpan**. Hasil: Baru, Diperbarui, Konflik, Duplikat, Tidak valid (dengan alasan per baris).
2. **Terapkan** — atomik; batch yang sama tidak bisa diterapkan dua kali. Atau **Batalkan**.
3. **Konflik** — tinjau data lokal vs file, putuskan: pertahankan / terima data luar / abaikan.

Aturan pencocokan objek: `uuid` -> `source_type+source_id` -> `layer+kode`.

| Kondisi | Hasil |
|---|---|
| tidak ada yang cocok | **Baru** |
| cocok & isi sama | tidak berubah |
| cocok, `revision` di file = database | **Diperbarui** (revisi naik) |
| cocok, `revision` beda / tidak ada di file | **Konflik** (tidak ditimpa) |
| objek ada di database tapi tidak ada di file | **tidak diapa-apakan** (tidak pernah dihapus) |
| geometri/koordinat tidak valid | **Tidak valid** (dilewati, baris lain tetap diproses) |

Layer ditentukan dari kolom `layer`/`type` (CSV), `ExtendedData` atau nama `Folder` (KML). Tanpa petunjuk -> layer `imported`.

## CSV
Kolom terdeteksi otomatis: `latitude|lat|lintang`, `longitude|lng|lon|bujur`, `name|nama`, `type|layer|jenis`, `status`, `code|kode`, `uuid`, `revision`, `description`. Pemisah `,` atau `;`, koma desimal, dan BOM UTF-8 didukung. Hanya titik.

## Batas
20 MB per file, 50.000 fitur, 50.000 koordinat per geometri, KMZ: 200 entri / 30 MB hasil ekstrak.

## Alur Google Earth Web & My Maps (tanpa API)
Ekspor KML -> impor manual di Earth Web / My Maps -> edit -> ekspor dari sana -> unggah di Impor File (preview -> terapkan). Karena Google tidak membawa `revision` kembali dengan andal, objek yang sudah ada kemungkinan besar menjadi **konflik** untuk Anda putuskan; objek baru masuk sebagai **Baru**.
