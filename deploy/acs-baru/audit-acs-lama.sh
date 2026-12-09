#!/usr/bin/env bash
# AUDIT READ-ONLY server ACS lama. Tidak mengubah, menghentikan, atau me-restart apa pun.
# Jalankan:  bash audit-acs-lama.sh | tee audit-$(date +%F).txt   (JANGAN kirim output tanpa memeriksa secret)
set -u
redact() { sed -E 's#(mongodb(\+srv)?://[^:/@]+:)[^@]+@#\1***@#g; s#((PASSWORD|SECRET|TOKEN|KEY)[A-Z_]*=).*#\1***#I'; }
sec() { printf '\n=== %s ===\n' "$1"; }
sec "OS / resource"; uname -a; nproc; free -m; df -h / /var 2>/dev/null; uptime
sec "Port listening"; ss -ltnp 2>/dev/null | grep -E '7547|7557|7567|3000|27017|27018|7647|7657|7667|3100|27118' || echo "(tidak ada port terkait)"
sec "Service terkait"; systemctl list-units --type=service --all 2>/dev/null | grep -Ei 'genie|mongo' || echo "-"
sec "Versi"; node -v; mongod --version 2>/dev/null | head -1; grep -H '"version"' /usr/lib/node_modules/genieacs/package.json /usr/local/lib/node_modules/genieacs/package.json /opt/genieacs/package.json 2>/dev/null   # JANGAN panggil genieacs-* --version: itu menjalankan server
for u in $(systemctl list-unit-files --type=service 2>/dev/null | awk '/genie|mongo/{print $1}'); do
  sec "unit $u"; systemctl cat "$u" 2>/dev/null | redact
done
sec "Env GenieACS (di-redact)"; for f in /opt/genieacs/genieacs.env /etc/genieacs/*.env /etc/default/genieacs*; do [ -f "$f" ] && { echo "# $f"; redact < "$f"; }; done
sec "Mongo: koleksi & jumlah (read-only, butuh akses lokal)"
if command -v mongosh >/dev/null; then
  mongosh --quiet --eval 'db.getMongo().getDBNames().forEach(n=>print(n)); const g=db.getSiblingDB("genieacs"); ["devices","presets","provisions","virtualParameters","faults","tasks","files","config"].forEach(c=>print(c, g.getCollection(c).estimatedDocumentCount()))' 2>&1 | head -30
fi
sec "Memori proses"; ps -eo pid,rss,pcpu,cmd --sort=-rss | grep -Ei 'genie|mongo|node' | grep -v grep | head
sec "NBI (loopback, tanpa auth, hanya status)"; curl -s -o /dev/null -w 'nbi http %{http_code}\n' --max-time 3 http://127.0.0.1:7557/devices?limit=1 || true
sec "NBI terbuka publik?"; echo "Dari jaringan LUAR coba: curl -m5 http://<IP-publik>:7557/devices?limit=1  (harus GAGAL)"
