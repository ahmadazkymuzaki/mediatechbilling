# Laporan Audit Keamanan Dependency Tahap 2 — MediaTechBilling

**Tanggal Audit:** 2 Desember 2026  
**Workspace:** `d:\Billing-fix - Copy (3)`  
**Runtime Node.js:** `v24.14.0`  
**Arsitektur:** Node.js + Express 5 + SQLite (`sqlite3`) + WhatsApp Gateway (`@whiskeysockets/baileys`)  
**Snapshot Pra-Upgrade:** `backups/pre-dependency-audit-20261202-074401/` (`package.json`, `package-lock.json`, `settings.json`, `.env`, dan salinan `billing.db` pasca `PRAGMA wal_checkpoint(TRUNCATE)` dengan `integrity_check: ok`).

---

## 1. Ringkasan Eksekutif

Audit dependency tahap kedua berhasil menurunkan total kerentanan `npm audit` dari **57 temuan menjadi 22 temuan (-61,4%)**, dengan **seluruh 6 kerentanan Critical (100%) dan 22 dari 24 kerentanan High (91,7%) terselesaikan** tanpa menggunakan `npm audit fix --force` secara membabi buta dan tanpa merusak fungsionalitas inti aplikasi maupun kontrol keamanan hasil audit Tahap 1.

| Tingkat Keparahan | Sebelum Audit Tahap 2 | Sesudah Audit Tahap 2 | Perubahan |
|---|---:|---:|---:|
| **Critical** | 6 | **0** | **-6 (-100%)** |
| **High** | 24 | **2** | **-22 (-91,7%)** |
| **Moderate** | 24 | **15** | -9 (-37,5%; 3 di antaranya tereklasifikasi ke Low setelah `tar` diperbaiki) |
| **Low** | 3 | **5** | +2 (termasuk 3 paket `sqlite3` toolchain yang turun dari Moderate ke Low) |
| **Total** | **57** | **22** | **-35 (-61,4%)** |

### Status Operasional & Regresi Pasca-Perubahan
- `node --check` seluruh modul JS (`app.js`, `routes/`, `config/`, `services/`, `utils/`, `middleware/`, `controllers/`, `scripts/`): **233 / 233 file valid (0 error)**.
- Security regression suite Tahap 1: **18 / 18 lulus**.
- Uji fungsional & login 6 role (`Admin`, `Collector`, `Cashier`, `Technician`, `Customer`, `Agent`), alur `Invoice & Payment`, pemrosesan media/OCR `sharp@0.35.6`, Baileys `7.0.0`, template broadcast `{total_amount}`, dan modul MikroTik (`node-routeros` dengan patch `!empty` RouterOS v7.18+): **10 / 10 lulus** pada salinan DB terisolasi (catatan: router target `223.25.110.134:8877` tidak dapat dijangkau dari lingkungan uji sehingga mengembalikan error koneksi terkendali `socket hang up` tanpa crash).
- Integritas database produksi `data/billing.db`: **`PRAGMA integrity_check: ok`**, jumlah baris utuh (`422` customers, `1777` invoices, `2` admins, `1149` payments), folder `whatsapp-session/` tetap utuh (`826` file).

---

## 2. Perubahan pada `package.json`

Seluruh perubahan versi dilakukan secara selektif setelah verifikasi kompatibilitas API CommonJS/Node v24:

| Field `package.json` | Sebelum | Sesudah | Keterangan |
|---|---|---|---|
| `dependencies["@whiskeysockets/baileys"]` | `^7.0.0-rc.6` | `^7.0.0` | Upgrade dari `7.0.0-rc.9` ke rilis stabil `7.0.0` (`libsignal` naik ke `6.0.0`, membuang `protobufjs@6.8.8`) |
| `dependencies["firebase-admin"]` | `^13.9.0` | `^13.10.0` | Upgrade minor dalam cabang v13 (menghilangkan dependency `node-forge@1.4.0` sambil menjaga kompatibilitas `services/fcmService.js`) |
| `dependencies["sharp"]` | `0.32.6` | `^0.35.6` | Memperbarui `libvips` (`8.18.8`), `libheif`, dan `librsvg` yang menambal 3 High CVE |
| `overrides["tar"]` | `^7.5.4` | `^8.0.5` | Mengatasi `tar@7.5.11` / `7.5.24` (Critical & High `GHSA-25mm-r35j-6hgm`) pada toolchain `sqlite3` tanpa memaksa upgrade mayor `sqlite3@6` |

> **Catatan uji rollback selama audit:** Kandidat upgrade mayor `archiver@^8.0.0` dan `firebase-admin@^14.5.1` sempat diuji di lingkungan kerja dan **dibatalkan** ke versi kompatibel masing-masing (`^7.0.1` dan `^13.10.0`) karena terbukti mematahkan caller CommonJS aplikasi (`archiver@8.0.0` berpindah ke ESM tanpa default export fungsi `archiver(...)`, sedangkan `firebase-admin@14.5.1` menghapus namespace `admin.credential` dan `admin.messaging()` dari entry default).

---

## 3. Analisis Eksploitabilitas Temuan Prioritas (6 Critical & 24 High Awal)

Evaluasi keterpaparan nyata dilakukan dengan menelusuri pemanggilan paket pada source code MediaTechBilling:

### A. 6 Temuan Critical (Seluruhnya Telah Diselesaikan)

| Paket | Versi Awal -> Akhir | Induk / Rantai Dependency | Advisory Utama | Eksploitabilitas Nyata di MediaTechBilling | Status |
|---|---|---|---|---|---|
| `@whiskeysockets/baileys` | `7.0.0-rc.9` -> `7.0.0` | Direct `[prod]` (`config/whatsapp.js`, dll.) | `GHSA-qvv5-jq5g-4cgg` (spoofing message upsert/hist sync & korupsi app state via `protocolMessage`) | **Dapat dieksploitasi (Remote):** Bot WhatsApp menerima payload `protocolMessage` eksternal secara langsung dari jaringan WhatsApp | **Fixed** |
| `proxy-addr` | `2.0.7` -> `2.0.8` | `express@5.2.1` -> `proxy-addr` | `GHSA-jqcg-44mw-7w3h` (IP spoofing via IPv4-mapped IPv6 pada `trust proxy`) | **Dapat dieksploitasi (Remote):** `app.js` mengaktifkan `app.set('trust proxy', 1)` untuk rate limiter dan audit IP login | **Fixed** |
| `protobufjs` | `6.8.8` (nested `libsignal`) & `7.5.4` -> dihapus (`6.8.8`) & `7.6.6` | `@whiskeysockets/baileys` -> `@whiskeysockets/libsignal-node`; `firebase-admin` / `@google-cloud/vision` -> `google-gax` / `@grpc/proto-loader` | `GHSA-xq3m-2v4x-88gg` (RCE/Prototype Pollution), `GHSA-66ff-xgx4-vchm`, plus 11 advisory DoS/Codegen | **Sebagian terekspos / Risiko tinggi:** `protobufjs@6.8.8` berada di jalur dekripsi/enkripsi pesan Signal Baileys; v7 dipakai untuk gRPC Google SDK | **Fixed** |
| `tar` | `7.5.11` -> `8.0.5` (`overrides`) | `sqlite3@5.1.7` -> `node-gyp` / `cacache` -> `tar` | `GHSA-23hp-3jrh-7fpw` (Critical DoS), `GHSA-r292-9mhp-454m`, `GHSA-8x88-c5mf-7j5w`, `GHSA-vmf3-w455-68vh`, dll. + `GHSA-25mm-r35j-6hgm` | **Tidak terekspos di runtime:** `node_modules/sqlite3/lib/` hanya memuat binding N-API; `tar` hanya digunakan saat instalasi/build fallback paket | **Fixed** |
| `websocket-driver` | `0.7.4` -> `0.8.3` | `firebase-admin` -> `@firebase/database` -> `faye-websocket` | `GHSA-v36f-rjg3-3v46`, `GHSA-xv26-6w52-cph6`, plus 5 advisory DoS/OOM | **Tidak terekspos di runtime:** `services/fcmService.js` hanya memakai `admin.credential.cert()` dan `admin.messaging()`, tidak membuka koneksi Firebase Realtime Database | **Fixed** |
| `cross-spawn` | `7.0.6` -> `7.1.2` | `eslint@9.39.2` `[dev]` | `GHSA-ghv9-86vm-4v8m` (Command injection di Windows pada file `.bat`/`.cmd`) | **Dev-only (tidak aktif di runtime produksi):** Hanya digunakan oleh linter `eslint` | **Fixed** |

### B. 24 Temuan High Awal (22 Diselesaikan, 2 Tersisa Non-Runtime)

1. **Komponen Aktif / Terekspos Input Jaringan atau Upload (Semua Diselesaikan):**
   - `axios` (`1.13.6` -> `1.21.1`): 34 advisory (termasuk SSRF `NO_PROXY` bypass, prototype pollution gadgets, ReDoS cookie, HTTP/2 proxy bypass). Digunakan luas di `app.js`, `config/paymentGateway.js`, `config/genieacs.js`, `config/mikrotik.js`, `config/whatsapp.js`, `services/backupService.js`, dan `midtrans-client`. **Fixed.**
   - `body-parser` (`2.2.2` -> `2.4.0`): DoS trailing bytes pada body terkompresi (`GHSA-27r3-jxmh-p828`). Aktif di `express.json`/`express.urlencoded` di `app.js`. **Fixed.**
   - `multer` (`2.1.1` -> `2.5.0`): 6 advisory DoS upload multipart & `fileFilter` race (`GHSA-72gw-mp4g-v24j`, `GHSA-q7qp-rjg7-q26m`, dll.). Aktif pada upload KTP, file manager, bukti transfer, produk CMS. **Fixed.**
   - `http-proxy-middleware` (`3.0.5` -> `3.0.11`): 4 advisory termasuk remote gateway crash via `Upgrade` + TCP RST (`GHSA-hvp5-3mrg-q5hg`) dan CRLF `fixRequestBody` (`GHSA-gcq2-9pq2-cxqm`). Aktif di `routes/adminAccessPoint.js` dan `routes/adminOlt.js`. **Fixed (tetap di cabang 3.x agar kompatibel dengan opsi callback router AP/OLT).**
   - `mysql2` (`3.16.3` -> `3.26.0`): 2 advisory (auth plugin downgrade ke `mysql_clear_password`, decompression-bomb DoS). Digunakan di `config/mikrotik.js` (mode RADIUS). **Fixed.**
   - `form-data` (`4.0.5` -> `4.0.6` dan nested `2.5.5` -> `2.5.6`): CRLF injection via multipart filename (`GHSA-hmw2-7cc7-3qxx`). Digunakan oleh `services/backupService.js`, `services/mikrotikBackupService.js`, `axios`, `superagent`. **Fixed.**
   - `sharp` (`0.32.6` -> `0.35.6`): 3 High CVE di `libvips`, `libheif`, dan `librsvg`. Digunakan aktif saat OCR scan KTP di `services/ocrService.js` dan pembuatan thumbnail gambar di `@whiskeysockets/baileys`. **Fixed.**
   - `path-to-regexp` (`8.3.0` -> `8.4.2`): ReDoS routing Express (`router@2.2.0` -> `express`). Aktif di seluruh routing Express. **Fixed.**
   - `ws` (`8.19.0` -> `8.23.1`): Uninitialized memory disclosure & memory exhaustion DoS (`@whiskeysockets/baileys`). Aktif pada koneksi WebSocket WhatsApp. **Fixed.**
   - `music-metadata` (`11.12.0` -> `11.16.1`): 6 advisory DoS parser media audio (tertarik oleh `@whiskeysockets/baileys`). **Fixed.**
   - `@whiskeysockets/libsignal-node` (`2.0.1` -> `libsignal@6.0.0`): Mewarisi `protobufjs@6.8.8` Critical pada enkripsi sesi Baileys. **Fixed.**

2. **Komponen Transitif Internal / Terbatas / Dev-Only (11 Diselesaikan, 2 Tersisa):**
   - `@fastify/busboy` (`3.2.0` -> `3.2.6`), `@grpc/grpc-js` (`1.14.3` -> `1.14.7`), `node-forge` (`1.4.0` -> **dihapus** via `firebase-admin@13.10.0`), `undici` (`7.25.0` -> `7.30.2` via `cheerio` untuk scraping HTML internal di `services/financeService.js`), `lodash` (`4.17.23` -> `4.18.1` via `archiver-utils`), `tmp` (`0.2.5` -> `0.2.7` via `exceljs`), `picomatch` (`2.3.1` -> `2.3.2` via `http-proxy-middleware`/`nodemon`/`ejs-lint`), `brace-expansion` (`1.1.12` -> `1.1.22` & `2.0.2/2.1.0` -> `2.1.8`), `ip-address` (`10.1.0` -> `10.7.7` via optional `sqlite3 -> make-fetch-happen -> socks`), `flatted` (`3.3.3` -> `3.5.1` dev-only `eslint`), `js-yaml` (`4.1.1` -> `4.3.2` dev-only `eslint`): **Seluruhnya Fixed.**
   - **`image-size` (`1.2.1`) & `pptxgenjs` (`4.0.1`) — 2 High Tersisa:** `pptxgenjs` tidak di-import atau dijalankan oleh modul runtime MediaTechBilling mana pun (`app.js`, `routes/`, `config/`, `services/`, `middleware/`), hanya ditemukan pada skrip bantu standalone `scratch/generate_presentation.js`. **Tidak dapat dieksploitasi oleh pengguna maupun input eksternal pada aplikasi produksi.**

---

## 4. Daftar Seluruh Dependency yang Diperbaiki

### A. Direct Dependencies (`package.json` / `package-lock.json`)

| Paket | Versi Sebelum | Versi Sesudah | Kategori / Catatan Perubahan |
|---|---:|---:|---|
| `@whiskeysockets/baileys` | `7.0.0-rc.9` | `7.0.0` | Critical `GHSA-qvv5-jq5g-4cgg` & rilis GA (`package.json` diupdate ke `^7.0.0`) |
| `axios` | `1.13.6` | `1.21.1` | 34 advisory (High SSRF, Prototype Pollution, ReDoS, Proxy leak) |
| `body-parser` | `2.2.2` | `2.4.0` | High DoS compressed trailing bytes + limit validation |
| `firebase-admin` | `13.9.0` | `13.10.0` | Menghilangkan dependency rentan `node-forge@1.4.0` (22 CVE/High) |
| `form-data` | `4.0.5` | `4.0.6` | High CRLF injection via multipart fields/filenames |
| `http-proxy-middleware` | `3.0.5` | `3.0.11` | 4 advisory termasuk remote Upgrade+RST crash & `fixRequestBody` CRLF |
| `multer` | `2.1.1` | `2.5.0` | 6 advisory DoS & async `fileFilter` race condition |
| `mysql2` | `3.16.3` | `3.26.0` | High auth downgrade `mysql_clear_password` & zlib decompression DoS |
| `sharp` | `0.32.6` | `0.35.6` | 3 High CVE di `libvips`, `libheif`, `librsvg` (`package.json` diupdate ke `^0.35.6`) |

### B. Transitif / Sub-Dependency yang Ikut Diperbaiki

| Paket | Versi Sebelum | Versi Sesudah | Rantai Induk | Kerentanan Utama yang Diselesaikan |
|---|---:|---:|---|---|
| `@fastify/busboy` | `3.2.0` | `3.2.6` | `firebase-admin` | 3 High/Mod DoS & CRLF injection |
| `@grpc/grpc-js` | `1.14.3` | `1.14.7` | `firebase-admin`, `@google-cloud/vision` | 4 advisory crash & auth context |
| `@humanfs/node` | `0.16.7` | `0.16.8` | `eslint` `[dev]` | Moderate symlink traversal saat copy |
| `@protobufjs/utf8` | `1.1.0` | `1.1.2` | `protobufjs` | Moderate overlong UTF-8 decoding |
| `@whiskeysockets/libsignal-node` / `libsignal` | `2.0.1` | `6.0.0` (`libsignal`) | `@whiskeysockets/baileys` | High/Critical chain ke `protobufjs@6.8.8` dihapus |
| `brace-expansion` | `1.1.12` / `2.0.2` / `2.1.0` | `1.1.22` / `2.1.8` | `ejs`, `eslint`, `archiver-utils`, `google-gax` | 7 advisory DoS/OOM/recursion |
| `cacache` | `15.3.0` | Tetap `15.3.0` (aman) | `sqlite3 -> node-gyp -> make-fetch-happen` | Tidak lagi mewarisi `tar` rentan setelah override `tar@8.0.5` |
| `cross-spawn` | `7.0.6` | `7.1.2` | `eslint` `[dev]` | Critical command injection Windows batch (`GHSA-ghv9-86vm-4v8m`) |
| `fast-xml-parser` | `5.7.3` | `5.12.1` | `@google-cloud/storage` | Low quadratic CPU stop-node tag (`GHSA-474x-hrwr-fgx4`) |
| `file-type` | `21.3.1` | `21.3.4` | `@whiskeysockets/baileys -> music-metadata` | Moderate ZIP bomb via `[Content_Types].xml` |
| `flatted` | `3.3.3` | `3.5.1` | `eslint` `[dev]` | High DoS & Prototype Pollution |
| `follow-redirects` | `1.15.11` | `1.16.3` | `axios`, `http-proxy-middleware` | Moderate header leak pada cross-domain redirect |
| `form-data` (nested `@types/request`) | `2.5.5` | `2.5.6` | Optional nested `@types/request` | High CRLF injection |
| `ip-address` | `10.1.0` | `10.7.7` | `sqlite3 -> make-fetch-happen -> socks` | 6 advisory SSRF leading-zero / ReDoS |
| `js-yaml` | `4.1.1` | `4.3.2` | `eslint` `[dev]` | 4 advisory quadratic DoS merge keys / `!!omap` |
| `lodash` | `4.17.23` | `4.18.1` | `archiver -> archiver-utils` | High `_.template` code injection & prototype pollution |
| `music-metadata` | `11.12.0` | `11.16.1` | `@whiskeysockets/baileys` | 6 advisory DoS/OOM parser ASF/MP4/ID3/EBML/DSF |
| `node-forge` | `1.4.0` | *Dihapus* | `firebase-admin` | 22 advisory (High ReDoS, RSA/X.509 bypass, TLS DoS) |
| `path-to-regexp` | `8.3.0` | `8.4.2` | `express -> router` | High ReDoS optional groups & wildcards |
| `picomatch` | `2.3.1` | `2.3.2` | `http-proxy-middleware`, `nodemon`, `ejs-lint` | High ReDoS extglob & glob method injection |
| `protobufjs` (root & `libsignal`) | `7.5.4` & `6.8.8` | `7.6.6` (*`6.8.8` dihapus*) | `firebase-admin`, `@google-cloud/vision`, `baileys` | Critical RCE (`GHSA-xq3m-2v4x-88gg`) & 12 advisory lainnya |
| `proxy-addr` | `2.0.7` | `2.0.8` | `express` | Critical IP spoofing IPv4-mapped IPv6 (`GHSA-jqcg-44mw-7w3h`) |
| `qs` | `6.15.0` | `6.17.1` | `express`, `body-parser`, `googleapis` | 4 Moderate DoS & array-limit bypass |
| `tar` | `7.5.11` | `8.0.5` (`overrides`) | `sqlite3`, `node-gyp`, `cacache` | 6 Critical/High/Mod termasuk `GHSA-23hp-3jrh-7fpw` & `GHSA-25mm-r35j-6hgm` |
| `tmp` | `0.2.5` | `0.2.7` | `exceljs` | High path traversal prefix/postfix (`GHSA-ph9p-34f9-6g65`) |
| `undici` | `7.25.0` | `7.30.2` | `cheerio` | 29 advisory High/Mod HTTP client, cache poisoning, TLS bypass, DoS |
| `websocket-driver` | `0.7.4` | `0.8.3` | `firebase-admin -> @firebase/database -> faye-websocket` | 7 Critical/High WebSocket frame corruption & DoS |
| `ws` | `8.19.0` | `8.23.1` | `@whiskeysockets/baileys` | High memory disclosure & fragment/pong OOM DoS |

---

## 5. Daftar Kerentanan Tersisa (22 Temuan) & Alasan Belum Dapat Diupgrade

Tidak ada perbaikan paksa (`--force`) atau *override* berbahaya yang diterapkan terhadap 22 temuan tersisa berikut karena alasan kompatibilitas API maupun tidak adanya versi perbaikan upstream pada jalur rilis yang aman:

### A. 2 Temuan High Tersisa

| Paket | Versi Terpasang | Perbaikan yang Disarankan `npm audit` | Rantai Dependency | Eksploitabilitas & Alasan Tidak Diupgrade |
|---|---|---|---|---|
| `image-size` | `1.2.1` | `BREAKING: pptxgenjs@4.0.0` (downgrade) | `pptxgenjs@4.0.1` -> `image-size` | `GHSA-5p2g-fcmc-qvqq`, `GHSA-w3rx-r6r6-pgpr` (DoS infinite loop parser JXL/HEIF/ICNS). `pptxgenjs@4.0.1` adalah versi terbaru di npm dan masih mendeklarasikan `"image-size": "^1.2.1"`. Memaksa `image-size@2.x` berisiko breaking export (`named export` vs default CommonJS function), sementara saran `npm audit --force` malah melakukan downgrade ke `4.0.0`. **Tidak terekspos di aplikasi runtime** karena `pptxgenjs` tidak dipakai oleh server/route/service MediaTechBilling mana pun (hanya ada di `scratch/generate_presentation.js`). |
| `pptxgenjs` | `4.0.1` | `BREAKING: pptxgenjs@4.0.0` | Direct `[prod]` (`pptxgenjs`) | Node induk yang mewarisi advisory `image-size` di atas; tidak memiliki rilis lebih baru dari `4.0.1`. |

### B. 15 Temuan Moderate Tersisa

| Kelompok / Paket | Versi Terpasang | Rantai Induk | Advisory Inti & Alasan Tidak Diupgrade |
|---|---|---|---|
| `archiver`, `archiver-utils`, `zip-stream`, `glob` (`archiver-utils`), `minimatch` (`archiver-utils`) *(5 entri)* | `archiver@7.0.1`, `archiver-utils@5.0.2`, `zip-stream@6.0.1`, `glob@10.5.0`, `minimatch@9.0.9` | `archiver` (`7.0.1`) & `exceljs` (`4.4.0`) | Advisory ada pada `glob` (`GHSA-3g3m-2fjr-6pw4`) dan `minimatch` (`GHSA-g3hv-75wg-m249`, `GHSA-c859-jr93-m5j4`). **Hasil uji langsung membuktikan `archiver@8.0.0` berpindah ke ESM dengan named exports (`Archiver`, `ZipArchive`) sehingga pemanggilan `archiver('zip', ...)` melempar `TypeError: a is not a function`** pada `services/backupService.js`, `services/autoFileBackupService.js`, `services/financeService.js`, dan `scripts/create-update-pkg.js`. Selain itu `archiver@8.0.0` tetap bergantung pada `readdir-glob -> minimatch@10.2.6` yang juga masih rentan menurut `npm audit`. Pola glob pada `archiver.directory(...)` berasal dari path lokal statis (`public/uploads`, `billing_copy.db`), bukan pola input pengguna eksternal. |
| `firebase-admin`, `@google-cloud/firestore`, `@google-cloud/storage`, `google-gax` (`4.6.1`, `5.0.6`), `rimraf`, `retry-request`, `teeny-request`, `gaxios` *(8 entri; berbagi chain `glob`, `minimatch`, `uuid`)* | `firebase-admin@13.10.0`, `firestore@7.11.6`, `storage@7.22.0`, `google-gax@4.6.1/5.0.6` | `firebase-admin` (`^13.10.0`) & `@google-cloud/vision` (`^5.3.5`) | **Hasil uji langsung membuktikan `firebase-admin@14.5.1` menghapus legacy default namespace (`admin.credential.cert` -> `TypeError: Cannot read properties of undefined`)** karena memaksa modular imports (`firebase-admin/app`, `firebase-admin/messaging`). Selain itu, di `firebase-admin@13.10.0`, `@google-cloud/firestore` & `@google-cloud/storage` adalah *optional dependencies* yang tidak pernah di-load oleh `services/fcmService.js` (hanya memakai `admin.credential.cert` & `admin.messaging()`). |
| `uuid`, `exceljs` *(2 entri)* | `uuid@8.3.2` (`exceljs`), `uuid@9.0.1` (`firestore`/`storage`/`gtoken`) | `exceljs@4.4.0`, `firebase-admin@13.10.0` | Advisory `GHSA-w5hq-g745-h8pq` mengenai bounds check buffer khusus pada fungsi **`uuid.v3`, `v5`, `v6`**. Inspeksi kode `node_modules/exceljs` memastikan `exceljs` hanya mengimpor `{ v4: uuidv4 }` (`uuid.v4()`). Saran `--force` dari `npm audit` berusaha men-downgrade `exceljs` secara merusak ke `3.4.0`. Override lintas 3 versi mayor (`8.x -> 11.x`) pada seluruh Google SDK & ExcelJS tidak direkomendasikan tanpa kebutuhan fungsional langsung. |

### C. 5 Temuan Low Tersisa

| Paket | Versi Terpasang | Rantai Induk | Alasan Tidak Diupgrade |
|---|---|---|---|
| `@tootallnate/once`, `http-proxy-agent`, `make-fetch-happen`, `node-gyp`, `sqlite3` *(5 entri)* | `@tootallnate/once@1.1.2`, `http-proxy-agent@4.0.1`, `make-fetch-happen@9.1.0`, `node-gyp@8.4.1`, `sqlite3@5.1.7` | `sqlite3@5.1.7` (juga opsional pada `firebase-admin@13.10.0 -> teeny-request@10.1.2`) | Satu-satunya advisory langsung adalah `@tootallnate/once <2.0.1` (`GHSA-vpq2-c234-7xj6`, Low, CVSS 3.3) pada toolchain `node-gyp -> make-fetch-happen -> http-proxy-agent` yang hanya dipakai saat proses kompilasi fallback `npm install` jika prebuilt N-API tidak ada, **tidak pernah dipanggil saat runtime Node.js MediaTechBilling**. Upgrade paksa ke `sqlite3@6.0.1` berisiko memicu re-kompilasi ABI native SQLite di Windows (`prebuild-install`) dengan manfaat keamanan runtime minimal (hanya menggeser 1 Low build-time sembari tetap mempertahankan dependency `tar`). |

---

## 6. Hasil Verifikasi Pasca-Perubahan

Semua verifikasi berikut dijalankan setelah perubahan terakhir pada `package.json` dan `package-lock.json`:

1. **Audit Ulang (`npm audit` & `npm audit --json`):**
   - Hasil akhir terverifikasi: **`22 vulnerabilities (5 low, 15 moderate, 2 high, 0 critical)`** dari 933 paket teraudit.
2. **Pemeriksaan Sintaks JavaScript (`node --check`):**
   - Total **233 file `.js`** diperiksa pada `app.js`, `routes/`, `config/`, `services/`, `utils/`, `middleware/`, `controllers/`, `scripts/`: **233 lulus, 0 gagal**.
3. **Security Regression Tests (18 Skenario Audit Tahap 1):**
   - Skrip uji: `C:\Users\ahmad\.gemini\antigravity\brain\5d72c077-32f2-4dab-9acd-0e3dc0da9e02\scratch\verify_security_and_regression.js`
   - Hasil: **18 / 18 checks passed** (validasi `securityConfig`, JWT lintas-role & revokasi, `safePathResolve`, masking kredensial, `csrfOriginGuard`, rate limiter 429, lockdown endpoint tanpa auth, proteksi admin routes + SSRF masking, validasi signature payment gateway Tripay/Midtrans fail-closed, anti-underpayment Agent, `markAsRead` ownership, sanitasi Telnet ZTE, sanitasi script webhook MikroTik, `isAdminNumber`, EJS XSS escaping, regresi `{total_amount}`, error handler masking, pemuatan modul `@whiskeysockets/baileys@7.0.0`).
4. **Uji Fungsional Komprehensif & Login Seluruh Role (10 Skenario pada DB Uji Terisolasi):**
   - Skrip uji: `C:\Users\ahmad\.gemini\antigravity\brain\5d72c077-32f2-4dab-9acd-0e3dc0da9e02\scratch\verify_stage2_functional.js` (memakai salinan terisolasi `billing.db` di scratch agar database produksi tidak termutasi)
   - Hasil: **10 / 10 checks passed**:
     1. **Login Admin (`routes/adminAuth.js`):** Hash `bcrypt`, penolakan password salah (`401`), login sukses (`200` + JWT `admin_token`), akses route terproteksi `adminAuth` sukses (`200`).
     2. **Login Collector (`routes/collectorAuth.js` & `services/collectorService.js`):** Penolakan password salah, login valid (`200` + JWT `collector_token`), akses `/collector/api/*` terproteksi `collectorAuth` sukses (`200`).
     3. **Login Cashier (`routes/cashierAuth.js`):** Penolakan password salah, login valid (`200` + JWT `cashier_token`), akses `/cashier/api/*` terproteksi `cashierAuth` sukses (`200`).
     4. **Login Technician (`routes/technicianAuth.js`):** Validasi nomor aktif, pembuatan OTP CSPRNG, penolakan OTP salah, verifikasi OTP valid, pembuatan & validasi sesi di tabel `technician_sessions`, proteksi `technicianAuth` (`401` tanpa cookie, `200` dengan cookie `technician_token`).
     5. **Login Customer (`routes/customerPortal.js`):** Validasi format nomor HP (`400`), penolakan nomor tidak terdaftar (`401`), restorasi sesi via cookie JWT `customer_token` (`customerAuth`) sukses pada endpoint terproteksi.
     6. **Login Agent (`routes/agentAuth.js` & `config/agentManager.js`):** Pembuatan & autentikasi akun agent, validasi form kosong (`200`), penolakan akses tanpa sesi (`302 /agent/login`), HTTP `POST /agent/login` valid (`302 /agent/dashboard`) & akses route `requireAgentAuth` (`200`).
     7. **Invoice & Pembayaran (`config/billing.js`, `exceljs@4.4.0`, `archiver@7.0.1`):** Pembuatan invoice (`createInvoice`), pengambilan data invoice (`getInvoiceById`), pencatatan pembayaran + transaksi (`recordPayment` -> tabel `payments` & `transactions`), generasi buffer `.xlsx` (`6483` bytes), serta pembuatan arsip ZIP backup (`archiver@7.0.1`).
     8. **Media/OCR & Push Notification (`sharp@0.35.6`, `services/ocrService.js`, `@whiskeysockets/baileys@7.0.0`, `services/fcmService.js`):** `OCRService.preprocessImage()` dan `extractImageThumb()` Baileys berhasil berjalan dengan `sharp@0.35.6` / `libvips@8.18.8` di Windows x64; `Firebase Admin SDK` v13.10.0 terinisialisasi dan aman pada pemanggilan `sendToToken()`.
     9. **WhatsApp Gateway & Broadcast (`@whiskeysockets/baileys@7.0.0`, `config/whatsapp.js`, `utils/billingBroadcastTemplate.js`, `routes/adminWhatsAppBroadcast.js`):** `useMultiFileAuthState` menulis & membaca `creds.json` secara normal di folder uji terisolasi; `renderBroadcastTemplate` merender `{amount}`, `{arrears_amount}`, dan `{total_amount}` menjadi `Tagihan:165.000 Tunggakan:165.000 Total:330.000`; route `/admin/whatsapp/billing-broadcast/data` dan `/get-recipients` merespons `200`.
     10. **MikroTik API (`config/mikrotik.js` & `node-routeros@1.6.9`):** Patch `case '!empty':` pada `node_modules/node-routeros/dist/Channel.js` tetap terpasang utuh setelah `postinstall`. Pemanggilan `connectToMikrotik()` melakukan percobaan koneksi REST terhadap router terkonfigurasi (`223.25.110.134:8877`) yang gagal jaringan secara terkendali (`socket hang up`) tanpa unhandled rejection atau crash aplikasi.
5. **Keutuhan Database SQLite & Sesi WhatsApp Produksi:**
   - `data/billing.db` (`OPEN_READONLY`): **`PRAGMA integrity_check` -> `ok`**; jumlah data identik sebelum dan sesudah audit (`customers: 422`, `invoices: 1777`, `admins: 2`, `payments: 1149`).
   - Direktori `whatsapp-session/`: utuh (`826` file).

---

## 7. Rekomendasi Perbaikan Bertahap Berikutnya

Jika tim berencana menuntaskan 22 temuan tersisa (`2 High non-runtime`, `15 Moderate`, `5 Low`) tanpa regresi, lakukan langkah bertahap berikut di cabang pengembangan khusus:

1. **Fase A — Pembersihan `pptxgenjs` (Menghilangkan 2 High tersisa):**
   - Karena `pptxgenjs` tidak dipakai oleh aplikasi produksi MediaTechBilling (hanya di `scratch/generate_presentation.js`), pindahkan `pptxgenjs` keluar dari `package.json` produksi (misalnya ke `devDependencies` atau jalankan skrip presentasi secara terpisah), sehingga audit dependency produksi mencapai **0 Critical, 0 High**.
2. **Fase B — Migrasi Kode `firebase-admin` v14 (`services/fcmService.js`) & `@google-cloud/vision` v6 (`services/ocrService.js`):**
   - Refactor `services/fcmService.js` dari namespace v13 (`admin.credential.cert`, `admin.messaging()`) ke modular imports v14 (`initializeApp`, `cert` dari `firebase-admin/app` dan `getMessaging` dari `firebase-admin/messaging`), lalu uji pengiriman push FCM live ke perangkat uji.
   - Uji upgrade `@google-cloud/vision` ke `^6.2.0` bersama kredensial GCP aktif agar rantai `google-gax@5.0.6 -> rimraf -> glob -> minimatch` tereliminasi.
3. **Fase C — Migrasi Kode `archiver` v8 & Evaluasi `exceljs`:**
   - Sesuaikan pemanggilan `archiver` pada `services/backupService.js`, `services/autoFileBackupService.js`, `services/financeService.js`, dan `scripts/create-update-pkg.js` untuk mendukung API ESM/named class `archiver@8.x` serta tunggu rilis upstream `readdir-glob` yang memperbarui `minimatch` ke `>=11.0.8`.
   - Untuk `exceljs` + `uuid`, tunggu rilis upstream `exceljs` yang memigrasikan `uuid` ke `>=11.1.1` atau evaluasi migrasi ke paket spreadsheet yang dikelola aktif.
4. **Fase D — Evaluasi Terkontrol `sqlite3@6.0.1`:**
   - Lakukan build dan uji integrasi lengkap `sqlite3@6.0.1` pada environment staging Windows & Linux target apabila ingin menghilangkan 5 temuan Low toolchain (`@tootallnate/once` via `node-gyp`).
