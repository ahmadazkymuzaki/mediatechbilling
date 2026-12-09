#!/usr/bin/env bash
# Backup MongoDB ACS BARU (bukan yang lama). Output di luar repo.
set -euo pipefail
. /etc/genieacs-new/env
OUT="${1:-/var/backups/genieacs-new}"; mkdir -p "$OUT"; chmod 700 "$OUT"
mongodump --uri "$GENIEACS_MONGODB_CONNECTION_URL" --gzip --archive="$OUT/genieacs_new-$(date +%F-%H%M).archive.gz"
tar czf "$OUT/ext-$(date +%F-%H%M).tgz" -C "$ACS_NEW_EXT_DIR" . 2>/dev/null || true
ls -lh "$OUT" | tail -5
