# MediaTechBilling Monitoring Center
**Centralized Activity Log, System Log, Live Health Checks, Anomaly Detection & Append-Only Integrity**

---

## 1. Arsitektur Monitoring Center

Monitoring Center dirancang agar terintegrasi langsung ke arsitektur Node.js + Express (`5.x`) + SQLite (`sqlite3`) + EJS (`Bootstrap 5.3.2` + `ApexCharts`) tanpa mengubah alur bisnis eksisting maupun merusak data lama (`audit_logs`, `login_history`, `whatsapp-session`).

### Komponen Utama
| Komponen | Lokasi File | Peran |
|---|---|---|
| **Request Context Tracker** | `utils/requestContext.js` | `AsyncLocalStorage` propagation untuk `request_id` (`X-Request-Id`), IP normalisasi, `User-Agent`, dan pemisahan aktor lintas 7 role (`Admin`, `Collector`, `Cashier`, `Technician`, `Customer`, `Agent`, `Telegram`) serta proses otomatis (`System`, `Scheduler`, `Worker`, `Anonymous`). |
| **Centralized Logging & Chain Engine** | `services/auditService.js` | Engine penulisan log terpusat (`logActivity`, `logSystemEvent`, `logSecurityIncident`), serialisasi async queue anti race-condition untuk SHA-256 hash chaining (`prev_hash` → `entry_hash`), redaksi rahasia mendalam, kompatibilitas mundur `logAdminAction`/`logSecurityEvent` (`4` maupun `5` argumen), dan verifikasi integritas (`verifyHashChain`). |
| **Analytics, Filtering & Governance Service** | `services/monitoringService.js` | Parser rentang waktu global `Asia/Jakarta` (WIB), agregasi KPI nyata & 8 visualisasi chart (dengan `CacheManager` TTL 20 detik + auto invalidation), paginasi server-side, evaluator alert anomali anti-noise, export CSV tahan CSV formula injection, retensi & pengarsipan terverifikasi SHA-256, serta RBAC helper. |
| **Live Health Probe Engine** | `services/healthCheckService.js` | Pengecekan status aktual (`Online`, `Offline`, `Degraded`, `Unknown`) untuk 9 layanan, pengukuran latency, pelacakan durasi downtime, heartbeat worker/cron, dan pencatatan otomatis ke `system_logs` hanya ketika terjadi perubahan status. |
| **Express Router & Access Guard** | `routes/adminMonitoringCenter.js` | Seluruh endpoint halaman HTML dan API JSON Monitoring Center dengan `noCache`, `blockTechnicianAccess`, `adminAuth`, RBAC `permissions`, pemblokiran API token statis untuk export/aksi sensitif, serta proteksi HTTP `PUT`/`PATCH`/`DELETE` (`403` + `AUDIT_LOG_TAMPER_ATTEMPT`). |
| **Frontend Views & Navigasi Admin** | `views/admin/monitoring-center/*.ejs`, `views/admin/partials/sidebar.ejs`, `locales/{id,en}.json` | 4 halaman terpadu (`index.ejs`, `activities.ejs`, `system-logs.ejs`, `security-events.ejs`) + partial `_header.ejs`, mendukung tema dark/light dan filter waktu global WIB. |

---

## 2. Desain Database & Index SQLite

Skema diterapkan melalui dua berkas migrasi di `database/migrate.js`:
1. `migrations/20261202_01_create_monitoring_center.sql`
2. `migrations/20261202_02_add_admin_monitoring_permissions.sql`

### Daftar Tabel Baru & Kolom Baru
- **`activity_logs`**: `id`, `timestamp` (`Asia/Jakarta`), `actor_type`, `actor_id`, `actor_name`, `actor_role`, `action`, `module`, `resource_type`, `resource_id`, `description`, `ip_address`, `user_agent`, `request_id`, `status`, `severity`, `is_security_event`, `before_data`, `after_data`, `metadata`, `prev_hash`, `entry_hash`.
- **`system_logs`**: `id`, `timestamp`, `service`, `category` (`APPLICATION`/`DATABASE`/`NETWORK`/`BACKGROUND`), `event`, `severity`, `error_code`, `message`, `request_id`, `duration_ms`, `status`, `stack_trace`, `metadata`, `prev_hash`, `entry_hash`.
- **`security_events`**: `id`, `timestamp`, `activity_log_id`, `event_type`, `severity`, `risk_score`, `actor_type`, `actor_role`, `actor_id`, `actor_name`, `ip_address`, `user_agent`, `request_id`, `target_resource`, `description`, `details`, `status`, `prev_hash`, `entry_hash`.
- **`monitoring_alert_rules`**: Aturan ambang batas dan cooldown untuk 10 kategori anomali.
- **`monitoring_alerts`**: Daftar peringatan anomali aktif, ditinjau (`ACKNOWLEDGED`), atau selesai (`RESOLVED`) beserta ringkasan penyebab dan `event_count`.
- **`service_health_checks` & `service_health_history`**: Status aktual 9 layanan beserta waktu pengecekan terakhir, `downtime_started_at`, `last_downtime_duration_sec`, `consecutive_failures`, dan histori kesehatan.
- **`monitoring_archives` & `monitoring_runtime_flags`**: Jejak arsip SHA-256 dan anchor `last_entry_hash` agar rantai hash tetap dapat diverifikasi setelah pengarsipan log kadaluarsa, serta flag pengaman trigger `allow_retention_purge`.
- **`admins.permissions`**: Kolom JSON pada tabel `admins` (default untuk admin eksisting: `["monitoring_view","monitoring_export","monitoring_verify","monitoring_alerts_config"]`).

### Optimasi Index SQLite
Index komposit dibuat berdasarkan pola query utama:
- `activity_logs`: `timestamp DESC`, `(actor_role, timestamp DESC)`, `(module, timestamp DESC)`, `(action, timestamp DESC)`, `(status, severity, timestamp DESC)`, `(actor_id, timestamp DESC)`, `(ip_address, timestamp DESC)`, `request_id`, `(resource_type, resource_id)`, `(is_security_event, timestamp DESC)`.
- `system_logs`: `timestamp DESC`, `(service, timestamp DESC)`, `(category, severity, timestamp DESC)`, `(severity, timestamp DESC)`, `(error_code, timestamp DESC)`, `request_id`.
- `security_events`: `timestamp DESC`, `(event_type, timestamp DESC)`, `(severity, timestamp DESC)`, `(actor_role, timestamp DESC)`, `ip_address`, `request_id`.

Data tabel lama `audit_logs` dan `login_history` tetap utuh dan tidak dimodifikasi maupun dihapus.

---

## 3. Cakupan Event & Aktivitas yang Dicatat

### A. Activity Log (7 Role Manusia + Sistem/Scheduler)
Seluruh 7 portal pengguna tercakup melalui `services/authHistoryService.js`, `utils/requestContext.js`, dan instrumentasi rute masing-masing:
1. **Admin**: login/logout (`routes/adminAuth.js`), verifikasi/kegagalan 2FA, kelola admin (`routes/adminSecurity.js`), perubahan pelanggan dengan `before_data`/`after_data`, edit/hapus/void invoice (`services/financeService.js`), isolir/restore manual, pembayaran manual, approve/reject konfirmasi pembayaran (`routes/adminBilling.js`), broadcast & template WhatsApp (`routes/adminWhatsAppBroadcast.js`), konfigurasi payment gateway.
2. **Collector**: login/logout (`routes/collectorAuth.js`), input pembayaran & setoran kolektor (`routes/collectorDashboard.js`).
3. **Cashier**: login/logout (`routes/cashierAuth.js`), pembayaran walk-in kasir & ubah password (`routes/cashierDashboard.js`).
4. **Technician**: login OTP, aktivitas lapangan via `authManager.logActivity()`, dan logout (`routes/technicianAuth.js`).
5. **Customer**: login, verifikasi session/OTP, dan logout (`routes/customerPortal.js`).
6. **Agent**: login/register/ubah password (`routes/agentAuth.js`), penjualan voucher dan pembayaran bulanan pelanggan (`routes/agent.js`).
7. **Telegram**: `/login` sukses & gagal dan `/logout` (`config/telegramCommands.js`).
8. **Scheduler / Worker / System (`actor_type`: `scheduler`/`worker`/`system`)**: Cron billing/isolir/restore otomatis berjalan di dalam `runScheduledTask` (`config/scheduler.js`) dan `serviceSuspension.js` kini mewarisi `requestContext` aktual sehingga pekerjaan otomatis tercatat sebagai `Scheduler`/`System`, bukan `Admin`.

### B. System Log
- Error HTTP 500 & error database SQLite via `middleware/errorHandler.js` dan `unhandledRejection` di `app.js`.
- Koneksi, error asinkron, dan timeout MikroTik API (`config/mikrotik.js`).
- Status koneksi, disconnect (termasuk kode `405`/`loggedOut`), dan penjadwalan reconnect WhatsApp Baileys (`config/whatsapp.js`).
- Status startup/stop background worker (`config/intervalManager.js`), eksekusi cronjob & kegagalannya (`config/scheduler.js`), serta backup database (`services/backupService.js`).

### C. Security Events
- Login gagal & lockout 2FA (`authHistoryService.js`, `routes/adminAuth.js`, `config/telegramCommands.js`).
- Pelanggaran CSRF (`CSRF_VIOLATION`) dan Rate Limit (`RATE_LIMIT_EXCEEDED`) di `middleware/security.js`.
- Eskalasi hak akses / akses lintas role (`PRIVILEGE_ESCALATION`, `CROSS_ROLE_ACCESS`) di `middleware/technicianAccessControl.js` dan `routes/adminSecurity.js`.
- Percobaan IDOR / akses file sensitif (`IDOR_ATTEMPT`, `UNAUTHORIZED_ACCESS`) di `middleware/uploadAuth.js`.
- Manipulasi pembayaran / signature webhook tidak valid / underpayment (`TRANSACTION_MANIPULATION`, `INVALID_PAYMENT_SIGNATURE`) di `routes/payment.js` dan `config/billing.js`.
- Percobaan akses non-interaktif/API token (`BLOCKED_PRIVILEGED_ACTION`) serta percobaan modifikasi/hapus audit log (`AUDIT_LOG_TAMPER_ATTEMPT`) di `routes/adminMonitoringCenter.js`.

---

## 4. Redaksi Data Sensitif

Sebelum data disimpan atau diekspor (`auditService.redactDeep`, `redactText`, `sanitizeStackTrace`):
- Setiap key yang cocok dengan pola `password`, `pass`, `pwd`, `secret`, `token`, `api_key`, `private_key`, `client_secret`, `server_key`, `session_secret`, `otp`, `wa_otp`, `two_factor`, `pin`, `authorization`, `cookie`, `set-cookie`, `credential`, `signature` direplace menjadi `[REDACTED]`.
- String teks bebas (pesan error, deskripsi, stack trace) dimasking untuk `Bearer <token>`, JWT (`eyJ...`), kredensial URL (`https://user:pass@...`), serta pasangan `key=value` / `key: value`.
- Export CSV juga menjalankan `escapeCsvCell()` untuk menetralkan formula injection Excel/Sheets (prefix `'` untuk awalan `=`, `+`, `-`, `@`, `\t`, `\r`).

---

## 5. Proteksi Append-Only & Hash Chaining

1. **SQLite Engine Triggers**: Trigger `BEFORE UPDATE` dan `BEFORE DELETE` aktif pada `activity_logs`, `system_logs`, dan `security_events` yang langsung melempar `RAISE(ABORT, ...)` sehingga `UPDATE`/`DELETE` biasa ditolak di level database. Pengecualian `DELETE` hanya berlaku sementara selama transaksi pengarsipan resmi melalui `monitoring_runtime_flags` untuk baris yang sudah melewati masa retensi dan sudah diekspor arsipnya.
2. **API Guard**: Monitoring Center tidak menyediakan endpoint edit/hapus log; segala permintaan `PUT`/`PATCH`/`DELETE` ke `/api/activities`, `/api/system-logs`, atau `/api/security-events` mengembalikan HTTP `403` dan mencatat insiden `AUDIT_LOG_TAMPER_ATTEMPT`.
3. **SHA-256 Hash Chaining**: Setiap baris di-hash deterministik terhadap field kanoniknya ditambah `prev_hash` baris sebelumnya (menggunakan serialized per-table promise queue agar tidak bentrok saat konkuren).
4. **Deteksi Manipulasi**: Tombol dan API `POST /admin/monitoring-center/api/verify-integrity` memeriksa seluruh rantai (`VERIFIED`, `EMPTY`, `CHAIN_BROKEN`, `TAMPERED`) beserta anchor arsip di `monitoring_archives`. Jika ditemukan ketidakkonsistenan, insiden `CRITICAL` (`AUDIT_LOG_TAMPER_DETECTED`) dicatat otomatis.

---

## 6. Dashboard Overview, Analytics & Global Time Filter

- Tersedia di menu **Monitoring → Monitoring Center** (`/admin/monitoring-center`), dilengkapi sub-halaman `/activities`, `/system-logs`, dan `/security-events`.
- **Global Time Filter** (`today`, `yesterday`, `7d`, `30d`, `90d`, `this_month`, `last_month`, `custom`) menormalkan batas waktu ke zona **`Asia/Jakarta` (WIB)**.
- **11 KPI Cards** menampilkan angka SQLite riil (menampilkan `0` apabila belum ada data pada periode tersebut, tanpa data simulasi).
- **8 Chart & Tabel Analitik** via ApexCharts: aktivitas per jam (24 jam), tren harian, bulanan (12 bulan), per modul, per role (7 role + System/Scheduler), rasio status (`SUCCESS`/`FAILED`/`BLOCKED`/`WARNING`), Top Pengguna Aktif, dan Modul Paling Sering Diubah + analitik tren Error/Warning/Critical sistem.
- Kinerja dioptimalkan melalui SQL aggregation berindeks dan `CacheManager` ber-TTL singkat (20 detik) yang otomatis diinvalidasi setiap kali log baru masuk.

---

## 7. Health Check Lintas Layanan Real-Time

`services/healthCheckService.js` memeriksa kondisi riil 9 komponen:
1. `main_app` (Main Application - Node process memory/uptime)
2. `sqlite_db` (SQLite Database - `SELECT 1`, `PRAGMA quick_check(1)`, WAL mode & latency)
3. `mikrotik_api` (Probe TCP router aktif `8728`/port konfigurasi)
4. `genieacs` (HTTP GET `/devices?limit=1` dengan timeout 3 detik)
5. `whatsapp_baileys` (Status socket `global.whatsappStatus` + instance Baileys + keberadaan `whatsapp-session/creds.json`)
6. `firebase` (Keberadaan `fcm/service-account.json` & inisialisasi `firebase-admin`)
7. `payment_gateway` (Konfigurasi aktif Midtrans/Xendit/Tripay + kelengkapan kredensial + probe endpoint HTTPS)
8. `background_worker` (`IntervalManager` & heartbeat worker)
9. `scheduled_tasks` (`InvoiceScheduler` & riwayat eksekusi cron terbaru)

Setiap layanan memiliki status `Online`, `Offline`, `Degraded`, atau `Unknown`, mencatat `latency_ms`, waktu cek terakhir WIB, serta `downtime_started_at` dan `last_downtime_duration_sec` ketika gangguan terjadi.

---

## 8. Alert & Anomaly Detection

Tersedia 10 aturan default di `monitoring_alert_rules` dengan threshold, jendela waktu (`window_minutes`), serta `cooldown_minutes` yang dapat diatur langsung melalui `/admin/monitoring-center/security-events#alertRulesSection`:
- `FAILED_LOGIN_SPIKE` (default `5` dalam `10` menit)
- `ADMIN_BURST_ACTIVITY` (default `120` dalam `15` menit)
- `CROSS_ROLE_ATTEMPT` (default `2` dalam `15` menit)
- `UNUSUAL_INVOICE_EDITS` (default `10` dalam `15` menit)
- `REPEATED_FAILED_PAYMENTS` (default `5` dalam `15` menit)
- `WA_FREQUENT_RECONNECTS` (default `4` dalam `15` menit)
- `MIKROTIK_DISCONNECT_SPIKE` (default `3` dalam `15` menit)
- `DB_ERROR_SPIKE` (default `3` dalam `10` menit)
- `BACKGROUND_WORKER_STOPPED` (default `1` dalam `5` menit)
- `MISSED_CRON_JOB` (default `1` dalam `15` menit)

Untuk mencegah alert fatigue, aturan yang masih berstatus `ACTIVE` pada cakupan (`rule_key`, IP, service) yang sama diperbarui `event_count`-nya tanpa menggandakan baris alert baru selama periode cooldown.

---

## 9. Export, Reporting, RBAC & Retensi Log

- **RBAC Granular**: Kolom `admins.permissions` mengatur izin `monitoring_view`, `monitoring_export`, `monitoring_verify`, dan `monitoring_alerts_config` (juga dapat dikonfigurasi saat tambah/edit admin di `/admin/security/admins`).
- **Keamanan Akses**: Sesi API token statis (`req.session.isApiToken`) ditolak dengan `403 Forbidden` pada export CSV, verifikasi hash chain, backup proof, pengarsipan, dan konfigurasi alert/retensi.
- **Export & Laporan**: Mendukung CSV filtered Activity/System/Security Logs serta laporan ringkas (`user`, `role`, `module`, `errors`) di `/admin/monitoring-center/api/export/:kind` dan `/api/report/:reportType`. Setiap aktivitas melihat security audit & mengekspor data dicatat ke `activity_logs`.
- **Retensi & Pengarsipan**: Pengaturan default (`activity_days: 90`, `system_days: 60`, `security_days: 180`, `health_history_days: 30`) disimpan di `settings.json` (`monitoring_retention`). Proses arsip (`POST /api/archive-run`) mengekspor log yang telah melewati masa retensi ke `backups/monitoring-archives/*.json` beserta checksum SHA-256 dan anchor hash chain di `monitoring_archives` sebelum membersihkan baris kadaluarsa.

---

## 10. Hasil Verifikasi & Pengujian Terakhir

Seluruh pengujian di bawah dijalankan pada kondisi kode final (`NODE_PATH` menunjuk ke `node_modules` project dan test DB terisolasi agar tidak mengotori data produksi):

| Pengujian | Cakupan | Hasil Terobservasi |
|---|---|---|
| **JavaScript Syntax Check** (`node --check`) | Seluruh file `.js` aplikasi (kecuali arsip `scratch_archive/` & `test.js`) | **336/336 lolos (0 gagal)** |
| **EJS Template Compile** (`ejs.compile`) | Seluruh template EJS di `views/` termasuk partial & 5 file Monitoring Center | **249/249 lolos (0 gagal)** |
| **Monitoring Center Test Suite** (`verify_monitoring_center.js`) | Zero dummy stats, 7 role, before/after + redaksi + formula escape, pemisahan role `Scheduler`, system/security logs + deduplikasi alert, trigger append-only `UPDATE`/`DELETE`, deteksi tamper SHA-256, RBAC + API token block + Request-ID + CSV export, 9 service health checks, benchmark performa (`overview: 15ms`, `paginated query: 4ms`), proteksi retensi arsip | **11/11 lulus** |
| **Security Regression Suite** (`verify_security_and_regression.js`) | CSRF, rate limit, JWT cross-role & revokasi, SSRF, path traversal, auth guard, payment gateway signature, XSS, broadcast `{total_amount}`, central error handler | **18/18 lulus** |
| **Functional Suite** (`verify_stage2_functional.js`) | Auth lintas role (Admin, Collector, Cashier, Technician, Customer, Agent), invoice/payment + ExcelJS, Sharp/FCM, Baileys 7.0.0 & template broadcast, MikroTik REST/API offline handling | **10/10 lulus** |
| **Production Readiness Suite** (`verify_final_readiness.js`) | Proteksi file sensitif & cookie flags, JWT claims, Telegram RBAC, isolasi role & IDOR, payment idempotency & underpayment, backup integrity, EJS compile, MikroTik webhook HMAC | **8/8 lulus** |
| **Live SQLite Integrity & WhatsApp Session** | `PRAGMA integrity_check` pada `data/billing.db`, pelestarian data lama, validasi hash chain, keberadaan `whatsapp-session/creds.json` | **`integrity_check: ok`**, `audit_logs: 2401`, `login_history: 1483`, chains (`activity_logs: VERIFIED:true`, `system_logs: EMPTY:true`, `security_events: VERIFIED:true`), `whatsapp-session/creds.json` utuh |

---

## 11. Ringkasan File yang Dibuat / Dimodifikasi

- **Baru**:
  - `migrations/20261202_01_create_monitoring_center.sql`
  - `migrations/20261202_02_add_admin_monitoring_permissions.sql`
  - `utils/requestContext.js`
  - `services/monitoringService.js`
  - `services/healthCheckService.js`
  - `routes/adminMonitoringCenter.js`
  - `views/admin/monitoring-center/_header.ejs`
  - `views/admin/monitoring-center/index.ejs`
  - `views/admin/monitoring-center/activities.ejs`
  - `views/admin/monitoring-center/system-logs.ejs`
  - `views/admin/monitoring-center/security-events.ejs`
  - `MEDIATEK_BILLING_MONITORING_CENTER.md`
- **Dimodifikasi**:
  - `services/auditService.js`, `services/database.js`, `services/authHistoryService.js`, `services/financeService.js`, `services/fcmService.js`, `services/backupService.js`
  - `middleware/errorHandler.js`, `middleware/security.js`, `middleware/technicianAccessControl.js`, `middleware/uploadAuth.js`
  - `config/whatsapp.js`, `config/mikrotik.js`, `config/scheduler.js`, `config/intervalManager.js`, `config/billing.js`, `config/serviceSuspension.js`, `config/telegramCommands.js`
  - `routes/adminAuth.js`, `routes/collectorAuth.js`, `routes/cashierAuth.js`, `routes/agentAuth.js`, `routes/technicianAuth.js`, `routes/customerPortal.js`, `routes/adminBilling.js`, `routes/adminWhatsAppBroadcast.js`, `routes/payment.js`, `routes/collectorDashboard.js`, `routes/cashierDashboard.js`, `routes/agent.js`, `routes/adminSecurity.js`
  - `views/admin/partials/sidebar.ejs`, `locales/id.json`, `locales/en.json`, `app.js`
