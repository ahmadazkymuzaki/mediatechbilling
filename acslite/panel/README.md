# ACS Panel

Panel manajemen ringan di atas acslite. Tanpa dependensi (Node 18+).

```
node server.js            # http://localhost:7548/
node server.js add-admin  # buat / reset akun admin
node test.js              # uji dengan ACS tiruan
```

| Role | Hak |
|---|---|
| viewer | melihat dashboard, perangkat, template |
| operator | + ambil info, ubah WiFi, reboot, terapkan template |
| admin | + kelola template, pengguna, audit log |

- Data (pengguna, template, audit) ada di `data/` — masukkan ke backup, jangan di-commit.
- Nilai rahasia di template disimpan apa adanya di `data/panel.db` (diperlukan untuk dikirim ke modem).
- Template hanya diterapkan manual, maksimal 20 perangkat. `ManagementServer.URL/Username/Password` tidak bisa diubah.
- acslite tidak melaporkan status task: hasil hanya "masuk antrean".
- Hanya mendengarkan di 127.0.0.1. Akses dari luar memerlukan reverse proxy HTTPS.
- Env: `PANEL_PORT`, `PANEL_DATA`, `ACS_UPSTREAM`, `ACS_API_KEY` (bila kosong dibaca dari WSL), `ACS_WSL_DISTRO`.

## Keamanan
- `node cwmp-gate.js <IP-LAN>` adalah satu-satunya pintu dari jaringan modem (hanya POST `/` dan `/acs`).
- `../harden-wsl.sh` (sekali, sebagai root): ganti API key & password DB, service non-root, log disaring. Cadangan di `/root/acslite-backup-*`.
- Restart panel setelah API key diganti.
- Pengguna, template, dan audit disimpan di SQLite `data/panel.db` (perlu Node 22.13+).
- Konfigurasi di `.env` (buat sekali: `node server.js init-env`). Berisi API key: jangan di-commit.

## Parameter virtual, kendala, ekspor
- Menu **Parameter Virtual**: satu nama untuk path yang berbeda tiap merek (`vparams.js` berisi bawaan). Admin bisa menambah dan mengubah; tidak ada skrip.
- Nilai rahasia hanya bisa dibuka admin lewat tombol **Lihat**, dan tercatat di audit.
- Menu **Kendala**: offline, redaman, suhu, dan WAN putus dari data terakhir.
- Perangkat → **Unduh CSV** (tanpa nilai rahasia).

## Antarmuka
- `public/index.html`, `app.js`, `app.css`, `icons.js` (ikon lokal, gaya Lucide). Tanpa framework dan tanpa CDN.
- Ukuran layar: ≥992px sidebar tetap (bisa diciutkan); di bawahnya menu laci. <768px tabel menjadi kartu (daftar Perangkat: <576px).
- Data disegarkan tiap 30 detik di Dashboard, Perangkat, dan Kendala; dijeda saat menu, dialog, atau isian sedang dipakai.

## Multi-vendor: kategori, model, parameter
- **Kategori Modem** (vendor, dikenali dari Manufacturer/OUI), **Model Perangkat** (product class, versi HW/FW, status dukungan), **Parameter Perangkat** (registry). Prioritas: Model > Vendor > Global. Admin mengubah semuanya dari dashboard.
- **Discovery** hanya membaca: satu `GetParameterValues` per cabang, atas permintaan ("Periksa parameter") atau otomatis (mati secara bawaan; paling banyak 1 modem/menit, sekali per model + firmware). Hasilnya disimpan per `manufacturer|product class|HW|FW`; daftar perangkat tidak memicu permintaan apa pun ke modem.
- Status: Didukung (nilai dilaporkan modem), Not Supported (cabangnya dijawab modem tetapi parameternya tidak ada), Belum diketahui (belum diperiksa), Error (uji gagal).
- Batasan acslite: tidak ada `GetParameterNames` (hak tulis tidak bisa dideteksi, diisi admin), tidak ada kode fault, semua nilai ditulis sebagai `xsd:string`, tidak bisa `AddObject`.
- Parameter custom baru bisa ditulis setelah lulus **Uji** pada perangkat sampel. `ManagementServer.*` tidak bisa ditulis. Nilai sensitif tidak dicatat di audit.
- Data katalog ada di tabel `catalog` pada `data/panel.db` (tambahan; tabel lama tidak diubah).
- Menambah path vendor dengan nama `pppoe_user`, `rx_power`, `temperature`, dll. otomatis dipakai kolom daftar perangkat, tanpa mengubah kode.

## Dashboard monitoring
- Statistik dihitung di latar belakang dan disimpan di memori (diperbarui paling sering tiap 60 detik saat dilihat). Membuka dashboard tidak memicu pengambilan data dari ACS. Uji 1.500 ONU tiruan: hitung ulang ±0,5 detik, buka dashboard 3–4 ms.
- **Tren** memakai tabel `history` di `data/panel.db`: satu pencatatan tiap 5 menit selama panel berjalan, disimpan 7 hari. Tidak ada data sebelum panel dijalankan.
- Ambang bawaan: RX di luar -27 s.d. -8 dBm = critical, 2 dB di atas batas bawah = warning, suhu ≥ 65 °C. Per vendor/model: isi Min/Max pada parameter `rx_power` atau `temperature`.
- Env: `PANEL_STATS_MS` (60000), `PANEL_SAMPLE_MS` (300000).
- Log aktivitas hanya ada di menu Audit Log.

## API integrasi Billing
Isi `BILLING_API_TOKEN` (minimal 32 karakter) di `panel/.env` untuk mengaktifkan `/api/integrations/billing/*` (hanya baca). Rincian: `../INTEGRASI_BILLING.md`.
