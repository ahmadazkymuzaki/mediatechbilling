# MediaTech ACS Lite

ACS TR-069 ringan untuk manajemen modem/ONU: mesin CWMP (`engine` Node + SQLite), gerbang autentikasi CWMP, dan panel web.
Bisa dipasang di **Ubuntu 22.04+** (server/VM) maupun **CT/LXC Proxmox**.

## Daftar isi
1. [Kebutuhan](#1-kebutuhan)
2. [Siapkan CT Proxmox](#2-siapkan-ct-proxmox)
3. [Pasang 1 Kali Jalan (Cepat)](#3-pasang-1-kali-jalan-cepat)
4. [Menyambungkan ke Billing](#4-menyambungkan-ke-billing)
5. [Arahkan Modem](#5-arahkan-modem)
6. [Fitur Utama Panel](#6-fitur-utama-panel)
7. [Pembaruan (Update)](#7-pembaruan-update)
8. [Cadangan dan Pemulihan](#8-cadangan-dan-pemulihan)
9. [Masalah yang Sering Muncul](#9-masalah-yang-sering-muncul)
10. [Keamanan dan Catatan](#10-keamanan-dan-catatan)

---

## 1. Kebutuhan
- Ubuntu 22.04 atau lebih baru, 64-bit (`x86_64` atau `arm64`), akses `root`
- Akses internet saat memasang (untuk mengunduh paket Ubuntu & Node.js)
- Saran spesifikasi: RAM **512 MB–1 GB** (untuk ±500 modem; **2 GB** untuk 1.500–2.000 modem), disk **8 GB**
- Port kosong: `7547` (modem/CWMP), `7546` dan `7548` (lokal), `7580` (panel HTTPS)
- IP tetap

> **Mesin bawaan (`ACS_ENGINE=node`)** memakai Node.js + SQLite — **tidak membutuhkan MariaDB**, mendukung **Tambah WAN (`AddObject`)**, pembersihan otomatis daftar klien WiFi, dan hemat RAM. Opsi binari lama tetap tersedia dengan `ACS_ENGINE=go`.

---

## 2. Siapkan CT Proxmox
*(Lewati bagian ini bila memakai VM atau server fisik)*

1. Buat CT dari template **Ubuntu 22.04**, *unprivileged*.
2. **Options → Features → nesting**: **aktifkan** (wajib untuk service systemd).
3. **Network**: isi IP statis.
4. Nyalakan CT, lalu masuk lewat **Console** (atau dari Shell node Proxmox jalankan `pct enter <ID-CT>`).

---

## 3. Pasang 1 Kali Jalan (Cepat)

Jalankan perintah berikut sebagai `root` di Console CT. Ganti **`IP_SERVER_BILLING`** dengan IP server Billing Anda *(jika Billing di server yang sama atau belum disambungkan, hapus bagian `BILLING_IP=... `)*:

```bash
apt-get update && apt-get install -y git && \
git clone https://github.com/ahmadazkymuzaki/mediatech-acs.git /opt/mtacs-src && \
cd /opt/mtacs-src && \
ACS_ENGINE=node MODEM_SUBNET=10.0.0.0/8,172.16.0.0/12,192.168.0.0/16,100.64.0.0/10 bash install.sh && \
BILLING_IP=IP_SERVER_BILLING bash buka-panel.sh && \
echo "=== SALIN SERTIFIKAT INI KE BILLING ===" && cat /etc/mtacs-tls/panel.crt
```

> Jika panel juga ingin diakses lewat **IP publik atau domain**, tambahkan di belakang `buka-panel.sh`, contoh:
> `BILLING_IP=192.168.1.10 bash buka-panel.sh 103.x.x.x`

Saat installer berjalan:
1. Isi **username** dan **password admin** (minimal 10 karakter).
2. Masukkan **kunci 2FA** yang tampil ke Google Authenticator (**+ → Masukkan kunci penyiapan → Berdasarkan waktu**). Jangan bagikan kunci ini.
3. Di akhir, semua service harus berstatus `active`, dan isi sertifikat `panel.crt` akan tampil di layar.

Buka panel di **`https://<IP-CT>:7580`** (pada peringatan sertifikat self-signed pilih **Advanced → Proceed**), lalu masuk dengan username, password, dan kode 2FA 6 digit.

### Pilihan instalasi (disimpan di `/etc/mtacs.conf`)

| Variabel | Bawaan | Arti |
|---|---|---|
| `MODEM_SUBNET` | wajib | subnet modem yang boleh mengakses port `7547` |
| `ACS_ENGINE` | `node` | `node` (engine SQLite, disarankan) atau `go` (binari lama + MariaDB) |
| `GATE_PORT` | `7547` | port ACS URL untuk modem |
| `PANEL_PORT` | `7548` | port panel internal (hanya `127.0.0.1`) |

---

## 4. Menyambungkan ke Billing

### Bila Billing di server lain
1. Pastikan `BILLING_IP=<IP-BILLING> bash buka-panel.sh` sudah dijalankan di CT ACS (bisa dijalankan ulang kapan saja).
2. Di **Panel ACS (`https://<IP-CT>:7580`)** → **Administrasi → Integrasi Billing**:
   - Klik **Buat token** lalu salin tokennya *(hanya tampil sekali)*.
   - *(Opsional)* Klik **Izinkan ubah WiFi dan restart** bila ingin pelanggan/admin bisa ubah WiFi & reboot dari Billing.
3. Di **Billing** → **OLT & ONU → ACS Lite → Pengaturan koneksi**:
   - **Alamat panel**: `https://<IP-CT>:7580`
   - **Token**: tempel token dari langkah 2
   - **Sertifikat**: tempel isi `/etc/mtacs-tls/panel.crt` *(jangan pernah menyalin `panel.key`)*
   - Klik **Tes koneksi** → **Simpan** → klik **Sinkronkan**.

### Bila Billing di server yang sama
Gunakan alamat `http://127.0.0.1:7548` dan token dari menu **Integrasi Billing** (tanpa perlu sertifikat).

---

## 5. Arahkan Modem
- **ACS URL di modem**: `http://<IP-CT>:7547/`
- Uji pada **2–3 modem** dulu (idealnya beda merek), pastikan muncul di panel dan bisa Summon / ubah WiFi / reboot, baru pindahkan sisanya.
- Untuk modem lama yang masih mengarah ke **IP publik** (NAT ke CT ini), gunakan menu **Administrasi → URL ACS Modem** untuk memindahkan ke IP lokal secara bertahap (modem yang memakai **domain** otomatis dilindungi dan tidak akan diubah).

---

## 6. Fitur Utama Panel
- **Perangkat & Detail Modem**: info perangkat, RX/TX power, suhu, daftar klien WiFi aktif (`Active=1`), **Summon**, **Ambil info terbaru**, ubah WiFi *(otomatis mengaktifkan WPA2 `11i` saat mengisi password pada WiFi Open)*, dan **Reboot**.
- **Tab WAN**: ubah WAN yang ada maupun **+ Tambah WAN** baru (**PPPoE / DHCP / Bridge** + **VLAN tag/untag** + **Port Binding LAN1–4 & SSID1–4**).
- **URL ACS Modem**: deteksi modem ber-IP publik, proteksi otomatis URL ber-domain, uji 1 modem atau pindah 20 modem sekaligus.
- **Connection Request**: pindai semua modem online untuk cek respon Summon, **Cek & auto-reset 401** otomatis, serta pengaturan massal **Periodic Inform**.
- **Multi-vendor & Parameter Virtual**: kategori vendor, model perangkat, discovery parameter, dan template massal.
- **Autentikasi CWMP**: mode *Terbuka / Amati / Wajib* (HTTP Basic) per perangkat, model, atau vendor.

---

## 7. Pembaruan (Update)
- **Dari panel**: menu **Administrasi → Pembaruan** → klik **Cek pembaruan** → **Perbarui sekarang** *(khusus admin)*.
- **Dari terminal CT**: `mtacs-update`

Updater otomatis mengambil versi terbaru dari GitHub, mencadangkan data, memasang, dan memeriksa service. Bila gagal, versi sebelumnya otomatis dikembalikan.

### Berpindah / Rollback Mesin (`node` ↔ `go`)
```bash
cd /opt/mtacs-src && ACS_ENGINE=node bash install.sh   # pakai mesin Node (SQLite)
cd /opt/mtacs-src && ACS_ENGINE=go bash install.sh     # kembali ke binari Go (MariaDB)
```

---

## 8. Cadangan dan Pemulihan
Setiap pembaruan otomatis membuat cadangan di `/var/backups/mtacs/<tanggal-jam>/`:
- `engine-data/` (database `engine.db` + kunci enkripsi `engine.key`)
- `panel-data/` (akun, 2FA, template, katalog, audit)
- `core.env` (dan `acs.sql` bila memakai mode `go`)

Memulihkan (ganti `TANGGAL`):
```bash
systemctl stop mtacs-panel mtacs-gate mtacs
cp -a /var/backups/mtacs/TANGGAL/engine-data/. /var/lib/mtacs-engine/
cp -a /var/backups/mtacs/TANGGAL/panel-data/. /var/lib/mtacs-panel/
systemctl start mtacs mtacs-gate mtacs-panel
```

---

## 9. Masalah yang Sering Muncul

| Gejala | Penyebab & Solusi |
|---|---|
| `port ... sudah dipakai` | ada aplikasi lain di port `7547`/`7580`; cek `ss -ltnp` |
| Browser `ERR_CONNECTION_REFUSED` di 7580 | `buka-panel.sh` belum dijalankan atau nginx gagal reload |
| `Akun ini belum punya 2FA` | jalankan `mtacs-admin 2fa namauser` di CT |
| Kode 2FA selalu salah | jam server atau ponsel tidak sinkron (`timedatectl`) |
| Summon ditolak `401` | kredensial Connection Request di modem belum kosong; gunakan menu **Connection Request → Cek & auto-reset 401** |
| Service tidak `active` | cek log: `journalctl -u mtacs -u mtacs-gate -u mtacs-panel -e` |
| Update gagal mengambil dari git | cek internet CT: `git -C /opt/mtacs-src pull` |

Perintah harian di CT:
```bash
systemctl is-active mtacs mtacs-gate mtacs-panel mtacs-firewall
journalctl -u mtacs -u mtacs-gate -u mtacs-panel -f
mtacs-admin                # buat / reset admin
mtacs-admin 2fa namauser   # buat / ganti kunci 2FA
mtacs-update               # perbarui dari terminal
```

---

## 10. Keamanan dan Catatan
- Akses panel dari luar wajib **HTTPS + password + 2FA TOTP**; percobaan gagal dikunci per IP.
- Endpoint `/api/integrations/` hanya terbuka dari `127.0.0.1` atau `BILLING_IP` yang didaftarkan.
- **Jangan** membuka port `7546`, `7547`, `7548`, atau `3306` ke internet publik.
- Tombol update di panel menarik isi repositori ini dan menjalankannya sebagai `root`; lindungi akun GitHub dengan 2FA.
