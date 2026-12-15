# Enterprise Digital Signature (PAdES, RFC 3161 TSA, LTV & PSrE) — MediaTech Billing

## 1. Ringkasan Arsitektur

Modul Digital Signature MediaTech Billing mengimplementasikan penandatanganan elektronik PDF berbasis kriptografi standar **ETSI EN 319 142-1 (PAdES)**, **ETSI EN 319 122-1 (CAdES)**, **RFC 3161 (Time-Stamp Protocol)**, **RFC 6960 (OCSP)**, dan **ISO 32000-1/2 (PDF Incremental Updates)**:

- **SubFilter**: `/ETSI.CAdES.detached` (untuk tanda tangan dokumen) dan `/ETSI.RFC3161` (`/Type /DocTimeStamp` untuk PAdES B-LTA).
- **SignedAttributes (Canonical X.690 §11.6 DER SET OF)**:
  - `contentType` (`1.2.840.113549.1.9.3`)
  - `messageDigest` (`1.2.840.113549.1.9.4`)
  - `id-aa-signingCertificateV2` (`1.2.840.113549.1.9.16.2.47` — RFC 5035 `ESSCertIDv2` dengan omit `DEFAULT sha-256`)
  - Menghilangkan `signing-time` dari CMS `SignedAttributes` sesuai **ETSI EN 319 142-1 §5.3 Tabel 1** (waktu klaim dicatat pada PDF Signature Dictionary `/M`).
- **UnsignedAttributes**: `id-aa-signatureTimeStampToken` (`1.2.840.113549.1.9.16.2.14`) dari server RFC 3161 TSA (**PAdES Baseline B-T**).
- **Catalog PDF 1.7 & ETSI Extension**: Menambahkan `/Version /1.7` dan `/Extensions << /ADBE << /BaseVersion /1.7 /ExtensionLevel 8 >> /ESIC << /BaseVersion /1.7 /ExtensionLevel 5 >> >>` pada incremental update `/Root` Catalog sesuai **ETSI EN 319 142-1 Annex A.1** (krusial untuk dokumen PDFKit yang memiliki header dasar `%PDF-1.3`).
- **Long-Term Validation (LTV)**:
  - Penambahan incremental `/DSS` (`Document Security Store`) pada Catalog PDF yang memuat seluruh rantai sertifikat penandatangan + rantai sertifikat TSA hingga Self-Signed Root CA (`/Certs`), bukti pencabutan `/OCSPs` dan/atau `/CRLs` yang diverifikasi untuk setiap tier non-self-signed, serta `/VRI` dengan kunci `SHA-1(rawContentsBytes)` dan `SHA-1(tsaTokenDer)` sesuai **ISO 32000-2 §12.8.4.3** & **ETSI EN 319 142-1 §5.4.2** (**PAdES Baseline B-LT**).
  - Penambahan incremental `/DocTimeStamp` (`/SubFilter /ETSI.RFC3161`) yang mengunci revisi `/DSS` (**PAdES Baseline B-LTA**).

---

## 2. Konfigurasi Environment Variables (`.env`)

Seluruh kredensial sensitif dikelola melalui `config/secretManager.js` (terenkripsi/ter-masking di UI) atau `.env`:

```env
# Aktifkan penandatanganan PDF otomatis untuk Formulir Registrasi & Invoice
PDF_SIGNING_ENABLED=true

# Kunci enkripsi AES-256-GCM untuk penyimpanan keystore PKCS#12 (.p12.enc)
DIGITAL_SIGNATURE_MASTER_KEY=isi_minimal_32_karakter_acak_rahasia

# Passphrase Keystore PKCS#12 Lokal (jika menggunakan sertifikat korporat .p12/.pfx)
PDF_SIGN_P12_PASSPHRASE=

# Endpoint RFC 3161 Time Stamping Authority (TSA)
TSA_ENDPOINT_URL=http://timestamp.digicert.com
TSA_AUTH_PASSWORD=

# Kredensial Integrasi PSrE Komdigi (BSrE / Peruri / PrivyID / VIDA / Tilaka)
PSRE_CLIENT_ID=
PSRE_API_KEY=
PSRE_CLIENT_SECRET=
PSRE_PASSPHRASE=
```

---

## 3. Panduan Integrasi PSrE Komdigi & Sertifikat Resmi

Agar hasil pemeriksaan di **`https://tte.komdigi.go.id/verifyPDF`** menampilkan **`Identitas Penandatangan: Terverifikasi (Valid)`** dan **`Validasi Jangka Panjang (LTV): Mendukung (PAdES B-LT / B-LTA)`**:

1. **Opsi A — Menggunakan API Gateway PSrE Indonesia (BSrE BSSN / Peruri / PrivyID / VIDA / Tilaka)**:
   - Buka `/admin/settings/digital-signature`.
   - Pilih provider PSrE yang telah bekerja sama dengan perusahaan Anda.
   - Masukkan **PSrE API Base URL**, **Client ID / Username**, dan **API Key / Client Secret**.
   - Klik **Test Connection & TSA** untuk memverifikasi konektivitas API dan server TSA.

2. **Opsi B — Mengimpor Sertifikat Korporat / Seal `.p12` / `.pfx` Resmi**:
   - Buka `/admin/settings/digital-signature`.
   - Unggah file `.p12` / `.pfx` resmi beserta passphrase pada panel **Impor Sertifikat Penandatangan**. File akan otomatis dienkripsi dengan **AES-256-GCM** di `data/certs/*.p12.enc`.
   - Unggah sertifikat **Root CA & Intermediate CA** penerbit (mis. Root CA Indonesia / Komdigi & Intermediate PSrE CA) pada panel **Tambah Root / Intermediate CA Tepercaya**.

---

## 4. Keterbatasan Saat Sertifikat Resmi PSrE Belum Tersedia

Selama sertifikat resmi dari PSrE yang berinduk ke **Root CA Indonesia (Komdigi)** belum dipasang, sistem berjalan menggunakan sertifikat lokal `Self-Signed Testing Certificate (Non-PSrE)`:

- **Keaslian & Keutuhan Dokumen**: **Valid** (terdeteksi utuh oleh validator PAdES & Komdigi; setiap perubahan 1 byte pun langsung terdeteksi tidak sah).
- **Tingkat PAdES & Waktu Tanda Tangan (TSA)**: **PAdES Baseline B-T Valid** (menggunakan token RFC 3161 asli dari DigiCert TSA selama server memiliki koneksi internet ke endpoint TSA).
- **Identitas Penandatangan**: Secara jujur ditampilkan **`Tidak Terverifikasi`** karena sertifikat self-signed tidak berinduk ke Root CA Komdigi. Sistem **tidak pernah** memalsukan status terverifikasi untuk sertifikat self-signed.
- **LTV (`B-LT` / `B-LTA`)**: Hanya diklaim apabila sertifikat memiliki rantai CA lengkap beserta bukti pencabutan OCSP/CRL yang valid di dalam `/DSS`.
