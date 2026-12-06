# LAPORAN AUDIT KEAMANAN PENUH & REMEDIASI — MediaTechBilling (OWASP Top 10:2025)

**Tanggal Audit:** 2 Desember 2026  
**Target Aplikasi:** MediaTechBilling (`d:\Billing-fix - Copy (3)`)  
**Stack Teknologi:** Node.js `v24.14.0`, Express `^5.1.0`, SQLite (`sqlite3 ^5.1.7`), EJS, `@whiskeysockets/baileys`, MikroTik API, OLT (ZTE/Hioso/HSGQ), Payment Gateway (Midtrans, Xendit, Tripay)  
**Snapshot Pra-Audit:** `backups/pre-security-audit-20261202-052724/` (`.env`, `settings.json`, WAL-checkpointed `billing.db`)

---

## 1. Ringkasan Eksekutif

Audit keamanan menyeluruh (*full-scope source code audit*, pengujian dinamis terisolasi, dan remediasi langsung) telah dilaksanakan terhadap seluruh lapisan aplikasi **MediaTechBilling** mengacu pada **OWASP Top 10:2025** serta logika bisnis operasional ISP (*billing*, pembayaran online/manual, *voucher hotspot*, *isolir/restore* layanan, integrasi MikroTik/OLT/GenieACS, dan WhatsApp Gateway Baileys).

Secara keseluruhan, ditemukan puluhan celah keamanan berdampak **Critical**, **High**, **Medium**, dan **Low**, antara lain:
- **Bypass autentikasi & otorisasi kritis:** sejumlah endpoint pembayaran, administrasi hotspot, dashboard API, *backup receiver* MikroTik, debugging GenieACS/Teknisi/Trouble Report dapat diakses tanpa login; serta login portal teknisi yang sebelumnya mem-bypass OTP saat toggle pelanggan nonaktif.
- **Secret JWT/Session hardcoded & eskalasi lintas-peran:** penggunaan fallback `'your-secret-key'` dan `'rahasia-portal-anda'`, ketiadaan validasi klaim role pada verifikasi JWT (token Kolektor dapat dipakai ke endpoint Kasir/Pelanggan), serta token lama tetap berlaku pasca-logout.
- **Celah webhook & integritas finansial:** fallback pemrosesan webhook voucher saat signature gagal (*fail-open*), token callback Xendit opsional jika kosong, perbandingan signature non-*constant-time*, absennya proteksi *idempotency/replay* pada *approve manual* dan webhook, serta kemungkinan pelunasan invoice dengan nominal di bawah tagihan oleh Agent.
- **Injeksi & Eksekusi Perintah:** SQL Injection pada filter laporan kolektor dan sorting DataTables, OS Command Injection pada parameter `branch` / `pm2Target` dan ekstraksi ZIP update (Zip Slip), RouterOS script injection, ZTE Telnet `\r\n` injection, dan Google Drive query injection.
- **SSRF, Path Traversal, CSRF & XSS:** proxy modem internal yang mengizinkan akses loopback (`127.0.0.0/8`) dan metadata cloud (`169.254.0.0/16`) beserta redirect berantai, endpoint upload/restore/file manager dengan traversal, ketiadaan proteksi CSRF lintas-origin, serta XSS pada sejumlah view EJS dan unggahan SVG.

Seluruh kerentanan kode yang ditemukan telah **diperbaiki langsung pada source code** dengan tetap menjaga arsitektur Node.js + SQLite serta tanpa mengganggu data produksi (`data/billing.db`) maupun sesi Baileys (`whatsapp-session/`). Pengujian verifikasi terisolasi pasca-perbaikan akhir mencatat **18/18 skenario lulus**, sintaks seluruh file JavaScript/EJS tervalidasi bersih, dan integritas SQLite terjaga (`PRAGMA integrity_check: ok`).

---

## 2. Inventaris Arsitektur & Attack Surface Utama

| Area / Endpoint | Metode HTTP | Status Auth Sebelum Audit | Status Auth Sesudah Perbaikan | Hak Akses Seharusnya |
| :--- | :--- | :--- | :--- | :--- |
| `/admin/*`, `/admin/security/*` | GET/POST | Session / Bearer JWT (`'your-secret-key'`) | `adminAuth` (JWT role `admin`, revocation, interactive check untuk manajemen admin/2FA) | Admin |
| `/admin/test`, `/test/trouble`, `/admin/settings/test-push` | GET/POST | Publik / Tidak lengkap | `blockTechnicianAccess` + `adminAuth` | Admin |
| `/admin/hotspot/*` | GET/POST | Tidak terproteksi | `router.use(adminAuth)` di seluruh router | Admin |
| `/admin/debug/mapping/devices`, `/admin/test` (`adminGenieacs`) | GET | Tidak terproteksi | `adminAuth` | Admin |
| `/api/dashboard/*` | GET/POST | Tidak terproteksi | `router.use('/dashboard', adminAuth)` | Admin |
| `/admin/billing/api/collector/verify-payment`, `/system/*` | GET/POST | Tidak mencantumkan `adminAuth` | `adminAuth` + atomic status lock + `execFile` | Admin |
| `/admin/settings/data`, `/save`, `/restore`, `/activity-logs` | GET/POST | `adminAuth`, namun plaintext secrets & traversal/pollution | `redactSensitiveObject`, anti-prototype pollution, safe path & log allowlist | Admin |
| `/payment/manual-process`, `/transactions`, `/gateway-status` | GET/POST | Publik (tanpa auth) | `adminAuth` | Admin |
| `/payment/create`, `/payment/status/:invoice_id` | GET/POST | Publik (tanpa auth/ownership) | Session pemilik tagihan / QuickPay session / staff / admin | Pemilik / Staff |
| `/payment/webhook/*`, `/voucher/payment-webhook` | POST | Signature fail-open (Xendit/Voucher) | Wajib signature valid kriptografis (`timingSafeEqualStr`, rawBody, fail-closed) + idempotency | Gateway Terotorisasi |
| `/api/mikrotik/upload-backup` | POST | Publik + path traversal | Wajib token `getMikrotikBackupToken()` (`timingSafeEqualStr`) + sanitasi filename | Router MikroTik |
| `/api/webhook/pppoe-up`, `/api/webhook/pppoe-down` | GET | Hardcoded secret `'MediaTechSecret2026'` | `getMikrotikWebhookSecret()` + `timingSafeEqualStr` | Router MikroTik |
| `/technician/request-otp`, `/installations/update-status`, `/api/test-mapping-data` | GET/POST | Bypass OTP saat toggle pelanggan mati; 2 endpoint tanpa `technicianAuth` | Wajib WhatsApp OTP CSPRNG; `technicianAuth` + scope `area_ids` | Teknisi Aktif |
| `/collector/*`, `/cashier/*` | GET/POST | JWT `'your-secret-key'` tanpa cek role/status DB | `verifyPortalJwt(..., 'collector' \| 'cashier')` + cek status aktif DB + scope area | Kolektor / Kasir |
| `/customer/*`, `/customer/billing/*`, `/customer/trouble/test` | GET/POST | `customerAuth` non-await & wildcard `temp_`; `/test` publik | `customerAuth` sinkron, cek kepemilikan `customer_id`, `/test` -> `adminAuth` | Pelanggan Pemilik |
| `/qr-portal`, `/api/qr-portal/update-location`, `/api/chat/*` | GET/POST | Tanpa token/session, ID berurutan | `verifyQrHubToken` HMAC atau session sah; hapus `raw_name` | Pemilik QR / Staff |
| `/api/diagnostics/*` | GET/POST | Cek string session tanpa validasi DB & area | Validasi sesi DB teknisi + filter `area_ids` | Admin / Teknisi Area |
| `/whatsapp/status` | GET | Metadata sensitif terbuka publik | Metadata sensitif hanya dikirim jika `req.session?.isAdmin` | Status minimal publik / Detail Admin |

---

## 3. Status Kepatuhan OWASP Top 10:2025

| Kode OWASP 2025 | Kategori | Status Setelah Remediasi | Ringkasan Temuan & Tindakan |
| :--- | :--- | :--- | :--- |
| **A01:2025** | Broken Access Control | **Fixed** | Penguncian endpoint tak terautentikasi (`adminHotspot`, `apiDashboard`, `payment/manual-process`, `mikrotikBackupReceiver`, `technicianDashboard`, `troubleReport`, `adminGenieacs`), penegakan kepemilikan IDOR (`customerBilling`, `collectorDashboard`, `agent`, `userNotificationService`, `publicVoucher`, `publicHub`), pembatasan `area_ids` teknisi/kolektor, proteksi CSRF lintas-origin (`csrfOriginGuard`), serta isolasi JWT per-role dan pemblokiran API token pada manajemen admin/2FA. |
| **A02:2025** | Security Misconfiguration | **Fixed** | Penambahan security headers (`helmet`, menonaktifkan `x-powered-by`), pembatasan folder sensitif upload (`uploadAuth` + `private_uploads`), penghapusan duplikasi mount unguarded `/uploads/receipts`, sanitasi error produksi di `errorHandler`, pemblokiran unggah SVG XSS pada logo, dan penghapusan endpoint debug publik. |
| **A03:2025** | Software Supply Chain Failures | **Needs Further Verification** | Rantai update ZIP (`adminUpdate.js`) kini divalidasi terhadap Zip Slip dan dieksekusi tanpa shell; namun hasil `npm audit --json` awal menunjukkan **57 kerentanan pada tree dependency (6 Critical, 24 High, 24 Moderate, 3 Low)** di `node_modules` yang masih memerlukan evaluasi upgrade/resolusi paket terencana (lihat Bagian 8). |
| **A04:2025** | Cryptographic Failures | **Fixed** | Penggantian secret hardcoded (`'your-secret-key'`, `'rahasia-portal-anda'`, `'MediaTechSecret2026'`) dengan `utils/securityConfig.js` (CSPRNG persisten), OTP menggunakan `crypto.randomInt()`, auto-upgrade password admin plaintext ke `bcrypt` (termasuk di `app.js` `adminSync` & `telegramAuth.js`), perbandingan hash/secret dengan `crypto.timingSafeEqual`, serta penyamaran (*redaction*) kredensial di `settings/data`, `olt/api`, `file-manager/backup-settings`, dan `auditService`. |
| **A05:2025** | Injection | **Fixed** | Parameterisasi query SQL pada `adminBilling.js` (`collector-reports`), whitelist arah sorting DataTables (`financeService.js`), penggantian `exec()` dengan `execFile` dan regex ketat (`adminBilling.js`, `adminUpdate.js`), sanitasi URL RouterOS (`mikrotik.js`), sanitasi argumen Telnet OLT ZTE (`zteService.js`), validasi `folderId` Google Drive, serta escaping XSS pada seluruh template EJS kritis. |
| **A06:2025** | Insecure Design | **Fixed** | Penegakan wajib OTP WhatsApp untuk teknisi (tidak bergantung toggle portal pelanggan), verifikasi kepemilikan email Google OAuth (`email_verified === true`), pendaftaran mandiri agent diset berstatus `'pending'`, penghapusan auto-bind `whatsapp_lid` berbasis teks pesan di `agentWhatsAppIntegration.js`, serta penghapusan bypass nomor hardcoded developer dan bug string kosong `superAdminNumber` di `whatsapp.js`. |
| **A07:2025** | Authentication Failures | **Fixed** | Pembatasan brute-force (`loginRateLimit`, `otpRateLimit`), batas maksimal 5 percobaan gagal OTP/2FA, regenerasi ID sesi pasca-login (`regenerateSession`), pencabutan JWT saat logout (`revokeJwt`), validasi DB aktif untuk sesi kolektor/kasir/teknisi, dan pengikatan secret 2FA ke sesi server (`pending2FASecret`). *(Catatan residu: mode `customerPortalOtp: false` pada portal pelanggan bila sengaja dipilih admin tetap dicatat di Bagian 8).* |
| **A08:2025** | Software or Data Integrity Failures | **Fixed** | Verifikasi kriptografis webhook *fail-closed* untuk Midtrans (`SHA-512`), Tripay (`HMAC-SHA256 rawBody`), dan Xendit (`x-callback-token` wajib), validasi `fraud_status === 'accept'`, guard *idempotency/replay* transaksi, transaksi atomik saldo & invoice pada Kasir/Agent/Verifikasi Manual, validasi nominal `paymentAmount >= tagihan` serta `quantity` 1–100 pada voucher, serta `PRAGMA wal_checkpoint(TRUNCATE)` sebelum backup SQLite. |
| **A09:2025** | Security Logging & Alerting Failures | **Fixed** | Integrasi `auditService.logSecurityEvent` untuk pelanggaran otorisasi/lockout 2FA, pencegahan kebocoran secret dalam log/audit menggunakan `redactSensitiveObject`, penghapusan plaintext OTP dari `console.log`, dan allowlist file log di `/admin/settings/activity-logs`. |
| **A10:2025** | Mishandling of Exceptional Conditions | **Fixed** | Penghapusan fallback *fail-open* pada `handleVoucherWebhook`, penolakan webhook `billing.js` jika pemrosesan DB gagal alih-alih mengembalikan `200 success: true`, perbaikan fallback `processDirectPayment` yang tidak terdefinisi, konsistensi timezone expiry sesi teknisi, serta perbaikan sintaks & error handling pada `adminModemProxy.js` dan `errorHandler.js`. |

---

## 4. Temuan Detail Kerentanan & Remediasi

### 4.1 Critical Findings (Kritis)

1. **Unauthenticated Payment Processing & Transaction Leak (`routes/payment.js`, `routes/adminBilling.js`)**
   - **Risiko:** Endpoint `POST /payment/manual-process` (menandai lunas invoice siapa saja tanpa pembayaran) dan `GET /payment/transactions` dapat diakses tanpa autentikasi; `POST /admin/billing/api/collector/verify-payment` juga belum mencantumkan `adminAuth`.
   - **Perbaikan:** Menambahkan `adminAuth` pada `/manual-process`, `/transactions`, `/gateway-status`, dan `/api/collector/verify-payment`; serta validasi kepemilikan `canAccessInvoicePayment` pada `/payment/create` dan `/payment/status/:invoice_id`.

2. **Signature Bypass (Fail-Open) pada Voucher & Xendit Webhook (`routes/publicVoucher.js`, `config/paymentGateway.js`)**
   - **Risiko:** `handleVoucherWebhook` menangkap kegagalan verifikasi signature lalu memproses payload penyerang secara manual untuk mencetak voucher WiFi gratis. Pada `XenditGateway.handleWebhook`, validasi dilewati jika `callback_token` kosong.
   - **Perbaikan:** Menghapus blok fallback pada `publicVoucher.js` agar signature tidak valid langsung melempar error (`401`), memvalidasi `rawBody` HMAC pada Tripay, mewajibkan `callback_token` pada Xendit (*fail-closed*), menggunakan `timingSafeEqualStr`, serta menambahkan lock atomik `status = 'processing'` untuk mencegah double-generation voucher.

3. **Unauthenticated Hotspot, Dashboard API, Mikrotik Backup, & Debug Endpoints (`routes/adminHotspot.js`, `routes/apiDashboard.js`, `routes/mikrotikBackupReceiver.js`, `routes/adminGenieacs.js`, `routes/troubleReport.js`, `routes/technicianDashboard.js`)**
   - **Risiko:** 21 route hotspot (`adminHotspot.js`), 5 endpoint API dashboard (`/api/dashboard/*`), receiver backup MikroTik (plus path traversal via `originalname`), route test/debug (`/admin/test`, `/admin/debug/mapping/devices`, `/customer/trouble/test`, `/technician/api/test-mapping-data`), dan `/technician/installations/update-status` terbuka tanpa sesi autentikasi sah.
   - **Perbaikan:** Memasang `router.use(adminAuth)` pada `adminHotspot.js`, `router.use('/dashboard', adminAuth)` pada `apiDashboard.js`, `adminAuth` pada seluruh route debug/test, `technicianAuth` pada route instalasi & mapping teknisi, serta autentikasi `getMikrotikBackupToken()` + `safePathResolve` pada `mikrotikBackupReceiver.js` (dan pembaruan klien di `services/mikrotikBackupService.js`).

4. **Hardcoded JWT / Session Secrets & Cross-Role JWT Forgery (`app.js`, `routes/adminAuth.js`, `routes/collectorAuth.js`, `routes/cashierAuth.js`, `routes/customerPortal.js`, `services/collectorService.js`)**
   - **Risiko:** Seluruh portal menggunakan fallback hardcoded `'your-secret-key'` / `'rahasia-portal-anda'`. Siapa pun yang mengetahui fallback ini (ketika env `JWT_SECRET` belum diset) dapat memalsukan cookie `admin_token`, `collector_token`, `cashier_token`, atau `customer_token`. Token kolektor juga diterima oleh kasir karena klaim `role` / `aud` tidak diperiksa.
   - **Perbaikan:** Membuat `utils/securityConfig.js` dengan secret CSPRNG persisten (`data/.security-secrets.json` mode `0o600`), fungsi `signPortalJwt` & `verifyPortalJwt` yang mengikat `tokenType`, `iss`, `aud`, dan `role`, pengecekan status aktif user di DB, serta mekanisme `revokeJwt` saat logout.

5. **WhatsApp Auto-LID Account Takeover & Hardcoded Backdoor (`config/agentWhatsAppIntegration.js`, `config/whatsapp.js`)**
   - **Risiko:** `agentWhatsAppIntegration.js` mencocokkan teks pesan pengirim tak dikenal terhadap database pelanggan dan langsung menimpa `whatsapp_lid` korban — memungkinkan penyerang mengambil alih identitas pelanggan lain via WhatsApp. Di `config/whatsapp.js`, terdapat nomor bypass hardcoded (`6281947215703`), bug `superAdminNumber === ''` yang mengembalikan `true` bagi pengirim kosong, dan verifikasi `SETLID` dengan password plaintext `settings.json`.
   - **Perbaikan:** Menghapus pencarian pelanggan berbasis teks bebas dan auto-bind `whatsapp_lid`, memperbaiki `isAdminNumber` agar menolak string kosong dan superAdmin kosong, menghapus bypass nomor hardcoded, serta memverifikasi `SETLID` menggunakan `bcrypt.compare` terhadap tabel `admins`.

6. **OS Command Injection, Zip Slip, & RouterOS/Telnet Injection (`routes/adminBilling.js`, `routes/adminUpdate.js`, `routes/adminMikrotik.js`, `config/mikrotik.js`, `services/zteService.js`)**
   - **Risiko:** Interpolasi parameter `branch`, `pm2Target`, dan arsip ZIP ke dalam `exec()` shell; injeksi script MikroTik via `server_url`; serta injeksi perintah Telnet `\r\n` pada konfigurasi ONU ZTE.
   - **Perbaikan:** Migrasi dari `exec` ke `execFile` tanpa shell dengan regex allowlist ketat (`SAFE_GIT_BRANCH_REGEX`, `SAFE_PM2_TARGET_REGEX`), validasi entry arsip ZIP terhadap `..`/path absolut sebelum ekstraksi, validasi `URL.origin` dan alfanumerik pada script RouterOS, serta sanitasi `sanitizeTelnetArg` untuk menghapus karakter kontrol dan pemisah perintah Telnet.

### 4.2 High Findings (Tinggi)

7. **Webhook & Manual Verification Replay + Underpayment Exploit (`config/billing.js`, `routes/adminBilling.js`, `routes/agent.js`, `config/agentManager.js`, `routes/cashierDashboard.js`, `routes/publicVoucher.js`)**
   - **Temuan & Perbaikan:**
     - `config/billing.js`: memperbaiki penolakan status `'settlement'` Midtrans, memperbaiki panggilan fungsi fiktif `this.processDirectPayment`, mengecek `transaction.status` dan `invoice.status === 'paid'` untuk idempotency, memvalidasi `amount >= transaction.amount`, dan menolak penelanan error saat update DB gagal.
     - `routes/adminBilling.js` (`/api/verify-manual/approve` & `reject`): mengunci status secara atomik (`WHERE status IN (...)` -> `'processing'`) agar replay tidak menggandakan `wallet_balance`, serta mencegah reject mengembalikan invoice `'paid'` menjadi `'unpaid'`.
     - `routes/agent.js` & `config/agentManager.js`: mewajibkan pembayaran penuh sisa tagihan di dalam transaksi SQL dan pemotongan saldo atomik (`WHERE balance >= ?`), mencegah transaksi Rp 1 melunasi tagihan penuh maupun race condition saldo negatif.
     - `routes/cashierDashboard.js`: membungkus pembayaran multipel dalam transaksi SQL (`BEGIN IMMEDIATE ... COMMIT`), memperhitungkan `discount`, dan mencegah pencatatan nominal 0 pada invoice lunas.
     - `routes/publicVoucher.js`: memvalidasi `quantity` integer `1..100` (mencegah jumlah negatif/0) dan membatasi akses halaman `/voucher/success/:purchaseId` dengan token HMAC atau kepemilikan sesi.

8. **Bypass OTP Teknisi, Password Plaintext Telegram Auth, & Account Overwrite Registrasi (`routes/technicianAuth.js`, `config/telegramAuth.js`, `routes/publicRegistration.js`, `routes/agentAuth.js`, `config/passport.js`, `routes/customerAuthGoogle.js`)**
   - **Perbaikan:** Portal teknisi selalu mewajibkan WhatsApp OTP CSPRNG (maksimal 5 percobaan gagal + koreksi sinkronisasi `expires_at` SQLite WIB); `telegramAuth.js` diwajibkan memakai `bcrypt.compare` terhadap tabel `admins`/`collectors`/`technicians` (menghapus fallback plaintext & `phone === password`); registrasi agent baru diset `'pending'`; `publicRegistration.js` memblokir penimpaan akun `'active'`/`'suspended'`/`'inactive'`; serta `passport.js` mewajibkan `email_verified === true` sebelum menautkan akun via Google OAuth dan `customerAuthGoogle.js` mengaktifkan `state: true`.

9. **SQL Injection (`routes/adminBilling.js`, `services/financeService.js`)**
   - **Perbaikan:** Query `collector-reports` di `adminBilling.js` dikonversi menjadi *prepared statement* dengan validasi format tanggal `YYYY-MM-DD` dan integer `collector`; `financeService.js` menormalkan `orderDir` secara ketat hanya menjadi `'ASC'` atau `'DESC'` dan indeks kolom bertipe integer.

10. **SSRF & Open Redirect pada Modem Proxy, OLT Remote, NMS Ping, & ZTE Test (`routes/adminModemProxy.js`, `routes/adminOlt.js`, `routes/api/nms.js`, `routes/adminSetting.js`)**
    - **Perbaikan:** Menghapus `127.0.0.0/8` dan `169.254.0.0/16` dari `isPrivateIP()`, mengatur `maxRedirects: 0` pada seluruh klien proxy/HTTP test, memvalidasi host redirect dan `ip`/`port`, serta mengembalikan status HTTP `403` saat akses internal/metadata diblokir.

11. **Path Traversal, Arbitrary Upload, & Exposure Kredensial (`routes/adminSetting.js`, `routes/adminCmsEditor.js`, `routes/adminFileManager.js`, `routes/ocrRoutes.js`, `routes/adminOlt.js`, `routes/adminSecurity.js`, `routes/quickPay.js`)**
    - **Perbaikan:** Menggunakan `safePathResolve` pada editor tema, file manager (plus `fileFilter` ekstensi aman), logo/restore DB (`adminSetting.js`), dan pemindahan file `ktp_temp` (`adminBilling.js`, `technicianDashboard.js`, `ocrRoutes.js` ke folder terlindungi `private_uploads/`); memblokir key `__proto__`/`constructor`/`prototype` di `/admin/settings/save`; memasking secret di `/admin/settings/data`, `/admin/network/olt/api`, dan `/admin/file-manager/backup-settings`; serta mewajibkan sesi admin interaktif (non-API-token) pada `/admin/security/*`.

12. **CSRF Lintas-Origin, Session Fixation, & IDOR Pelanggan/Kolektor/Teknisi/QR Hub (`middleware/security.js`, `middleware/uploadAuth.js`, `routes/customerBilling.js`, `routes/collectorDashboard.js`, `routes/publicHub.js`, `services/userNotificationService.js`)**
    - **Perbaikan:** Memasang `csrfOriginGuard`, memanggil `regenerateSession` setelah login/2FA, menambahkan verifikasi kepemilikan dokumen upload per-customer di `uploadAuth.js` (memblokir akses pelanggan ke folder staf), validasi scope wilayah (`collector_coverage_areas` / `area_ids`) dan kepemilikan invoice/notifikasi (`markAsRead` wajib `userId`), serta proteksi HMAC `verifyQrHubToken` untuk update lokasi dan live chat QR Hub.

### 4.3 Medium & Low Findings (Sedang & Rendah)

13. **Cross-Site Scripting (Stored/Reflected/DOM XSS) (`views/**/*.ejs`, `routes/adminSetting.js`)**
    - **Perbaikan:** Meng-escape output HTML dengan `<%= ... %>` pada instruksi checkout (`tripay-checkout.ejs`), mengenkode karakter `<` menjadi `\u003c` pada blok `<script>` JSON dan tambahan `'` -> `&#39;` pada atribut `onclick='...'` di seluruh view terdampak (`voucherSuccess.ejs`, `collector-verifications.ejs`, `trouble-report-form.ejs`, `qr-hub.ejs`, `manual-invoice.ejs`, `products.ejs`, `coverage/index.ejs`, `access-points/index.ejs`, `olt/index.ejs`, `customers.ejs`, `collector/payment.ejs`, `mobile-collector-payment.ejs`), serta menonaktifkan unggahan `.svg` pada logo.

14. **Informasi Publik WhatsApp Status, Error Handling, WAL Backup Consistency, & Broadcast Loop (`app.js`, `middleware/errorHandler.js`, `services/backupService.js`, `routes/adminWhatsAppBroadcast.js`)**
    - **Perbaikan:** Membatasi detail metadata `/whatsapp/status` hanya untuk admin, menyembunyikan detail `err.message` server 500 pada `NODE_ENV=production`, menjalankan `PRAGMA wal_checkpoint(TRUNCATE)` sebelum penyalinan file backup DB Telegram, dan memperbaiki loop pengiriman pada `POST /admin/whatsapp/billing-broadcast/send` agar seluruh `recipients` terproses.

---

## 5. Daftar File yang Dibuat & Dimodifikasi

- **Fondasi Keamanan Baru:**
  - `utils/securityConfig.js` — generator secret persisten (`0o600`), JWT terikat role & blacklist pencabutan, `timingSafeEqualStr`, `safePathResolve`, HMAC QR Hub, helper sanitasi HTML/JSON, `redactSensitiveObject`.
  - `middleware/security.js` — `createRateLimiter`, `loginRateLimit`, `otpRateLimit`, `publicApiRateLimit`, `csrfOriginGuard`, `regenerateSession`.
- **Core App & Middleware (`4` file):** `app.js`, `middleware/uploadAuth.js`, `middleware/errorHandler.js`, `services/auditService.js`.
- **Autentikasi & Otorisasi Portal (`12` file):** `routes/adminAuth.js`, `routes/adminSecurity.js`, `services/collectorService.js`, `routes/collectorAuth.js`, `routes/cashierAuth.js`, `routes/technicianAuth.js`, `routes/customerPortal.js`, `routes/customerAuthGoogle.js`, `config/passport.js`, `routes/publicRegistration.js`, `routes/agentAuth.js`, `config/telegramAuth.js`.
- **Pembayaran, Billing, & IDOR (`12` file):** `routes/payment.js`, `routes/publicVoucher.js`, `config/paymentGateway.js`, `config/billing.js`, `routes/quickPay.js`, `routes/customerBilling.js`, `routes/collectorDashboard.js`, `routes/cashierDashboard.js`, `routes/agent.js`, `config/agentManager.js`, `routes/adminBilling.js`, `services/userNotificationService.js`.
- **Lockdown Endpoint, Injeksi, SSRF, Traversal, & WhatsApp (`27` file):** `routes/adminHotspot.js`, `routes/adminGenieacs.js`, `routes/apiDashboard.js`, `routes/mikrotikBackupReceiver.js`, `routes/mikrotikWebhook.js`, `routes/troubleReport.js`, `routes/publicHub.js`, `routes/adminCmsEditor.js`, `routes/adminSetting.js`, `routes/adminFileManager.js`, `routes/ocrRoutes.js`, `routes/adminUpdate.js`, `routes/adminModemProxy.js`, `routes/api/nms.js`, `routes/adminOlt.js`, `services/zteService.js`, `routes/adminMikrotik.js`, `config/mikrotik.js`, `services/backupService.js`, `services/googleDriveService.js`, `services/financeService.js`, `services/mikrotikBackupService.js`, `config/agentWhatsAppIntegration.js`, `config/whatsapp.js`, `routes/technicianDashboard.js`, `routes/apiDiagnostics.js`, `routes/adminWhatsAppBroadcast.js`.
- **Template EJS (`13` file):** `views/public/qr-hub.ejs`, `views/customer/billing/voucherSuccess.ejs`, `views/admin/finance/collector-verifications.ejs`, `views/public/tripay-checkout.ejs`, `views/customer/support/trouble-report-form.ejs`, `views/admin/billing/manual-invoice.ejs`, `views/admin/cms/products.ejs`, `views/admin/layanan/coverage/index.ejs`, `views/admin/network/access-points/index.ejs`, `views/admin/network/olt/index.ejs`, `views/admin/customers/customers.ejs`, `views/collector/payment.ejs`, `views/admin/billing/mobile-collector-payment.ejs`.

---

## 6. Hasil Security Verification Testing (Pasca-Perbaikan Terakhir)

Pengujian otomatis non-destruktif dijalankan terhadap modul produksi terpasang melalui harness Express terisolasi dan database uji sementara tanpa menyentuh `data/billing.db` maupun sesi WhatsApp:

| Pengujian | Target Verifikasi | Hasil Aktual | Status |
| :--- | :--- | :--- | :--- |
| Sintaks & Kompilasi | 57 file `.js` (`node --check`) & 13 template `.ejs` (`ejs.compile`) | 0 error sintaks & kompilasi (termasuk re-check akhir pasca-edit terakhir) | **PASS** |
| Secrets & Cross-Role JWT | Secret CSPRNG >= 32 karakter; token `collector` diuji ke `cashier`/`admin`/`customer`; token forged `'your-secret-key'`; `revokeJwt` pasca-logout | Seluruh pemalsuan & penyalahgunaan lintas-peran ditolak; token ter-revoke ditolak | **PASS** |
| Proteksi CSRF & Brute Force | `POST` dengan `sec-fetch-site: cross-site`, mismatch `Origin`, pengecualian webhook, rate limit > threshold | CSRF diblokir HTTP `403`; rate limit memblokir pada HTTP `429` | **PASS** |
| Endpoint Lockdown & RBAC | Akses anonim ke `adminHotspot`, `apiDashboard`, `adminGenieacs`, `payment/manual-process`, `transactions`, `mikrotik/upload-backup`, `pppoe-down` secret lama, `technician/installations`, `trouble/test`, `voucher/success/1`, `qr-portal`, `api-token` ke `/admin/security` | Seluruh endpoint menolak dengan HTTP `401`, `302`, atau `403` sesuai peran | **PASS** |
| Traversal, Pollution & Masking | `settings/data` redaction, `activity-logs` traversal, `restore` traversal, `cms/editor/read` traversal, `file-manager/delete` traversal, `olt/api` password masking | Traversal diblokir HTTP `400`/`403`; kredensial di-redact | **PASS** |
| SSRF & Error Masking | `modem-proxy` ke `127.0.0.1` & `169.254.169.254`, `nms/ping/127.0.0.1`, `zte-test-connection` metadata, 500 error `NODE_ENV=production` | Seluruh target SSRF diblokir HTTP `403`; stack/SQL error produksi tersembunyi | **PASS** |
| Webhook & Logika Finansial | `handleVoucherWebhook` signature palsu, Tripay rawBody HMAC, Midtrans `settlement` -> `success`, `voucher/purchase` qty negatif, `agentManager` underpayment Rp 1 vs Rp 165.000, `markAsRead(id, null)` | Signature palsu gagal tertutup (*throw*); qty <= 0 ditolak HTTP `400`; underpayment diblokir; `markAsRead` tanpa `userId` menghasilkan `changes: 0` | **PASS** |
| Injeksi & XSS Escaping | `zteService` newline/semicolon, `mikrotik` URL script injection, `whatsapp` `isAdminNumber('')`, payload `</script><script>...` pada `voucherSuccess.ejs` & `tripay-checkout.ejs` | Karakter injeksi & tag HTML berbahaya ternetralisasi/ter-escape | **PASS** |

---

## 7. Hasil Regression Testing & Integritas Data

- **Integritas Database SQLite (`data/billing.db`):** `PRAGMA integrity_check` menghasilkan `ok` (422 customers, 1777 invoices, 2 admins tetap utuh dan tidak dimodifikasi oleh pengujian).
- **Sesi WhatsApp Gateway (`whatsapp-session/`):** Folder sesi multi-file Baileys terjaga utuh (`waExists: true`) dan modul `@whiskeysockets/baileys` (`makeWASocket`) termuat bersih.
- **Fitur Broadcast Penagihan (`utils/billingBroadcastTemplate.js`):** Uji regresi `normalizeRecipientBillingAmounts` dan `renderBroadcastTemplate` dengan nominal `165.000` + tunggakan `165.000` mengembalikan `{total_amount}` = `330.000` dengan akurat tanpa placeholder mentah tersisa.
- **Alur Autentikasi Portal:** Uji roundtrip JWT untuk keempat portal (`admin`, `collector`, `cashier`, `customer`) berhasil terverifikasi sesuai peran masing-masing.

---

## 8. Risiko Residu (Residual Risks)

1. **Kerentanan Dependency NPM (`npm audit`):** Hasil `npm audit --json` terhadap 952 dependency mencatat **57 temuan** (`6` critical, `24` high, `24` moderate, `3` low) yang berasal dari paket pihak ketiga/transitif (seperti `multer`, `xlsx`, atau sub-dependency ekosistem). Upgrade mayor package tidak dilakukan secara otomatis pada audit ini guna mencegah *breaking changes* pada runtime Baileys/express.
2. **Mode Login Pelanggan Tanpa OTP (`customerPortalOtp: false`):** Jika administrator mengaktifkan pengaturan tanpa OTP untuk kenyamanan pelanggan di `settings.json`, autentikasi portal pelanggan hanya bergantung pada kecocokan nomor HP. *(Sebaliknya, portal Teknisi sudah dikunci agar selalu mewajibkan OTP).*
3. **Transport TLS/HTTPS & Cookie `Secure`:** Flag `secure` pada cookie sesi & JWT otomatis menyesuaikan protokol request (`req.secure || x-forwarded-proto === 'https'`). Pada deployment localhost HTTP murni tanpa reverse proxy HTTPS, lalu lintas jaringan lokal tetap tidak terenkripsi.
4. **Data Kredensial Eksisting di `settings.json` & Database:** Meskipun endpoint API kini menyamarkan secret di response dan `admins` otomatis di-upgrade ke `bcrypt`, secret yang sebelumnya sempat tersimpan di riwayat konfigurasi/log lama disarankan tetap dirotasi.

---

## 9. Rekomendasi Hardening Lanjutan

1. **Jangka Pendek (Segera setelah deploy):**
   - Jalankan aplikasi di balik reverse proxy (Nginx/Caddy/Cloudflare) dengan TLS/HTTPS aktif dan pastikan header `X-Forwarded-Proto: https` diteruskan (agar `trust proxy` dan cookie `Secure` bekerja penuh).
   - Rotasi seluruh kredensial sensitif pasca-audit (password admin, API key payment gateway, bot token Telegram, `client_secret` Google, serta password router MikroTik/OLT).
   - Aktifkan `customerPortalOtp: true` serta 2FA Admin melalui menu `/admin/security`.
2. **Jangka Menengah:**
   - Jadwalkan audit dan pembaruan bertahap terhadap dependency `npm audit` pada environment staging (khususnya paket parser file/ZIP/Excel/HTTP).
   - Aktifkan Content Security Policy (CSP) bertahap (diawali mode `Content-Security-Policy-Report-Only`) setelah inline script pada template EJS dipindahkan ke file JS statis eksternal.
   - Terapkan pembatasan jaringan (firewall/VPN WireGuard) agar akses manajemen MikroTik/OLT/GenieACS dan callback hanya berasal dari IP tepercaya.
