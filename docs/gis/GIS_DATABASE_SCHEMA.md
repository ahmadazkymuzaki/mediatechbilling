# Skema Database GIS (`mediatech_gis.sqlite`)

Versi skema saat ini: **3** (`gis_meta.schema_version`). Migrasi berjalan otomatis saat database dibuka dan **hanya** memakai `CREATE ... IF NOT EXISTS` (aman dijalankan berulang; tidak ada DROP/ALTER destruktif).

| Tabel | Isi |
|---|---|
| `gis_features` | objek: `uuid` (permanen), `source_type`/`source_id` (penunjuk ke billing), `layer_code`, `feature_code`, `name`, `status`, titik representatif, `properties_json`, `revision`, `deleted_at` |
| `gis_geometries` | geometri GeoJSON (WGS84) per fitur |
| `gis_feature_rtree` | indeks spasial R-Tree (filter bbox cepat) |
| `gis_layers` | definisi layer (nama, warna, urutan) |
| `gis_feature_relations` | relasi (ODC->ODP `feeds`, ODP->pelanggan `serves`) |
| `gis_external_mappings` | pemetaan ke ID penyedia luar (disiapkan; belum dipakai) |
| `gis_sync_connections` | konfigurasi koneksi penyedia (disiapkan; belum dipakai) |
| `gis_sync_jobs` | antrean job: status, percobaan, `available_at`, `idempotency_key` unik |
| `gis_sync_logs` | log eksekusi job |
| `gis_sync_conflicts` | konflik revisi (data lokal vs luar, status keputusan) |
| `gis_import_batches` / `gis_export_batches` | riwayat impor (termasuk rencana preview) / ekspor |
| `gis_tombstones` | catatan penghapusan lunak |
| `gis_access_tokens` | token baca-saja: **hanya hash SHA-256**, kedaluwarsa, dicabut, pemakaian |
| `gis_permission_overrides` | izin GIS per admin (menimpa bawaan peran) |
| `gis_audit_logs` | audit semua perubahan penting |

## Jenis objek
Layer bawaan: `customers`, `odc`, `odp`, `poles`, `backbone`, `feeder`, `cables`, `pop`, `olt`, `ap`, `imported`. Titik (Point) atau garis (LineString/MultiLineString) untuk kabel; Polygon didukung untuk impor.

## Aturan data
- Koordinat WGS84, urutan GeoJSON `[lng, lat]`; lat -90..90, lng -180..180; `NaN/null/boolean/string kosong` ditolak.
- Maks 50.000 koordinat per geometri.
- Setiap perubahan isi menaikkan `revision`; penulisan identik tidak mengubah apa pun.
- Hapus = lunak (`deleted_at` + tombstone), tidak pernah `DELETE` fitur.

## Backup & pemulihan
Salin `data/mediatech_gis.sqlite` (+ `-wal`/`-shm` bila proses hidup) atau `VACUUM INTO 'backup.sqlite'`. Database ini **dapat dibangun ulang** dari billing lewat sinkron, kecuali: token, izin, riwayat audit/impor, dan keputusan konflik.
