# Arsitektur GIS Bridge

## Prinsip
1. **Billing tetap sumber data utama.** GIS menyalin data dari `data/billing.db` secara **read-only**. Tidak ada kode GIS yang menulis ke billing.
2. **Database terpisah** `data/mediatech_gis.sqlite` (override: `GIS_DATABASE_PATH`). Billing dan GIS tidak saling mengunci.
3. **Tidak ada penghapusan otomatis** dan tidak ada penimpaan diam-diam. Perubahan dari luar masuk lewat preview, deteksi revisi, dan keputusan manusia.
4. **Tidak ada rahasia** di data GIS, ekspor, atau tautan publik.

## Komponen
```
Browser admin ──► /admin/gis (halaman)  ──► /api/gis/*  (login admin + izin GIS)
Google Earth Pro ─► /api/gis/google-earth/* (token baca-saja, publik)
Google Maps JS  ──► /api/gis/google-maps/geojson (sesi admin ATAU token)

app.js (proses utama)                      workers/gisWorker.js (proses PM2 terpisah)
  routes/gisApi.js, gisPublic.js, adminGis.js   services/gis/worker.js  -> jobHandlers.js
        │                                              │
        └────────────► mediatech_gis.sqlite ◄──────────┘   (WAL, klaim job atomik)
                                ▲
                  billingSource.js (baca billing.db, read-only)
```

| Modul | Fungsi |
|---|---|
| `services/gis/schema.js`, `db.js` | skema (hanya menambah), koneksi, migrasi, transaksi diserialkan |
| `repository.js` | CRUD fitur, revisi, soft delete + tombstone, RTree, audit |
| `geometry.js` | validasi WGS84/GeoJSON, panjang (haversine), bbox |
| `billingSource.js` | billing -> fitur GIS (UUID permanen, tanpa data sensitif) |
| `formats/*` | parser/builder KML, KMZ, GeoJSON, CSV |
| `importService.js`, `exportService.js` | preview/dry-run/apply, ekspor |
| `tokenService.js`, `earthService.js`, `navigation.js` | tautan Earth/Maps, tautan navigasi |
| `queueService.js`, `worker.js`, `jobHandlers.js`, `outbox.js` | antrean, retry, dead-letter, worker |
| `conflictService.js` | resolver konflik |
| `permissions.js` | izin GIS per peran/admin |

## Alur data
- **Billing -> GIS:** `billing_sync` (manual lewat tombol, antrean, atau berkala oleh worker). Objek dibuat/diperbarui berdasarkan `source_type + source_id`, UUID tidak berubah. Pelanggan di titik default Jakarta dilewati. Objek yang hilang dari billing hanya dilaporkan.
- **File -> GIS:** Impor = *preview* (tidak menyimpan) -> *apply* (atomik). Objek baru ditambah; objek ada diperbarui **hanya bila revisi di file = revisi di database**; selain itu **konflik**.
- **GIS -> Google:** ekspor file, NetworkLink (Earth Pro), GeoJSON (Maps).
- **Google -> billing:** **tidak ada** penulisan balik. (Bila kelak dibutuhkan, perlu persetujuan dan aturan konflik terpisah.)

## Batasan Google (apa adanya)
Earth Pro: baca otomatis (NetworkLink). Earth Web dan My Maps: hanya alur file, tanpa API dua arah. Maps JS: Data Layer via GeoJSON, butuh API key milik Anda di server.
