# MediaTech ACS Lite

ACS TR-069 untuk modem/ONU: server ACS (acslite), gerbang CWMP, dan panel web.
Bisa dipasang di **Ubuntu 22.04+** (server atau VM) maupun **CT/LXC Proxmox**.

> Repositori ini **privat**: berisi program `acslite` milik pihak ketiga (tanpa source code). Jangan dipublikasikan.

## Daftar isi
1. [Kebutuhan](#1-kebutuhan)
2. [Siapkan CT Proxmox](#2-siapkan-ct-proxmox) (lewati bila bukan CT)
3. [Ambil dari GitHub](#3-ambil-dari-github)
4. [Pasang](#4-pasang)
5. [Buka panel](#5-buka-panel)
6. [Arahkan modem](#6-arahkan-modem)
7. [Update](#7-update)
8. [Cadangan dan pemulihan](#8-cadangan-dan-pemulihan)
9. [Masalah yang sering muncul](#9-masalah-yang-sering-muncul)
10. [Keamanan dan batasan](#10-keamanan-dan-batasan)

## 1. Kebutuhan
- Ubuntu 22.04 atau lebih baru, 64-bit (x86_64 atau arm64), akses `root`
- Internet saat memasang (paket Ubuntu dan Node.js diunduh)
- Saran: RAM 1 GB, disk 8 GB
- Port kosong: `7547` (modem), `7546` dan `7548` (lokal), `7580` (panel)
- IP tetap

MariaDB dipasang otomatis. Bila server memakai **aaPanel**, MariaDB bawaannya langsung dipakai
dan installer menanyakan password root MariaDB (aaPanel → Databases → root password).

## 2. Siapkan CT Proxmox
1. Buat CT dari template **Ubuntu 22.04**, *unprivileged*.
2. **Options → Features → nesting**: aktifkan (perlu untuk service systemd).
3. **Network**: isi IP tetap.
4. Nyalakan, lalu masuk lewat **Console**. Bila sulit menempel teks, buka **Shell node** Proxmox
   dan jalankan `pct enter <ID-CT>`.

Login `root` dengan password lewat SSH ditolak secara bawaan di Ubuntu. Itu normal; pakai Console.

## 3. Ambil dari GitHub
Cara ini membuat **tombol update** di panel aktif. Semua perintah dijalankan sebagai `root`.

```bash
apt update && apt install -y git openssh-client
ssh-keygen -t ed25519 -f /root/.ssh/mtacs_deploy -N '' -C "acs-$(hostname)"
cat /root/.ssh/mtacs_deploy.pub
```

Salin baris yang muncul, lalu di GitHub buka repositori ini → **Settings → Deploy keys → Add deploy key**.
Tempel, beri nama, dan **jangan centang** "Allow write access".

```bash
git clone -c core.sshCommand="ssh -i /root/.ssh/mtacs_deploy -o IdentitiesOnly=yes" \
  git@github.com:ahmadazkymuzaki/mediatech-acs.git /opt/mtacs-src
```

Saat ditanya soal sidik jari GitHub, cocokkan dengan
`SHA256:+DiY3wvvV6TuJJhbpZisF/zLDA0zPMSvHdkr4UvCOqU` (ED25519), lalu ketik `yes`.

**Tanpa GitHub:** unggah `acs-ubuntu.tar.gz` ke server, lalu
`cd /root && tar --no-same-owner -xzf acs-ubuntu.tar.gz && cd acs-ubuntu`. Tombol update tidak aktif.

## 4. Pasang
```bash
cd /opt/mtacs-src
MODEM_SUBNET=10.0.0.0/8,172.16.0.0/12,192.168.0.0/16,100.64.0.0/10 bash install.sh
```

`MODEM_SUBNET` di atas berarti semua IP lokal. Port modem tertutup untuk internet.

Installer meminta **username** dan **password admin** (minimal 10 karakter), lalu menampilkan **kunci 2FA**.
Di Google Authenticator: **+ → Masukkan kunci penyiapan → Berdasarkan waktu**.
Jangan bagikan atau foto kunci itu.

Di akhir, semua service harus `active`.

| Pilihan | Bawaan | Arti |
|---|---|---|
| `MODEM_SUBNET` | wajib diisi | subnet modem yang boleh masuk |
| `GATE_PORT` | 7547 | port ACS URL di modem |
| `PANEL_PORT` | 7548 | port panel, hanya lokal |

Pilihan disimpan di `/etc/mtacs.conf`, jadi tidak perlu diketik lagi.

### Pindah dari pemasangan paket ke GitHub
Server yang sudah terpasang dari `acs-ubuntu.tar.gz` cukup menjalankan bagian 3, lalu
`cd /opt/mtacs-src && bash install.sh`. Akun, pengaturan, dan data tetap.

## 5. Buka panel
```bash
cd /opt/mtacs-src && bash buka-panel.sh              # lewat IP server ini
cd /opt/mtacs-src && bash buka-panel.sh IP-PUBLIK    # ditambah IP publik
```

Panel terbuka di `https://IP-SERVER:7580`. Sertifikatnya dibuat sendiri, jadi browser memperingatkan:
pilih **Advanced → Proceed**. Login dengan username, password, dan kode 6 digit.

- Akses dari internet: teruskan **hanya** port `7580` di router ke server ini.
- Jalankan ulang `buka-panel.sh` setelah IP server berubah.
- Di aaPanel, izinkan juga port `7580` di tab **Security**.
- Jam server harus benar (`timedatectl`), karena kode 2FA bergantung pada jam. Di CT, jam mengikuti node Proxmox.

Akun lain yang dibuat dari panel perlu kunci 2FA sendiri: `mtacs-admin 2fa namauser`.

### Menyambungkan Billing
**Billing di server yang sama:** alamat `http://127.0.0.1:7548` dan token dari menu **Integrasi Billing**.

**Billing di server lain:**
1. Di server ACS: `cd /opt/mtacs-src && BILLING_IP=IP-SERVER-BILLING bash buka-panel.sh`
2. Salin isi `cat /etc/mtacs-tls/panel.crt` (sertifikat ini bukan rahasia; **jangan** salin `panel.key`).
3. Di Billing, **ACS Lite → Pengaturan koneksi**: alamat `https://IP-ACS:7580`, token, tempel sertifikat,
   lalu **Tes koneksi** dan **Simpan**.

Sertifikat berlaku 825 hari. Bila IP server ACS berubah, sertifikat dibuat ulang dan harus ditempel lagi.

## 6. Arahkan modem
ACS URL di modem: `http://IP-SERVER:7547/`

Coba **2–3 modem** dulu (idealnya beda merek), pastikan muncul di panel dan bisa di-reboot, baru pindahkan sisanya.
Satu modem hanya boleh punya satu ACS.

### Menggantikan GenieACS dengan IP yang sama
1. Pasang ACS Lite dengan IP sementara dan uji beberapa modem.
2. Di jam sepi, **matikan** CT/VM GenieACS (jangan dihapus).
3. Ganti IP ACS Lite menjadi IP GenieACS, lalu jalankan ulang `bash buka-panel.sh`.
4. Pantau jumlah modem online. Bila bermasalah, kembalikan IP dan nyalakan GenieACS.

Riwayat, preset, provision, dan virtual parameter GenieACS tidak ikut pindah.

## 7. Update
**Dari panel:** menu **Administrasi → Pembaruan → Perbarui sekarang** (khusus admin).
**Dari terminal:** `mtacs-update`

Yang dilakukan: mengambil versi terbaru dari GitHub, mencadangkan database dan data panel, memasang,
lalu memeriksa service. Bila pemasangan gagal, versi sebelumnya dipasang kembali.
Layanan berhenti sebentar dan Anda perlu masuk lagi ke panel.

Pengaturan, akun, kunci 2FA, dan data modem tidak berubah.

## 8. Cadangan dan pemulihan
Setiap pembaruan membuat cadangan di `/var/backups/mtacs/<tanggal-jam>/`:
`acs.sql` (database), `core.env`, dan `panel-data/`. Salin berkala ke mesin lain;
isinya rahasia.

Memulihkan (ganti `TANGGAL`):
```bash
systemctl stop mtacs-panel mtacs-gate mtacs
mariadb -uroot mtacs < /var/backups/mtacs/TANGGAL/acs.sql
cp -a /var/backups/mtacs/TANGGAL/panel-data/. /var/lib/mtacs-panel/
systemctl start mtacs mtacs-gate mtacs-panel
```

## 9. Masalah yang sering muncul
| Gejala | Penyebab dan jalan keluar |
|---|---|
| `tar: Cannot change ownership` | pakai `tar --no-same-owner` |
| `port ... sudah dipakai` | ada ACS/aplikasi lain; cek `ss -ltnp`, atau ganti `GATE_PORT` |
| Browser `ERR_CONNECTION_REFUSED` di 7580 | `buka-panel.sh` belum dijalankan atau gagal |
| nginx `mkdir() ... failed` | konfigurasi situs **lain** merujuk folder yang hilang; buat foldernya |
| `Akun ini belum punya 2FA` | `mtacs-admin 2fa namauser` |
| Kode 2FA selalu salah | jam server atau ponsel tidak tepat |
| Service tidak `active` | `journalctl -u mtacs -u mtacs-gate -u mtacs-panel -e` |
| Update gagal mengambil dari git | cek internet dan deploy key: `git -C /opt/mtacs-src pull` |

Perintah harian:
```bash
systemctl is-active mtacs mtacs-gate mtacs-panel mtacs-firewall
journalctl -u mtacs -u mtacs-gate -u mtacs-panel -f
mtacs-admin                # buat/reset admin
mtacs-admin 2fa namauser   # buat/ganti kunci 2FA
mtacs-update               # ambil versi terbaru
```

Mematikan tanpa menghapus data:
```bash
systemctl disable --now mtacs-update.path mtacs-panel mtacs-gate mtacs mtacs-firewall
```

## 10. Keamanan dan batasan
- Panel dari luar: HTTPS, password, dan 2FA; percobaan gagal dikunci per alamat IP.
- API untuk Billing hanya bisa diakses dari server itu sendiri, atau dari satu IP `BILLING_IP` bila diisi.
- Jangan buka port `7546`, `7547`, `7548`, atau `3306` ke internet.
- Modem diterima tanpa autentikasi secara bawaan; pembatasnya `MODEM_SUBNET`. Atur di **Autentikasi CWMP** bila perlu.
- Koneksi modem memakai HTTP.
- Tombol update menjalankan isi repositori ini sebagai `root`. Lindungi akun GitHub dengan 2FA dan
  jangan beri akses tulis ke orang yang tidak dipercaya.
- `acslite` adalah program pihak ketiga tanpa source code. Tidak bisa membuat WAN baru.
