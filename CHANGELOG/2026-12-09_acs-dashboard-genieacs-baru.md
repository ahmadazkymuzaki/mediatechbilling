# ACS Dashboard + paket deployment GenieACS baru
- Baru: `services/acs/*`, `routes/adminAcs.js`, `views/admin/acs/*`, `public/js/acs-common.js`, `public/css/acs.css`, `deploy/acs-baru/*`, `docs/ACS_DASHBOARD.md`, `tests/acs/acs.test.js`.
- Diubah (aditif): `app.js` (mount route + job sinkron opsional), sidebar admin (menu ACS Dashboard), kartu Status ACS di `customer-detail.ejs`, status ACS baca-saja di portal teknisi.
- Tabel baru (IF NOT EXISTS): acs_device_cache, acs_customer_link, acs_task_log, acs_audit_log, acs_device_event.
- Tidak mengubah route/logic GenieACS lama. Aksi tulis ke ACS lama dimatikan default. Belum diuji pada perangkat nyata; tidak ada deployment ke production.
