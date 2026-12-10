# Rancangan: autentikasi CWMP dan migrasi dari GenieACS lama

Status: **tahap A dan B sudah dibangun**; C (uji modem) dan D (rotasi) belum. GenieACS lama tidak disentuh. Cara pakai ada di bagian 6.

## 1. Temuan

**ACS Lite saat ini tidak memeriksa autentikasi.** POST kosong tanpa kredensial dan dengan kredensial asal sama-sama dijawab `204`. Gerbang `cwmp-gate.js` hanya meneruskan. Jadi ONU dengan konfigurasi autentikasi lama apa pun sudah bisa terhubung; yang belum ada adalah verifikasi.

**GenieACS lama** (audit hanya-baca, 605 perangkat, 29 model):

| Hal | Hasil |
|---|---|
| Aktif 24 jam terakhir | 128 |
| Punya cabang `ManagementServer` di data | 412 (semuanya TR-098), 193 tidak |
| Username ONU→ACS terbaca | 46 perangkat, semuanya username yang sama |
| Username ONU→ACS **Unknown** | 559 |
| Provision yang menulis kredensial | hanya `ConnectionRequestUsername/Password` (arah ACS→ONU) |
| Provision yang mengubah username/password ONU→ACS atau URL | tidak ada |

- Menurut standar TR-069, password dibaca dari perangkat sebagai string kosong. Sebagian data GenieACS ternyata berisi nilai; nilai itu tidak dibaca atau disalin oleh audit ini.
- Apakah GenieACS **mewajibkan** autentikasi ditentukan oleh `cwmp.auth` (Admin → Config), yang tidak bisa dibaca lewat NBI. **Perlu dicek di UI GenieACS.** Bila tidak ada, GenieACS menerima semua perangkat.

## 2. Hal yang membatasi syarat "tanpa mengubah konfigurasi ONU"

ONU memanggil alamat ACS yang tersimpan di dalamnya. Tanpa mengubah ONU, ACS Lite harus **mengambil alih alamat dan port yang sama** dengan GenieACS. Bila alamatnya beda, URL ACS di setiap ONU harus diubah. Alamat itu hanya terbaca pada 9 perangkat, jadi perlu dikonfirmasi.

## 3. Rancangan

Semua di `cwmp-gate.js` dan panel (kode kita); binari acslite tidak diubah.

**Mode, bisa diatur per perangkat, model, vendor, atau bawaan** (prioritas dalam urutan itu):

| Mode | Perilaku |
|---|---|
| Terbuka (bawaan) | tidak meminta autentikasi; untuk ONU tanpa HTTP auth |
| Amati | meminta Basic sekali, mencatat apakah ONU mengirim username; ditolak pun tetap diterima pada percobaan berikutnya |
| Wajib | hanya kredensial terverifikasi yang diterima |

- **Kredensial yang tidak diketahui** tetap `Unknown`. Admin bisa memasukkannya, atau menyetujui kredensial yang dikirim ONU saat mode Amati.
- **Penyimpanan:** hanya hash (scrypt) untuk Basic. Digest, bila ada model yang membutuhkan, menyimpan HA1. Tidak ada password polos.
- **Log:** serial, model, username, berhasil/gagal, waktu. Tanpa password. Percobaan gagal dibatasi.
- **TR-098 dan TR-181:** parameter `ManagementServer` dari kedua akar dikenali.
- **Rotasi** (paling akhir, manual per perangkat): terima kredensial lama dan baru, tulis yang baru ke ONU, tunggu Inform dengan yang baru, baru cabut yang lama. Tidak ada perubahan otomatis.

**Batas:** Basic lewat HTTP mengirim password tanpa enkripsi. Bila ONU mencapai ACS lewat internet, perlu HTTPS atau pembatasan sumber di firewall.

## 4. Tahapan

- **A.** Halaman *Legacy ACS Migration Audit*: pengelompokan per model dan status kredensial (hanya baca).
- **B.** Mode Terbuka/Amati/Wajib, penyimpanan kredensial, log.
- **C.** Uji pada modem lab dan beberapa model; Connection Request.
- **D.** Rotasi kredensial.

## 5. Syarat sebelum GenieACS lama dihentikan

- [ ] `cwmp.auth` sudah diperiksa
- [ ] Kredensial diaudit; sisanya ditandai Unknown
- [ ] Endpoint ACS Lite siap di alamat yang akan dipakai ONU
- [ ] Beberapa model ONU lulus uji (saat ini baru SIGMA F663NV9)
- [ ] Inform berhasil
- [ ] Connection Request diuji bila didukung
- [ ] Rollback diuji: hentikan gerbang ACS Lite, nyalakan lagi GenieACS di alamat yang sama (data GenieACS tidak diubah)

## 6. Cara pakai

- **Audit (A):** Billing → Jaringan → OLT & ONU → ACS Lite → *Legacy ACS Migration Audit* (admin). Hanya membaca GenieACS; password tidak diminta.
- **Mode (B):** panel ACS Lite → Administrasi → *Autentikasi CWMP* (admin). Tanpa aturan, perilaku sama seperti sebelumnya.
- **Urutan yang disarankan:** *Amati* pada satu perangkat uji → tunggu Inform → *Setujui* kredensialnya atau isi manual → *Uji kredensial* → baru *Wajib*.
- Gerbang dan panel harus memakai `cwmp.db` yang sama. Bawaannya `panel/data/cwmp.db`. Bila `PANEL_DATA` atau `CWMP_DB` diatur untuk panel, atur juga di lingkungan gerbang (gerbang tidak membaca `.env` panel). Peringatan "Gerbang CWMP tidak terdeteksi" menandakan keduanya tidak tersambung.
- **Darurat** (ONU terkunci): ubah mode ke *Terbuka* atau hapus aturannya; berlaku langsung tanpa restart.

**Batas yang perlu diketahui**
- Hanya HTTP Basic. ONU yang hanya mendukung Digest tercatat di kolom *Autentikasi* sebagai `digest`; Digest belum didukung.
- Diperiksa pada pesan Inform. Pesan lanjutan dipercaya berdasarkan koneksi atau cookie sesi.
- Saat ada mode *Wajib*, Inform yang tidak lazim (serial ganda, komentar XML) ditolak.
- Diuji dengan modem tiruan. Belum diuji pada modem asli.

Uji: `node panel/test-cwmp.js` dan `node panel/test.js`.
