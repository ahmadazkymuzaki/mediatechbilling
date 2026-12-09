#!/usr/bin/env bash
# Instalasi GenieACS BARU yang terisolasi. DEFAULT = DRY-RUN (hanya mencetak rencana).
# Eksekusi nyata butuh:  I_HAVE_BACKUP=yes sudo -E bash install-acs-baru.sh --apply
# Skrip ini TIDAK menyentuh unit/proses/direktori GenieACS & MongoDB lama.
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
APPLY=0; [ "${1:-}" = "--apply" ] && APPLY=1
ENV_SRC="${ACS_ENV_TEMPLATE:-$HERE/env.example}"
# shellcheck disable=SC1090
set -a; . "$ENV_SRC"; set +a
run() { if [ $APPLY -eq 1 ]; then echo "+ $*"; eval "$@"; else echo "[dry-run] $*"; fi; }
die() { echo "ERROR: $*" >&2; exit 1; }

echo "== Preflight =="
[ $APPLY -eq 1 ] && { [ "$(id -u)" -eq 0 ] || die "harus root"; [ "${I_HAVE_BACKUP:-}" = "yes" ] || die "set I_HAVE_BACKUP=yes setelah backup MongoDB lama & SQLite Billing"; }
for p in $GENIEACS_CWMP_PORT $GENIEACS_NBI_PORT $GENIEACS_FS_PORT $GENIEACS_UI_PORT $ACS_NEW_MONGO_PORT; do
  if ss -ltn 2>/dev/null | awk '{print $4}' | grep -qE "[:.]$p$"; then die "port $p sudah dipakai - ubah di env"; fi
done
for d in "$ACS_NEW_HOME" "$ACS_NEW_MONGO_DBPATH" /etc/genieacs-new; do [ -e "$d" ] && die "$d sudah ada (tidak ditimpa)"; done
for u in mongod-acs-new genieacs-new-cwmp genieacs-new-nbi genieacs-new-fs genieacs-new-ui; do
  systemctl cat "$u" >/dev/null 2>&1 && die "unit $u sudah ada"
done
command -v mongod >/dev/null || die "binary mongod tidak ditemukan"
command -v node >/dev/null || die "node tidak ditemukan"
echo "OK (tidak ada bentrok)"

echo "== Langkah =="
run "id genieacs-new >/dev/null 2>&1 || useradd --system --home $ACS_NEW_HOME --shell /usr/sbin/nologin genieacs-new"
run "mkdir -p $ACS_NEW_HOME $ACS_NEW_EXT_DIR $ACS_NEW_LOG_DIR $ACS_NEW_MONGO_DBPATH /etc/genieacs-new"
run "chown -R genieacs-new:genieacs-new $ACS_NEW_HOME $ACS_NEW_LOG_DIR $ACS_NEW_MONGO_DBPATH"
run "(cd $ACS_NEW_HOME && sudo -u genieacs-new npm install --no-audit --no-fund genieacs@$GENIEACS_VERSION)"
# Konfigurasi mongod (awal tanpa auth untuk membuat user, lalu auth diaktifkan)
run "sed -e 's#/var/lib/mongodb-acs-new#$ACS_NEW_MONGO_DBPATH#; s#cacheSizeGB: .*#cacheSizeGB: $ACS_NEW_MONGO_CACHE_GB#; s#port: 27118#port: $ACS_NEW_MONGO_PORT#' $HERE/mongod.conf.example > /etc/genieacs-new/mongod.conf"
if [ $APPLY -eq 1 ]; then
  MPW="$(openssl rand -hex 24)"; JWT="$(openssl rand -hex 32)"
  umask 077
  sed -e "s#^ACS_NEW_MONGO_PASSWORD=.*#ACS_NEW_MONGO_PASSWORD=$MPW#" \
      -e "s#^GENIEACS_UI_JWT_SECRET=.*#GENIEACS_UI_JWT_SECRET=$JWT#" \
      -e "s#genieacs_new:CHANGE_ME@#genieacs_new:$MPW@#" "$ENV_SRC" > /etc/genieacs-new/env
  chown root:genieacs-new /etc/genieacs-new/env; chmod 640 /etc/genieacs-new/env
  echo "Env dibuat di /etc/genieacs-new/env (secret acak, tidak dicetak)."
  # sementara tanpa auth untuk bootstrap user
  sed -i 's/authorization: enabled/authorization: disabled/' /etc/genieacs-new/mongod.conf
fi
for f in mongod-acs-new genieacs-new-cwmp genieacs-new-nbi genieacs-new-fs genieacs-new-ui; do run "cp $HERE/systemd/$f.service /etc/systemd/system/$f.service"; done
run "systemctl daemon-reload"
run "systemctl enable --now mongod-acs-new"
if [ $APPLY -eq 1 ]; then
  sleep 3
  . /etc/genieacs-new/env
  mongosh --quiet --port "$ACS_NEW_MONGO_PORT" --eval "db.getSiblingDB('genieacs_new').createUser({user:'$ACS_NEW_MONGO_USER',pwd:'$ACS_NEW_MONGO_PASSWORD',roles:[{role:'readWrite',db:'genieacs_new'}]})" >/dev/null
  sed -i 's/authorization: disabled/authorization: enabled/' /etc/genieacs-new/mongod.conf
  systemctl restart mongod-acs-new
fi
run "systemctl enable --now genieacs-new-cwmp genieacs-new-nbi genieacs-new-fs genieacs-new-ui"
echo "== Selesai. Verifikasi: bash $HERE/verify-acs-baru.sh =="
echo "ONU TIDAK dipindahkan. ACS lama tetap berjalan. Lanjut ke MIGRASI.md hanya setelah persetujuan."
