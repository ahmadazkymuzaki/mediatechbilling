# Keamanan GIS Bridge

## Data yang TIDAK pernah keluar
Password PPPoE/ONU, kredensial login, token autentikasi, detail pembayaran, telepon, alamat, IP perangkat. Sinkron billing memilih kolom secara eksplisit; ekspor menyaring kunci sensitif (`password`, `token`, `api_key`, `phone`, `alamat`, `ip_address`, `username`, dst.). Terverifikasi oleh tes.

## Tautan publik (Google Earth / Maps)
- Token acak 256-bit; **hanya hash** disimpan; tampil **sekali**; masa berlaku 1-365 hari; dapat dicabut (efek langsung: `no-store`).
- Hanya baca; dibatasi layer; **layer pelanggan tidak ikut bawaan**; nama pelanggan disamarkan; ID internal billing dihapus (mencegah enumerasi).
- Respons gagal seragam 404 (tanpa oracle), `noindex`, `Referrer-Policy: no-referrer` (API publik KML/GeoJSON), rate limit per IP.
- Tautan bocor -> cabut di halaman GIS, buat baru.

## Otorisasi (izin GIS)
Disimpan di database GIS (tidak mengubah billing). Bawaan per peran:

| Izin | super_admin | admin | API token billing |
|---|:-:|:-:|:-:|
| view, export | ya | ya | ya |
| import, sync, conflict.resolve | ya | ya | tidak |
| token.manage, permissions.manage | ya | tidak | tidak |

Akun NOC dan tanpa sesi **ditolak** (403). `super_admin` dapat menimpa per admin lewat `PUT /api/gis/permissions` (tercatat di audit). `super_admin` tidak dapat mengunci dirinya dari `permissions.manage`. Admin tidak bisa menaikkan izinnya sendiri.

## Impor file
- Ekstensi harus cocok dengan isi (magic bytes). Maks 20 MB, 50.000 fitur.
- **XXE/billion-laughs:** dokumen dengan `DOCTYPE`/`ENTITY` ditolak; parser tidak memuat entitas eksternal.
- **ZIP bomb (KMZ):** batas entri (200), ukuran hasil ekstrak (30 MB), rasio kompresi (200x); path `..`/absolut ditolak; isi arsip tidak pernah ditulis ke disk.
- **Formula injection (CSV ekspor):** sel diawali `= + - @` dinetralkan.
- **XSS:** dashboard memakai `esc()`/`textContent` untuk semua data dinamis (diuji dengan nama berisi tag HTML).
- **SQL injection:** seluruh kueri berparameter; nama layer/format divalidasi whitelist/regex.

## Integritas
- Impor: preview -> apply atomik dalam satu transaksi; batch tidak bisa diterapkan dua kali.
- Revisi tidak cocok = konflik, tidak menimpa. Keputusan konflik hanya oleh admin berizin dan masuk audit.
- Semua perubahan penting tercatat di `gis_audit_logs` (siapa, apa, sebelum/sesudah).

## Rahasia & konfigurasi
Halaman peta web (`/gis/peta/:token`): token `google_maps`, tanpa skrip inline (CSP `default-src 'none'`, tanpa `unsafe-inline` untuk skrip), konfigurasi disisipkan sebagai JSON yang di-escape, `no-store`, `noindex`, `Referrer-Policy: origin` (hanya domain terkirim, token di path tidak; dibutuhkan peta OpenStreetMap dan key Google yang dibatasi domain), token ke API lewat header (bukan query), tautan Navigasi dibatasi ke `https://www.google.com/maps/`, rate limit 60/menit. API key Google hanya dikirim ke halaman dengan token valid dan divalidasi formatnya.

Tidak ada rahasia di repo/frontend. `GOOGLE_MAPS_API_KEY` (bila dipakai) hanya di `.env` server; batasi per domain di Google Cloud. Lihat `GIS_DEPLOYMENT.md`.
