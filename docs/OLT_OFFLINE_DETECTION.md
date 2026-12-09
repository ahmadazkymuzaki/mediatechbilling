# Deteksi Penyebab Offline ONU

Implementasi: `services/oltOnuStateService.js`, dipanggil dari `oltService.saveOnuCache` sehingga semua jalur sinkronisasi tercakup.

## Klasifikasi (urutan prioritas)
1. **Power Down** — hanya bila OLT melaporkan evidence (mis. ZTE `phase_state` = DyingGasp).
2. **LOS** — hanya bila OLT melaporkan evidence LOS.
3. **Indikasi FO Cut** — pola PON: ≥ 3 ONU **dan** ≥ 60% ONU yang sebelumnya online pada PON yang sama turun dalam satu polling. Ambang dapat diatur lewat env `OLT_FO_CUT_MIN_ONUS`, `OLT_FO_CUT_MIN_RATIO`. Selalu berlabel "Indikasi", bukan fakta.
4. **Unknown** — selain itu. Offline tidak pernah otomatis dianggap FO cut / power down.

## Aturan data
- Event hanya dibuat saat **transisi** (tidak ada duplikasi tiap polling).
- Last Disconnect berubah hanya pada transisi Online → Offline yang teramati.
- ONU yang pertama kali dipantau sudah offline: tidak diberi waktu putus palsu; durasi tampil "≥".
- Resolusi waktu = interval polling (10 menit); waktu putus adalah waktu teramati, bukan waktu pasti.
- Polling gagal / kosong tidak mengubah status ONU (data stale, bukan offline); error dicatat di `olt_poll_status`.
- RX tidak valid tidak menimpa `last_valid_rx`; RX sebelum putus disimpan di `rx_before_disconnect`.

## Tabel (aditif, `CREATE TABLE IF NOT EXISTS`)
`olt_onu_state`, `olt_onu_events`, `olt_pon_events`, `olt_poll_status`.

## Pengujian
`node scripts/test-olt-onu-state.js` (fixture, SQLite in-memory, 14 uji). Tidak diuji pada perangkat fisik.
