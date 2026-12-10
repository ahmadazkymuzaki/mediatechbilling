# ACS MediaTech — paket Ubuntu

Isi: acslite (TR-069), gerbang CWMP, ACS Panel, dan installer.

## Pasang
```bash
tar -xzf acs-ubuntu.tar.gz
cd acs-ubuntu
sudo MODEM_SUBNET=10.20.20.0/24 bash install.sh
```
Installer menanyakan akun admin panel, lalu menampilkan ACS URL untuk modem.

Bila server yang sama menjalankan GenieACS (port 7547): tambahkan `GATE_PORT=7557`.
Jangan arahkan satu modem ke dua ACS.

## Server dengan aaPanel
MariaDB bawaan aaPanel yang sudah jalan langsung dipakai; installer menanyakan password root MariaDB
(aaPanel → Databases → root password).

Subnet modem banyak: isi semua rentang privat, jangan `any`, supaya port ACS tidak terbuka ke internet:
`MODEM_SUBNET=10.0.0.0/8,172.16.0.0/12,192.168.0.0/16,100.64.0.0/10`

## Buka panel
Tanpa domain (paling aman):
```bash
ssh -L 7548:127.0.0.1:7548 user@IP-SERVER
```
lalu buka `http://localhost:7548`.

Dengan domain: jalankan installer dengan `PANEL_DOMAIN=acs.domainanda.com`, lalu pakai `nginx-panel.conf.contoh`.

## Perbarui
Salin paket baru, jalankan `sudo bash install.sh`. Pengaturan, API key, dan data dipertahankan; cadangan otomatis di `/var/backups/mtacs/`.

## Perintah
```bash
sudo mtacs-admin                         # buat/reset admin
systemctl status mtacs mtacs-gate mtacs-panel
journalctl -u mtacs -f
sudo systemctl disable --now mtacs-panel mtacs-gate mtacs mtacs-firewall   # matikan
```

## Batasan
- acslite berupa binary pihak ketiga tanpa source code.
- Modem diterima tanpa autentikasi: pembatasnya hanya `MODEM_SUBNET`.
- Koneksi modem memakai HTTP.
- Tidak bisa membuat WAN baru.
- Belum diuji untuk jumlah modem besar.
