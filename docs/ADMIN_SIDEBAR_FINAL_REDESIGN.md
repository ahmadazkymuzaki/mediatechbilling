# Admin Sidebar — Final Redesign (Premium Enterprise SaaS)

Menggantikan pendekatan "warna per kategori" di `ADMIN_SIDEBAR_VISUAL_ENHANCEMENT.md`. Perubahan hanya CSS di `views/admin/partials/sidebar.ejs` (blok `<style>`) — markup, NAV data, route, permission, deteksi aktif, expand/collapse, quick filter dan `persistent-nav.js` tidak diubah. Sistem tone/kelas `tone-*` dihapus.

## Sebelum / Sesudah (viewport 800×640, Invoice Center aktif)

| Sebelum redesign pertama | Final |
|---|---|
| ![sebelum](assets/sidebar-before.png) | ![final](assets/sidebar-final.png) |

(Iterasi menengah "warna per kategori": `assets/sidebar-after.png`.)

## Keputusan desain

- **Ikon satu warna:** default slate `#64748b`; hover & aktif brand `#4263D8`. Tidak ada warna per kategori.
- **Section label:** 10.2px, uppercase, semibold, slate muted `#6b7a90` (kontras ≈4.6:1), letter-spacing ringan; titik dekoratif dihapus.
- **Tiga level hierarki:**
  1. Label seksi (kecil, uppercase, muted).
  2. Menu utama: 13.1px, tinggi 36px, ikon 18px, chevron subtle 10px (opacity .45, berputar saat terbuka).
  3. Submenu: 12.5px, tinggi 30px, indentasi tetap, garis panduan tipis; teks lebih ringan (slate).
- **Active state:** soft blue `#eaf0fd`, teks navy/biru, semibold, ikon brand. Link langsung: indikator 3px di kiri. Parent berisi halaman aktif: soft blue + teks semibold. Submenu aktif: tint + indikator 2px di garis panduan. Tanpa ungu.
- **Kompak:** header brand 60→52px (logo 30px, judul 16px, subtitle 10px, divider tipis); search 34→32px; heading padding diperkecil; footer/logout lebih tipis; lebar sidebar 272→264px.
- **Brand:** `#4263D8` untuk logo, fokus search, ikon aktif. Dark mode: varian terang (`#7C9BF0`).
- Catatan ukuran: `body` memakai `zoom:.75`, jadi nilai CSS di atas tampil ≈75% dalam piksel layar.

## Pengujian (harness offline)

- Desktop/tablet 800px: tidak ada overflow horizontal di scroller; label tidak terpotong.
- Offcanvas mobile 375px: tidak ada overflow; ukuran font menu sama dengan desktop (13.1px); scroll normal.
- Dark mode: warna ikon/teks beralih ke token dark.
- Render semua `views/admin/**`: 138 OK, 4 gagal (pre-existing, include hilang).

## Mode collapsed (ditambahkan)

- Tombol bulat kecil di tepi kanan atas sidebar (`#sbToggle`) mengciutkan sidebar dari 264px menjadi 64px (ikon saja); klik lagi untuk melebarkan.
- Preferensi disimpan di `localStorage` (`mtbSidebarCollapsed`) dan diterapkan sebelum sidebar dirender (tanpa kedip).
- Lebar konten dan topbar otomatis menyesuaikan karena semuanya memakai `--sidebar-w` (di-override oleh `html.sb-collapsed`).
- Heading seksi menjadi garis pemisah tipis; badge hitungan menjadi titik merah kecil; submenu disembunyikan.
- Tooltip (nama menu) muncul saat hover/fokus pada setiap ikon, termasuk Keluar. Posisi dikompensasi terhadap `body{zoom:.75}`.
- Klik menu induk yang punya submenu saat collapsed akan melebarkan sidebar dan membuka submenu itu; link langsung tetap langsung berpindah halaman.
- Hanya aktif di layar ≥768px; mobile (offcanvas) tidak berubah dan tombol disembunyikan.
- Logika tambahan: blok `<script>` kecil di `sidebar.ejs` (tanpa dependensi baru). Pencarian menu disembunyikan saat collapsed (palet perintah Ctrl+K tetap ada).

![collapsed](assets/sidebar-collapsed.png)

(Screenshot diambil saat transisi lebar masih berjalan di pane pratinjau.)

## Verifikasi mode collapsed (harness offline)

- Toggle mengubah `--sidebar-w` menjadi 64px pada sidebar, main, dan topbar; preferensi tersimpan dan terbaca saat muat ulang.
- Tooltip tampil dengan jarak 10px dari ikon dan sejajar vertikal.
- Klik parent saat collapsed melebarkan sidebar dan membuka submenu.
- Tidak ada overflow horizontal pada scroller maupun dokumen.

## Belum diverifikasi

- Belum diuji di aplikasi nyata (PJAX/navigasi antarhalaman dengan sesi login nyata).
- Dark mode baru dicek nilai warnanya.

---

# Iterasi 3 — Accordion tunggal & refinement hierarki

## Audit (sebelum perubahan)

- Sidebar tunggal di `views/admin/partials/sidebar.ejs` (desktop + offcanvas mobile dari satu `menuContent`), navigasi PJAX di `public/js/persistent-nav.js`.
- `updateSidebarActiveState()` sudah mendeteksi route aktif (Direct URL, refresh, Back/Forward via `popstate`), tetapi hanya **menambah** `show` pada parent aktif dan tidak pernah menutup parent lain, sehingga beberapa parent bisa terbuka bersamaan.
- Server juga bisa merender lebih dari satu parent `show` jika satu `page` muncul di beberapa parent.

## Sebelum / Sesudah (viewport 800×640, kondisi yang sama: Layanan aktif)

| Sebelum (Customer & Layanan terbuka bersamaan) | Sesudah (hanya Layanan) |
|---|---|
| ![sebelum](assets/sidebar-accordion-before.png) | ![sesudah](assets/sidebar-accordion-after.png) |

## Arsitektur accordion (satu sumber kebenaran)

1. **Interaksi pengguna** (`sidebar.ejs`, script kecil yang sudah ada): listener global `show.bs.collapse` mencatat parent yang diminta terakhir (`data-opening`) dan langsung menutup parent lain; `shown.bs.collapse` memastikan konvergensi saat ada klik beruntun (yang terakhir diminta menang). Berlaku untuk **semua** kategori, desktop dan mobile. Tidak ada state per kategori.
2. **Navigasi / URL** (`persistent-nav.js`): `syncSidebarAccordion(root, parentAktif)` membuka parent dari link aktif dan menutup semua yang lain; link langsung tanpa parent menutup semua. Dipakai oleh klik link, Back/Forward, Direct URL, refresh. Item aktif di-scroll ke area terlihat bila berada di luar viewport (`keepActiveVisible`).
3. **Render server**: hanya satu parent yang diberi `show` awal.
4. **Pencarian menu**: saat mengetik, hasil cocok boleh terbuka bersamaan (perlu untuk hasil pencarian); saat dikosongkan, sidebar kembali ke parent halaman aktif (`mtbSyncSidebarAccordion`).
5. Klik parent tertutup = buka; klik parent terbuka = tutup; klik submenu = navigasi PJAX seperti sebelumnya.

## Hierarki visual aktif

- **Parent berisi halaman aktif:** background sangat tipis (`rgba(66,99,216,.045)`), teks/ikon lebih tegas (semibold, ikon biru), chevron muted.
- **Submenu aktif:** soft blue `#eaf0fd`, teks biru, semibold, indikator vertikal 2px, radius 6px.
- **Link langsung aktif:** soft blue penuh + indikator 3px.
- Ukuran: menu utama 40px / 13.4px, submenu 32px / 12.6px, label seksi 10.2px.
- **Footer:** profil (avatar inisial, nama admin, "Administrator") + tombol logout ikon; tetap menempel di bawah (`flex-shrink:0`, scroller `min-height:0`). Saat collapsed: avatar di atas, logout di bawah, tooltip tetap.
- **Scrollbar:** tipis 4px, hanya terlihat saat hover.

## Hasil uji (harness offline, PJAX dengan fetch distub)

| # | Skenario | Hasil |
|---|---|---|
| 1 | Klik Customer Center | hanya Customer terbuka |
| 2–3 | Klik Layanan | Customer tertutup |
| 4–5 | Klik Invoice Center | Layanan tertutup |
| 6–7 | Klik "Halaman Invoices" | Invoice tetap terbuka, item aktif benar |
| 8–9 | Direct URL / refresh | memakai logika yang sama (render server satu parent + `updateSidebarActiveState` saat DOMContentLoaded); diuji lewat navigasi PJAX ke URL yang sama, **bukan reload browser nyata** |
| 10–11 | Klik Financial Center / Arus Kas | Invoice tertutup |
| 12 | Back / Forward | parent & item aktif mengikuti URL |
| 13 | Collapsed | klik parent melebarkan sidebar dan hanya parent itu terbuka |
| + | Klik beruntun cepat (3 parent dalam <200ms) | satu parent terbuka |
| + | Link tanpa parent (Kasir Kantor) | semua parent tertutup |
| + | Mobile offcanvas 375px | satu parent terbuka, tanpa overflow, footer terlihat |

## Belum diverifikasi / catatan

- Belum diuji di aplikasi nyata (reload browser sesungguhnya, sesi login, permission berbeda).
- Setelah pencarian dikosongkan, parent yang dibuka manual sebelum pencarian tidak diingat; sidebar kembali ke parent halaman aktif.
- Dark mode baru dicek nilai warnanya.
