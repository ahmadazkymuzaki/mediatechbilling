# Admin Sidebar — Visual Enhancement

Perubahan murni visual pada `views/admin/partials/sidebar.ejs` (CSS + atribut kelas). Struktur navigasi, route, permission, deteksi halaman aktif, expand/collapse, dan `persistent-nav.js` tidak diubah.

## Sebelum / Sesudah

| Sebelum | Sesudah |
|---|---|
| ![sebelum](assets/sidebar-before.png) | ![sesudah](assets/sidebar-after.png) |

(State sama: Invoice Center aktif pada submenu pertama.)

## Sistem warna (design token)

Token RGB per domain di `:root` / `[data-theme]` (varian light & dark). Satu variabel `--tone-rgb` per item dipakai untuk ikon, penanda aktif, garis submenu, dan tint hover/aktif (`rgba(var(--tone-rgb), .07/.12)`).

| Domain | Kelas | Warna (light) | Dipakai pada |
|---|---|---|---|
| Brand / Dashboard | `tone-brand` | #4263D8 | Dashboard, logo, fokus filter |
| Pelanggan | `tone-customer` | #4774D9 | Customer Center |
| Layanan / Komunikasi | `tone-services` | #0891B2 | Layanan, WhatsApp, Push |
| Keuangan | `tone-finance` | #159B78 | Invoice & Financial Center |
| Jaringan | `tone-network` | #5B5BD6 | Mikrotik, Infra, OLT |
| Operasional / SDM | `tone-ops` | #B47018 | Teknisi, Kolektor, SDM, CMS |
| Monitoring | `tone-monitor` | #8064CC | Monitoring & Observability |
| Keamanan | `tone-security` | #C2415D | Security & Protection |
| Sistem | `tone-slate` | #51627E | Pengguna, Config, Backup, dll |

Warna ditetapkan di data `NAV` (`tone` pada section, opsional override per parent) lalu dirender sebagai kelas `tone-*` pada `<li>` dan heading.

## Perubahan tampilan

- **Ikon:** berwarna sesuai kategori (opacity .88 → 1 saat hover/aktif), library tetap Bootstrap Icons, ukuran seragam.
- **Aktif:** link langsung = tint 12% + teks navy + penanda vertikal 3px; submenu aktif = tint + garis 2px; parent berisi halaman aktif = tint tipis + penanda vertikal redup + teks tebal (beda dari menu biasa).
- **Hover:** tint 7% warna kategori, transisi 0.15s.
- **Heading seksi:** tetap kecil/uppercase, kontras dinaikkan (#94a3b8 → #64748b) + titik kecil berwarna kategori.
- **Submenu:** garis indentasi memakai warna kategori (28%). Chevron berputar (animasi sudah ada).
- **Brand:** biru profesional #4263D8 (sebelumnya indigo #4f46e5).
- **Dark mode:** token versi lebih terang agar kontras terjaga.

## Verifikasi (harness offline)

- Desktop 800–1440px: tidak ada overflow horizontal pada scroller; label tidak terpotong.
- Offcanvas mobile 375px: 25 menu ber-tone, tidak ada overflow, scroll normal.
- Dark mode: warna ikon beralih ke varian terang.
- Rendering `views/admin/**` tetap 138 OK (4 kegagalan sudah ada sebelumnya: missing include).

## Belum diverifikasi

- Belum dicoba di aplikasi nyata dengan sesi login/permission sungguhan.
- Tampilan dark mode belum di-screenshot penuh; hanya diperiksa nilai warna.
