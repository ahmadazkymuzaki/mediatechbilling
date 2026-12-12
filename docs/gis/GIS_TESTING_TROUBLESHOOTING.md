# Pengujian & Pemecahan Masalah GIS

## Menjalankan tes
```powershell
node --test --test-force-exit tests/gis/*.test.js     # GIS saja
node --test --test-force-exit tests/*/*.test.js       # seluruh proyek
```
Tes memakai database SQLite sementara/di memori dan **tidak menyentuh** `billing.db` produksi maupun server yang berjalan.

| Berkas | Cakupan |
|---|---|
| `gis-core.test.js` | migrasi idempoten, validasi geometri (termasuk regresi NaN/null), revisi, RTree, soft delete, paginasi |
| `gis-formats-import.test.js` | ekspor tanpa data sensitif, round-trip 4 format, XXE, ZIP bomb, formula injection, impor/konflik/tanpa-hapus |
| `gis-billing-api.test.js` | sinkron billing read-only (hash file tidak berubah), data sensitif, idempoten, API |
| `gis-m2.test.js` | token (hash, kedaluwarsa, cabut), NetworkLink, GeoJSON Maps, penyamaran, ID internal |
| `gis-m3.test.js`, `gis-m3-process.test.js` | antrean, klaim atomik (juga antar **proses OS**), retry/dead-letter, worker, resolver konflik |
| `gis-permissions.test.js` | izin per peran/admin, penegakan di API, NOC ditolak |
| `gis-ui.test.js` | view/JS dashboard, menu, urutan rute publik vs admin |

Yang **belum** otomatis diuji: perilaku dengan data produksi sesungguhnya, Google Earth Pro/Maps sungguhan, dan tampilan di perangkat Anda.

## Masalah umum
| Gejala | Penyebab & solusi |
|---|---|
| `/api/gis/...` 404 | aplikasi belum di-restart setelah update |
| Halaman GIS: "Anda tidak memiliki izin GIS" | akun NOC/bukan admin; atau izin dicabut (`PUT /api/gis/permissions`) |
| Objek GIS 0 | belum menekan **Sinkron dari Billing** |
| Pelanggan di GIS jauh lebih sedikit dari billing | pelanggan di titik default Jakarta / tanpa koordinat dilewati sengaja; perbaiki koordinatnya di billing |
| Antrean menumpuk (Menunggu naik) | worker tidak jalan: `pm2 status`, `pm2 logs mediatech-gis-worker` |
| Job `dead` | lihat `error_message` di daftar job; perbaiki penyebab lalu **Ulangi** |
| Tautan Earth tidak memuat data | token dicabut/kedaluwarsa (404), layer belum dipilih, atau `GIS_PUBLIC_BASE_URL` salah (https/host) |
| Impor ditolak | lihat pesan: ekstensi tak cocok isi, XXE, terlalu besar, koordinat di luar rentang |
| Banyak "Konflik" setelah impor dari Earth/My Maps | wajar: file dari Google tidak membawa `revision` benar; tinjau satu per satu |
| `SQLITE_BUSY` di log | jarang; `busy_timeout` 5 dtk sudah diset. Hindari menjalankan banyak impor besar bersamaan |
