#!/usr/bin/env bash
# Verifikasi read-only ACS baru + bukti ACS lama tidak terganggu.
set -u
set -a; . /etc/genieacs-new/env 2>/dev/null || { echo "env tidak ditemukan"; exit 1; }; set +a
for u in mongod-acs-new acs-new-firewall genieacs-new-cwmp genieacs-new-nbi genieacs-new-fs genieacs-new-ui; do
  systemctl cat "$u" >/dev/null 2>&1 && printf '%-22s %s\n' "$u" "$(systemctl is-active $u)"; done
echo "NBI baru (dari server ini): $(curl -s -o /dev/null -w '%{http_code}' --max-time 3 http://$GENIEACS_NBI_INTERFACE:$GENIEACS_NBI_PORT/devices?limit=1)"
echo "Listen port baru:"; ss -ltn | grep -E ":($GENIEACS_NBI_PORT|$GENIEACS_CWMP_PORT|$ACS_NEW_MONGO_PORT)\b" || true
echo "Aturan firewall NBI:"; iptables -S ACS_NEW_NBI 2>/dev/null || echo "(tidak ada)"
echo "ACS lama masih hidup: 7557=$(curl -s -o /dev/null -w '%{http_code}' --max-time 3 http://127.0.0.1:7557/devices?limit=1) 7547 listen=$(ss -ltn | grep -c ':7547')"
free -m | sed -n 1,2p
ps -eo rss,cmd | grep -E 'genieacs-new|mongod --config /etc/genieacs-new' | grep -v grep | awk '{s+=$1} END {printf "Memori ACS baru: %d MB\n", s/1024}'
