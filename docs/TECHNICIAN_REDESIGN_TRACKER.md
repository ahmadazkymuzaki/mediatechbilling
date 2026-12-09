# Tracker Redesign Portal Teknisi

Diinventarisasi dari kode aktual: `app.js` (mount `/technician`, `/teknisi`, `/employee`), `routes/technicianAuth.js`, `routes/technicianDashboard.js`, `routes/technicianCableNetwork.js`, `controllers/employeeController.js`, dan semua `res.render(...)` di dalamnya. Semua route di `/technician/*` juga tersedia di `/teknisi/*`.

**Arti status**
- `NOT STARTED` — belum disentuh.
- `IN PROGRESS` — sedang dikerjakan.
- `REDESIGNED` — memakai design system portal (`technician-portal.css`, partial `topbar` / `sidebar_offcanvas` / `bottom_nav`), dirender tanpa error, tidak ada overflow horizontal pada 375/430/768/1280/1440 px. Belum ada pemeriksaan visual per halaman.
- `VERIFIED` — seperti `REDESIGNED` **dan** tampilannya sudah diperiksa lewat screenshot. Pengujian dilakukan di harness offline (EJS + data contoh), bukan di aplikasi hidup, jadi interaksi yang butuh backend (submit form, upload, modal yang memuat data) **belum** diuji.

## Halaman yang dirender route

| No | Route | View | Nama Halaman | Status Desain |
|---|---|---|---|---|
| 1 | GET `/technician/login` (+ POST `request-otp`, `verify-otp`) | `technician/auth/technicianLogin.ejs` | Login Teknisi (OTP WhatsApp / Google) | VERIFIED |
| 2 | GET `/technician/dashboard` | `technician/dashboard/dashboard.ejs` | Dashboard | VERIFIED |
| 3 | GET `/technician/installations` | `technician/tickets/installations.ejs` | Tiket Instalasi / Job Order | VERIFIED |
| 4 | GET `/technician/troubletickets` | `admin/customers/troubleTechnician.ejs` | Laporan Gangguan (daftar) | VERIFIED |
| 5 | GET `/technician/troubletickets/detail/:id` | `technician/tickets/trouble-detail.ejs` | Detail Tiket Gangguan + update status | VERIFIED |
| 6 | GET `/technician/troubletickets/claim/:id` | `technician/tickets/trouble-claim.ejs` | Klaim Tiket Gangguan | REDESIGNED |
| 7 | GET `/technician/registration` | `technician/registration/register.ejs` | Registrasi PSB (+ upload/scan KTP) | VERIFIED |
| 8 | GET `/technician/registrations` | `technician/registration/history.ejs` | Riwayat Pengajuan PSB (pending/approved/rejected) | VERIFIED |
| 9 | GET `/technician/customers`, `/technician/mobile/customers` | `technician/tickets/customers.ejs` | Data Pelanggan | REDESIGNED |
| 10 | GET `/technician/payments`, `/technician/collectors` | `technician/tickets/collectors.ejs` | Setoran & Kolektor | REDESIGNED |
| 11 | GET `/technician/monitoring`, `/technician/mobile/monitoring` | `technician/network/monitoring.ejs` | Monitoring Perangkat (GenieACS) | REDESIGNED |
| 12 | GET `/technician/monitoring/pppoe` | `technician/network/pppoe_active.ejs` | PPPoE Aktif | VERIFIED |
| 13 | GET `/technician/olt/all-onus` | `technician/network/all-onus.ejs` | Index ONU Global | VERIFIED |
| 14 | GET `/technician/network/unconfigured` | `technician/network/unconfigured.ejs` | Penemuan Modem | VERIFIED |
| 15 | GET `/technician/mapping`, `/technician/mobile/mapping` | `technician/network/mapping.ejs` | Mapping Jaringan | VERIFIED |
| 16 | GET `/technician/odp` (`routes/technicianCableNetwork.js`) | `technician/network/odp.ejs` | Data ODP | REDESIGNED |
| 17 | GET `/technician/settings` (+ POST `settings/update-password`) | `technician/dashboard/settings.ejs` | Profil & Pengaturan Akun | VERIFIED |
| 18 | GET `/technician/notifications` | `technician/notifications.ejs` | Notifikasi | VERIFIED |
| 19 | GET `/employee/attendance` | `employee/attendance.ejs` | Presensi Harian | VERIFIED (kamera/GPS tidak bisa diuji di harness) |
| 20 | GET `/employee/history` | `employee/history.ejs` | Riwayat Presensi | VERIFIED |

Navigasi (sidebar dan bottom nav) memakai partial yang sama di halaman 2–20: `technician/partials/topbar.ejs`, `sidebar_offcanvas.ejs`, `bottom_nav.ejs`.

## Endpoint JSON/aksi (tanpa halaman, tidak diubah)
`/technician/api/*` (statistik, pelanggan, mapping, monitoring, odp, olt scan, registrasi), `POST /customers/add`, `PUT|DELETE /customers/:id`, `POST /installations/update-status`, `POST /troubletickets/claim/:id`, `POST /troubletickets/:id/update`, `POST /payments/record`, `POST /notifications/mark-read*`, `POST /network/olt/api/provision-onu`, `POST /employee/api/clock-in|clock-out`, `/technician/api/*` di `technicianCableNetwork.js`, `POST /technician/api/fcm-token`, `GET /technician/logout`.

## Temuan di luar redesign (tidak diubah)
| Item | Keterangan |
|---|---|
| `routes/technicianTroubleReport.js` | Tidak di-mount di `app.js` dan merender `technician/tickets/trouble-list` yang tidak ada. Router mati. |
| `technician/tickets/registration_history.ejs` | Tidak dirender route mana pun (yatim). |
| Partial `mobile-navbar`, `technician-bottom-nav`, `technician-responsive-sidebar` | Tidak dipakai halaman teknisi. |
| `admin/network/adminGenieacs.ejs` | Dirender hanya pada jalur error `/technician/monitoring` (fallback). Merupakan view admin dan tidak dalam cakupan. |
| `employeeController.renderAttendancePage` | Tidak mengirim `technician` ke view, sehingga topbar/sidebar menampilkan nama default. Perlu perubahan backend kecil (dicatat saja). |
| Route ganda di `technicianDashboard.js` | `/api/genieacs-stats`, `/api/customer-stats`, `/api/packages`, `/mobile/monitoring`, `/mobile/customers` didefinisikan dua kali. |
