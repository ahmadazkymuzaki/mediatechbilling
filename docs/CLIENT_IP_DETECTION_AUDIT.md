# Audit Deteksi IP Client — Security Center & Audit Log

Status: **Tahap 1 (audit, read-only).** Belum ada perubahan kode, konfigurasi Nginx/aaPanel, maupun database. Rencana perubahan ada di bagian 7 dan menunggu persetujuan.

## 1. Gejala

Login dari mobile data tercatat sebagai `192.168.50.10` (IP private LAN), bukan IP publik pengunjung.

## 2. Mekanisme yang ada saat ini

| Komponen | Lokasi | Perilaku |
|---|---|---|
| Resolver terpusat | `utils/ipSecurityUtils.js` → `resolveTrustedClientIp(req)` | Jika peer TCP (`req.socket.remoteAddress`) **bukan** loopback / `TRUSTED_PROXY_IPS`, semua header IP **diabaikan** dan IP peer dikembalikan. Jika peer tepercaya: pakai `X-Real-IP` (bila bukan IP proxy tepercaya), lalu hop `X-Forwarded-For` paling kanan yang bukan proxy tepercaya, lalu IP peer. `CF-Connecting-IP`, `True-Client-IP`, `X-Client-IP` **tidak pernah** dibaca. |
| Trust proxy Express | `app.js:122-127` | `app.set('trust proxy', ['loopback', ...TRUSTED_PROXY_IPS])` (bukan `true`). |
| Konteks request | `utils/requestContext.js` | `getClientIp` memakai resolver; `auditService`/`authHistoryService` mengambil IP dari sini. |
| Template Nginx | `deploy/aapanel/nginx-site-security.conf` | Hanya blok login: `proxy_pass http://127.0.0.1:4555`, `X-Real-IP $remote_addr`, `X-Forwarded-For $remote_addr` (menimpa, bukan menambah), mengosongkan `CF-Connecting-IP`/`True-Client-IP`/`X-Client-IP`. Blok `location /` utama berasal dari konfigurasi aaPanel (tidak ada di repo). |
| Dokumen topologi | `docs/GLOBAL_SECURITY_HARDENING.md` §2 | Mengasumsikan "Direct Public IP, tanpa Cloudflare". |

Rancangan resolver sudah aman terhadap spoofing (header dari klien tidak dipercaya kecuali lewat proxy tepercaya). Masalahnya ada di **topologi vs daftar proxy tepercaya** dan **ketidakkonsistenan pemakaian**.

## 3. Penyebab utama (paling mungkin)

Resolver hanya menganggap **loopback** (dan `TRUSTED_PROXY_IPS`, saat ini kosong di `.env.example`) sebagai proxy tepercaya. Jika koneksi yang sampai ke Node berasal dari alamat LAN `192.168.50.10`, resolver menilai peer itu tidak tepercaya, mengabaikan `X-Real-IP`/`X-Forwarded-For`, lalu **mencatat `192.168.50.10` sebagai IP client**. Itu persis gejalanya.

Siapa `192.168.50.10` menentukan perbaikannya. Tiga kemungkinan (belum bisa dipastikan dari repo):

| Skenario | Ciri | Perbaikan |
|---|---|---|
| **A. `192.168.50.10` = Nginx/aaPanel (host lain, atau Nginx memakai `proxy_pass` ke IP LAN, bukan `127.0.0.1`)** | Peer Node = `192.168.50.10`; Nginx mengirim `X-Real-IP`. | Daftarkan `TRUSTED_PROXY_IPS=192.168.50.10` (atau ubah `proxy_pass` ke `127.0.0.1`). Cukup konfigurasi, tanpa ubah kode. |
| **B. `192.168.50.10` = router/MikroTik yang melakukan src-nat/masquerade pada port-forward (termasuk hairpin NAT)** | Nginx sendiri melihat `$remote_addr = 192.168.50.10`, jadi `X-Real-IP` pun berisi IP LAN. IP asli **sudah hilang sebelum sampai server**. | Hanya bisa diperbaiki di router (dst-nat tanpa masquerade untuk trafik masuk, atau PROXY protocol). Kode tidak dapat mengarang IP asli. |
| **C. Cloudflare (proxy oranye) / Cloudflare Tunnel (`cloudflared` di `192.168.50.10`)** | IP asli ada di `CF-Connecting-IP`, yang saat ini sengaja diabaikan. | Perlu dukungan CF yang **hanya** dipercaya bila peer adalah `cloudflared` lokal / rentang IP Cloudflare resmi. |

Petunjuk dari salinan DB lokal (`data/billing.db`, bukan produksi): ada IP publik `223.25.110.134` (sama dengan IP router di tabel `routers`, artinya banyak klien terlihat berasal dari IP publik jaringan sendiri) dan baris `::ffff:192.168.50.1` pada `technician_sessions` (gateway LAN). Ini konsisten dengan server berada **di belakang router/NAT** dan bukan benar-benar "Direct Public IP".

## 4. Temuan ketidakkonsistenan (bug kode)

1. **~40 lokasi memakai `req.ip` langsung** alih-alih resolver (mis. `routes/collectorAuth.js:219,260,296`, `routes/technicianAuth.js:140,501,545`, `routes/customerPortal.js:1962,1993,2141`, `routes/adminAuth.js:576,698,753`, `routes/adminFcmManagement.js`, `routes/noc.js`, `middleware/nocAuth.js`, `routes/agent.js`, `routes/megadataMigration.js`). `req.ip` tidak melewati logika resolver (mis. prioritas `X-Real-IP`) dan tidak dinormalisasi.
2. **Format IP tercampur di DB:** `::1`, `127.0.0.1`, `::ffff:127.0.0.1`, `::ffff:192.168.50.1` tersimpan berdampingan (`login_history`, `audit_logs`, `technician_sessions`, `oauth_login_logs`, `apk_build_audit_logs`). Akibatnya filter/penghitungan di Security Center tidak konsisten.
3. **Kunci rate limit/lockout pelanggan berbeda dari resolver:** `routes/customerPortal.js:68,1344` dan `services/customerAuthService.js:203` memakai `req.ip || socket.remoteAddress` (dengan `replace('::ffff:','')`), sedangkan `middleware/security.js` dan `authSecurityService` memakai resolver. Satu klien bisa punya dua identitas IP.
4. **Dua fungsi yang mempercayai header spoofable:** `routes/adminApkBuilder.js:48-52` (hop pertama `X-Forwarded-For`), `routes/speedtest.js:15-24` (hop pertama `X-Forwarded-For`/`X-Real-IP`, hanya tampilan, tetapi dapat dipalsukan). `routes/adminBackupRestore.js:34-37` memakai `req.ip`.
5. **`middleware/nocAuth.js` & `routes/adminAuth.js:576`** menulis `last_ip` akun NOC dari `req.ip`.
6. Dampak sampingan: karena `trust proxy` hanya `loopback`, jika peer adalah `192.168.50.10` maka `req.protocol`/`req.secure` dan `req.ip` juga mengabaikan `X-Forwarded-Proto/For` (periksa cookie `secure`).
7. Tidak ada satu tes yang menguji skenario peer LAN non-loopback; `scripts/test-security-hardening-e2e.js` hanya menguji loopback vs publik.

## 5. Titik yang menyimpan IP pengunjung

Tabel (salinan lokal): `login_history`, `audit_logs`, `activity_logs`, `security_events`, `security_auth_events`, `technician_sessions`, `oauth_login_logs`, `fcm_audit_logs`, `apk_build_audit_logs`, `backup_audit_logs`, `noc_audit_logs`, `noc_accounts.last_ip`, `monitoring_alerts.related_ip`. Tabel `routers`, `olts`, `onu_devices`, `customers.static_ip` adalah IP perangkat, **bukan** IP pengunjung.

## 6. Informasi yang dibutuhkan dari server produksi (read-only)

Agar penyebab dipastikan, mohon jalankan/kirim (tanpa menyertakan secret):

1. Di server: `ip -4 addr` — apakah `192.168.50.10` milik server ini?
2. Konfigurasi vhost Nginx aaPanel untuk domain ini: baris `proxy_pass`, `proxy_set_header`, `real_ip_header`, `set_real_ip_from`.
3. MikroTik: `/ip firewall nat print` (aturan dst-nat port 80/443 ke server dan ada/tidaknya `masquerade`/`src-nat` yang mengenai trafik ini).
4. Apakah domain memakai Cloudflare (awan oranye) atau Cloudflare Tunnel?
5. Nilai `TRUSTED_PROXY_IPS` di `.env` produksi (cukup nilainya, bukan secret lain) dan port Node (`server_port`).
6. Satu login uji dari mobile data: log akses Nginx baris tersebut (menampilkan `$remote_addr` dan `X-Forwarded-For` yang diterima).

## 7. Rencana perubahan (menunggu persetujuan)

**Tanpa menyentuh produksi:**

1. `utils/ipSecurityUtils.js`: perluas `resolveTrustedClientIp` — tetap hanya mempercayai header dari peer tepercaya; tambahkan (a) `TRUSTED_PROXY_IPS` mendukung CIDR/IPv6 (sudah ada, diuji ulang), (b) opsi **`TRUSTED_CF_CONNECTING_IP`** nonaktif secara default, hanya dibaca jika peer adalah proxy tepercaya (mis. `cloudflared` lokal atau rentang IP Cloudflare yang dikonfigurasi), (c) jalan pintas aman: memilih hop XFF dari kanan melewati seluruh proxy tepercaya (bukan hanya yang pertama bukan-tepercaya) dan **tidak pernah** mengarang IP; bila IP asli tidak dapat diverifikasi, kembalikan IP peer.
2. Tambah helper tunggal `getClientIp(req)`/`req.clientIp` (middleware ringan di awal `app.js`, setelah `trust proxy`) agar seluruh modul memakai satu hasil.
3. Ganti ~40 pemakaian `req.ip` / `req.socket.remoteAddress` / XFF langsung dengan helper tersebut di file yang tercantum pada bagian 4 (perubahan mekanis, tanpa mengubah logika bisnis).
4. Normalisasi IP saat **ditulis** (`::1`/`::ffff:x` → bentuk kanonik) tanpa migrasi destruktif; data lama tidak diubah. (Opsional, perlu persetujuan: skrip read-only untuk melaporkan baris lama yang berformat campuran.)
5. Tes baru di `scripts/` untuk skenario A–G (WiFi lokal, mobile data, Cloudflare, direct origin, XFF palsu, tanpa header, IPv6) dan regresi rate limiter/auth.
6. Dokumen `docs/CLIENT_IP_DETECTION_FIX.md`: sebelum/sesudah, risiko, rollback (cukup revert commit; tidak ada perubahan skema).

**Konfigurasi produksi (oleh Anda / setelah persetujuan terpisah, bukan oleh saya):** isi `TRUSTED_PROXY_IPS` sesuai hasil bagian 6 (skenario A), atau perbaiki aturan NAT di MikroTik (skenario B), atau aktifkan dukungan Cloudflare (skenario C). Saya tidak mengubah `.env`, Nginx, atau router.

**Tidak diubah:** skema database, session management, rate limiter (hanya sumber IP-nya yang diseragamkan), permission.

## 8. Risiko

- Mempercayai proxy yang salah (mis. seluruh `192.168.0.0/16`) akan membuka spoofing `X-Forwarded-For` bagi siapa pun di LAN; karena itu hanya IP/CIDR proxy yang spesifik yang akan dipercaya.
- Jika skenario B benar, kode tidak dapat memulihkan IP asli; perbaikan wajib di router.
- Mengganti sumber IP pada kunci rate limit pelanggan dapat sekali waktu mereset hitungan percobaan yang sedang berjalan (tanpa dampak keamanan jangka panjang).
