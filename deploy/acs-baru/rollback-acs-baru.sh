#!/usr/bin/env bash
# Rollback = hentikan & nonaktifkan HANYA unit BARU. Tidak menyentuh ACS lama.
# Data (/var/lib/mongodb-acs-new, /opt/genieacs-new) TIDAK dihapus kecuali --purge dan konfirmasi manual.
set -euo pipefail
for u in genieacs-new-ui genieacs-new-fs genieacs-new-nbi genieacs-new-cwmp acs-new-firewall mongod-acs-new; do
  systemctl disable --now "$u" 2>/dev/null || true
done
echo "Unit baru dihentikan. ONU yang sudah dipindah ke ACS baru harus dikembalikan URL ACS-nya ke ACS lama (lihat MIGRASI.md)."
