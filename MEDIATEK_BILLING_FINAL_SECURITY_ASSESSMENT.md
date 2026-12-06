# FINAL SECURITY VERIFICATION & PRODUCTION READINESS ASSESSMENT — MediaTechBilling

**Tanggal Assessment:** 2 Desember 2026  
**Workspace:** `d:\Billing-fix - Copy (3)`  
**Runtime & Stack:** Node.js `v24.14.0`, Express `^5.1.0`, SQLite (`sqlite3 ^5.1.7`), EJS (`^3.1.10`), `@whiskeysockets/baileys` (`7.0.0`), MikroTik (`node-routeros ^1.6.9` / REST), Payment Gateway (Midtrans, Xendit, Tripay), Firebase Admin (`13.10.0`), GenieACS  
**Dokumen Terkait:** [MEDIATEK_BILLING_SECURITY_AUDIT.md](file:///d:/Billing-fix%20-%20Copy%20(3)/MEDIATEK_BILLING_SECURITY_AUDIT.md) | [MEDIATEK_BILLING_DEPENDENCY_SECURITY.md](file:///d:/Billing-fix%20-%20Copy%20(3)/MEDIATEK_BILLING_DEPENDENCY_SECURITY.md)

---

## 1. Executive Summary

Tahap **Final Security Verification & Production Readiness** terhadap **MediaTechBilling** selesai dijalankan di atas hasil remediasi aplikasi Tahap 1 dan audit dependency Tahap 2 tanpa merusak fitur bisnis, tanpa menyentuh database produksi [data/billing.db](file:///d:/Billing-fix%20-%20Copy%20(3)/data/billing.db), dan tanpa mengganggu sesi WhatsApp pada `whatsapp-session/`.

Pada tahap ini dilakukan verifikasi audit dependency produksi (`npm audit --omit=dev`), reklasifikasi paket non-produksi (`pptxgenjs` dan `supertest`) dari `dependencies` ke `devDependencies` di [package.json](file:///d:/Billing-fix%20-%20Copy%20(3)/package.json) agar tidak ikut terpasang pada deployment produksi, verifikasi konfigurasi server dan eksposur file sensitif, pengujian autentikasi dan isolasi otorisasi 7 role (termasuk Telegram), pengujian logika bisnis finansial & idempotency callback, simulasi backup & pemulihan SQLite, kompilasi seluruh template EJS, serta regresi penuh.

### Kesimpulan Kesiapan Operasional
- **Dependency Produksi (`npm audit --omit=dev`):** **0 Critical, 0 High**, `15 Moderate`, `5 Low` (`20` total). Pada audit penuh beserta devDependencies (`npm audit`), terdapat `22` temuan (`2 High` berasal khusus dari devDependency `pptxgenjs` -> `image-size` untuk skrip [scratch/generate_presentation.js](file:///d:/Billing-fix%20-%20Copy%20(3)/scratch/generate_presentation.js)).
- **Regresi Kode & Fungsional Pasca Perubahan Terakhir:**
  - `node --check` seluruh file JS (`app.js`, `routes/`, `config/`, `services/`, `utils/`, `middleware/`, `controllers/`, `scripts/`, `database/`): **234 / 234 lulus**.
  - Kompilasi seluruh template EJS di `views/`: **244 / 244 lulus**.
  - Security regression tests Tahap 1: **18 / 18 lulus**.
  - Functional & role-login tests: **10 / 10 lulus**.
  - Final security readiness, 7-role RBAC/IDOR, business-logic & backup-recovery tests: **8 / 8 lulus**.
- **Catatan Penting Keterbatasan Lingkungan Uji & Kesiapan Deploy:**
  - Koneksi **MikroTik API** dan **GenieACS** pada router/server terkonfigurasi (`223.25.110.134:8877` dan `223.25.110.134:7557`) **tidak dapat dijangkau** dari host pengujian (`socket hang up` / `ECONNREFUSED`). Penanganan error offline dan patch `node-routeros` (`!empty`) terverifikasi, namun **koneksi sukses live terhadap router MikroTik nyata belum teruji** pada tahap ini.
  - Aplikasi **tidak boleh diklaim 100% bebas risiko**; beberapa prasyarat pengerasan server produksi (pengaturan `NODE_ENV=production`, HTTPS reverse proxy dengan TLS, pengetatan ACL/permission file `.env`/`settings.json`/`data/.security-secrets.json`/`data/billing.db`/`fcm/service-account.json`, serta eksekusi proses tunggal atau penyimpanan sesi/rate-limit eksternal bila memakai cluster) wajib diselesaikan melalui checklist di Bagian 13 sebelum *go-live*.

---

## 2. OWASP Top 10:2025 Assessment

Penilaian berbasis kontrol yang terverifikasi langsung pada source code, konfigurasi middleware, dan hasil pengujian dinamis terisolasi:

| Kategori OWASP 2025 | Status Assessment | Bukti Verifikasi & Kondisi Aktual |
|---|---|---|
| **A01:2025 — Broken Access Control** | **Memadai dengan catatan operasional** | Seluruh route admin/hotspot/dashboard API/payment-manual terkunci `adminAuth` + `blockTechnicianAccess`; IDOR customer invoice, collector coverage area (`collector_coverage_areas`), technician area (`area_ids`), cashier receipt (`cashier_id`), dan folder upload privat (`protectSensitiveFiles`) diuji dan menolak akses lintas akun/wilayah (`401`/`403`/`302`/`404`). CSRF dijaga `csrfOriginGuard`. *Catatan:* QuickPay publik `/pay/check-bill` memang mengizinkan pengecekan tagihan berdasarkan input pencarian dengan penyamaran nama (`maskName`). |
| **A02:2025 — Security Misconfiguration** | **Memadai (perlu hardening OS/ENV produksi)** | `app.disable('x-powered-by')`, `helmet` aktif (`X-Frame-Options: SAMEORIGIN`, `X-Content-Type-Options: nosniff`, `Referrer-Policy`, `Strict-Transport-Security`), tidak ada CORS wildcard (`Access-Control-Allow-Origin` tidak terbuka `*`), `errorHandler` menyembunyikan detail stack di produksi. *Catatan:* `.env` lokal saat ini belum menetapkan `NODE_ENV=production`, dan ACL Windows pada file sensitif masih mewarisi izin baca grup lokal `BUILTIN\Users`. |
| **A03:2025 — Software Supply Chain Failures** | **Terkendali (0 Critical, 0 High di produksi)** | Paket `pptxgenjs` dan `supertest` dipindahkan ke `devDependencies`; `npm audit --omit=dev` menghasilkan **0 Critical, 0 High** (`20` Moderate/Low pada `archiver`/`exceljs`/`firebase-admin`/`sqlite3`). Ekstraksi update ZIP tervalidasi anti Zip Slip. |
| **A04:2025 — Cryptographic Failures** | **Memadai** | Secret session, JWT, webhook MikroTik, backup MikroTik, dan QR Hub bersumber dari CSPRNG persisten [data/.security-secrets.json](file:///d:/Billing-fix%20-%20Copy%20(3)/data/.security-secrets.json) atau env (`>=16` karakter), OTP memakai `crypto.randomInt`, perbandingan secret/signature memakai `timingSafeEqualStr`, dan seluruh kredensial login staff memakai `bcrypt` (`$2b$`/`$2a$`). |
| **A05:2025 — Injection** | **Memadai** | Query SQL menggunakan parameterized `?`; `financeService` memakai whitelist sorting; `adminBilling` & `adminUpdate` menggunakan `execFile` tanpa shell; ZTE Telnet membersihkan `\r\n`/separator perintah; script webhook MikroTik memvalidasi origin URL & karakter aman; seluruh template EJS rentan menggunakan escaping `<%= ... %>` dan sanitasi JSON `\u003c`. |
| **A06:2025 — Insecure Design** | **Memadai** | OTP wajib untuk portal Teknisi (`customerPortalOtp` tidak dapat mem-bypass teknisi); pendaftaran Agent diset `pending`; nominal tagihan & harga voucher dihitung server-side dari SQLite; auto-LID WhatsApp berbasis teks bebas telah dihapus. *Catatan:* Toggle opsional `customerPortalOtp: false` untuk pelanggan bergantung pada kebijakan administrator ISP. |
| **A07:2025 — Authentication Failures** | **Memadai** | Rate limiting (`loginRateLimit`, `otpRateLimit`), batas 5 percobaan OTP/2FA, `regenerateSession` setelah login, validasi DB status aktif pada `collector`/`cashier`/`technician`, JWT ber-`exp`/`iss`/`aud` dengan pencabutan (`revokeJwt`). *Catatan:* Store rate limiter dan `revokedJtis` tersimpan di memori proses Node (reset jika proses restart; tidak terbagi antar-worker bila memakai PM2 cluster mode). |
| **A08:2025 — Software or Data Integrity Failures** | **Memadai** | Verifikasi signature gateway Midtrans (`SHA-512`), Tripay (`HMAC-SHA256 rawBody`), dan Xendit (`x-callback-token`) bersifat fail-closed; guard idempotency/atomic lock mencegah double credit/voucher pada replay callback; pemotongan saldo Agent & invoice Kasir berjalan dalam transaksi SQLite atomik (`BEGIN IMMEDIATE` / `dbTransaction`). |
| **A09:2025 — Security Logging & Alerting Failures** | **Memadai** | Event keamanan dicatat via `auditService` dan `logger`; endpoint/log menyamarkan secret dengan `redactSensitiveObject`; plaintext OTP tidak lagi dicetak ke konsol; pembacaan log admin divalidasi dengan allowlist nama file. |
| **A10:2025 — Mishandling of Exceptional Conditions** | **Memadai** | Penanganan koneksi offline MikroTik & GenieACS gagal secara terkendali tanpa unhandled rejection/crash; kegagalan webhook database melempar error ke caller alih-alih memberi respons palsu `200 OK`; seluruh 244 template EJS terkompilasi tanpa error sintaks. |

---

## 3. Dependency Security (`npm audit --omit=dev` & Reklasifikasi Dev)

### A. Perubahan [package.json](file:///d:/Billing-fix%20-%20Copy%20(3)/package.json) untuk Deployment Produksi
Pemindaian terhadap seluruh kode aplikasi (`app.js`, `routes/`, `config/`, `services/`, `utils/`, `middleware/`, `controllers/`, `database/`, `scripts/`) membuktikan `pptxgenjs@^4.0.1` hanya digunakan oleh [scratch/generate_presentation.js](file:///d:/Billing-fix%20-%20Copy%20(3)/scratch/generate_presentation.js) dan `supertest@^7.1.4` hanya digunakan pada harness pengujian. Keduanya dipindahkan dari `dependencies` ke `devDependencies` (tanpa upgrade versi agresif) sehingga tidak terpasang saat deployment dengan `npm ci --omit=dev` / `npm install --omit=dev`, dan dikecualikan pula oleh [scripts/create-update-pkg.js](file:///d:/Billing-fix%20-%20Copy%20(3)/scripts/create-update-pkg.js) (folder `scratch` diabaikan pada `rootIgnores`).

### B. Ringkasan Audit Produksi vs Lengkap

| Cakupan Audit | Critical | High | Moderate | Low | Total |
|---|---:|---:|---:|---:|---:|
| **Baseline Awal (Sebelum Tahap 2)** | 6 | 24 | 24 | 3 | **57** |
| **Audit Penuh (`npm audit`, dengan `devDependencies`)** | **0** | **2** | **15** | **5** | **22** |
| **Audit Produksi (`npm audit --omit=dev`)** | **0** | **0** | **15** | **5** | **20** |

### C. Verifikasi Dampak Runtime Sisa 2 High (`image-size` & `pptxgenjs`)
- Pada deployment produksi (`--omit=dev`), `pptxgenjs@4.0.1` dan dependensi transitifnya `image-size@1.2.1` (`GHSA-5p2g-fcmc-qvqq`, `GHSA-w3rx-r6r6-pgpr`) **tidak ikut terpasang** dan **tidak pernah dimuat oleh proses server `app.js`**. Risiko eksploitasi runtime pada server produksi MediaTechBilling adalah **Nihil**.
- Seluruh paket kritikal yang aktif di runtime produksi berada pada versi aman yang telah terverifikasi: `@whiskeysockets/baileys@7.0.0`, `axios@1.21.1`, `body-parser@2.4.0`, `proxy-addr@2.0.8`, `path-to-regexp@8.4.2`, `qs@6.17.1`, `multer@2.5.0`, `mysql2@3.26.0`, `http-proxy-middleware@3.0.11`, `form-data@4.0.6`, `sharp@0.35.6`, `ws@8.23.1`, `undici@7.30.2`, `protobufjs@7.6.6`, `websocket-driver@0.8.3`, `tar@8.0.5` (`overrides`).

---

## 4. Authentication & Authorization (7 Role & Kontrol Akses)

Seluruh 7 role pengguna telah diuji pada database salinan terisolasi pasca-perubahan terakhir:

1. **Admin (`routes/adminAuth.js`):** Hash `bcrypt`, rate-limiting brute force (`loginRateLimit`), proteksi CSRF (`csrfOriginGuard`), regenerasi sesi (`regenerateSession`), JWT `admin_token` (`iss: mediatech-billing`, `aud: portal:admin`, `exp: 14d`, `revokeJwt`), dukungan 2FA TOTP (`otplib` max 5 percobaan), serta pembatasan akses `/admin/security/*` agar tidak dapat diakses dengan fixed API token statis.
2. **Collector (`routes/collectorAuth.js`, `services/collectorService.js`, `routes/collectorDashboard.js`):** Autentikasi `bcrypt` + JWT `collector_token` diverifikasi status `active` ke tabel `collectors`. Uji IDOR membuktikan permintaan `/collector/api/customer-invoices/:customerId` untuk pelanggan di luar `collector_coverage_areas` ditolak dengan HTTP **`403`**.
3. **Cashier (`routes/cashierAuth.js`, `routes/cashierDashboard.js`):** Autentikasi `bcrypt` + JWT `cashier_token` diverifikasi status `active` ke tabel `cashiers`. Endpoint struk `GET /cashier/receipt/:paymentId` memfilter `WHERE p.id = ? AND p.cashier_id = ?` sehingga kasir tidak dapat melihat struk kasir lain (**`404`** terverifikasi).
4. **Technician (`routes/technicianAuth.js`, `middleware/technicianAccessControl.js`, `routes/technicianDashboard.js`):** Login mewajibkan OTP WhatsApp (`crypto.randomInt`, batas percobaan OTP, session `technician_sessions`). `blockTechnicianAccess` memblokir akses teknisi ke route admin (uji `/admin/protected` -> **`302 /technician/dashboard`**), dan `/technician/api/suspend-customer/:customerId` menolak pelanggan di luar `area_ids` teknisi (**`403`** terverifikasi).
5. **Customer (`routes/customerPortal.js`, `routes/customerBilling.js`, `middleware/uploadAuth.js`):** Validasi nomor HP (`400`/`401`), restorasi sesi aman via JWT `customer_token`, dan kepemilikan ketat invoice (`customer_username` / `customer_id`). Uji IDOR membuktikan Pelanggan A ditolak mengakses detail, download, pembuatan payment gateway, maupun konfirmasi manual milik Pelanggan B (**`403`/`404`**), serta ditolak membuka berkas sensitif `/uploads/ktp/*`, `/uploads/customers/*`, `/uploads/expenses/*` (**`403`**).
6. **Agent (`routes/agentAuth.js`, `routes/agent.js`, `config/agentManager.js`):** Registrasi mandiri berstatus `pending`, login `POST /agent/login` melakukan `regenerateSession` (`302 /agent/dashboard`), akses tanpa sesi dialihkan (`302 /agent/login`), dan validasi input saldo/voucher ketat.
7. **Telegram (`config/telegramAuth.js`, `config/telegramCommands.js`):** Autentikasi `admins`/`technicians`/`collectors` mewajibkan hash `bcrypt` (`$2b$`/`$2a$`) — bypass `phone === password` dan plaintext ditolak. Uji `createSession`, `getSession`, `deleteSession`, serta `hasPermission(session, ['admin', 'technician'])` memastikan akun role `collector` tidak dapat menjalankan perintah admin/teknisi.

---

## 5. Financial Transaction Security

Pengujian dinamis pada database uji terisolasi mengonfirmasi kontrol keamanan berikut berjalan sesuai rancangan:

| Skenario Uji | Mekanisme Pengamanan Terverifikasi | Hasil Pengujian |
|---|---|---|
| **Manipulasi Nominal Invoice** | `createOnlinePaymentWithMethod` ([billing.js](file:///d:/Billing-fix%20-%20Copy%20(3)/config/billing.js)) dan `processMonthlyPayment` ([agentManager.js](file:///d:/Billing-fix%20-%20Copy%20(3)/config/agentManager.js)) menghitung tagihan langsung dari DB (`amount + arrears_amount - discount - amount_paid`); harga voucher di `/voucher/purchase` diambil dari tabel DB/setting server. | **PASS** |
| **Pembayaran Parsial & Penuh** | `processWaterfallPayment` memotong invoice tertua berurutan; uji pembayaran `75.000` pada tagihan `200.000` mengubah status menjadi `'partial'` (`amount_paid=75.000`), lalu pelunasan `125.000` mengubah status menjadi `'paid'` (`amount_paid=200.000`). Kasir menggunakan `BEGIN IMMEDIATE TRANSACTION`. | **PASS** |
| **Replay Callback Webhook** | `handlePaymentWebhook` mengecek status transaksi `'success'/'settlement'`, invoice `'paid'`, dan mengunci baris atomik (`WHERE status NOT IN ('success', 'settlement')`); `handleVoucherWebhook` mengunci `status = 'processing'`. Uji replay callback Tripay bertandatangan sah ke-2 mengembalikan `{ duplicate: true }` dan jumlah baris `payments` tetap `1`. | **PASS** |
| **Pembayaran Ganda** | `/payment/create`, `/pay/confirm-manual`, `/pay/generate-unique-code`, `agentManager.processMonthlyPayment`, dan `/collector/api/payment` memeriksa status `paid` / `pending` dengan update atomik (`WHERE status != 'paid'`). | **PASS** |
| **Underpayment** | Callback webhook Tripay nominal `1.000` untuk tagihan `165.000` ditolak error `Underpayment detected`; `agentManager.processMonthlyPayment` memblokir nominal kurang dari sisa tagihan tanpa mengubah saldo Agent (`50.000` tetap utuh). | **PASS** |
| **Manipulasi Status Isolir** | Endpoint isolir/restore di `adminBilling.js` dijaga `adminAuth` + `blockTechnicianAccess` (`401` bagi non-admin) dan endpoint teknisi dibatasi `area_ids` (`403`). | **PASS** |
| **Akses Invoice Pelanggan Lain** | `/customer/billing/invoices/:id*`, `/create-payment`, `/confirm-payment`, `/payment/create`, `/payment/status/:invoice_id`, `/pay/generate-unique-code`, `/pay/confirm-manual` memblokir invoice lintas pelanggan (`403`/`404`). | **PASS** |
| **Hak Akses & Saldo Agent/Collector** | `sellVoucher` & `processMonthlyPayment` memotong saldo secara atomik (`WHERE balance >= ?`); `/collector/api/payment` & `/api/remittance` menolak nominal `<= 0` (`400`), kompensasi `< 0` (`400`), dan pelanggan di luar area (`403`). | **PASS** |

---

## 6. Network Integration Security

Ringkasan status verifikasi integrasi eksternal secara jujur sesuai kondisi jaringan saat pengujian:

| Integrasi | Modul Terkait | Pengamanan & Mekanisme Terpasang | Status Verifikasi Lapangan |
|---|---|---|---|
| **MikroTik API & REST** | [config/mikrotik.js](file:///d:/Billing-fix%20-%20Copy%20(3)/config/mikrotik.js), [scripts/patch-routeros.js](file:///d:/Billing-fix%20-%20Copy%20(3)/scripts/patch-routeros.js) | `node-routeros@1.6.9` tetap memiliki patch `case '!empty':` untuk RouterOS v7.18+; `injectPPPoEWebhookScripts` memvalidasi URL; error handler async menjaga server tidak crash saat offline. | **Gagal karena keterbatasan jaringan:** percobaan `connectToMikrotik()` terhadap `223.25.110.134:8877` menghasilkan `socket hang up` terkendali. **Belum diuji terhadap router MikroTik yang dapat dijangkau.** |
| **Tripay / Payment Gateway** | [config/paymentGateway.js](file:///d:/Billing-fix%20-%20Copy%20(3)/config/paymentGateway.js), [routes/payment.js](file:///d:/Billing-fix%20-%20Copy%20(3)/routes/payment.js), [routes/publicVoucher.js](file:///d:/Billing-fix%20-%20Copy%20(3)/routes/publicVoucher.js) | Verifikasi signature `HMAC-SHA256` (`rawBody`) dengan `timingSafeEqualStr` (fail-closed -> `401`), perhitungan nominal sisi server, template `tripay-checkout.ejs` ter-escape XSS. | **Logika & verifikasi webhook lokal LULUS** (uji tanda tangan valid/palsu, replay, underpayment). Pembuatan transaksi HTTP live ke API Tripay production belum dipicu karena kunci produksi tidak boleh ditransaksikan pada uji coba. |
| **Firebase (FCM)** | [services/fcmService.js](file:///d:/Billing-fix%20-%20Copy%20(3)/services/fcmService.js) | `firebase-admin@13.10.0` menginisialisasi `fcm/service-account.json`, membersihkan token invalid otomatis, dan menangani token kosong tanpa crash. | **Inisialisasi SDK & error handling LULUS** (pengiriman multicast/token live terhadap Google FCM mengembalikan status sesuai validitas token uji tanpa crash). |
| **GenieACS** | [config/genieacs.js](file:///d:/Billing-fix%20-%20Copy%20(3)/config/genieacs.js), [routes/adminGenieacs.js](file:///d:/Billing-fix%20-%20Copy%20(3)/routes/adminGenieacs.js) | Timeout 10 detik via `axios@1.21.1`; endpoint debug admin dilindungi `adminAuth`; OLT/Modem Proxy menyamarkan kredensial & memblokir SSRF loopback/metadata. | **Gagal karena keterbatasan jaringan:** permintaan ke `223.25.110.134:7557` mengembalikan `ECONNREFUSED` terkendali. **Belum diuji terhadap server GenieACS aktif.** |
| **Webhook Eksternal** | [routes/mikrotikWebhook.js](file:///d:/Billing-fix%20-%20Copy%20(3)/routes/mikrotikWebhook.js), [routes/mikrotikBackupReceiver.js](file:///d:/Billing-fix%20-%20Copy%20(3)/routes/mikrotikBackupReceiver.js) | Secret webhook MikroTik (`getMikrotikWebhookSecret()`) & token backup (`getMikrotikBackupToken()`) diverifikasi constant-time (`timingSafeEqualStr`), menolak secret kosong/salah (`400`/`401`), dan bebas CSRF exemption hanya pada prefix webhook bertanda tangan. | **Verifikasi lokal LULUS (`401` ditolak, `200` dengan secret valid).** |

---

## 7. WhatsApp Security

- **Engine Baileys:** Diperbarui dari `7.0.0-rc.9` ke **`@whiskeysockets/baileys@7.0.0`** stabil (menutup celah Critical `GHSA-qvv5-jq5g-4cgg` dan meng-upgrade `libsignal` ke `6.0.0` tanpa `protobufjs@6.8.8`). Pemrosesan gambar/thumbnail berjalan kompatibel dengan `sharp@0.35.6`.
- **Kontrol Akses Perintah & Session:** `config/whatsapp.js` menghapus backdoor nomor hardcoded dan memperbaiki bug `isAdminNumber('')`, `SETLID` memakai `bcrypt.compare` ke tabel `admins`, dan `agentWhatsAppIntegration.js` tidak lagi melakukan auto-bind `whatsapp_lid` berdasarkan pesan teks bebas.
- **Metadata & Session Storage:** Endpoint publik `/whatsapp/status` hanya mengekspos status umum; detail nomor dan error hanya dikirim bila `req.session?.isAdmin`. Sesi `whatsapp-session/` tetap utuh (**826 file**) dan uji `useMultiFileAuthState` terisolasi lulus. Template broadcast penagihan merender `{amount}`, `{arrears_amount}`, dan `{total_amount}` (`Tagihan:165.000 Tunggakan:165.000 Total:330.000`) secara akurat.

---

## 8. Database Security

- **Konfigurasi SQLite ([services/database.js](file:///d:/Billing-fix%20-%20Copy%20(3)/services/database.js)):** WAL mode (`PRAGMA journal_mode = WAL`) dan `PRAGMA foreign_keys = ON` aktif, query bisnis menggunakan prepared placeholders `?`, serta transaksi finansial memakai `dbTransaction` / `BEGIN IMMEDIATE TRANSACTION`.
- **Integritas Produksi ([data/billing.db](file:///d:/Billing-fix%20-%20Copy%20(3)/data/billing.db)):** Diverifikasi pasca seluruh pengujian dengan `PRAGMA integrity_check: ok`; jumlah record tidak berubah (`customers: 422`, `invoices: 1777`, `admins: 2`, `payments: 1149`).
- **Temuan Permission File (OS Level):** Pemeriksaan `icacls` pada Windows menunjukkan `.env`, `settings.json`, `data/.security-secrets.json`, `data/billing.db`, `fcm/service-account.json`, `whatsapp-session/`, dan `backups/` masih mewarisi izin baca standar (`BUILTIN\Users:(I)(RX)` dan `NT AUTHORITY\Authenticated Users:(I)(M)`) karena pewarisan NTFS bawaan dan keterbatasan `mode 0o600` Node pada Windows. Hal ini wajib dikunci sebelum/saat deployment server (lihat Checklist Bagian 13).

---

## 9. Backup & Recovery

- **Mekanisme Backup:**
  - [services/backupService.js](file:///d:/Billing-fix%20-%20Copy%20(3)/services/backupService.js) menjalankan `PRAGMA wal_checkpoint(TRUNCATE)` sebelum menyalin `data/billing.db`, mengompres dengan `archiver@7.0.1`, dan membersihkan file sementara.
  - [config/backupManager.js](file:///d:/Billing-fix%20-%20Copy%20(3)/config/backupManager.js) menyediakan download backup manual & restore khusus behind `adminAuth` ([routes/adminSetting.js](file:///d:/Billing-fix%20-%20Copy%20(3)/routes/adminSetting.js) `/admin/settings/database/backup` & `/restore`), serta membuat backup pre-restore sebelum menimpa database.
- **Uji Pemulihan (Database Salinan):** Penyalinan `data/billing.db` ke file uji terisolasi di scratch menghasilkan `PRAGMA integrity_check: ok` dengan kecocokan jumlah baris (`422` customers, `1777` invoices).
- **Perlindungan Akses Publik:** Uji HTTP terhadap Express app memastikan rute `/.env`, `/settings.json`, `/data/billing.db`, `/data/.security-secrets.json`, `/fcm/service-account.json`, `/whatsapp-session/creds.json`, `/backups/test.sqlite`, `/tmp/backups/test.zip`, `/public/.env`, dan `/public/settings.json` semuanya menolak dengan `404`/`403`, sedangkan `/uploads/ktp/*`, `/public/uploads/ktp/*`, `/uploads/customers/*`, `/public/uploads/customers/*`, dan `/uploads/expenses/*` ditolak `403` oleh `protectSensitiveFiles`.

---

## 10. Regression Test Results

Seluruh pemeriksaan berikut dijalankan **setelah perubahan terakhir** pada `package.json`, `package-lock.json`, dan skrip uji:

| Suite Pengujian | Cakupan | Hasil Teramati | Exit Code |
|---|---|---|---:|
| **`npm audit --omit=dev`** | Dependency tree produksi (eksklusi `devDependencies`) | `20` total (**0 Critical, 0 High**, 15 Moderate, 5 Low) | — *(exit 1 standar npm bila >0)* |
| **`npm audit`** | Seluruh dependency termasuk `devDependencies` | `22` total (**0 Critical, 2 High [dev-only]**, 15 Moderate, 5 Low) | — |
| **`node --check`** | Seluruh JS (`app.js`, `routes/`, `config/`, `services/`, `utils/`, `middleware/`, `controllers/`, `scripts/`, `database/`) | **234 / 234 file valid**, `FAILED=0` | `0` |
| **Kompilasi EJS (`ejs.compile`)** | Seluruh template UI pada direktori `views/` | **244 / 244 template valid**, `failed=0` | `0` |
| **Security Regression Suite** (`verify_security_and_regression.js`) | Secrets, JWT cross-role/revoke, path traversal, redaction, CSRF, 429 rate limit, lockdown endpoint, SSRF, webhook HMAC/settlement, underpayment, `markAsRead`, Telnet/MikroTik/WhatsApp sanitization, XSS, `{total_amount}`, ErrorHandler, Baileys load | **18 / 18 checks passed** | `0` |
| **Functional & Role Login Suite** (`verify_stage2_functional.js`) | Login 6 portal web (`Admin`, `Collector`, `Cashier`, `Technician`, `Customer`, `Agent`), createInvoice/recordPayment/ExcelJS/Archiver, `sharp@0.35.6` OCR & Baileys thumb, `firebase-admin@13.10.0`, Baileys `7.0.0` auth state & broadcast, MikroTik probe | **10 / 10 checks passed** *(catatan: MikroTik offline `socket hang up`)* | `0` |
| **Final Readiness & BizLogic Suite** (`verify_final_readiness.js`) | Eksposur 15 path sensitif + TLS/Helmet headers, JWT claims/revoke, Telegram auth + RBAC, IDOR 7 role + isolir + collector validation, partial/full + replay + underpayment + saldo agent, backup/restore salinan DB, 244 EJS compile, webhook MikroTik & GenieACS | **8 / 8 checks passed** | `0` |
| **Integritas SQLite & Sesi WA** | `data/billing.db` (`OPEN_READONLY`) & direktori `whatsapp-session/` | `PRAGMA integrity_check: ok` (`422` customers, `1777` invoices, `2` admins, `1149` payments); `826` file WA | `0` |

---

## 11. Remaining Vulnerabilities

| Cakupan | Severity | Paket / Rantai | Keterangan |
|---|---|---|---|
| **Dev-only (Tidak ikut `--omit=dev`)** | **2 High** | `pptxgenjs@4.0.1` -> `image-size@1.2.1` (`GHSA-5p2g-fcmc-qvqq`, `GHSA-w3rx-r6r6-pgpr`) | `pptxgenjs` sudah berada di versi terbaru (`4.0.1`) dan kini berstatus `devDependencies`; hanya dipakai di `scratch/generate_presentation.js`, tidak dimuat server produksi. |
| **Produksi (Transitif / Optional)** | **15 Moderate** | Rantai `archiver@7.0.1` (`archiver-utils`, `zip-stream`, `glob`, `minimatch`), `firebase-admin@13.10.0` (`@google-cloud/firestore`, `@google-cloud/storage`, `google-gax`, `rimraf`, `retry-request`, `teeny-request`, `gaxios`), dan `exceljs@4.4.0` (`uuid`) | Upgrade mayor `archiver@8.0.0` dan `firebase-admin@14.5.1` mematahkan caller CommonJS aplikasi (`archiver(...)` dan `admin.credential.cert`); `firestore`/`storage` adalah dependency opsional yang tidak digunakan `fcmService.js`; `exceljs` hanya memanggil `uuid.v4()` sehingga tidak terdampak bug buffer `v3/v5/v6`. |
| **Produksi (Build-time Toolchain)** | **5 Low** | `sqlite3@5.1.7` -> `node-gyp@8.4.1` -> `make-fetch-happen@9.1.0` -> `http-proxy-agent@4.0.1` -> `@tootallnate/once@1.1.2` (`GHSA-vpq2-c234-7xj6`) | Hanya digunakan saat fallback kompilasi instalasi paket, tidak pernah di-load saat runtime aplikasi. |

---

## 12. Residual Risk

1. **Integrasi Jaringan Produksi Belum Teruji Live:** Router MikroTik (`223.25.110.134:8877`), server GenieACS (`223.25.110.134:7557`), dan callback API payment gateway live tidak terjangkau dari mesin audit. Perlu uji koneksi dan verifikasi operasi isolir/restore + pembuatan transaksi Tripay/Midtrans/Xendit di jaringan staging/produksi sebelum cutover penuh.
2. **State In-Memory (Rate Limiter, JWT Revocation, OTP Store):** `middleware/security.js` (`createRateLimiter`), `utils/securityConfig.js` (`revokedJtis`), serta `otpStore` pada portal customer/technician menggunakan memori proses Node tunggal. Jika di-deploy dengan multi-worker (`pm2 -i max`), rate limit/revokasi/OTP tidak akan sinkron antar worker kecuali dijalankan dengan **1 instance PM2** atau dimigrasikan ke Redis.
3. **Konfigurasi Environment & Permission Host Saat Ini:** `.env` saat ini belum menyertakan `NODE_ENV=production` dan ACL file NTFS lokal masih mengizinkan baca `BUILTIN\Users`. Di server Linux/Windows produksi, kondisi tersebut berisiko membuka detail error bila tidak diubah dan memaparkan rahasia ke pengguna OS non-admin lain.
4. **Pengaturan Opsional Pelanggan Tanpa OTP & `config/backupManager.js` WAL:** Jika `customerPortalOtp` diset `false`, login pelanggan hanya mengandalkan nomor telepon yang terdaftar; sedangkan `backupManager.generateBackup()` menyalin DB langsung (tidak seperti `services/backupService.js` yang menjalankan `wal_checkpoint(TRUNCATE)` terlebih dahulu).
5. **Kredensial Lama yang Pernah Tersimpan Sebelum Audit:** Secret pada `settings.json` / `.env` / router / bot yang sempat ada sebelum Tahap 1 sebaiknya dirotasi.

---

## 13. Production Deployment Checklist

- [ ] **Install dependency tanpa dev:** Jalankan `npm ci --omit=dev` (atau `npm install --omit=dev`) agar `pptxgenjs`, `image-size`, dan `supertest` tidak terpasang di server produksi; verifikasi dengan `npm audit --omit=dev` (**0 Critical, 0 High**).
- [ ] **Set Environment Produksi:** Tambahkan `NODE_ENV=production` dan pastikan `APP_URL=https://domain-anda.com` benar pada `.env` (aktifkan 2FA Admin & `customerPortalOtp: true` di `/admin/security` / settings).
- [ ] **TLS & Reverse Proxy:** Jalankan Node di belakang Nginx/Caddy/Cloudflare dengan HTTPS paksa (HTTP -> HTTPS redirect) dan teruskan header `Host`, `X-Real-IP`, `X-Forwarded-For`, dan `X-Forwarded-Proto: https` (kompatibel dengan `app.set('trust proxy', 1)` dan cookie `Secure`).
- [ ] **Kunci File Permission OS:**
  - Linux: `chmod 600 .env settings.json data/.security-secrets.json data/billing.db fcm/service-account.json` dan `chmod 700 data/ backups/ whatsapp-session/ private_uploads/ logs/`.
  - Windows Server: nonaktifkan pewarisan (`icacls <file> /inheritance:r`) dan berikan akses hanya ke akun layanan Node/PM2 + `SYSTEM` + `Administrators`.
- [ ] **Jalankan Sebagai Single Instance (`fork` mode):** Pastikan PM2 / systemd menjalankan `app.js` pada **1 worker** (`exec_mode: 'fork', instances: 1`) karena SQLite lokal, koneksi soket Baileys, `otpStore`, `rateLimiter`, dan `revokedJtis` bersifat in-process.
- [ ] **Rotasi Seluruh Secret & Kredensial:** Ganti password Admin/Kasir/Kolektor/Teknisi, API/Private Key Tripay/Midtrans/Xendit, Token Telegram, Google OAuth secret, password MikroTik/OLT/GenieACS, serta biarkan `data/.security-secrets.json` atau env menyimpan kunci CSPRNG unik per server.
- [ ] **Uji Koneksi Jaringan Live Pasca-Deploy (Staging/Maintenance Window):** Uji koneksi MikroTik (`/admin/routers` / isolir-restore pelanggan uji), GenieACS (`/admin/settings/api/test-genieacs-connection`), pengiriman WhatsApp & QR/session Baileys, serta webhook callback HTTPS Tripay/Midtrans/Xendit.
- [ ] **Verifikasi Backup Off-site Terjadwal:** Pastikan cron backup ([backupService.js](file:///d:/Billing-fix%20-%20Copy%20(3)/services/backupService.js)) berjalan rutin, menguji hasil restore secara berkala, dan jangan menyertakan `.env`, `settings.json`, `data/`, `backups/`, `whatsapp-session/`, `private_uploads/`, `fcm/` dalam repositori atau paket publik.
