# Deploy, Backup, dan Rollback GIS Bridge

## Yang berubah di server
| Perubahan | Sifat |
|---|---|
| `data/mediatech_gis.sqlite` dibuat otomatis saat pertama dipakai | file baru, billing tidak disentuh |
| Rute `/api/gis/*`, `/admin/gis` | baru; **perlu restart aplikasi sekali** |
| Menu "GIS Integration" (Infra & Mapping), tombol "GIS" di Network Mapping | tambahan UI |
| Worker `mediatech-gis-worker` | proses PM2 **baru & terpisah** (opsional) |

Tidak ada migrasi pada `billing.db`. Tidak ada dependensi baru (memakai paket yang sudah terpasang).

## Langkah deploy
1. Backup biasa (billing). `git pull` lalu restart aplikasi utama seperti biasa.
2. Buka **Admin > Infra & Mapping > GIS Integration**, klik **Sinkron dari Billing** (aman, hanya membaca billing).
3. (Opsional, untuk sinkron otomatis) jalankan worker:
   ```bash
   pm2 start ecosystem.gis.config.js && pm2 save
   ```
4. Cek: halaman GIS memuat, jumlah objek terisi, `pm2 logs mediatech-gis-worker` tanpa galat.

## `.env` (semua opsional)
| Variabel | Default | Fungsi |
|---|---|---|
| `GIS_DATABASE_PATH` | `data/mediatech_gis.sqlite` | lokasi database GIS |
| `GIS_PUBLIC_BASE_URL` | dari permintaan | basis URL tautan (isi `https://domain-anda` bila di balik proxy) |
| `GIS_SYNC_INTERVAL_MINUTES` | 0 (PM2 config: 15) | sinkron berkala oleh worker |
| `GIS_WORKER_POLL_MS` | 5000 | jeda cek antrean |
| `GIS_MAINTENANCE_HOURS` | 24 | pembersihan log/job/token lama |
| `GOOGLE_MAPS_API_KEY` | - | hanya bila memakai Maps JS; simpan di server, batasi domain |

## Reverse proxy (nginx/aaPanel)
Pastikan `X-Forwarded-Proto`/`Host` diteruskan (agar tautan berskema https benar) atau set `GIS_PUBLIC_BASE_URL`. Batas unggah proxy harus >= 20 MB agar impor file besar tidak ditolak proxy.

## Backup
- File: `data/mediatech_gis.sqlite` (+ `-wal`, `-shm` bila proses hidup) atau `VACUUM INTO`.
- **Belum otomatis masuk skrip backup billing yang sudah ada** — tambahkan ke jadwal backup Anda.
- Yang tidak dapat dibangun ulang dari billing: token, izin, audit, riwayat impor, keputusan konflik.

## Rollback
1. `pm2 stop mediatech-gis-worker` (tidak memengaruhi billing).
2. Kembalikan kode ke commit sebelumnya dan restart aplikasi; rute GIS hilang, billing normal.
3. Database GIS bisa dibiarkan atau dihapus (`data/mediatech_gis.sqlite*`); billing tidak bergantung padanya.
