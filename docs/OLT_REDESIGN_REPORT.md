# Laporan Redesign OLT & Monitoring ONU

## Yang dikerjakan
- Pelacakan status ONU + histori + klasifikasi penyebab (lihat `OLT_OFFLINE_DETECTION.md`).
- Query daftar ONU (global & per-OLT) di-JOIN `olt_onu_state`; filter baru `reasonFilter` (power_down, los, fo_cut_indicated, unknown). Bentuk respons lama tetap kompatibel (kolom tambahan saja).
- API baru read-only: `GET /admin/network/olt/api/events`, `GET /admin/network/olt/api/pon-status/:oltId`.
- UI: kolom Last Disconnect, Durasi Offline, Penyebab pada Indeks ONU Global dan detail OLT; filter penyebab; panel Status PON (total/online/offline/Power Down/LOS/Indikasi FO Cut, waktu polling terakhir, peringatan "Possible Fiber Optic Disruption"); panel Riwayat Offline. Helper: `public/js/olt-onu-status.js`.

## Belum dikerjakan / keterbatasan
- Redesign penuh dashboard bergaya NMS dan tab Alarm/Monitoring/Configuration **tidak** dibuat (hanya fungsi yang nyata yang ditampilkan).
- Power Down/LOS untuk HIOSO 2PON/4PON memerlukan contoh output alarm perangkat; saat ini HIOSO hanya menghasilkan Unknown / Indikasi FO Cut.
- Tidak ada pengujian hardware; tidak ada data historis sebelum fitur aktif.
- Tidak mengubah integrasi GenieACS, mapping pelanggan-ONU, atau konfigurasi/credential.
