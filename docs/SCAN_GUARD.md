# Scan Guard - Deteksi Scanning & Blokir IP Otomatis

Mendeteksi alat scanning path (dirb, gobuster, ffuf, bot WordPress/phpMyAdmin) lalu memblokir IP-nya sementara.
Pelengkap rate limit yang sudah ada. Kode: `services/scanGuard.js`, terpasang di `app.js` setelah sesi dibaca.

## Cara kerja
Setiap IP dinilai dalam jendela 60 detik:

| Kejadian | Poin |
|---|---|
| 404 pada path jebakan (`/.env`, `/.git/*`, `/wp-login.php`, `/phpmyadmin`, `*.php`, `*.sql`, `*.bak`, ...) | 5 |
| 404 lain (bukan aset statis) | 1 |

Skor >= 20 (default) = scan terdeteksi. Yang **tidak** dihitung: aset statis (gambar, css, font), `favicon.ico`, `robots.txt`, `sitemap.xml`, `/.well-known/*`, respons 200, dan 401/403.

Jenjang blokir bila kambuh dalam 24 jam: **30 menit -> 6 jam -> 24 jam**.

## Mode (`SCAN_GUARD_MODE` di `.env`)
| Nilai | Perilaku |
|---|---|
| `off` | Nonaktif |
| `log` (default) | Hanya mencatat di log (`[SCAN_GUARD][LOG-ONLY]`), tidak memblokir |
| `block` | Memblokir: IP terblokir menerima 403 + `Retry-After` |

Disarankan: jalankan `log` beberapa hari, periksa log, baru ganti ke `block` dan restart aplikasi.

## Yang tidak pernah diblokir
- IP di `SCAN_GUARD_ALLOWLIST` (IP atau CIDR, pisahkan koma)
- Loopback dan jaringan privat/LAN (kecuali `SCAN_GUARD_TEST_LOCAL=true`)
- Permintaan dari sesi yang sedang login (admin, pelanggan, agen, kolektor, teknisi)
- Pemutus otomatis: bila lebih dari 20 IP berbeda terblokir dalam 10 menit (`SCAN_GUARD_MAX_BLOCKS_10MIN`), blokir baru dihentikan, karena kemungkinan IP proxy/CDN salah terbaca.

## Membuka blokir (3 jalur)
1. **Halaman Admin > Security**: blokir otomatis tampil di daftar blokir IP dengan pembuat `SCAN_GUARD`. Klik **Buka Blokir**. Berlaku langsung.
   Bila IP Anda sendiri terblokir, buka halaman itu dari jaringan lain (mis. data seluler).
2. **Tunggu**: blokir berakhir sendiri (30 menit pada pelanggaran pertama).
3. **Dari server** (darurat):
   ```
   node scripts/scan-guard-unblock.js --list
   node scripts/scan-guard-unblock.js 203.0.113.7
   node scripts/scan-guard-unblock.js --all
   pm2 restart <nama-app>
   ```
   Skrip hanya menyentuh blokir `SCAN_GUARD` (blokir manual admin tidak berubah) dan hanya menandai nonaktif, tidak menghapus data. Berlaku setelah restart.

## Mencoba dari PC sendiri
Loopback/LAN dikecualikan, jadi uji dari PC yang sama tidak memicu apa pun. Untuk uji:
1. Set `SCAN_GUARD_MODE=block` dan `SCAN_GUARD_TEST_LOCAL=true`, restart.
2. Jalankan dirb/gobuster ke alamat aplikasi. Setelah sekitar 20 permintaan 404, permintaan berikutnya mendapat 403.
3. Buka blokirnya dengan salah satu jalur di atas, lalu **kembalikan** `SCAN_GUARD_TEST_LOCAL` (hapus/`false`) dan mode sesuai kebutuhan. Jangan biarkan `TEST_LOCAL` aktif di produksi.

## Catatan penting
- **Satu IP publik dipakai banyak orang (NAT/CGNAT)**: satu pemicu dapat memblokir semuanya selama blokir berlaku. Karena itu jenjang awal pendek dan ada mode `log`.
- **Di belakang Cloudflare/proxy**: IP klien dibaca lewat `utils/ipSecurityUtils.js` (hanya mempercayai loopback dan `TRUSTED_PROXY_IPS`). Bila semua klien terbaca sebagai satu IP proxy, atur dulu `TRUSTED_PROXY_IPS` / `TRUSTED_CF_CONNECTING_IP` sebelum memakai `block`. Pemutus akan menghentikan blokir massal bila hal ini terjadi, tetapi cek tetap perlu dilakukan.
- Penjaga ini di dalam aplikasi dan tidak menahan serangan bervolume besar. Lapisan tambahan di luar aplikasi: Cloudflare (Bot Fight/WAF) atau fail2ban + nginx di aaPanel.
- Penghitung skor ada di memori (hilang saat restart); blokir tersimpan di database (`security_lockouts`) dan bertahan setelah restart.
