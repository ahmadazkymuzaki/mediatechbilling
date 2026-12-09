# Perbaikan Deteksi IP Client

Lanjutan dari `docs/CLIENT_IP_DETECTION_AUDIT.md` (rencana disetujui). **Tidak ada** perubahan pada konfigurasi produksi (Nginx/aaPanel, `.env`, router), skema database, session, maupun data lama.

## Penyebab
1. Resolver hanya memercayai loopback + `TRUSTED_PROXY_IPS` (kosong). Jika koneksi ke Node datang dari alamat LAN (mis. `192.168.50.10`), header `X-Real-IP`/`X-Forwarded-For` diabaikan dan IP LAN itu dicatat sebagai IP client.
2. ~47 lokasi memakai `req.ip`/`req.socket.remoteAddress`/hop pertama XFF secara langsung, sehingga IP tersimpan tidak konsisten (`::1`, `127.0.0.1`, `::ffff:…`) dan beberapa kunci rate limit pelanggan berbeda dari resolver.

Kode **tidak dapat** memulihkan IP asli jika router melakukan src-nat/masquerade sebelum paket sampai server (skenario B pada audit). Itu harus diperbaiki di router.

## Topologi & header yang dipakai
`Client → (router/NAT) → Nginx aaPanel → Express`. Urutan kepercayaan resolver (`utils/ipSecurityUtils.js`):
1. Peer TCP **bukan** loopback/`TRUSTED_PROXY_IPS` → IP peer; semua header diabaikan.
2. Peer tepercaya → (opsional, default mati) `CF-Connecting-IP` → `X-Real-IP` → hop `X-Forwarded-For` paling kanan yang bukan proxy tepercaya → IP peer.
3. `True-Client-IP`/`X-Client-IP` tidak pernah dibaca. IP selalu dinormalisasi (IPv4-mapped IPv6, IPv6 huruf kecil, `::1` → `127.0.0.1`, buang port/zona). Tidak pernah mengarang IP; fallback `0.0.0.0` hanya jika tidak ada request.

## Perubahan
| Berkas | Perubahan |
|---|---|
| `utils/ipSecurityUtils.js` | `getClientIp(req)` (pintu tunggal), `clientIpMiddleware`, dukungan opsional `TRUSTED_CF_CONNECTING_IP` (default `false`, hanya dibaca bila peer sudah tepercaya) |
| `app.js` | `app.use(clientIpMiddleware)` setelah `trust proxy` → `req.clientIp`; `trust proxy` tidak diubah |
| 16 berkas middleware/routes/services | `req.ip` / `req.socket.remoteAddress` diganti resolver terpusat: `middleware/{nocAuth,security,technicianAccessControl,uploadAuth}`, `routes/{adminAuth,adminFcmManagement,adminNocAccounts,agent,collectorAuth,customerPortal,megadataMigration,mikrotikBackupReceiver,noc,ocrRoutes,technicianAuth}`, `services/customerAuthService` |
| `routes/adminApkBuilder.js`, `routes/adminBackupRestore.js`, `routes/speedtest.js` | tidak lagi mengambil hop pertama XFF (spoofable); memakai resolver |
| `.env.example` | dokumentasi `TRUSTED_CF_CONNECTING_IP` |
| `scripts/test-client-ip-resolution.js` | tes baru |

Konfigurasi Express sebelum/sesudah: **sama** — `app.set('trust proxy', ['loopback', ...TRUSTED_PROXY_IPS])` (atau `'loopback'`).

## Yang perlu dilakukan di produksi (oleh Anda, setelah data server tersedia)
- Skenario A (proxy di `192.168.50.10`): isi `TRUSTED_PROXY_IPS=192.168.50.10` (hanya IP/CIDR proxy yang spesifik, **jangan** seluruh `192.168.0.0/16`) lalu restart; atau arahkan `proxy_pass` ke `127.0.0.1`. Pastikan Nginx mengirim `X-Real-IP $remote_addr`.
- Skenario B (NAT di router): hilangkan src-nat/masquerade untuk trafik masuk yang di-forward ke server.
- Skenario C (Cloudflare Tunnel/proxy): set `TRUSTED_CF_CONNECTING_IP=true` hanya jika Node tidak bisa diakses langsung dan peer adalah `cloudflared` lokal / IP di `TRUSTED_PROXY_IPS`.
- Data lama di DB tidak diubah; baris baru akan konsisten dan ternormalisasi.

## Pengujian
`node scripts/test-client-ip-resolution.js` → **17 tes lulus** (tanpa DB/jaringan): A WiFi lokal, B mobile data (+peer LAN tidak/terdaftar, CIDR), C Cloudflare (mati/hidup/bypass origin/header tidak valid), D direct origin dengan header palsu, E XFF palsu & rantai proxy, F tanpa header, G IPv6/IPv4-mapped/port, regresi rate limiter (rotasi XFF palsu tidak melewati batas; klien lain tidak terdampak). Semua berkas yang diubah lolos `node --check`.

Belum dilakukan: skrip e2e lama (`scripts/test-security-hardening-e2e.js`, `test-customer-auth-reliability.js`) **tidak dijalankan** karena menulis ke database lokal; belum diuji pada server produksi nyata atau login sungguhan dari mobile data.

## Risiko
- Mendaftarkan proxy terlalu luas membuka spoofing XFF bagi siapa pun di rentang itu.
- Kunci rate limit/lockout pelanggan kini memakai IP resolver; hitungan percobaan yang sedang berjalan dapat sekali waktu ter-reset.
- Jika IP sudah hilang di router, hasilnya tetap IP LAN (tidak dikarang).

## Rollback
`git revert <hash commit ini>` (tanpa perubahan skema/data). Untuk menonaktifkan opsi Cloudflare cukup `TRUSTED_CF_CONNECTING_IP=false`.
