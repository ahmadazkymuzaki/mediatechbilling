# Rancangan Integrasi Billing × ACS Lite

> **Pembaruan 2026-12-10:** kode GenieACS sudah dihapus dari Billing atas keputusan pemilik (termasuk `services/acs/`, `/admin/genieacs`, `/admin/acs`, dan audit migrasi). Fungsi modem di portal, bot, teknisi, pemantau RX, dan isolir WAN **belum tersedia** sampai dibangun di ACS Lite; titik sambungnya `services/modem.js`. Server GenieACS dan tabel database tidak disentuh. Kode lama ada di riwayat git. Bagian di bawah yang menyebut modul GenieACS adalah catatan sejarah.

Status: **Tahap 1 dan 2 selesai dibuat** (belum dipasang di production). Tahap 3–4 belum. Panduan pemakaian ada di bagian 8–11.

## 1. Hasil audit

**Billing sudah punya modul ACS** (`services/acs/`, `routes/adminAcs.js`, `/admin/acs`) untuk GenieACS:
- Tabel `acs_device_cache` (604 perangkat), `acs_customer_link` (0 baris), `acs_task_log`, `acs_audit_log`, `acs_device_event`.
- Permission `acs.view/wifi/action/link` untuk `super_admin`, `admin`, `technician_manager`.
- Kartu "Status ACS" di detail pelanggan dan API baca untuk teknisi (dibatasi wilayah).
- GenieACS lama (`genieacs_url` di settings) juga dipakai portal pelanggan, bot WhatsApp, portal teknisi, dan pemantau RX.

**Data pelanggan:** 422 pelanggan, 421 punya username PPPoE, hanya 4 punya `onu_sn`. 338 perangkat di cache GenieACS cocok lewat PPPoE.

**ACS Lite:**
- Panel hanya punya login browser (cookie) dan hanya mendengarkan di `127.0.0.1`. Belum ada token server-ke-server.
- `acslite` tidak bisa ditanya status task (`GET /api/tasks` ditolak) dan tidak mengirim kode fault.

## 2. Keputusan rancangan

| Hal | Rancangan |
|---|---|
| Modul GenieACS lama | Tidak diubah. ACS Lite menjadi penyedia kedua di `services/acslite/`, memakai ulang permission dan audit yang ada. |
| Satu pelanggan, banyak ONU | Tabel baru. `acs_customer_link` lama membatasi 1 pelanggan = 1 perangkat dan tidak diubah. |
| Sinkronisasi | Billing menarik data dari panel tiap 5 menit. Tanpa webhook, jadi Billing tidak membuka endpoint masuk baru. |
| Status task | `Menunggu` → `Terkirim` → `Selesai` (dibuktikan dengan membaca ulang nilai) atau `Timeout`. `Gagal` hanya bila nilai terbaca berbeda atau panel menolak. |
| Password WiFi dan reboot | Password tidak bisa dibaca ulang, jadi statusnya berhenti di `Terkirim`. Reboot dianggap selesai bila uptime kembali dari nol. |
| Mapping otomatis | Hanya kecocokan tunggal: serial terdaftar, lalu PPPoE. Kandidat ganda dipilih admin. |
| Kolektor, pelanggan | Tanpa akses. |
| Fitur | Mati secara bawaan (`ACSLITE_ENABLED=false`). |

## 3. API di panel ACS Lite (rancangan penuh; yang sudah dibuat ada di bagian 8)

Autentikasi `Authorization: Bearer <token>` dari env, dibatasi laju, `Idempotency-Key` untuk aksi tulis. Awalan `/api/integrations/billing`:

- `GET /health`, `GET /devices?page&updated_since`, `GET /devices/:sn`, `GET /devices/:sn/history`
- `POST /devices/:sn/wifi`, `POST /devices/:sn/reboot`, `POST /devices/:sn/refresh`
- `GET /tasks/:id`

Tidak ada endpoint tulis parameter bebas. Endpoint `customers/:id/devices` ada di Billing, karena data pelanggan tidak disalin ke panel kecuali ID dan PPPoE tidak diperlukan.

## 4. Tabel baru di database Billing (hanya `CREATE TABLE IF NOT EXISTS`)

`acsl_device` (cache), `acsl_link` (device → customer, service, sumber, status), `acsl_link_history`, `acsl_task` (idempotency key, status).

## 5. Tahapan

1. Token + API panel, health check, mapping.
2. Tab "Perangkat ACS" di detail pelanggan.
3. Ubah WiFi, reboot, riwayat task.
4. Menu "Integrasi ACS", dashboard, uji 1.500 ONU, dokumentasi API/instalasi/troubleshooting.

## 6. Risiko yang harus disadari

- **ONU pilot hilang dari fitur GenieACS.** Setelah URL ACS modem dipindah ke ACS Lite, portal pelanggan, bot WhatsApp, dan portal teknisi tidak lagi bisa mengatur modem itu lewat GenieACS lama.
- URL ACS di modem dipindah oleh Anda; integrasi ini tidak mengubahnya.
- Hanya satu model (SIGMA F663NV9) yang sudah diuji, dan tulis parameter belum pernah diuji pada modem asli.
- Pembacaan RX modem lab (-1,32 dBm) masih diragukan.
- Bila Billing dan ACS Lite beda server, panel wajib di belakang HTTPS.

## 7. Belum diketahui

- Apakah ACS Lite akan dipasang di server yang sama dengan Billing.

## 8. API Tahap 1–2 (hanya baca)

Header: `Authorization: Bearer <BILLING_API_TOKEN>`. Awalan `/api/integrations/billing`.

| Endpoint | Isi |
|---|---|
| `GET /health` | status panel, status ACS, jumlah perangkat |
| `GET /devices?page=1&per=200` | `{data,total,page,pages}`, per maksimal 500 |
| `GET /devices/:sn` | satu perangkat, ditambah `wans` dan `parameters` yang terbaca (tanpa yang sensitif) |

Field: `sn, manufacturer, productClass, vendor, model, hardware, software, online, seen, lastInform, ip, wanIp, pppoe, ssid, clients, rx, temp, problems`. Tidak ada password atau parameter mentah.

Kode: 401 token salah, 404 API mati atau perangkat tidak ada, 405 selain GET, 429 batas laju (240/menit; 20 token salah/menit).

Belum dibuat dari rancangan bagian 3: aksi (WiFi, reboot, refresh), `/tasks`, `/history`, `updated_since`.

### Route Billing (sesi admin)

Halaman `/admin/acslite`. API di bawah `/admin/acslite/api/`:

- `GET status`, `POST sync`
- `GET devices`, `GET devices/:sn/history`
- `POST` dan `DELETE devices/:sn/link`
- `GET customers/search`
- `GET customers/:cid/devices` (dari cache), `GET devices/:sn/live` (langsung dari panel)
- `GET auto` (pratinjau), `POST auto` (simpan)

Melihat butuh `acs.view`, mengubah butuh `acs.link`.

## 9. Konfigurasi dan pemasangan

1. Buat token: `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`
2. Panel (`panel/.env`): `BILLING_API_TOKEN=<token>`, lalu restart panel.
3. Cadangkan `data/billing.db`.
4. Billing (`.env`): `ACSLITE_ENABLED=true`, `ACSLITE_URL=http://127.0.0.1:7548`, `ACSLITE_TOKEN=<token>`, lalu restart Billing.
5. Buka menu **OLT & ONU → ACS Lite**, tekan **Sinkronkan**, lalu **Cocokkan otomatis**.

Panel di server lain: pasang HTTPS di depannya, isi `PANEL_HOSTS` dengan nama hostnya, dan batasi akses ke IP server Billing.

Mematikan: `ACSLITE_ENABLED=false` lalu restart. Tabel `acsl_*` boleh dibiarkan.

### Tab "Perangkat ACS" di detail pelanggan

Muncul hanya bila `ACSLITE_ENABLED=true` dan pengguna punya `acs.view`. Menampilkan data tersimpan beserta waktunya; "Lihat detail ACS" mengambil dari panel saat itu juga (nilai tetap sesuai laporan terakhir modem). Data ditandai "Belum diperbarui" bila lebih tua dari tiga kali interval sinkron.

Belum ada: tampilan untuk teknisi, ubah WiFi, reboot, refresh parameter.

## 10. Tabel yang ditambahkan

| Tabel | Isi |
|---|---|
| `acsl_device` | cache ringkasan perangkat |
| `acsl_link` | perangkat → pelanggan (satu perangkat hanya satu pelanggan) |
| `acsl_link_history` | riwayat hubungkan, pindah, lepas |

Dibuat saat pertama dipakai. Audit juga masuk ke `acs_audit_log` (`ACSLITE_LINK`, `ACSLITE_MOVE`, `ACSLITE_UNLINK`). Kolom Service ID tidak ada karena Billing tidak punya tabel layanan terpisah.

## 11. Troubleshooting

| Gejala | Periksa |
|---|---|
| "Integrasi belum aktif" | tiga variabel `ACSLITE_*`; pesan di halaman menyebut yang salah |
| "tidak bisa dihubungi (ECONNREFUSED)" | panel belum jalan atau port beda |
| "menolak token integrasi" | token kedua sisi tidak sama |
| "menjawab 404" | `BILLING_API_TOKEN` kosong atau kurang dari 32 karakter, atau panel versi lama |
| "menjawab 421" | nama host belum ada di `PANEL_HOSTS` |
| "menjawab 429" | tunggu satu menit |
| Perangkat tidak cocok otomatis | PPPoE di modem harus sama dengan data pelanggan; hubungkan manual |

Pengujian: `node acslite/panel/test.js`, `node --test --test-force-exit tests/acs/acslite.test.js`, dan `tests/acs/acs.test.js`.

## Mengisi pengaturan dari UI (tanpa mengedit .env)

1. Panel ACS Lite → *Integrasi Billing* → **Buat token** (tampil sekali).
2. Billing → *OLT & ONU* → *ACS Lite* → **Pengaturan koneksi**: isi alamat panel dan token, **Tes koneksi**, lalu **Simpan**.

Hanya admin. Token disimpan di penyimpanan rahasia (bukan `settings.json`). Isian UI mengalahkan variabel `ACSLITE_*`.
