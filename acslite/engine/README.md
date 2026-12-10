# Mesin ACS Lite

Mesin CWMP buatan sendiri (Node 22.13+, tanpa dependency), calon pengganti binari acslite. **Belum diuji dengan modem asli**; binari lama belum diganti dan installer Ubuntu masih memakai binari.

```
ONU ──> panel/cwmp-gate.js (autentikasi) ──> engine/server.js (loopback) <── panel/server.js <── Billing
```

## Menjalankan untuk uji modem lab (PowerShell, tiga jendela)

Pakai kunci acak Anda sendiri (minimal 16 karakter) di mesin dan panel. Dari folder `acslite`:

```powershell
$env:ENGINE_API_KEY = '<kunci>'; node engine/server.js
```

```powershell
$env:GATE_UPSTREAM_PORT = '7560'; node panel/cwmp-gate.js 192.168.80.228
```

```powershell
$env:ACS_UPSTREAM = 'http://127.0.0.1:7560'; $env:ACS_API_KEY = '<kunci>'; node panel/server.js
```

Hentikan dulu gerbang dan panel lama (port 7547 dan 7548). Untuk kembali ke binari lama, jalankan lagi gerbang dan panel tanpa variabel di atas.

## API (header `X-API-Key`)

| Rute | Fungsi |
|---|---|
| `GET /api/devices?page&per_page` | perangkat dan parameternya |
| `POST /api/tasks?sn=` `{name, payload}` + header `Idempotency-Key` | antre tugas |
| `GET /api/tasks?sn&status`, `GET /api/tasks/:id` | status: queued, executing, completed, failed, timeout, cancelled |
| `DELETE /api/tasks/:id` | batalkan yang masih antre |
| `POST /api/refresh?sn=` | Connection Request; menjawab alasan bila gagal |
| `GET /api/stats` | jumlah perangkat, tugas, sesi, memori |
| `GET/POST/DELETE /api/cr-credentials` | kredensial Connection Request per perangkat, model, vendor, atau bawaan |

Tugas: GetParameterValues, GetParameterNames, GetRPCMethods, SetParameterValues, SetParameterAttributes, AddObject, DeleteObject, Reboot, FactoryReset, Download.

Reboot dianggap selesai setelah Inform boot; Download setelah TransferComplete.

## Data dan keamanan

- `data/engine.db` (perangkat, tugas) dan `data/engine.key` (kunci enkripsi; ikut di-backup, jaga kerahasiaannya). `ENGINE_KEY` bisa dipakai sebagai pengganti berkas.
- Nilai password dari perangkat tidak disimpan. Isi tugas dan kredensial Connection Request terenkripsi; nilai rahasia dibuang setelah tugas selesai.
- Mesin hanya mendengarkan `127.0.0.1`. Jangan dibuka ke jaringan: autentikasi ONU ada di gerbang.

## Uji

```powershell
node engine/test.js
```

```powershell
node engine/test-panel.js
```

Simulasi 1.500 ONU di Windows (50 sesi serentak, mesin saja): 6.000 tugas discovery selesai dalam sekitar 3 detik, memori 89 MB. Ini bukan ukuran kinerja lapangan: ONU asli lebih lambat dan parameternya jauh lebih banyak.

## Belum ada

- Uji modem asli (TR-098 maupun TR-181), termasuk Connection Request.
- Panel dan Billing belum menampilkan status tugas.
- HTTPS (pasang di reverse proxy), installer Ubuntu, migrasi data dari binari atau GenieACS.
- Antrean koneksi Windows desktop sekitar 200; lonjakan di atas itu ditolak sementara dan ONU mengulang sendiri.
