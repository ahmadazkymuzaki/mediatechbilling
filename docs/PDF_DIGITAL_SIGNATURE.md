# Tanda Tangan Digital PDF Formulir Registrasi

PDF formulir registrasi pelanggan ditandatangani secara digital (PAdES, `adbe.pkcs7.detached`, SHA-256)
dengan **sertifikat self-signed** agar tanda tangan terdeteksi oleh verifikator PDF seperti
<https://tte.komdigi.go.id/verifyPDF>.

> Sertifikat self-signed **bukan** sertifikat elektronik tersertifikasi (bukan dari penyelenggara TTE/CA
> terpercaya). Verifikator akan menampilkan bahwa tanda tangan ada dan dokumen tidak berubah, tetapi
> penerbitnya "tidak terpercaya". Ini bukan tanda tangan sah secara hukum.

## Cara kerja
- Kode: `services/pdfSignService.js`, dipanggil dari `services/registrationFormService.js`.
- Versi baru formulir ditandatangani saat dibuat (`createVersion`).
- Arsip lama yang belum bertanda tangan ditandatangani saat diunduh; file arsip di disk tidak diubah.
- Jika penandatanganan gagal, formulir tetap diberikan tanpa tanda tangan (error dicatat di log `[PDF-SIGN]`).
- QR/kode verifikasi billing yang sudah ada tetap dipakai.

## Sertifikat & kunci
- Dibuat otomatis sekali (RSA 2048, berlaku 10 tahun) saat formulir pertama ditandatangani.
- Lokasi: `data/certs/pdf-signing.p12` (PKCS#12). Folder `data/` dan `*.p12` sudah di-ignore git — **jangan di-commit**.
- Nama pada sertifikat (CN/O) = nama perusahaan di pengaturan (`company_header`) saat sertifikat dibuat.
- **Backup folder `data/certs/` secara terpisah.** Jika hilang, sertifikat baru dibuat dan tanda tangan baru
  tidak berasal dari sertifikat yang sama dengan dokumen lama.
- Untuk mengganti sertifikat (mis. ganti nama): hentikan server, hapus `data/certs/pdf-signing.p12`
  (dan `.pass` bila dipakai), jalankan ulang; sertifikat baru dibuat otomatis.

## Environment variable
| Variabel | Fungsi | Default |
|---|---|---|
| `PDF_SIGN_P12_PASSPHRASE` | Passphrase file `.p12` | Jika kosong: dibuat acak dan disimpan di `data/certs/pdf-signing.pass` (izin 0600) |
| `PDF_SIGNING_ENABLED` | `false` untuk mematikan tanda tangan | `true` |

Bila memakai `PDF_SIGN_P12_PASSPHRASE`, set sebelum sertifikat pertama dibuat dan jangan diganti
setelahnya (passphrase harus sama dengan yang dipakai saat membuat `.p12`).

## Verifikasi
1. Unduh formulir registrasi dari halaman Detail Pelanggan.
2. Unggah ke <https://tte.komdigi.go.id/verifyPDF>.
3. Uji lokal (opsional): ekstrak `/Contents` dan `/ByteRange`, lalu
   `openssl cms -verify -inform DER -in sig.der -content content.bin -binary -noverify`.
