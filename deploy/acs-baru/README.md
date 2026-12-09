# Paket deployment GenieACS BARU (terisolasi)
Baca `docs/ACS_DASHBOARD.md` (bagian 6–8). Semua skrip default aman: `install-acs-baru.sh` = dry-run; butuh `--apply` + `I_HAVE_BACKUP=yes`. Tidak ada skrip yang menyentuh GenieACS/MongoDB lama.
Berkas: `audit-acs-lama.sh` (read-only), `install-acs-baru.sh`, `verify-acs-baru.sh`, `backup-acs-baru.sh`, `rollback-acs-baru.sh`, `env.example`, `mongod.conf.example`, `systemd/*`.
