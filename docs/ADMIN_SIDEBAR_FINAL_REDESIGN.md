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

## Belum dikerjakan / belum diverifikasi

- **Mode sidebar collapsed (ikon + tooltip) tidak ada di implementasi existing.** Menambahkannya menyentuh layout konten & JS global, jadi tidak dikerjakan tanpa persetujuan. Bisa dijadikan tugas terpisah.
- Belum diuji di aplikasi nyata dengan login/permission sungguhan; dark mode baru dicek nilai warnanya.
