# Rencana: ACS Lite mandiri dan pensiun GenieACS

> **Pembaruan 2026-12-10:** kode GenieACS sudah dihapus dari Billing atas keputusan pemilik (termasuk `services/acs/`, `/admin/genieacs`, `/admin/acs`, dan audit migrasi). Fungsi modem di portal, bot, teknisi, pemantau RX, dan isolir WAN **belum tersedia** sampai dibangun di ACS Lite; titik sambungnya `services/modem.js`. Server GenieACS dan tabel database tidak disentuh. Kode lama ada di riwayat git. Bagian di bawah yang menyebut modul GenieACS adalah catatan sejarah.

Status: **audit awal dan rencana**. Belum ada yang dihentikan, dihapus, atau diubah di GenieACS.

## 1. Keputusan yang menentukan: mesin CWMP

Bagian CWMP "ACS Lite" saat ini adalah binari Go **pihak ketiga tanpa kode sumber**. Panel, gerbang, dan integrasi Billing buatan kita; mesinnya bukan. Pencarian teks di binarinya (indikasi kuat, bukan pembacaan kode):

| Kebutuhan spesifikasi | Binari sekarang |
|---|---|
| Inform, Get/SetParameterValues, GetParameterNames, Reboot, Connection Request | ada |
| GetRPCMethods, Download, TransferComplete, FactoryReset, AddObject | **tidak ditemukan** |
| Status tugas yang bisa ditanyakan | **tidak ada** (`GET /api/tasks` ditolak) |
| Rincian fault per tugas | tidak tersedia lewat API |
| Perbaikan bug, TR-181, tuning 1.500 ONU | tidak bisa, tanpa kode sumber |

Akibatnya Billing tidak bisa jujur melaporkan *Completed/Failed*, dan sebagian syarat tidak bisa dipenuhi.

**Rekomendasi: tulis mesin CWMP sendiri** (Node, SQLite/MariaDB), menggantikan binari. Ini pekerjaan terbesar dalam rencana. Mesin lama tetap dipakai sampai yang baru lulus uji pada modem asli.

## 2. Ketergantungan Billing pada GenieACS

Memutus GenieACS berarti memindahkan semua ini, bukan sekadar menghapus menu:

| Fungsi | Berkas utama |
|---|---|
| Portal pelanggan: info perangkat, ganti WiFi | `routes/customerPortal.js` |
| Portal teknisi | `routes/technicianDashboard.js` |
| Bot WhatsApp dan Telegram | `config/whatsapp*.js`, `config/genieacs-commands.js`, `config/telegramCommands.js` |
| Pemantau RX power dan perangkat offline | `config/rxPowerMonitor.js`, `config/intervalManager.js` |
| **Isolir dan buka isolir** | `config/serviceSuspension.js` |
| Tag pelanggan, tambah WAN | `config/customerTag.js`, `config/addWAN.js` |
| Halaman admin ACS, mapping, NOC, laporan gangguan | `routes/adminAcs.js`, `adminGenieacs.js`, `adminMappingNew.js`, `noc.js`, `troubleReport.js` |

### Risiko isolir (harus ditangani lebih dulu)

Selain mengganti profil PPPoE di MikroTik, isolir juga **mematikan WAN di modem lewat GenieACS**, dan pembayaran menyalakannya kembali. Bila GenieACS dimatikan saat ada pelanggan terisolir, WAN modemnya bisa **tetap mati setelah membayar**. Isolir MikroTik sendiri tidak bergantung pada GenieACS.

Usul: lepaskan langkah modem itu dari isolir (MikroTik sudah cukup), setelah semua pelanggan yang sedang terisolir dipulihkan atau dipastikan WAN-nya aktif. Ini mengubah logika bisnis, jadi butuh persetujuan Anda.

## 3. Data di GenieACS

605 perangkat (128 aktif 24 jam; Billing punya 422 pelanggan), 3 preset, 3 provision, 19 virtual parameter, 0 berkas firmware. Antrean tugas dan fault belum diperiksa. Jumlah "1.500 ONU" belum terlihat di data.

Virtual parameter berisi password (PPPoE, WiFi, superadmin modem). Yang berupa password **tidak** disarankan diimpor.

## 4. Celah terhadap spesifikasi

| Bagian | Sudah ada | Belum |
|---|---|---|
| Perangkat, kategori, model, registry parameter, template, kendala, audit, dashboard | panel | status database/worker, pemrosesan parameter |
| Autentikasi | mode per perangkat/model/vendor, audit | Digest, Connection Request auth, rotasi |
| Migration Manager | audit kredensial | impor inventaris, status per ONU, gelombang pilot |
| Billing | mapping, info perangkat | ganti SSID/password, reboot, pantau tugas |
| Git/GitHub, Update, Version History, System Settings | - | semua |
| HTTPS, enkripsi kredensial, uji beban 1.500 | contoh nginx | semua |

## 5. Tahapan (tiap tahap bisa dibatalkan)

0. **Audit server** GenieACS: jalankan skrip di bawah.
1. **Mesin CWMP sendiri** + antrean tugas bersatus. Diuji dengan simulator lalu modem lab, di port terpisah.
   - *Kode dan uji simulator selesai* ([engine/README.md](engine/README.md)). Uji modem lab belum; binari lama masih dipakai.
2. **Migration Manager**: impor inventaris (lewat NBI, bukan salin MongoDB), status per ONU.
3. **Billing**: WiFi, reboot, pantau tugas; lalu pindahkan portal, bot, dan pemantau satu per satu. Isolir ditangani di sini.
4. **Pilot 10–20 ONU**, kemudian bertahap per model.
5. **Operasional**: update/rollback, HTTPS, backup, uji beban.
6. **Pensiun GenieACS** setelah uji terima dan persetujuan Anda. Backup disimpan selama masa retensi.

Catatan keamanan untuk bagian Git: panel sebaiknya hanya *menarik* update. *Push* dari server produksi berarti menyimpan kredensial tulis GitHub di server.

