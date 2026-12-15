# Forensic Audit Report: PAdES B-T / B-LT / B-LTA & Cross-Validator Comparison (EU DSS, Komdigi, ITTS)

## 1. Ringkasan Eksekutif

Audit forensik dilakukan langsung terhadap byte PDF hasil signing produksi (`FINAL_Invoice_BT_Only.pdf`, `FINAL_Invoice_Production.pdf`, dan `FINAL_Invoice_With_DocTimeStamp_BLTA.pdf`) serta diuji secara terpisah pada **4 verifikator independen**:

1. **OpenSSL 3.5.5** (`cms -cmsout -print`, `cms -verify`, `crl`, `ocsp -respin`)
2. **European Commission EU DSS v6.5.1** (`https://ec.europa.eu/digital-building-blocks/DSS/webapp-demo/validation` — validator referensi resmi **ETSI EN 319 142-1**)
3. **Komdigi** (`https://tte.komdigi.go.id/verifyPDF` / `POST https://cekdokumen.id/api/verification`)
4. **ITTS (`TTE Kampus`)** (`https://tte.itts.ac.id/verifikasi` / `POST https://tte.itts.ac.id/verifikasi/periksa`)

### Temuan Utama
- **Struktur PAdES PDF kita 100% sah menurut ETSI EN 319 142-1**: Validator referensi resmi **EU DSS v6.5.1** mengklasifikasikan ketiga output kita persis sesuai profilnya:
  - `FINAL_Invoice_BT_Only.pdf` → **`PAdES-BASELINE-T`** (`Format Checking: PASSED`, `Cryptographic Verification: PASSED`)
  - `FINAL_Invoice_Production.pdf` → **`PAdES-BASELINE-LT`** (`Format Checking: PASSED`, `DSS_DICTIONARY` & `VRI_DICTIONARY`: 8 cert + 4 OCSP + 4 CRL)
  - `FINAL_Invoice_With_DocTimeStamp_BLTA.pdf` → **`PAdES-BASELINE-LTA`** (`Format Checking: PASSED`, 2 timestamps: `SIGNATURE_TIMESTAMP` + `DOCUMENT_TIMESTAMP` melindungi `/DSS`)
- **Penyebab `Tingkat PAdES: —` dan `Validasi jangka panjang: Tidak ada` pada ITTS (`tte.itts.ac.id/verifikasi`) BUKAN cacat format PAdES/DSS**, melainkan **kebijakan *closed-ecosystem trust gate* di backend ITTS**:
  - `tte.itts.ac.id/verifikasi` adalah portal **TTE Kampus** yang memutus (*short-circuit*) evaluasi `tanda[0]` ketika sertifikat penandatangan tidak diterbitkan oleh **CA Kampus ITTS** (`"rantai": "TIDAK_DIKENAL"`, `"rantaiSertifikat": []`, `"penerbit": null`, `"status": null`, `"tingkat": null`, `"ltv": false`, `"catatan": ["Sertifikat tidak diterbitkan CA Kampus."]`).
  - **Bukti empiris langsung dari respons JSON ITTS sendiri**: Pada file `FINAL_Invoice_With_DocTimeStamp_BLTA.pdf` yang sama, ITTS **berhasil membaca `/DSS` dan `/DocTimeStamp` kita** pada array `stempel[0]` (karena akar `DigiCert Trusted Root G4` dipercaya ITTS sebagai TSA independen) dan mengembalikan:
    ```json
    "stempel": [{
      "waktu": "2026-12-15T13:48:16.000Z",
      "tsa": "DigiCert SHA256 RSA4096 Timestamp Responder 2026 1",
      "akarTsa": "DigiCert Trusted Root G4",
      "keutuhan": true,
      "sah": true,
      "ltv": true,
      "catatan": []
    }]
    ```
    yang tampil di UI ITTS sebagai **`Sah · ... · bukti status tertanam`**.

---

## 2. Audit Forensik Byte PDF & ASN.1 CMS (`FINAL_Invoice_Production.pdf`)

- **PDF Signature Dictionary (`23 0 obj`)**:
  - `/Type /Sig`, `/Filter /Adobe.PPKLite`, `/SubFilter /ETSI.CAdES.detached`
  - `/ByteRange [0 21670 87208 662]` (mencakup seluruh revisi sebelum & sesudah `<Contents>`)
  - `/Contents` kapasitas 32.768 byte (65.536 hex chars), payload CMS DER 9.910 byte
  - `/M (D:20261215195940+07'00')`, `/Name (MEDIATECH DIGITAL)`, `/Reason`, `/Location`, `/ContactInfo`
- **CMS `SignedData` (`openssl cms -cmsout -print`)**:
  - Detached (`eContent: <ABSENT>`), `digestAlgorithms: sha256 (2.16.840.1.101.3.4.2.1)` parameter `<ABSENT>` (RFC 5754 §2)
  - **`signedAttrs`** (canonical X.690 §11.6 DER `SET OF`):
    - `contentType` (`1.2.840.113549.1.9.3`) = `pkcs7-data` (`1.2.840.113549.1.7.1`)
    - `messageDigest` (`1.2.840.113549.1.9.4`) = 32-byte SHA-256 atas `ByteRange`
    - `id-smime-aa-signingCertificateV2` (`1.2.840.113549.1.9.16.2.47`) = RFC 5035 `ESSCertIDv2` (`certHash` SHA-256 + `IssuerSerial` cocok dengan sertifikat penandatangan)
    - Tanpa atribut terlarang `signingTime` (`1.2.840.113549.1.9.5`) sesuai ETSI EN 319 142-1 §5.3
  - **`unsignedAttrs`**:
    - `id-smime-aa-timeStampToken` (`1.2.840.113549.1.9.16.2.14`) berisi token RFC 3161 `TSTInfo` dari `DigiCert SHA256 RSA4096 Timestamp Responder 2026 1` dengan `messageImprint = SHA-256(SignerInfo.signature)`
- **Incremental Catalog & `/DSS` (`3 0 obj` & `44 0 obj`)**:
  - `/Version /1.7`, `/Extensions << /ADBE << /BaseVersion /1.7 /ExtensionLevel 8 >> /ESIC << /BaseVersion /1.7 /ExtensionLevel 5 >> >>`
  - `/DSS 44 0 R`: `/Certs` (8 sertifikat: 3-tier Signer + 2 Delegated OCSP Responders + 3-tier DigiCert TSA), `/OCSPs` (4 respons RFC 6960), `/CRLs` (4 CRL X.509v2), `/VRI` (2 entri: SHA-1 penuh `/Contents` + SHA-1 token TSA dengan `/TU`, `/Cert`, `/OCSP`, `/CRL`)
- **Incremental Archival `/DocTimeStamp` (Mode B-LTA)**:
  - `/Type /DocTimeStamp`, `/Filter /Adobe.PPKLite`, `/SubFilter /ETSI.RFC3161` (tanpa `/M`, `/Name`, `/Reason`, `/Location` sesuai ETSI EN 319 142-1 §5.4.3)
  - `ByteRange` mengunci revisi PDF sebelumnya termasuk seluruh objek `/DSS` (`coversDss: true`)

---

## 3. Tabel Perbandingan Hasil Validasi Independen

| Aspek | **EU DSS v6.5.1 (Resmi ETSI)** | **Komdigi (`verifyPDF` / `cekdokumen.id`)** | **ITTS (`tte.itts.ac.id/verifikasi`)** |
|---|---|---|---|
| **B-T (`FINAL_Invoice_BT_Only.pdf`)** | **`PAdES-BASELINE-T`** (`Format Checking: PASSED`, `Cryptographic Verification: PASSED`, 1 `SIGNATURE_TIMESTAMP`) | Keaslian **ASLI**, Waktu **VALID**, LTV Kuning (`LTV_B_T`) | Keutuhan **Utuh**, TSA **Terdeteksi**, `tingkat: null` (`—`), `ltv: false` (*non-CA Kampus*) |
| **B-LT (`FINAL_Invoice_Production.pdf`)** | **`PAdES-BASELINE-LT`** (`Format Checking: PASSED`, `DSS_DICTIONARY` & `VRI_DICTIONARY`: 4 OCSP + 4 CRL) | Keaslian **ASLI**, Waktu **VALID**, **LTV HIJAU / AKTIF (`LTV_B_LTA`, `CRL_IN_DSS` + `OCSP_IN_DSS_IMPLEMENTED`)**, 1 kartu bersih | Keutuhan **Utuh**, `revisiSesudah: 1 (DIIZINKAN)`, TSA **Terdeteksi**, `tingkat: null` (`—`), `ltv: false` (*"Sertifikat tidak diterbitkan CA Kampus."*) |
| **B-LTA (`FINAL_Invoice_With_DocTimeStamp_BLTA.pdf`)** | **`PAdES-BASELINE-LTA`** (`Format Checking: PASSED`, 2 timestamps: `SIGNATURE_TIMESTAMP` + `DOCUMENT_TIMESTAMP` melindungi `/DSS`) | Signer 0: **LTV HIJAU** (`LTV_B_LTA`); Signer 1 (`/DocTimeStamp`): tampil sebagai kartu ke-2 dengan LTV kuning (`LTV_B`) | `tanda[0]`: Utuh, `revisiSesudah: 2 (DIIZINKAN)`, `tingkat: null` (*non-CA Kampus*); **`stempel[0]` (`/DocTimeStamp`): `sah: true, keutuhan: true, ltv: true` (`bukti status tertanam`)** |
| **Trust Chain / Identitas** | `INDETERMINATE / NO_CERTIFICATE_CHAIN_FOUND` (CA lokal bukan EU Trusted List) | `UNTRUSTED` / Merah (bukan PSrE Komdigi) | `TIDAK_DIKENAL` (bukan CA Kampus ITTS) |
