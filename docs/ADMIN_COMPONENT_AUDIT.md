# Admin Component Audit — Card, Filter & Penyajian Data

Sumber: seluruh `views/admin/**/*.ejs` (146 view, di luar `partials/`), route dipetakan otomatis dari `routes/*.js` + `app.js`.
Metrik dihitung **otomatis dengan heuristik** (regex pada markup EJS): jumlah elemen `.card/.stat-card`, jumlah `<table>`, jumlah kontrol filter (select/date ber-id/nama *filter*), ada/tidaknya kolom cari. Angka bersifat indikatif — halaman yang dirender JS (template literal) bisa lebih banyak/sedikit. Kolom "Status" adalah status **pekerjaan redesign**, bukan hasil uji.

Status: NOT CHECKED (belum ditinjau manual) · NEEDS REDESIGN (heuristik menemukan indikasi masalah) · IN PROGRESS · REDESIGNED · VERIFIED.

## Ringkasan
- Total view: 146; REDESIGNED: 45; NEEDS REDESIGN: 0; NOT CHECKED: 84.
- Halaman dengan ≥4 kontrol filter (kandidat filter collapsible): `billing/invoice-list`(6), `billing/invoices`(13), `customers/customers`(5), `finance/expenses`(7), `finance/invoices`(12), `monitoring-center/fcm-management`(12).
- Halaman dengan indikasi card-per-record: `billing/collector-reports`, `billing/mobile-collector`, `monitoring-center/index`.
- Halaman dengan ≥8 card: 12 halaman (lihat kolom Card).

## (root)

| View | Route | Card (KPI) | Tabel | Filter | Cari | Collapsible? | Masalah | Rekomendasi | Status |
|---|---|---|---|---|---|---|---|---|---|
| `auth-history` | /admin/auth-history | 2 (0) | 1 | 0 | - | tidak | - | - | NOT CHECKED |
| `cashiers` | /admin/cashiers | 0 (0) | 0 | 0 | - | tidak | - | - | NOT CHECKED |

## billing

| View | Route | Card (KPI) | Tabel | Filter | Cari | Collapsible? | Masalah | Rekomendasi | Status |
|---|---|---|---|---|---|---|---|---|---|
| `billing/auto-invoice` | /admin/billing/auto-invoice | 5 (0) | 1 | 2 | - | opsional | - | Filter ≤3 tampil langsung (sesuai standar); tanpa overflow 360–1920 (render offline) | VERIFIED |
| `billing/bulk-invoice-print` | /admin/billing/invoices/bulk/print | 0 (0) | 1 | 0 | - | tidak | - | - | NOT CHECKED |
| `billing/collector-details` | /admin/billing/collector-details/:id | 8 (4) | 1 DT | 2 | ya | opsional | card berlebih (8) | kurangi card, kelompokkan section — KPI/stat-card ringkas via CSS global (.main-content .stat-card) | REDESIGNED |
| `billing/collector-form` | (di-include / tidak ditemukan) | 1 (0) | 0 | 0 | - | tidak | - | - | NOT CHECKED |
| `billing/collector-reminders-detail` | /admin/collectors/reminders/:collector_id | 0 (0) | 1 | 0 | - | tidak | - | - | NOT CHECKED |
| `billing/collector-reminders` | /admin/collectors/reminders | 0 (0) | 0 | 0 | - | tidak | - | - | NOT CHECKED |
| `billing/collector-remittance` | /admin/billing/collector-remittance | 3 (0) | 1 | 2 | ya | opsional | - | Filter ≤3 tampil langsung (sesuai standar); tanpa overflow 360–1920 (render offline) | VERIFIED |
| `billing/collector-reports` | /admin/billing/collector-reports | 6 (4) | 0 | 2 | - | opsional | card per record | tabel/list ringkas — KPI/stat-card ringkas via CSS global (.main-content .stat-card) | REDESIGNED |
| `billing/collectors` | /admin/collectors | 0 (0) | 0 | 0 | - | tidak | - | - | NOT CHECKED |
| `billing/confirmations` | /admin/billing/confirmations | 1 (0) | 2 | 0 | - | tidak | - | - | NOT CHECKED |
| `billing/dashboard` | /admin/billing/dashboard | 8 (4) | 2 | 0 | - | tidak | card berlebih (8) | kurangi card, kelompokkan section — KPI/stat-card ringkas via CSS global (.main-content .stat-card) | REDESIGNED |
| `billing/expenses` | (di-include / tidak ditemukan) | 4 (2) | 1 DT | 2 | - | opsional | - | KPI/stat-card ringkas via CSS global (.main-content .stat-card) | REDESIGNED |
| `billing/financial-report` | /admin/billing/financial-report | 5 (3) | 1 DT | 2 | ya | opsional | - | KPI/stat-card ringkas via CSS global (.main-content .stat-card) | REDESIGNED |
| `billing/gateway-payments` | /admin/billing/gateway-payments | 6 (0) | 1 DT | 2 | - | opsional | - | Filter ≤3 tampil langsung (sesuai standar); tanpa overflow 360–1920 (render offline) | VERIFIED |
| `billing/invoice-detail` | /admin/billing/invoices/:id | 7 (0) | 3 | 0 | - | tidak | - | - | NOT CHECKED |
| `billing/invoice-edit` | /admin/billing/invoices/:id/edit | 2 (0) | 1 | 0 | - | tidak | - | - | NOT CHECKED |
| `billing/invoice-list` | /admin/billing/invoice-list | 0 (0) | 1 DT | 6 | ya | sudah | - | - | REDESIGNED |
| `billing/invoice-print` | /admin/billing/invoices/:id/print | 0 (0) | 1 | 0 | - | tidak | - | - | NOT CHECKED |
| `billing/invoices-by-type` | /admin/billing/invoices-by-type | 18 (12) | 3 DT | 0 | - | tidak | card berlebih (18) | kurangi card, kelompokkan section — KPI/stat-card ringkas via CSS global (.main-content .stat-card) | REDESIGNED |
| `billing/invoices` | /admin/billing/invoices | 0 (4) | 1 DT | 13 | ya | sudah | - | - | REDESIGNED |
| `billing/manual-invoice` | /admin/billing/invoices/manual-create | 3 (0) | 2 DT | 0 | - | tidak | - | - | NOT CHECKED |
| `billing/mobile-collector-payment` | /admin/billing/mobile/collector/payment | 0 (0) | 0 | 0 | - | tidak | - | - | NOT CHECKED |
| `billing/mobile-collector` | /admin/billing/mobile/collector | 0 (0) | 0 | 0 | ya | tidak | card per record | tabel/list ringkas — Layout mobile mandiri; render offline gagal (include hilang, pra-ada) | NOT CHECKED |
| `billing/mobile-payment-detail` | /admin/billing/payments/:id | 0 (0) | 0 | 0 | - | tidak | - | - | NOT CHECKED |
| `billing/monthly-summary` | /admin/billing/monthly-summary , /admin/billing/export/monthly-summary.xlsx | 9 (4) | 1 | 0 | - | tidak | card berlebih (9) | kurangi card, kelompokkan section — Riwayat bulanan: card bersarang diganti satu tabel (1 baris/bulan); mobile menumpuk per baris; scroll horizontal hanya di ≈1024px | REDESIGNED |
| `billing/payment-monitor` | /admin/billing/payment-monitor | 4 (0) | 2 | 0 | - | tidak | - | - | NOT CHECKED |
| `billing/payments` | /admin/billing/payments , /admin/billing/all-payments | 2 (0) | 1 DT | 2 | - | opsional | - | Filter ≤3 tampil langsung (sesuai standar); tanpa overflow 360–1920 (render offline) | VERIFIED |
| `billing/print-a4` | /admin/billing/invoices/print/a4/:id | 0 (0) | 1 | 0 | - | tidak | - | - | NOT CHECKED |
| `billing/print-thermal` | /admin/billing/invoices/print/thermal/:id , /collector/invoices/print/thermal/:id | 0 (0) | 3 | 0 | - | tidak | - | - | NOT CHECKED |
| `billing/print_stickers` | /admin/billing/print-stickers | 0 (0) | 0 | 0 | - | tidak | - | - | NOT CHECKED |
| `billing/reports` | /admin/billing/reports | 4 (0) | 1 | 0 | - | tidak | - | - | NOT CHECKED |
| `billing/service-suspension` | /admin/billing/service-suspension | 9 (4) | 1 | 0 | - | tidak | card berlebih (9) | kurangi card, kelompokkan section — KPI/stat-card ringkas via CSS global (.main-content .stat-card) | REDESIGNED |
| `billing/verify-payments` | /admin/billing/verify-payments | 0 (0) | 1 | 0 | - | tidak | - | - | NOT CHECKED |

## cms

| View | Route | Card (KPI) | Tabel | Filter | Cari | Collapsible? | Masalah | Rekomendasi | Status |
|---|---|---|---|---|---|---|---|---|---|
| `cms/editor` | /admin/cms/editor | 0 (0) | 0 | 0 | - | tidak | - | - | NOT CHECKED |
| `cms/products` | /admin/cms/products | 1 (0) | 1 | 0 | - | tidak | tabel dibungkus card+padding ganda | Ditinjau: gutter p-4 di dalam card adalah gaya, bukan bug; tidak diubah. Tanpa overflow (offline) | VERIFIED |
| `cms/settings` | /admin/cms | 1 (0) | 0 | 0 | - | tidak | - | - | NOT CHECKED |

## customers

| View | Route | Card (KPI) | Tabel | Filter | Cari | Collapsible? | Masalah | Rekomendasi | Status |
|---|---|---|---|---|---|---|---|---|---|
| `customers/adminHotspot` | /admin/hotspot | 6 (4) | 1 DT | 0 | ya | tidak | - | KPI/stat-card ringkas via CSS global (.main-content .stat-card) | REDESIGNED |
| `customers/adminVoucher` | /admin/hotspot/voucher | 7 (4) | 2 DT | 0 | ya | tidak | - | KPI/stat-card ringkas via CSS global (.main-content .stat-card) | REDESIGNED |
| `customers/agent-detail` | /admin/agents/:id | 8 (4) | 0 | 1 | - | tidak | card berlebih (8) | kurangi card, kelompokkan section — KPI/stat-card ringkas via CSS global (.main-content .stat-card) | REDESIGNED |
| `customers/agent-registrations` | /admin/agent-registrations | 6 (4) | 0 | 0 | - | tidak | - | KPI/stat-card ringkas via CSS global (.main-content .stat-card) | REDESIGNED |
| `customers/agents` | /admin/agents | 0 (0) | 0 | 0 | - | tidak | - | - | NOT CHECKED |
| `customers/approval` | /admin/billing/customers/approval | 1 (0) | 0 | 0 | - | tidak | - | - | NOT CHECKED |
| `customers/customer-detail-test` | /admin/billing/customers/:username/test | 1 (0) | 0 | 0 | - | tidak | - | - | NOT CHECKED |
| `customers/customer-detail` | /admin/billing? | 12 (3) | 5 | 0 | - | tidak | card berlebih (12) | kurangi card, kelompokkan section — KPI/stat-card ringkas via CSS global (.main-content .stat-card) | REDESIGNED |
| `customers/customer-wallet` | /admin/billing/customers/:id/wallet | 3 (2) | 1 | 0 | - | tidak | - | KPI/stat-card ringkas via CSS global (.main-content .stat-card) | REDESIGNED |
| `customers/customers` | /admin/billing/customers | 11 (7) | 2 DT | 5 | ya | sudah | card berlebih (11) | kurangi card, kelompokkan section | REDESIGNED |
| `customers/installation-job-detail` | /admin/installations/view/:id | 5 (0) | 0 | 0 | - | tidak | - | - | NOT CHECKED |
| `customers/installation-job-form` | /admin/installations/create , /admin/installations/edit/:id | 4 (0) | 0 | 0 | - | tidak | - | - | NOT CHECKED |
| `customers/installation-jobs` | /admin/installations | 5 (4) | 1 DT | 0 | - | tidak | - | KPI/stat-card ringkas via CSS global (.main-content .stat-card) | REDESIGNED |
| `customers/register` | /admin/billing/customers/register | 0 (0) | 0 | 0 | - | tidak | - | - | NOT CHECKED |
| `customers/registration_history` | /admin/billing/customers/registration-history | 5 (4) | 1 DT | 0 | - | tidak | - | KPI/stat-card ringkas via CSS global (.main-content .stat-card) | REDESIGNED |
| `customers/trouble-claim` | /admin/trouble/claim/:id | 0 (0) | 0 | 0 | - | tidak | - | - | NOT CHECKED |
| `customers/trouble-report-detail` | /admin/trouble/detail/:id | 4 (0) | 0 | 0 | - | tidak | - | - | NOT CHECKED |
| `customers/trouble-reports` | /admin/trouble | 0 (0) | 1 DT | 3 | ya | opsional | - | KPI/stat-card ringkas via CSS global (.main-content .stat-card) | REDESIGNED |
| `customers/troubleTechnician` | /technician/troubletickets | 0 (0) | 1 | 2 | ya | opsional | - | KPI/stat-card ringkas via CSS global (.main-content .stat-card) | REDESIGNED |
| `customers/troubleTechnician_backup` | (di-include / tidak ditemukan) | 5 (4) | 1 | 2 | ya | opsional | - | Filter ≤3 tampil langsung (sesuai standar); tanpa overflow 360–1920 (render offline) | VERIFIED |
| `customers/voucher-pricing` | /admin/voucher-pricing | 0 (0) | 0 | 0 | - | tidak | - | - | NOT CHECKED |

## dashboard

| View | Route | Card (KPI) | Tabel | Filter | Cari | Collapsible? | Masalah | Rekomendasi | Status |
|---|---|---|---|---|---|---|---|---|---|
| `dashboard/adminDashboard` | /admin/dashboard | 0 (0) | 1 | 0 | - | tidak | - | - | NOT CHECKED |
| `dashboard/adminLogin` | /login , /test | 0 (0) | 0 | 0 | - | tidak | - | - | NOT CHECKED |
| `dashboard/verify-2fa` | /verify-2fa | 0 (0) | 0 | 0 | - | tidak | - | - | NOT CHECKED |

## finance

| View | Route | Card (KPI) | Tabel | Filter | Cari | Collapsible? | Masalah | Rekomendasi | Status |
|---|---|---|---|---|---|---|---|---|---|
| `finance/cash-book` | /admin/finance/cash-book | 6 (3) | 1 DT | 3 | - | opsional | tabel dibungkus card+padding ganda | KPI/stat-card ringkas via CSS global (.main-content .stat-card) | REDESIGNED |
| `finance/cashflow` | /admin/finance/cashflow | 0 (0) | 0 | 0 | - | tidak | - | - | NOT CHECKED |
| `finance/collector-reports` | /admin/finance/collector-reports | 6 (3) | 1 DT | 2 | - | opsional | tabel dibungkus card+padding ganda | KPI/stat-card ringkas via CSS global (.main-content .stat-card) | REDESIGNED |
| `finance/collector-verifications` | /admin/finance? | 2 (0) | 2 | 2 | ya | sudah | - | - | REDESIGNED |
| `finance/compensations` | /admin/finance/compensations | 3 (2) | 1 DT | 0 | - | tidak | tabel dibungkus card+padding ganda | KPI/stat-card ringkas via CSS global (.main-content .stat-card) | REDESIGNED |
| `finance/dashboard` | /admin/finance | 0 (0) | 0 | 0 | - | tidak | - | - | NOT CHECKED |
| `finance/expenses` | /admin/finance/expenses | 6 (5) | 1 DT | 7 | ya | sudah | - | - | REDESIGNED |
| `finance/gold` | /admin/finance/gold | 7 (0) | 0 | 0 | - | tidak | - | - | NOT CHECKED |
| `finance/invoices` | /admin/finance/invoices | 0 (4) | 1 DT | 12 | ya | sudah | - | - | REDESIGNED |
| `finance/other-incomes` | /admin/finance/other-incomes | 5 (2) | 1 DT | 2 | - | opsional | tabel dibungkus card+padding ganda | KPI/stat-card ringkas via CSS global (.main-content .stat-card) | REDESIGNED |
| `finance/payment-habits` | /admin/finance/payment-habits | 4 (3) | 1 | 0 | ya | tidak | - | KPI/stat-card ringkas via CSS global (.main-content .stat-card) | REDESIGNED |
| `finance/transactions` | /admin/finance/transactions | 6 (3) | 1 DT | 1 | - | tidak | tabel dibungkus card+padding ganda | KPI/stat-card ringkas via CSS global (.main-content .stat-card) | REDESIGNED |

## hris

| View | Route | Card (KPI) | Tabel | Filter | Cari | Collapsible? | Masalah | Rekomendasi | Status |
|---|---|---|---|---|---|---|---|---|---|
| `hris/attendances` | (di-include / tidak ditemukan) | 1 (0) | 1 | 0 | - | tidak | tabel dibungkus card+padding ganda | Ditinjau: gutter p-4 di dalam card adalah gaya, bukan bug; tidak diubah. Tanpa overflow (offline) | VERIFIED |
| `hris/payroll-slip` | (di-include / tidak ditemukan) | 0 (0) | 1 | 0 | - | tidak | - | - | NOT CHECKED |
| `hris/payrolls` | (di-include / tidak ditemukan) | 1 (0) | 1 | 0 | - | tidak | tabel dibungkus card+padding ganda | Ditinjau: gutter p-4 di dalam card adalah gaya, bukan bug; tidak diubah. Tanpa overflow (offline) | VERIFIED |
| `hris/schedules` | (di-include / tidak ditemukan) | 1 (0) | 1 | 0 | - | tidak | tabel dibungkus card+padding ganda | Ditinjau: gutter p-4 di dalam card adalah gaya, bukan bug; tidak diubah. Tanpa overflow (offline) | VERIFIED |
| `hris/settings` | (di-include / tidak ditemukan) | 2 (0) | 0 | 0 | - | tidak | - | - | NOT CHECKED |

## inventory

| View | Route | Card (KPI) | Tabel | Filter | Cari | Collapsible? | Masalah | Rekomendasi | Status |
|---|---|---|---|---|---|---|---|---|---|
| `inventory/index` | /admin/inventory | 5 (4) | 1 DT | 2 | - | opsional | - | KPI/stat-card ringkas via CSS global (.main-content .stat-card) | REDESIGNED |
| `inventory/logs` | (di-include / tidak ditemukan) | 1 (0) | 1 DT | 0 | - | tidak | tabel dibungkus card+padding ganda | Ditinjau: gutter p-4 di dalam card adalah gaya, bukan bug; tidak diubah. Tanpa overflow (offline) | VERIFIED |

## layanan

| View | Route | Card (KPI) | Tabel | Filter | Cari | Collapsible? | Masalah | Rekomendasi | Status |
|---|---|---|---|---|---|---|---|---|---|
| `layanan/coverage/index` | /admin/layanan/coverage | 1 (0) | 1 DT | 0 | - | tidak | tabel dibungkus card+padding ganda | Ditinjau: gutter p-4 di dalam card adalah gaya, bukan bug; tidak diubah. Tanpa overflow (offline) | VERIFIED |
| `layanan/mutasi` | /admin/mutasi | 3 (0) | 2 DT | 0 | - | tidak | tabel dibungkus card+padding ganda | Ditinjau: gutter p-4 di dalam card adalah gaya, bukan bug; tidak diubah. Tanpa overflow (offline) | VERIFIED |
| `layanan/packages/detail` | /admin/layanan/packages/:id | 2 (0) | 1 | 0 | - | tidak | - | - | NOT CHECKED |
| `layanan/packages/index` | /admin/layanan/packages | 4 (0) | 1 DT | 0 | - | tidak | tabel dibungkus card+padding ganda | - | REDESIGNED |

## mikrotik

| View | Route | Card (KPI) | Tabel | Filter | Cari | Collapsible? | Masalah | Rekomendasi | Status |
|---|---|---|---|---|---|---|---|---|---|
| `mikrotik/backup` | /admin/mikrotik/backup | 0 (0) | 0 | 0 | - | tidak | - | - | NOT CHECKED |

## monitoring

| View | Route | Card (KPI) | Tabel | Filter | Cari | Collapsible? | Masalah | Rekomendasi | Status |
|---|---|---|---|---|---|---|---|---|---|
| `monitoring/index` | /admin/monitoring | 3 (0) | 0 | 0 | - | tidak | - | - | NOT CHECKED |

## monitoring-center

| View | Route | Card (KPI) | Tabel | Filter | Cari | Collapsible? | Masalah | Rekomendasi | Status |
|---|---|---|---|---|---|---|---|---|---|
| `monitoring-center/activities` | /admin/monitoring-center/activities | 0 (0) | 1 | 0 | - | tidak | - | - | NOT CHECKED |
| `monitoring-center/fcm-management` | /admin/fcm-management | 0 (0) | 4 | 12 | ya | sudah | - | - | REDESIGNED |
| `monitoring-center/index` | /admin/monitoring-center | 0 (0) | 4 | 0 | - | tidak | card per record | tabel/list ringkas — Ditinjau: daftar alert/health ringkas, bukan card per record (false-positive heuristik) | VERIFIED |
| `monitoring-center/security-events` | /admin/monitoring-center/security-events | 0 (0) | 3 | 0 | - | tidak | - | - | NOT CHECKED |
| `monitoring-center/system-logs` | /admin/monitoring-center/system-logs | 0 (0) | 1 | 0 | - | tidak | - | - | NOT CHECKED |
| `monitoring-center/_header` | (di-include / tidak ditemukan) | 0 (0) | 0 | 0 | - | tidak | - | - | NOT CHECKED |

## network

| View | Route | Card (KPI) | Tabel | Filter | Cari | Collapsible? | Masalah | Rekomendasi | Status |
|---|---|---|---|---|---|---|---|---|---|
| `network/access-points/embedded` | /admin/network/ap/embedded/:id | 0 (0) | 0 | 0 | - | tidak | - | - | NOT CHECKED |
| `network/access-points/index` | /admin/network/ap | 1 (0) | 1 | 0 | - | tidak | - | - | NOT CHECKED |
| `network/adminGenieacs` | /admin/genieacs , /technician/monitoring | 4 (3) | 1 DT | 3 | - | opsional | - | KPI/stat-card ringkas via CSS global (.main-content .stat-card) | REDESIGNED |
| `network/adminGenieacsDetails` | /admin/genieacs/details/:id | 5 (0) | 1 | 0 | - | tidak | - | - | NOT CHECKED |
| `network/adminMikrotik` | /admin/mikrotik | 5 (4) | 1 DT | 0 | - | tidak | - | KPI/stat-card ringkas via CSS global (.main-content .stat-card) | REDESIGNED |
| `network/adminMikrotikHotspotProfiles` | /admin/mikrotik/hotspot-profiles | 7 (4) | 1 DT | 0 | - | tidak | - | KPI/stat-card ringkas via CSS global (.main-content .stat-card) | REDESIGNED |
| `network/adminMikrotikProfiles` | /admin/mikrotik/profiles | 7 (4) | 1 DT | 0 | - | tidak | - | KPI/stat-card ringkas via CSS global (.main-content .stat-card) | REDESIGNED |
| `network/cable-analytics` | /admin/cable-network/analytics | 9 (4) | 1 | 0 | - | tidak | card berlebih (9) | kurangi card, kelompokkan section — KPI/stat-card ringkas via CSS global (.main-content .stat-card) | REDESIGNED |
| `network/cable-dashboard` | /admin/cable-network | 0 (0) | 0 | 0 | - | tidak | - | - | NOT CHECKED |
| `network/cables` | /admin/cable-network/cables | 8 (4) | 0 | 2 | ya | opsional | card berlebih (8) | kurangi card, kelompokkan section — KPI/stat-card ringkas via CSS global (.main-content .stat-card) | REDESIGNED |
| `network/devices` | /admin/billing/devices | 5 (0) | 1 | 0 | - | tidak | - | - | NOT CHECKED |
| `network/hioso-onus` | /admin/billing/hioso | 6 (4) | 2 DT | 3 | - | opsional | - | KPI/stat-card ringkas via CSS global (.main-content .stat-card) | REDESIGNED |
| `network/mapping-details-modal` | (di-include / tidak ditemukan) | 0 (0) | 9 | 0 | - | tidak | - | - | NOT CHECKED |
| `network/mapping-fullscreen` | /admin/billing/monitoring-map | 0 (0) | 0 | 0 | - | tidak | - | - | NOT CHECKED |
| `network/mapping-new` | /admin/billing/mapping-new | 0 (0) | 0 | 0 | ya | tidak | - | - | NOT CHECKED |
| `network/odp-connections` | /admin/cable-network/odp-connections | 4 (0) | 2 | 0 | - | tidak | - | - | NOT CHECKED |
| `network/odp` | /admin/cable-network/odp | 9 (4) | 5 | 0 | - | tidak | card berlebih (9) | kurangi card, kelompokkan section — KPI/stat-card ringkas via CSS global (.main-content .stat-card) | REDESIGNED |
| `network/olt/all-onus` | /admin/network/olt/all-onus | 0 (0) | 1 DT | 0 | - | tidak | - | KPI/stat-card ringkas via CSS global (.main-content .stat-card) | REDESIGNED |
| `network/olt/detail` | /admin/network/olt/view/:id | 0 (0) | 3 DT | 2 | ya | opsional | - | Filter ≤3 tampil langsung (sesuai standar); tanpa overflow 360–1920 (render offline) | VERIFIED |
| `network/olt/embedded` | /admin/network/olt/embedded/:id | 0 (0) | 0 | 0 | - | tidak | - | - | NOT CHECKED |
| `network/olt/index` | /admin/network/olt | 2 (0) | 1 | 0 | - | tidak | - | - | NOT CHECKED |
| `network/poles` | /admin/billing/poles | 5 (0) | 0 | 2 | ya | opsional | - | - | NOT CHECKED |
| `network/sync` | /admin/sync | 5 (0) | 1 | 0 | - | tidak | - | - | NOT CHECKED |
| `network/traffic` | /admin/network/traffic | 4 (3) | 1 DT | 0 | ya | tidak | - | KPI/stat-card ringkas via CSS global (.main-content .stat-card) | REDESIGNED |
| `network/unconfigured` | /admin/network/unconfigured | 2 (1) | 1 | 0 | - | tidak | - | KPI/stat-card ringkas via CSS global (.main-content .stat-card) | REDESIGNED |
| `network/whatsapp-chats` | /admin/network/whatsapp-chats | 0 (0) | 0 | 0 | ya | tidak | - | - | NOT CHECKED |
| `network/whatsapp-settings` | /admin/network/whatsapp-settings | 0 (0) | 0 | 0 | - | tidak | - | - | NOT CHECKED |

## noc

| View | Route | Card (KPI) | Tabel | Filter | Cari | Collapsible? | Masalah | Rekomendasi | Status |
|---|---|---|---|---|---|---|---|---|---|
| `noc/accounts` | /admin/noc-accounts | 8 (0) | 1 | 1 | ya | tidak | card berlebih (8) | kurangi card, kelompokkan section — Filter ≤3 tampil langsung (sesuai standar); tanpa overflow 360–1920 (render offline) | VERIFIED |

## notifications

| View | Route | Card (KPI) | Tabel | Filter | Cari | Collapsible? | Masalah | Rekomendasi | Status |
|---|---|---|---|---|---|---|---|---|---|
| `notifications/index` | /admin/notifications | 5 (2) | 0 | 0 | - | tidak | - | KPI/stat-card ringkas via CSS global (.main-content .stat-card) | REDESIGNED |

## push

| View | Route | Card (KPI) | Tabel | Filter | Cari | Collapsible? | Masalah | Rekomendasi | Status |
|---|---|---|---|---|---|---|---|---|---|
| `push/billing-broadcast` | /admin/push | 1 (0) | 2 | 0 | - | tidak | - | - | NOT CHECKED |
| `push/templates` | /admin/push/templates | 0 (0) | 0 | 0 | - | tidak | - | - | NOT CHECKED |

## routers

| View | Route | Card (KPI) | Tabel | Filter | Cari | Collapsible? | Masalah | Rekomendasi | Status |
|---|---|---|---|---|---|---|---|---|---|
| `routers/index` | (di-include / tidak ditemukan) | 1 (0) | 0 | 0 | - | tidak | - | - | NOT CHECKED |

## security

| View | Route | Card (KPI) | Tabel | Filter | Cari | Collapsible? | Masalah | Rekomendasi | Status |
|---|---|---|---|---|---|---|---|---|---|
| `security/admins` | /admin/security/admins | 0 (0) | 0 | 0 | - | tidak | - | - | NOT CHECKED |
| `security/index` | /admin/security | 0 (0) | 10 | 0 | ya | tidak | - | - | NOT CHECKED |

## settings

| View | Route | Card (KPI) | Tabel | Filter | Cari | Collapsible? | Masalah | Rekomendasi | Status |
|---|---|---|---|---|---|---|---|---|---|
| `settings/2fa` | /setup-2fa | 0 (0) | 0 | 0 | - | tidak | - | - | NOT CHECKED |
| `settings/adminSetting` | (di-include / tidak ditemukan) | 0 (0) | 0 | 0 | ya | tidak | - | - | NOT CHECKED |
| `settings/billing-settings` | /admin/billing/settings | 4 (0) | 0 | 0 | - | tidak | - | - | NOT CHECKED |
| `settings/botReplies` | (di-include / tidak ditemukan) | 0 (0) | 1 DT | 0 | - | tidak | - | - | NOT CHECKED |
| `settings/cache-management` | /admin/cache | 0 (0) | 1 | 0 | ya | tidak | - | - | NOT CHECKED |
| `settings/payment-settings` | /admin/billing/payment-settings | 0 (0) | 0 | 0 | - | tidak | - | - | NOT CHECKED |
| `settings/technicians` | /admin/technicians | 0 (0) | 0 | 0 | - | tidak | - | - | NOT CHECKED |
| `settings/technician_activities` | /admin/technicians/activities | 2 (0) | 1 | 0 | - | tidak | tabel dibungkus card+padding ganda | Ditinjau: gutter p-4 di dalam card adalah gaya, bukan bug; tidak diubah. Tanpa overflow (offline) | VERIFIED |
| `settings/update` | /admin/update | 4 (0) | 0 | 0 | - | tidak | - | - | NOT CHECKED |
| `settings/whatsapp-help` | /whatsapp-help | 0 (0) | 0 | 0 | - | tidak | - | - | NOT CHECKED |
| `settings/whatsapp-settings` | /admin/billing/whatsapp-settings | 0 (0) | 0 | 0 | - | tidak | - | - | NOT CHECKED |

## system

| View | Route | Card (KPI) | Tabel | Filter | Cari | Collapsible? | Masalah | Rekomendasi | Status |
|---|---|---|---|---|---|---|---|---|---|
| `system/apk-builder` | /admin/apk-builder | 0 (0) | 3 | 0 | - | tidak | - | - | NOT CHECKED |
| `system/backup-restore` | /admin/backup-restore | 0 (0) | 3 | 0 | ya | tidak | - | - | NOT CHECKED |
| `system/oauth-management` | /admin/oauth-management | 0 (0) | 2 | 0 | ya | tidak | - | - | NOT CHECKED |

## tools

| View | Route | Card (KPI) | Tabel | Filter | Cari | Collapsible? | Masalah | Rekomendasi | Status |
|---|---|---|---|---|---|---|---|---|---|
| `tools/broadcast-push` | (di-include / tidak ditemukan) | 3 (0) | 0 | 0 | - | tidak | - | - | NOT CHECKED |
| `tools/file-manager` | /admin/file-manager | 0 (0) | 1 | 0 | ya | tidak | - | - | NOT CHECKED |
| `tools/modem-viewer` | /admin/modem-proxy | 0 (0) | 0 | 0 | - | tidak | - | - | NOT CHECKED |

## users

| View | Route | Card (KPI) | Tabel | Filter | Cari | Collapsible? | Masalah | Rekomendasi | Status |
|---|---|---|---|---|---|---|---|---|---|
| `users/index` | /admin/users | 0 (0) | 0 | 0 | - | tidak | - | - | NOT CHECKED |

## whatsapp

| View | Route | Card (KPI) | Tabel | Filter | Cari | Collapsible? | Masalah | Rekomendasi | Status |
|---|---|---|---|---|---|---|---|---|---|
| `whatsapp/billing-broadcast` | /admin/whatsapp/billing-broadcast | 1 (0) | 4 | 2 | ya | opsional | - | Filter ≤3 tampil langsung (sesuai standar); tanpa overflow 360–1920 (render offline) | VERIFIED |

