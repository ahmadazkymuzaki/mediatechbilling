# Worker GIS, antrean, dan konflik (M3)

## Arsitektur singkat
- **Aplikasi utama** (`app.js`) hanya menerima permintaan dan **menaruh job** di antrean (`gis_sync_jobs`). Ia tidak menjalankan sinkron berat.
- **Worker GIS** (`workers/gisWorker.js`) adalah **proses terpisah** yang mengambil dan menjalankan job. Dengan begitu bot WhatsApp dan billing di proses utama tidak terganggu.
- Keduanya memakai file `mediatech_gis.sqlite` yang sama (mode WAL). Klaim job atomik, jadi boleh menjalankan lebih dari satu worker.
- Worker hanya **membaca** `billing.db`.

## Menjalankan di server (aaPanel / PM2)
```bash
cd /path/ke/aplikasi
pm2 start ecosystem.gis.config.js
pm2 save
pm2 logs mediatech-gis-worker
```
Aplikasi utama **tidak perlu diubah atau di-restart** untuk worker ini. (Restart tetap perlu sekali agar rute `/api/gis/*` baru aktif.)

Variabel `.env` (semua opsional):
| Variabel | Default | Fungsi |
|---|---|---|
| `GIS_DATABASE_PATH` | `data/mediatech_gis.sqlite` | lokasi database GIS |
| `GIS_WORKER_POLL_MS` | 5000 | jeda cek antrean |
| `GIS_SYNC_INTERVAL_MINUTES` | 0 (mati; PM2 config mengisi 15) | sinkron billing->GIS berkala |
| `GIS_MAINTENANCE_HOURS` | 24 | pembersihan log/job/token lama |

## Perilaku job
- **Idempoten:** `idempotency_key` unik; enqueue ulang dengan kunci sama tidak menggandakan.
- **Retry:** gagal -> dijadwalkan ulang dengan exponential backoff (30 dtk, 1, 2, 4 mnt ... maks 1 jam, +-15% jitter).
- **Dead-letter:** setelah `max_attempts` (5) atau error permanen -> status `dead`. Kirim ulang manual: `POST /api/gis/jobs/:uuid/retry`.
- **Worker mati di tengah jalan:** job `running` yang lock-nya >10 menit dipulihkan otomatis.
- **Pemeliharaan:** log >30 hari, job selesai >14 hari, token dicabut/kedaluwarsa >90 hari dibuang. Fitur dan audit tidak disentuh.

## Endpoint
- `GET /api/gis/jobs?status=pending|running|completed|dead` : statistik + daftar
- `POST /api/gis/jobs/sync` body `{"layers":["odp","odc"]}` (kosong = semua) : antrekan sinkron billing
- `POST /api/gis/jobs/:uuid/retry`

## Outbox (sinkron berbasis kejadian)
`services/gis/outbox.js` -> `notifyBillingChange(queue, 'odp')` menggabungkan banyak perubahan menjadi satu job per layer per 2 menit.
**Belum dipasang ke kode billing** (mengubah rute billing yang stabil perlu persetujuan terpisah). Sementara itu pakai sinkron berkala.

## Konflik
Konflik muncul saat impor membawa revisi yang tidak cocok dengan database. **Tidak pernah ditimpa otomatis.**
- `GET /api/gis/conflicts?status=open`
- `GET /api/gis/conflicts/:id` : data lokal vs luar, field yang berbeda, penanda `stale` bila data lokal berubah lagi
- `POST /api/gis/conflicts/:id/resolve` body `{"decision":"keep_local"|"accept_external"|"ignore"}`
Semua keputusan tercatat di `gis_audit_logs`. Hanya database GIS yang berubah, tidak ada penulisan balik ke billing.

## Rollback
- Hentikan worker: `pm2 stop mediatech-gis-worker` (billing tidak terpengaruh).
- Hapus total GIS: hentikan worker + app, hapus `data/mediatech_gis.sqlite*`, jalankan lagi; data akan terisi ulang dari billing lewat sinkron.
- Backup: salin `data/mediatech_gis.sqlite` (dan `-wal`/`-shm` saat proses hidup) atau gunakan `VACUUM INTO`.
