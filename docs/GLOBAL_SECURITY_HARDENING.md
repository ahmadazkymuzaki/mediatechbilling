# Global Security Hardening & Anti-Brute Force System — MediaTech Billing

Dokumen ini merangkum arsitektur keamanan autentikasi terpusat, perlindungan Shared Public IP / MikroTik NAT, IP Whitelist & Trusted Network, Cloudflare Turnstile CAPTCHA Adaptif, Two-Factor Authentication (TOTP + Recovery Codes), serta panduan konfigurasi infrastruktur Ubuntu + aaPanel pada MediaTech Billing.

---

## 1. Portal, Aplikasi Android & Endpoint yang Dilindungi

Seluruh ekosistem MediaTech Billing menggunakan **satu mesin keamanan terpusat di backend** (`services/authSecurityService.js` + `middleware/authGuard.js`) tanpa mengubah kontrak API aplikasi Android maupun sistem role/permission yang sudah berjalan:

| Portal / Klien | Endpoint yang Dilindungi | Jenis Proteksi Backend |
|---|---|---|
| **Admin & NOC Portal + Android Admin App** | `POST /admin/login`, `POST /admin/verify-2fa`, `POST /admin/send-wa-otp`, `POST /admin/regenerate-2fa-recovery` | Account lockout (5x/10m &rarr; 15m), IP restriction (10x/10m &rarr; 15m), Progressive Delay, Turnstile Adaptif, TOTP AES-256-GCM + 8 Recovery Code, Anti-Enumeration |
| **Customer Portal + Android Customer App** | `POST /customer/login`, `POST /customer/otp`, `POST /customer/verify-token`, `POST /customer/change-password`, `POST /customer/api/change-password` | Account-first lockout, Shared MikroTik NAT protection, OTP send/verify rate limit, Progressive Delay, Turnstile Adaptif, Anti-Enumeration |
| **Collector Portal + Android Collector App** | `POST /collector/login`, `POST /collector/verify-token` | Account lockout, IP restriction, Progressive Delay, Turnstile Adaptif, Token verify limiter |
| **Technician Portal** | `POST /technician/request-otp`, `POST /technician/verify-otp`, `POST /teknisi/request-otp`, `POST /teknisi/verify-otp` | Account lockout, OTP send/verify rate limit, Progressive Delay, Turnstile Adaptif, Anti-Enumeration |
| **Cashier Portal** | `POST /cashier/login` | Account lockout, IP restriction, Progressive Delay, Turnstile Adaptif |
| **Agent Portal** | `POST /agent/login`, `POST /agent/register` | Account lockout, Registration rate limit (`REGISTRATION_RATE_LIMITED`), Progressive Delay, Turnstile Adaptif |
| **Public Self-Registration** | `POST /api/register/request-otp`, `POST /api/register/verify-otp` | Registration rate limit + OTP send/verify rate limit (`REGISTRATION_RATE_LIMITED`, `OTP_RATE_LIMITED`) |
| **Google OAuth (OIDC)** | `GET /auth/google`, `GET /auth/google/link`, `GET /auth/google/callback`, `POST /auth/google/unlink`, `GET /customer/auth/google*` | OAuth handshake rate limit + canonical `LOGIN_SUCCESS` / `LOGIN_FAILED` Security Event logging |
| **Reset Password & FCM Device API** | `POST /admin/users/api/:role/:id/reset-password`, `POST /admin/noc-accounts/api/accounts/:id/reset-password`, `POST /api/fcm/register`, `POST /api/fcm/unregister` | `PASSWORD_RESET_RATE_LIMITED` & `SENSITIVE_API` rate limit + Direct Trusted IP |
| **QuickPay & Isolir Auto-Detection** | `GET /pay`, `GET /quickpay`, `GET /isolir` | Spoof-proof `resolveTrustedClientIp` (mencegah pemalsuan IP PPPoE via header `X-Forwarded-For`) |

---

## 2. Deteksi IP Tepercaya (Direct Public IP — Tanpa Cloudflare Proxy)

- `app.js` dikonfigurasi dengan `app.set('trust proxy', 'loopback')` (ditambah `TRUSTED_PROXY_IPS` hanya bila diset eksplisit).
- `utils/ipSecurityUtils.js` (`resolveTrustedClientIp`) **mengabaikan total** `CF-Connecting-IP`, `True-Client-IP`, `X-Client-IP`, dan setiap header `X-Forwarded-For` / `X-Real-IP` yang datang langsung dari koneksi publik luar.
- Header `X-Real-IP` / hop paling kanan `X-Forwarded-For` **hanya** dibaca apabila peer soket TCP (`req.socket.remoteAddress`) adalah reverse proxy lokal aaPanel (`127.0.0.1` / `::1`).
- Rentang IPv4 Private (`10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`) dan IPv6 ULA (`fc00::/7`) dikenali sebagai `PRIVATE_LAN` tetapi **tidak otomatis dibebaskan** dari rate limiting kecuali subnet tersebut didaftarkan secara eksplisit oleh Admin di IP Whitelist.

---

## 3. Perlindungan Shared Public IP / NAT MikroTik & Matriks IP Whitelist

1. **Prioritas Per-Akun**: Jika 1 pelanggan di balik NAT MikroTik salah memasukkan kredensial 5 kali, hanya **akun tersebut** yang terkena temporary lockout 15 menit. Percobaan ulang pada akun yang sudah terkunci ditolak langsung di gerbang akun tanpa menambah beban counter IP bersama, sehingga 19+ pelanggan lain di balik IP publik NAT yang sama tetap dapat login normal.
2. **Matriks Perilaku IP Whitelist** (`/admin/security` &rarr; tab *IP Whitelist & Trusted Network*):
   - **Dikecualikan**: *IP-based temporary lockout biasa* (dicatat sebagai event `IP_WHITELIST_BLOCK_EXEMPTED`).
   - **Tetap Aktif**: *Account-based rate limiting* (5x/10m &rarr; 15m), *Progressive delay*, *CAPTCHA Turnstile adaptif*, *Deteksi aktivitas mencurigakan*, *Proteksi endpoint API*, serta *Pemblokiran IP darurat manual* (`IP_MANUAL_EMERGENCY`).
   - Mendukung Single IPv4/IPv6, CIDR (`/8` s.d `/32`), Subnet Mask lokal (`192.168.10.0/255.255.255.0`), Kategori (`ADMIN_NETWORK`, `OFFICE_NETWORK`, `CUSTOMER_NETWORK`, `TRUSTED_NETWORK`, `OTHER`), masa berlaku (`expires_at`), toggle Aktif/Nonaktif, dan tabel riwayat perubahan lengkap.

---

## 4. Perubahan Database & Migration (Non-Destruktif)

File migrasi:
- `migrations/2026-12-07-create-security-hardening-tables.sql`
- `migrations/security_hardening_schema.js` (otomatis dijalankan saat startup `app.js` maupun `npm run migrate`)

Tabel & kolom yang ditambahkan secara aman:
1. `security_ip_whitelist` — Daftar IP/CIDR/Subnet tepercaya beserta kategori, masa berlaku, dan status aktif.
2. `security_ip_whitelist_history` — Riwayat audit setiap penambahan, perubahan, aktivasi/penonaktifan, dan penghapusan whitelist.
3. `security_lockouts` — Penyimpanan persisten temporary account lockout, temporary IP restriction, dan manual emergency IP block.
4. `security_rate_counters` — Penyimpanan counter rate limit persisten (digunakan otomatis bila Redis tidak dipasang, dan tersinkronisasi bila Redis aktif).
5. `security_auth_events` — Log 15 jenis Security Event standar ber-timestamp WIB (`Asia/Jakarta`) tanpa pernah menyimpan password/OTP/token/secret, terintegrasi penuh dengan tabel `security_events` (hash-chained SHA-256) pada Monitoring Center.
6. `security_used_captcha_tokens` — Hash SHA-256 token Turnstile yang sudah dipakai untuk mencegah replay attack.
7. Kolom `two_factor_recovery_hashes` & `two_factor_updated_at` pada `admins` dan `noc_accounts`, disertai migrasi otomatis enkripsi **AES-256-GCM** (`enc:v1:...`) untuk seluruh `two_factor_secret` lama.

---

## 5. Environment Variables & Fitur yang Memerlukan Konfigurasi Manual Administrator

Tambahkan variabel berikut pada file `.env` di server produksi sesuai kebutuhan:

```env
# 1. Cloudflare Turnstile CAPTCHA Adaptif (Wajib diisi Admin agar CAPTCHA aktif!)
TURNSTILE_ENABLED=true
TURNSTILE_THRESHOLD=3
CLOUDFLARE_TURNSTILE_SITE_KEY=isi_site_key_asli_dari_cloudflare_dashboard
CLOUDFLARE_TURNSTILE_SECRET_KEY=isi_secret_key_asli_dari_cloudflare_dashboard
TURNSTILE_ALLOWED_HOSTNAMES=billing.domainanda.com

# 2. Kunci Enkripsi Secret 2FA TOTP (Opsional; otomatis menggunakan SESSION_SECRET bila kosong)
TWO_FACTOR_ENCRYPTION_KEY=isi_random_hex_minimal_32_karakter

# 3. Trusted Reverse Proxy Tambahan (Kosongkan pada server Direct Public IP + aaPanel lokal)
TRUSTED_PROXY_IPS=

# 4. Redis Terpusat (Opsional; jika kosong otomatis menggunakan SQLite + Memory Persistent)
REDIS_URL=redis://127.0.0.1:6379
```

> **Catatan Kejujuran Status (Penting):**
> - **Cloudflare Turnstile CAPTCHA** telah terintegrasi penuh di backend & seluruh form login frontend, namun **BELUM AKTIF** secara default sampai Administrator memasukkan `CLOUDFLARE_TURNSTILE_SITE_KEY` dan `CLOUDFLARE_TURNSTILE_SECRET_KEY` asli (melalui `.env` atau tab *Rate Limit, Turnstile & 2FA* pada `/admin/security`).
> - **Web Server Nginx/Apache & Firewall UFW Ubuntu**: Template konfigurasi aaPanel telah disiapkan di `deploy/aapanel/` dan skrip audit aman (read-only) tersedia di `scripts/audit-ubuntu-aapanel-security.sh` untuk dipasang Administrator pada panel aaPanel produksi.

---

## 6. Panduan Pemasangan Konfigurasi aaPanel & Audit Firewall Ubuntu

1. **Jalankan Audit Read-Only di Server Ubuntu**:
   ```bash
   bash scripts/audit-ubuntu-aapanel-security.sh
   ```
2. **Pasang Lapisan Tambahan Nginx di aaPanel** (tanpa menimpa konfigurasi SSL/vhost):
   - Salin `deploy/aapanel/nginx-http-zones.conf` ke `/www/server/panel/vhost/nginx/00_mediatech_limit_zones.conf`.
   - Salin `deploy/aapanel/nginx-site-security.conf` ke `/www/server/panel/vhost/nginx/snippets/mediatech_site_security.conf` (sesuaikan port `proxy_pass` dengan `server_port` pada `settings.json` Anda).
   - Tambahkan `include /www/server/panel/vhost/nginx/snippets/mediatech_site_security.conf;` di dalam blok `server { ... }` domain billing Anda pada menu **aaPanel &rarr; Website &rarr; Config**, lalu jalankan `nginx -t && systemctl reload nginx`.
3. **Cara Mengelola IP Whitelist & Lockout di Admin Portal**:
   - Masuk ke **`/admin/security`** menggunakan akun Super Admin (atau Admin dengan izin `security_manage`).
   - Buka tab **IP Whitelist & Trusted Network** &rarr; klik **Tambah IP / CIDR / Subnet** untuk mendaftarkan IP publik NAT MikroTik pelanggan (`CUSTOMER_NETWORK`) atau IP kantor (`OFFICE_NETWORK` / `ADMIN_NETWORK`).
   - Buka tab **Monitoring & Lockout** untuk membuka temporary lockout akun pelanggan/staf atau memblokir IP penyerang secara manual.
