# Restrukturisasi Sidebar Admin

File tunggal: `views/admin/partials/sidebar.ejs` (dipakai ±127 view; desktop dan offcanvas mobile memakai `menuContent` yang sama). `admin-sidebar.ejs`, `admin-responsive-sidebar.ejs`, `billing-sidebar.ejs` tidak di-include di mana pun (dead file, tidak disentuh). Sidebar portal lain tidak diubah.

## Sebelum (13 section, markup diulang manual)
Utama (Dashboard, User Management) · Customer Management · Invoice Management · Finance · Layanan · Mikrotik Management · Networking & Cable · Olt Management · HRIS & Kepegawaian · Field Monitoring · Kolektor · Kasir Kantor · AI & Automation · Public Relations · Extra Tools · Monitoring · Administrasi · System Config (Advanced Settings berisi 10 item campur).

Masalah: ikon solid berwarna-warni per menu, judul section campur bahasa/huruf, entri ganda (Kolektor/Kasir/Teknisi/Kelola Admin), WhatsApp & notifikasi tersebar di 3 tempat, Trouble Report/Inventaris/Modem Viewer di "Extra Tools".

## Sesudah (8 section)

| Section | Isi |
|---|---|
| (tanpa label) | Dashboard Utama |
| Pelanggan | Customer Center · Layanan |
| Keuangan | Invoice Center · Financial Center (isi & urutan **tidak diubah**) |
| Jaringan | Mikrotik Control · Infra & Mapping · OLT & ONU (+ Modem Viewer) |
| Operasional | Teknisi & Instalasi · Kolektor · Kasir Kantor · Trouble Report · Inventaris Gudang |
| Komunikasi | WhatsApp (6 item) · Push Notification (+ Broadcast Notif) |
| SDM & Konten | SDM & Payroll · CMS & Branding · File Manager |
| Sistem & Akses | Pengguna & Role · Monitoring & Observability · Administration & Access · System Configuration · Security & Protection · Backup & Recovery · Notification & Integration |

Isi kategori sistem (dari pekerjaan sebelumnya): lihat tabel mapping di bawah.

## Mapping perubahan penempatan
| Menu | Route | Lama | Baru |
|---|---|---|---|
| Layanan (Paket, Coverage, Mutasi) | /admin/layanan/*, /admin/mutasi | section Layanan | Pelanggan |
| WhatsApp Config, Broadcast Penagihan | /admin/billing/whatsapp-settings, /admin/whatsapp/billing-broadcast | link lepas di Customer Mgmt | Komunikasi → WhatsApp |
| Config WA Bot, Smart Inbox, Auto-Reply, Panduan | /admin/network/whatsapp-*, /admin/bot-replies, /admin/settings/whatsapp-help | AI & Automation | Komunikasi → WhatsApp |
| Broadcast Notif | /admin/broadcast | Extra Tools | Komunikasi → Push Notification |
| Modem Viewer | /admin/modem-proxy | Extra Tools | Jaringan → OLT & ONU |
| Trouble Report, Inventaris Gudang | /admin/trouble, /admin/inventory | Extra Tools | Operasional |
| Kasir Kantor | /admin/cashiers | section sendiri | Operasional |
| File Manager | /admin/file-manager | Extra Tools | SDM & Konten |
| Akun Agen, Registrasi Agen, Harga Voucher Agen, Semua Pengguna | /admin/users, /admin/agents, … | User Management | Sistem & Akses → Pengguna & Role |
| Akun Kasir / Kolektor / Teknisi | /admin/cashiers, /admin/collectors, /admin/technicians | User Management (duplikat) | **dihapus dari sini**, tetap ada di Operasional |
| Backup & Restore Mikrotik | /admin/mikrotik/backup | "Backup & Restore" | diganti nama **Backup Router** (membedakan dari Backup & Restore sistem) |
| Item Monitoring/Admin/Config/Security/Backup/Integration | lihat tabel di bawah | Advanced Settings dkk | Sistem & Akses |

Kategori sistem: Monitoring & Observability (Overview Dashboard, Activity Logs, System Logs, Security Events, Server Monitoring, Login History) · Administration & Access (Akun & Permission NOC, Kelola Admin, Authentication & OAuth) · System Configuration (General Configuration, Cache Manager, System Update) · Security & Protection (Keamanan & Log) · Backup & Recovery (Backup & Restore) · Notification & Integration (Firebase FCM Management, APK Builder). "Advanced Settings" hanyalah parent tanpa route, jadi tidak ada halaman yang hilang.

Penamaan: "Olt Center" → "OLT & ONU", "Collector Services" → "Kolektor", "Manajemen Kasir" → "Kasir Kantor", "Manajemen Layanan" → "Layanan". Label lain tetap memakai kunci i18n yang ada.

## Desain
- Section label 0,66 rem, huruf kapital, abu halus; jarak antar section dikurangi; tinggi baris parent ≈ 34 px.
- Semua ikon outline satu warna netral (`--nav-icon`); aksen indigo hanya untuk item aktif. Gradient pada logo dan bayangan dihapus. Ikon berwarna per-menu (`text-*`) tidak dipakai lagi, termasuk di Invoice Center & Financial Center (isi menu tidak berubah, hanya gaya ikon disamakan).
- Parent berisi halaman aktif: teks tegas + ikon aksen (tanpa blok warna). Submenu aktif: latar halus + bar aksen 2 px. Link langsung aktif: latar halus + bar aksen 3 px.
- Teks menu `nowrap` + ellipsis; area scroll `overflow-x: hidden`; footer "Keluar Server" tetap di luar area scroll.

## Implementasi
Menu kini dideklarasikan sebagai data (`NAV`) di bagian atas template dan dirender oleh dua fungsi kecil. Markup keluaran memakai class lama (`nav-heading`, `ul.nav-list`, `collapse`, `submenu-premium`, `submenu-link`, `nav-count-pill`), sehingga `persistent-nav.js` (active detection, quick filter, command palette, breadcrumb) tidak perlu diubah. Penanda ID unik desktop/mobile memakai regex `(sub[A-Za-z]+)ID(?=")` (sebelumnya `/ID/g` yang rawan memotong teks berisi "ID"). Status buka/aktif parent dihitung otomatis dari halaman anak (memperbaiki bug lama: halaman Auto-Reply Bot tidak membuka parent-nya).

Permission tetap: `canAccessOAuthManagement`, `canAccessBackupRestore` (parent Backup & Recovery ikut hilang bila tidak diizinkan), `canAccessApkBuilder`. Badge: Customer Center & Persetujuan (`pendingApprovalCount`), Invoice Center & Verifikasi Bayar (`pendingVerificationCount`), Layanan & Mutasi (`pendingMutasiCount`).

## File diubah
- `views/admin/partials/sidebar.ejs` (satu-satunya file kode). Tidak ada perubahan route, controller, permission, DB, locale, maupun JS.

## Hasil pengujian (render EJS offline + Browser pane; aplikasi tidak dijalankan)
- Himpunan href sidebar **identik** dengan HEAD (0 hilang, 0 bertambah) dan **tidak ada href ganda** lagi.
- 36 page key di-render: link aktif benar dan parent yang tepat terbuka (termasuk link langsung Dashboard/Kasir/Trouble/Inventaris/File Manager).
- Flag permission `false` → OAuth, Backup (+parent), APK Builder hilang. Badge muncul sesuai hitungan (9 pill pada skenario uji).
- Desktop & offcanvas: tanpa overflow horizontal, scroll internal berjalan, tombol Keluar Server selalu terlihat, ID elemen unik, expand/collapse buka-tutup benar.
- **Belum diuji:** aplikasi sungguhan (klik tiap halaman, direct URL via `persistent-nav.js`, quick-filter & Ctrl+K dengan data nyata), mode gelap secara visual, tablet 768 px.

## Belum dikategorikan
Tidak ada. Catatan: APK Builder (Notification & Integration) dan Modem Viewer (OLT & ONU) adalah penempatan berdasarkan fungsi; mudah dipindah bila tidak sesuai.
