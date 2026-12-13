# Referensi API GIS

Semua di bawah `/api/gis` memerlukan **login admin** (sesi) kecuali disebut lain, dibatasi laju, dan menegakkan **izin GIS** (kolom Izin). Respons galat berbentuk `{success:false, code, message}`; galat internal tidak membocorkan detail.

| Metode & path | Izin | Fungsi |
|---|---|---|
| `GET /health` | view | status modul + versi skema |
| `GET /layers` | view | layer + jumlah objek |
| `GET /features?layer=&status=&bbox=w,s,e,n&updated_since=&limit=&cursor=` | view | GeoJSON (kursor paginasi, maks 2000) |
| `GET /features/:uuid` | view | satu fitur + tautan navigasi Google |
| `POST /sync/billing` `{layers?}` | sync | sinkron langsung billing -> GIS |
| `POST /import/preview` (multipart `file`) | import | analisis tanpa menyimpan |
| `POST /import/:batch/apply` / `.../cancel` | import | terapkan / batalkan batch |
| `GET /import/batches` | view | riwayat impor |
| `GET /export?format=kml\|kmz\|geojson\|csv&layer=&status=&bbox=` | export | unduh |
| `GET /conflicts?status=` , `GET /conflicts/:id` | view | daftar / detail konflik |
| `POST /conflicts/:id/resolve` `{decision}` | conflict.resolve | `keep_local` \| `accept_external` \| `ignore` |
| `GET /jobs` , `POST /jobs/sync` , `POST /jobs/:uuid/retry` | view / sync | antrean worker |
| `GET/POST /tokens`, `DELETE /tokens/:id` | token.manage | tautan Earth/Maps |
| `GET /permissions/me` | (login) | izin efektif Anda |
| `GET/PUT /permissions` | permissions.manage | kelola izin per admin |
| `GET /gis/peta/:token` (di luar `/api/gis`) | token `google_maps` | Halaman peta web bersama (HTML, baca-saja, CSP ketat, 404 seragam) |
| `GET /google-maps/geojson` | view **atau** token `google_maps` | Data Layer Maps JS |
| `GET /google-earth/network-link/:token.kml`, `/google-earth/data/:token.kml?layer=&BBOX=` | **token** (publik) | NetworkLink Earth Pro |

## Catatan
- **Impor** menolak: ekstensi tak cocok dengan isi, XXE (`DOCTYPE/ENTITY`), ZIP bomb (rasio/ukuran), path berbahaya, >20 MB, >50.000 fitur. Hasil preview: `new/update/conflict/duplicate/invalid`.
- **Token publik**: kegagalan apa pun (salah/kedaluwarsa/dicabut/layer di luar scope) = `404` seragam. Respons `Cache-Control: private, no-store`, `X-Robots-Tag: noindex`.
- **Token** hanya membaca; nama pelanggan disamarkan ("Pelanggan"); ID internal billing (`source_id`, `billing_id`, `odp_id`) dihapus.
- **Rate limit** (produksi): API admin 120/mnt, impor 20/10 mnt, Earth publik 60/mnt per IP.
- Contoh GeoJSON untuk Maps: `map.data.loadGeoJson('/api/gis/google-maps/geojson?layer=odp,odc')`.
