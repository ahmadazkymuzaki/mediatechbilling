# Audit Sistem OLT (MediaTech Digital Billing)

## Komponen yang ada
| Komponen | Fungsi |
|---|---|
| `services/hiosoSnmpService.js` | HIOSO via SNMP (enterprise 34501), fallback web `onuAllPonOnuList.asp`. Status hanya biner (1/3/4 = Up). |
| `services/zteService.js` | ZTE via Telnet; `phase_state` tersedia (mis. DyingGasp, LOS, OffLine). |
| `services/oltService.js` | Sync, cache `olt_onus` (ditulis ulang tiap sync), query daftar ONU global & per-OLT. |
| `services/oltMonitoringService.js` | Monitoring + notifikasi WhatsApp/Telegram/FCM. |
| `config/scheduledTasks.js` | Cron sinkronisasi tiap 10 menit. |
| `routes/adminOlt.js` | Halaman & API admin OLT. |

## Temuan
1. Cache `olt_onus` dihapus & diisi ulang tiap sync, sehingga **tidak ada histori** transisi status.
2. Untuk HIOSO (OLT produksi saat ini), data yang tersedia hanya Up/Down. **Tidak ada** sumber DyingGasp/LOS yang terverifikasi pada kode existing.
3. Hanya ZTE yang membawa `phase_state` per ONU.
4. Tidak ada pelacakan status polling (OLT tidak terjangkau vs ONU offline tidak dibedakan).

## Batasan (jujur)
- Parser khusus HIOSO 2PON/4PON untuk alarm DyingGasp/LOS **belum dapat dibuat/diverifikasi** tanpa contoh output perangkat nyata. Tidak ada pengujian pada hardware.
