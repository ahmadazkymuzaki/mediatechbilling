# Security Header Hardening — MediaTech Billing

## 1. Kondisi Sebelum Implementasi
- **Arsitektur**: Node.js + Express `^5.1.0` + Helmet `^8.1.0` + EJS (321 template) di belakang reverse proxy Nginx (aaPanel, Direct Public IP, `trust proxy = loopback`).
- **Grade SecurityHeaders.com sebelumnya**: **B**
- **Header aktif sebelumnya (`app.js`)**:
  - `Strict-Transport-Security` (default Helmet)
  - `X-Content-Type-Options: nosniff`
  - `X-Frame-Options: SAMEORIGIN`
  - `Referrer-Policy: strict-origin-when-cross-origin`
- **Header yang hilang**:
  - `Content-Security-Policy` (sebelumnya `contentSecurityPolicy: false`)
  - `Permissions-Policy` (tidak diset oleh Helmet v8 secara default)

## 2. File yang Dibuat & Dimodifikasi
- **Baru**: `middleware/securityHeaders.js` — middleware `Content-Security-Policy` / `Content-Security-Policy-Report-Only`, `Permissions-Policy`, dan endpoint kolektor `POST /api/security/csp-report` (rate-limited + sanitasi log injection).
- **Diubah**: `app.js` — mempertegas opsi Helmet (`hsts: 31536000; includeSubDomains`, `noSniff`, `frameguard: sameorigin`, `referrerPolicy: strict-origin-when-cross-origin`), memasang `securityHeadersMiddleware`, dan mendaftarkan `/api/security/csp-report` sebelum `csrfOriginGuard`.
- **Baru**: `tests/security/security-headers.test.js` — 6 automated test verifikasi header, mode `enforce`/`report-only`/`off`, deteksi HTTPS, pengecualian remote proxy AP/OLT, dan endpoint CSP report.

## 3. Kebijakan Header yang Diterapkan

### A. Core Headers
- `Strict-Transport-Security: max-age=31536000; includeSubDomains`
- `X-Content-Type-Options: nosniff`
- `X-Frame-Options: SAMEORIGIN`
- `Referrer-Policy: strict-origin-when-cross-origin`

### B. Permissions-Policy (Minimal Sesuai Audit Fitur Nyata)
- **Diizinkan hanya `'self'`**:
  - `camera=(self)` — Foto pelanggan, registrasi PSB teknisi, absensi wajah HRIS.
  - `geolocation=(self)` — Peta GIS/ODP/Tiang, GPS registrasi teknisi, absensi geofence HRIS.
  - `fullscreen=(self)` — Mode layar penuh peta GIS & embedded AP/OLT viewer.
- **Dinonaktifkan (`()`)**:
  - `microphone=()`, `payment=()`, `usb=()`, `bluetooth=()`, `magnetometer=()`, `gyroscope=()`, `accelerometer=()`, `ambient-light-sensor=()`, `autoplay=()`, `display-capture=()`, `picture-in-picture=()`, `browsing-topics=()`.

### C. Content-Security-Policy (Resource Eksternal Ter-audit)
- `default-src 'self'`, `base-uri 'self'`, `object-src 'none'`, `frame-ancestors 'self'`
- `script-src`: `'self'`, `'unsafe-inline'`, `cdn.jsdelivr.net`, `cdnjs.cloudflare.com`, `code.jquery.com`, `cdn.datatables.net`, `unpkg.com`, `cdn.tailwindcss.com`, `challenges.cloudflare.com` (Turnstile), `www.gstatic.com` (Firebase), `maps.googleapis.com`, `app.midtrans.com`, `app.sandbox.midtrans.com`, `blob:`
- `style-src`: `'self'`, `'unsafe-inline'`, `fonts.googleapis.com`, `cdn.jsdelivr.net`, `cdnjs.cloudflare.com`, `cdn.datatables.net`, `unpkg.com`
- `font-src`: `'self'`, `data:`, `fonts.gstatic.com`, `cdn.jsdelivr.net`, `cdnjs.cloudflare.com`, `unpkg.com`
- `img-src`: `'self'`, `data:` (QRIS/WA QR/signature), `blob:`, OSM/Carto/ArcGIS/Google Maps tiles, `tripay.co.id`, `*.tripay.co.id`, `api.qrserver.com`, Leaflet GitHub markers, CDN aset
- `connect-src`: `'self'`, `ws:`, `wss:`, `challenges.cloudflare.com`, `router.project-osrm.org`, `nominatim.openstreetmap.org`, Google Maps & Firebase FCM endpoints, CDN
- `frame-src`: `'self'`, `blob:` (PDF preview), `challenges.cloudflare.com`, `tripay.co.id`, `*.tripay.co.id`, Midtrans, Xendit, Google Maps
- `worker-src`: `'self'`, `blob:` (Service Worker / PDF.js)
- `form-action`: `'self'`, Tripay, Midtrans, Xendit, `accounts.google.com`
- `upgrade-insecure-requests`: otomatis aktif **hanya** saat request HTTPS (`req.secure` atau `X-Forwarded-Proto: https`), tidak aktif di HTTP lokal.
- `report-uri /api/security/csp-report`: seluruh pelanggaran tercatat di log aplikasi dengan tag `[CSP-REPORT]`.
- **Pengecualian aman**: `/admin/network/ap/remote/` dan `/admin/network/olt/remote/` dikecualikan dari CSP agar WebUI firmware perangkat AP/OLT yang diproxy ke iframe tidak rusak.

## 4. Mode Bertahap & Penambahan Domain Kustom (Environment Variables)
Atur di `.env` tanpa perlu mengubah kode:
```env
# Pilihan mode: enforce (default, Grade A) | report-only (observasi aman) | off (rollback instan)
CSP_MODE=enforce

# Opsional: tambah domain eksternal khusus (pisah spasi atau koma)
# CSP_EXTRA_SCRIPT_SRC=
# CSP_EXTRA_IMG_SRC=
# CSP_EXTRA_CONNECT_SRC=
# CSP_EXTRA_FRAME_SRC=
```

## 5. Catatan Reverse Proxy Nginx (aaPanel)
- Express sudah mengirim seluruh 6 security headers secara konsisten.
- **Jangan menduplikasi** `add_header Content-Security-Policy` atau `add_header Permissions-Policy` di Nginx agar tidak muncul header ganda.
- Pastikan di blok `server {}` Nginx terdapat `proxy_set_header X-Forwarded-Proto $scheme;` agar `upgrade-insecure-requests` dan `Strict-Transport-Security` aktif pada koneksi HTTPS.

## 6. Risiko Kompatibilitas & Roadmap
- `'unsafe-inline'` masih dipertahankan pada `script-src` dan `style-src` karena hasil audit menemukan **246 blok `<script>` inline** dan **1.064 atribut event handler inline (`onclick=`, dll.)** di 321 file EJS. Menghapus `'unsafe-inline'` tanpa migrasi nonce/refactor seluruh EJS akan melumpuhkan UI.
- `'unsafe-eval'` **tidak diizinkan** (sudah diblokir untuk keamanan lebih tinggi).
- Jika ada halaman atau integrasi baru (mis. domain payment gateway / CDN baru) yang terblokir, cek log server untuk entri `[CSP-REPORT]` lalu tambahkan domain lewat `CSP_EXTRA_*`.

## 7. Rencana Rollback Instan (< 10 detik)
1. **Rollback lunak (tetap pantau tanpa blokir)**: set `CSP_MODE=report-only` di `.env`, lalu restart Node/PM2.
2. **Rollback penuh CSP**: set `CSP_MODE=off` di `.env`, lalu restart Node/PM2.
3. **Rollback kode via Git**: `git revert <commit-hash>` lalu restart Node/PM2.
