# ACS Dashboard + Deployment GenieACS Baru (Terisolasi)

> Status: kode & paket deployment siap; **belum ada yang dijalankan ke production**. Cutover butuh persetujuan eksplisit.

## 1. Arsitektur
```
Browser ─► Billing (Express: auth + permission acs.* + rate limit + audit) ─► services/acs/* ─► NBI 127.0.0.1:7657 (ACS BARU)
ONU ─► CWMP baru :7647 ─► MongoDB BARU :27118
ACS LAMA + MongoDB LAMA: tidak disentuh.
```
- Frontend hanya memanggil `/admin/acs/api/*`. NBI tidak pernah diakses browser; kredensial NBI hanya dari env.
- Daftar ONU dibaca dari tabel ringkasan lokal `acs_device_cache` (sinkron berhalaman, projection) sehingga 1.500 ONU tidak membebani NBI. Detail per tab dibaca live dengan projection selektif + cache TTL (`ACS_CACHE_TTL_MS`, default 30 dtk).

## 2. Konfigurasi (env)
| Env | Default | Keterangan |
|---|---|---|
| `ACS_NBI_URL` | – | URL NBI ACS **baru** (mis. `http://127.0.0.1:7657`). Kosong ⇒ memakai `genieacs_*` di settings (ACS lama, **baca saja**). |
| `ACS_NBI_USER` / `ACS_NBI_PASS` | – | Kredensial NBI. Jangan commit. |
| `ACS_ALLOW_ACTIONS_LEGACY` | `false` | Izinkan aksi tulis ke ACS lama. Biarkan `false` agar tidak ada dua kontrol/ubah produksi tanpa sengaja. |
| `ACS_SYNC_ENABLED` | `false` | Aktifkan sinkron terjadwal. Tanpa ini, gunakan tombol "Sinkron sekarang". |
| `ACS_SYNC_INTERVAL_MIN` / `ACS_SYNC_PAGE_SIZE` | 10 / 200 | |
| `ACS_ONLINE_THRESHOLD_MIN` | 15 | Online = last inform ≤ nilai ini. |
| `ACS_TASK_TIMEOUT_MS` | 120000 | Task pending melewati ini ⇒ `timeout` & dihapus dari antrean NBI. |
| `ACS_HTTP_TIMEOUT_MS` / `ACS_CONN_REQ_TIMEOUT_MS` | 10000 / 5000 | |

Aman diaktifkan bertahap: dashboard tanpa env baru tetap hanya membaca ACS lama.

## 3. Fitur
- **Dashboard**: KPI (total/online/offline/RX lemah/tertaut/task gagal), model, task terbaru, status NBI.
- **ONU Management**: cari (serial, device ID, PPPoE, SSID, IP, nama/telepon pelanggan), filter status/model/mapping, sort, pagination server-side.
- **ONU Detail** (11 tab): Overview, Device Information, WAN, LAN, WiFi, Optical, Statistics, Configuration, Provisioning, Task History, Event History. Semua nilai berasal dari data aktual perangkat; yang tidak dilaporkan tampil "—" (tidak ada parameter karangan). Band WiFi hanya ditampilkan bila terbukti dari data perangkat.
- **WiFi**: ubah SSID/password/aktif-nonaktif per interface nyata (TR-098/TR-181). Password 8–63 ASCII; tidak pernah masuk log, audit, atau respons.
- **Remote actions** (task resmi GenieACS): reboot, refresh object/parameter/inform, set parameter (allowlist; `ManagementServer.*`, password, remote-access diblokir di backend), factory reset (hanya `super_admin`; token sekali pakai 60 dtk, terikat admin+device, wajib mengetik `RESET <serial>`, + konfirmasi dialog, rate limit 5/10 menit). Status: pending → running → success/failed/timeout.
- **Provisioning**: daftar preset/provision/virtual parameter/file (read-only, isi script tidak dikirim ke browser), tag per-ONU (`super_admin`), riwayat. Tidak ada provisioning massal.
- **Event History**: transisi online/offline berdasarkan last inform (dicatat saat sinkron) + audit tindakan. Catatan: NBI GenieACS tidak menyediakan log event CWMP historis, jadi riwayat ini diturunkan dari sinkron, bukan dari log CWMP.
- **Integrasi Billing**: mapping ONU↔pelanggan (`acs_customer_link`, 1:1, tanpa duplikasi), auto-mapping hanya untuk kecocokan eksak & unik (`customers.onu_sn` → `onu_devices.serial_number` → `pppoe_username`; ambigu dilewati dan dilaporkan), kartu "Status ACS" + ubah WiFi di profil pelanggan admin, status ACS baca-saja di detail pelanggan portal teknisi (dibatasi wilayah teknisi), tautan dua arah.

## 4. Keamanan
- Auth admin session; permission: `acs.view` (admin/super_admin), `acs.wifi`/`acs.action`/`acs.link` (admin/super_admin), `acs.provision` & `acs.factory_reset` (super_admin). NOC dan Bearer API-token tetap tidak boleh aksi tulis.
- Rate limit: baca 240/mnt, tulis 30/mnt, aksi berbahaya 5/10 mnt. CSRF: guard global yang sudah ada.
- Audit: `acs_audit_log` & `acs_task_log` (kunci sensitif di-redact). Error NBI disanitasi (tanpa header Authorization).
- NBI wajib loopback. **Temuan audit**: `settings.json` contoh memakai IP publik `:7557` — verifikasi dari jaringan luar bahwa NBI lama tidak terjangkau.

## 5. Skema DB (non-destruktif, `CREATE TABLE IF NOT EXISTS`, otomatis saat pertama dipakai)
`acs_device_cache`, `acs_customer_link`, `acs_task_log`, `acs_audit_log`, `acs_device_event`. Tidak ada ALTER/DROP pada tabel existing. **Backup SQLite sebelum rilis** (`sqlite3 data/billing.db ".backup 'backup.db'"`).

## 6. Deployment ACS baru (`deploy/acs-baru/`) — jangan dijalankan tanpa persetujuan
1. `bash audit-acs-lama.sh | tee audit.txt` (read-only): versi, port, unit, resource, NBI publik?
2. Cocokkan port di `env.example` (CWMP 7647, NBI 7657, FS 7667, UI 3100, Mongo 27118) dengan hasil audit.
3. Backup: `mongodump` MongoDB **lama** + SQLite Billing.
4. `bash install-acs-baru.sh` (dry-run) → tinjau → `I_HAVE_BACKUP=yes sudo -E bash install-acs-baru.sh --apply`.
   Isolasi: user `genieacs-new`, `/opt/genieacs-new`, `/etc/genieacs-new/env` (600/640, secret acak), MongoDB terpisah dengan auth + `cacheSizeGB 0.5` + `MemoryMax=1G`, unit `genieacs-new-*`/`mongod-acs-new`, log `/var/log/genieacs-new/`. Preflight menolak bila port/direktori/unit sudah ada. Skrip tidak memanggil systemctl pada unit lama.
5. `verify-acs-baru.sh` → NBI baru hidup, loopback, ACS lama tetap hidup, memori.
6. Set di env Billing: `ACS_NBI_URL=http://127.0.0.1:7657`, `ACS_NBI_USER/PASS`, restart Billing (jadwal restart di luar jam sibuk).
Estimasi memori tambahan ≈ 1,5–2 GB (Mongo 1 GB + 4 proses Node ≤ 1,4 GB batas) di server 7,57 GB — pantau `free -m` sebelum/ sesudah.

## 7. Migrasi bertahap & rollback (menunggu persetujuan tiap tahap)
1. Tahap 0: ACS baru kosong, dashboard hanya membaca ACS lama. Tidak ada perubahan ONU.
2. Tahap 1: 1–3 ONU uji (internal) — ubah ACS URL ONU **tersebut saja** ke ACS baru (via ACS lama/OLT); pastikan ONU itu tidak lagi informs ke ACS lama (satu ACS per ONU). Salin virtual parameter/preset yang dibutuhkan ke ACS baru (export dari ACS lama, impor manual setelah ditinjau).
3. Tahap 2: per PON kecil, jendela perawatan, setelah tahap 1 stabil ≥ 1 minggu.
4. Tahap 3: sisanya bertahap; ACS lama dipertahankan sampai semua ONU pindah.
**Rollback**: kembalikan ACS URL ONU yang dipindah ke ACS lama; unset `ACS_NBI_URL`; `bash rollback-acs-baru.sh` (hanya unit baru; data tidak dihapus). **Cutover tidak dilakukan otomatis.**

## 8. Backup / restore ACS baru
`backup-acs-baru.sh` (mongodump gz + ext). Restore: `mongorestore --uri "$GENIEACS_MONGODB_CONNECTION_URL" --gzip --archive=<file> --drop` pada instance **baru** saja.

## 9. Pengujian
`node --test --test-force-exit tests/acs/acs.test.js` — memakai **mock NBI** (fixture 1.500 ONU); **bukan uji hardware/ONU**. Hasil terakhir: 11/11 lulus (parser parameter, allowlist/deny task, permission, sync berhalaman+projection, filter/cari/pagination/anti-SQLi, status task pending/success/timeout/failed, factory reset berlapis, WiFi tanpa kebocoran password, blokir aksi ke ACS lama, mapping tanpa duplikasi, provisioning tanpa isi script, projection+cache detail).
Benchmark mock (mesin dev, NBI lokal): sync 1.500 ONU ≈ 2,5 dtk (8 halaman × 200); query daftar 25 baris ≈ 1–2 ms. Angka produksi akan berbeda (latensi NBI/MongoDB nyata) — **ukur ulang di staging**.

## 10. Belum diverifikasi / keterbatasan
- Belum diuji terhadap GenieACS/ONU nyata (tidak ada perangkat/akses server). Path parameter mengikuti TR-098/TR-181 umum + ZTE; vendor lain mungkin perlu penambahan di `acsParams.js`.
- Sintaks `$regex` NBI tidak dipakai (pencarian lewat SQLite lokal) justru untuk menghindari asumsi versi.
- Skrip deployment hanya divalidasi sintaksnya (`bash -n`), belum dijalankan.
- Scheduler lama `genieacsScheduler` (auto-summon massal tiap 6 jam, `GET /devices` penuh) **tidak diubah** (di luar lingkup); direkomendasikan ditinjau karena berat untuk 1.500 ONU.

## 11. Hasil audit server ACS lama (2026-12-09, host 192.168.50.11)
- Ubuntu 22.04, 4 core, **RAM total 3,7 GB** (terpakai ~1,25 GB, tersedia ~2,3 GB), swap 3,4 GB, disk `/` 31 GB sisa 8,6 GB (71%).
- GenieACS **1.2.12**, MongoDB **7.0.20**, Node **18.20.8**. Service: `genieacs-cwmp`, `genieacs-nbi`, `genieacs-ui`, `mongod` (tidak ada `genieacs-fs`). Env di `/opt/genieacs/genieacs.env`, user `genieacs`.
- Port: CWMP 7547, NBI 7557, UI 3000 mendengarkan di **semua interface**; Mongo 27017 hanya loopback. `ufw` **inactive**. Port rencana baru (7647/7657/7667/3100/27118) bebas.
- Proses GenieACS berjalan sebagai beberapa worker (default = jumlah core; ±85–95 MB RSS per proses, cwmp ≥4, ui ≥3, nbi ≥2); mongod ±186 MB.
- Tidak terlihat proses Billing (node app.js) di mesin ini → Billing kemungkinan di server lain (perlu konfirmasi).
### Dampak pada rencana
- Anggaran memori ACS baru disesuaikan: worker dibatasi (cwmp 2, lainnya 1), WiredTiger cache 0,25 GB, `MemoryMax` mongod 700 MB. Perkiraan tambahan ≈ 0,8–1 GB. **Tetap sempit** di RAM 3,7 GB; server/VM terpisah lebih aman untuk ACS baru. Ukur `free -m` sebelum/sesudah dan hentikan bila `available` < 800 MB.
- NBI/UI lama terbuka di semua interface tanpa firewall host: batasi (ufw/ bind 127.0.0.1 / firewall jaringan) — pekerjaan terpisah, perlu persetujuan karena mengubah produksi.

## 12. Uji terhadap NBI GenieACS 1.2.13 asli (lokal, 2026-12-10)
GenieACS 1.2.13 + MongoDB 7.0.20 dijalankan di PC dev (loopback, `D:\acs-local`, di luar repo; Node 24 berjalan normal). Perangkat = **CPE tiruan** (Inform SOAP buatan, bukan ONU nyata). Terverifikasi pada NBI asli: ping, list dengan projection, header jumlah total, koleksi presets/provisions/virtual_parameters/files, sync → ringkasan lokal, tab Overview (TR-098), antrean task, task `pending` → `timeout` + penghapusan dari antrean NBI.
Dua bug yang **hanya ketahuan oleh NBI asli** dan sudah diperbaiki: header total bernama `total` (bukan `X-Total-Count`), dan koleksi bernama `virtual_parameters` (bukan `virtual-parameters`, 404).
Belum teruji: connection request ke CPE sungguhan, task sukses pada perangkat, WiFi/WAN pada ONU nyata, preset yang mengisi parameter.
