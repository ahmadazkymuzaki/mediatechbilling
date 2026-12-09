#!/usr/bin/env bash
# Instalasi GenieACS BARU (ringan: cwmp + nbi + mongod terpisah). DEFAULT = DRY-RUN.
# Eksekusi nyata:  I_HAVE_BACKUP=yes sudo -E bash install-acs-baru.sh --apply
# Tidak menyentuh unit/proses/direktori/port GenieACS & MongoDB lama. Satu-satunya aturan firewall: port NBI baru.
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
APPLY=0; [ "${1:-}" = "--apply" ] && APPLY=1
ENV_SRC="${ACS_ENV_TEMPLATE:-$HERE/env.example}"
set -a; . "$ENV_SRC"; set +a
run() { if [ $APPLY -eq 1 ]; then echo "+ $*"; eval "$@"; else echo "[dry-run] $*"; fi; }
die() { echo "ERROR: $*" >&2; exit 1; }

COMPONENTS="cwmp nbi"
[ "${ACS_NEW_WITH_FS:-0}" = "1" ] && COMPONENTS="$COMPONENTS fs"
[ "${ACS_NEW_WITH_UI:-0}" = "1" ] && COMPONENTS="$COMPONENTS ui"
UNITS="mongod-acs-new acs-new-firewall"; for c in $COMPONENTS; do UNITS="$UNITS genieacs-new-$c"; done

echo "== Preflight =="
if [ $APPLY -eq 1 ]; then
  [ "$(id -u)" -eq 0 ] || die "harus root (sudo)"
  [ "${I_HAVE_BACKUP:-}" = "yes" ] || die "set I_HAVE_BACKUP=yes setelah backup MongoDB lama"
fi
PORTS="$GENIEACS_CWMP_PORT $GENIEACS_NBI_PORT $ACS_NEW_MONGO_PORT"
[ "${ACS_NEW_WITH_FS:-0}" = "1" ] && PORTS="$PORTS $GENIEACS_FS_PORT"; [ "${ACS_NEW_WITH_UI:-0}" = "1" ] && PORTS="$PORTS $GENIEACS_UI_PORT"
for p in $PORTS; do ss -ltn 2>/dev/null | awk '{print $4}' | grep -qE "[:.]$p$" && die "port $p sudah dipakai"; done
for d in "$ACS_NEW_HOME" "$ACS_NEW_MONGO_DBPATH" /etc/genieacs-new; do [ -e "$d" ] && die "$d sudah ada (tidak ditimpa)"; done
for u in $UNITS; do systemctl cat "$u" >/dev/null 2>&1 && die "unit $u sudah ada"; done
for b in mongod node npm iptables openssl; do command -v $b >/dev/null || die "binary $b tidak ditemukan"; done
MSH="$(command -v mongosh || command -v mongo || true)"; [ -n "$MSH" ] || die "mongosh/mongo tidak ditemukan (dibutuhkan membuat user DB baru)"
ip -4 addr show | grep -q "inet ${GENIEACS_NBI_INTERFACE}/" || die "IP NBI ${GENIEACS_NBI_INTERFACE} bukan IP server ini"
npm view "genieacs@$GENIEACS_VERSION" version >/dev/null 2>&1 || die "genieacs@$GENIEACS_VERSION tidak ditemukan di npm (cek internet/versi)"
AVAIL=$(free -m | awk '/^Mem:/{print $7}'); echo "RAM tersedia: ${AVAIL} MB"; [ "$AVAIL" -ge 800 ] || die "RAM tersedia < 800 MB, batalkan"
echo "Komponen: $COMPONENTS | OK (tidak ada bentrok)"

echo "== Langkah =="
run "id genieacs-new >/dev/null 2>&1 || useradd --system --home $ACS_NEW_HOME --shell /usr/sbin/nologin genieacs-new"
run "mkdir -p $ACS_NEW_HOME $ACS_NEW_EXT_DIR $ACS_NEW_LOG_DIR $ACS_NEW_MONGO_DBPATH /etc/genieacs-new"
run "chown -R genieacs-new:genieacs-new $ACS_NEW_HOME $ACS_NEW_LOG_DIR $ACS_NEW_MONGO_DBPATH"
run "(cd $ACS_NEW_HOME && sudo -u genieacs-new npm install --no-audit --no-fund genieacs@$GENIEACS_VERSION)"
run "sed -e 's#/var/lib/mongodb-acs-new#$ACS_NEW_MONGO_DBPATH#; s#cacheSizeGB: .*#cacheSizeGB: $ACS_NEW_MONGO_CACHE_GB#; s#port: 27118#port: $ACS_NEW_MONGO_PORT#' $HERE/mongod.conf.example > /etc/genieacs-new/mongod.conf"
if [ $APPLY -eq 1 ]; then
  MPW="$(openssl rand -hex 24)"; JWT="$(openssl rand -hex 32)"; umask 077
  sed -e "s#^ACS_NEW_MONGO_PASSWORD=.*#ACS_NEW_MONGO_PASSWORD=$MPW#" -e "s#^GENIEACS_UI_JWT_SECRET=.*#GENIEACS_UI_JWT_SECRET=$JWT#" \
      -e "s#genieacs_new:CHANGE_ME@#genieacs_new:$MPW@#" "$ENV_SRC" > /etc/genieacs-new/env
  chown root:genieacs-new /etc/genieacs-new/env; chmod 640 /etc/genieacs-new/env
  echo "Env dibuat di /etc/genieacs-new/env (secret acak, tidak dicetak)."
  sed -i 's/authorization: enabled/authorization: disabled/' /etc/genieacs-new/mongod.conf   # sementara, untuk membuat user
fi
for f in $UNITS; do run "cp $HERE/systemd/$f.service /etc/systemd/system/$f.service"; done
run "systemctl daemon-reload"
run "systemctl enable --now mongod-acs-new"
if [ $APPLY -eq 1 ]; then
  sleep 4; set -a; . /etc/genieacs-new/env; set +a
  "$MSH" --quiet --port "$ACS_NEW_MONGO_PORT" --eval "db.getSiblingDB('genieacs_new').createUser({user:'$ACS_NEW_MONGO_USER',pwd:'$ACS_NEW_MONGO_PASSWORD',roles:[{role:'readWrite',db:'genieacs_new'}]})" >/dev/null
  sed -i 's/authorization: disabled/authorization: enabled/' /etc/genieacs-new/mongod.conf
  systemctl restart mongod-acs-new
fi
run "systemctl enable --now acs-new-firewall"
for c in $COMPONENTS; do run "systemctl enable --now genieacs-new-$c"; done
echo "== Selesai. Verifikasi: bash $HERE/verify-acs-baru.sh =="
echo "ONU TIDAK dipindahkan. ACS lama tetap berjalan."
