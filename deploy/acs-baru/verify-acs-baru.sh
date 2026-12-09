#!/usr/bin/env bash
# Verifikasi read-only instalasi ACS baru + bukti ACS lama tidak terganggu.
set -u
. /etc/genieacs-new/env 2>/dev/null || { echo "env tidak ditemukan"; exit 1; }
for u in mongod-acs-new genieacs-new-cwmp genieacs-new-nbi genieacs-new-fs genieacs-new-ui; do printf '%-22s %s\n' "$u" "$(systemctl is-active $u)"; done
echo "NBI baru: $(curl -s -o /dev/null -w '%{http_code}' --max-time 3 http://127.0.0.1:$GENIEACS_NBI_PORT/devices?limit=1)"
echo "Listen NBI (harus 127.0.0.1):"; ss -ltn | grep ":$GENIEACS_NBI_PORT" || true
echo "ACS lama (7557) masih hidup: $(curl -s -o /dev/null -w '%{http_code}' --max-time 3 http://127.0.0.1:7557/devices?limit=1)"
free -m | sed -n 1,2p
