#!/bin/bash
# Pasang / perbarui ACS (acslite + gerbang CWMP + ACS Panel) di Ubuntu/Debian.
#
#   sudo MODEM_SUBNET=10.20.20.0/24 ./install.sh
#
# Pilihan (disimpan di /etc/mtacs.conf, tidak perlu diketik lagi saat memperbarui):
#   MODEM_SUBNET   subnet modem yang boleh masuk, boleh lebih dari satu dipisah koma ("any" = semua)
#   LISTEN_IP      IP server untuk modem                    (bawaan 0.0.0.0)
#   GATE_PORT      port ACS URL di modem                    (bawaan 7547)
#   ACS_PORT       port internal acslite, hanya lokal       (bawaan 7546)
#   PANEL_PORT     port panel, hanya lokal                  (bawaan 7548)
#   PANEL_DOMAIN   domain panel bila diakses lewat HTTPS    (kosong = lewat SSH tunnel)
#   NAME           awalan service/folder/database           (bawaan mtacs)
set -euo pipefail
cd "$(dirname "$(readlink -f "$0")")"

die() { echo "GAGAL: $*" >&2; exit 1; }
info() { echo "==> $*"; }

[ "$(id -u)" = 0 ] || die "jalankan dengan sudo"
command -v apt-get >/dev/null || die "hanya untuk Ubuntu/Debian"

NAME=${NAME:-mtacs}
[[ $NAME =~ ^[a-z][a-z0-9]{1,15}$ ]] || die "NAME hanya huruf kecil/angka"
CONF=/etc/$NAME.conf
if [ -f "$CONF" ]; then
    while IFS='=' read -r k v; do
        case $k in
            MODEM_SUBNET|LISTEN_IP|GATE_PORT|ACS_PORT|PANEL_PORT|PANEL_DOMAIN|ACS_ENGINE) [ -n "${!k:-}" ] || printf -v "$k" '%s' "$v" ;;
        esac
    done < "$CONF"
fi
MODEM_SUBNET=${MODEM_SUBNET:-}
LISTEN_IP=${LISTEN_IP:-0.0.0.0}
GATE_PORT=${GATE_PORT:-7547}
ACS_PORT=${ACS_PORT:-7546}
PANEL_PORT=${PANEL_PORT:-7548}
PANEL_DOMAIN=${PANEL_DOMAIN:-}
ACS_ENGINE=${ACS_ENGINE:-node}
[[ $ACS_ENGINE == node || $ACS_ENGINE == go ]] || die "ACS_ENGINE harus node atau go"

CIDR='([0-9]{1,3}\.){3}[0-9]{1,3}(/([0-9]|[12][0-9]|3[0-2]))?'
[ -n "$MODEM_SUBNET" ] || die "isi MODEM_SUBNET, contoh: sudo MODEM_SUBNET=10.20.20.0/24 ./install.sh"
[[ $MODEM_SUBNET == any || $MODEM_SUBNET =~ ^$CIDR(,$CIDR)*$ ]] || die "MODEM_SUBNET tidak valid"
[[ $LISTEN_IP =~ ^([0-9]{1,3}\.){3}[0-9]{1,3}$ ]] || die "LISTEN_IP tidak valid"
for p in "$GATE_PORT" "$ACS_PORT" "$PANEL_PORT"; do [[ $p =~ ^[0-9]{2,5}$ ]] || die "port tidak valid: $p"; done
[ "$GATE_PORT" != "$ACS_PORT" ] && [ "$GATE_PORT" != "$PANEL_PORT" ] && [ "$ACS_PORT" != "$PANEL_PORT" ] || die "ketiga port harus berbeda"
[[ -z $PANEL_DOMAIN || $PANEL_DOMAIN =~ ^[a-z0-9.-]+(:[0-9]{2,5})?(,[a-z0-9.-]+(:[0-9]{2,5})?)*$ ]] || die "PANEL_DOMAIN tidak valid"

case $(uname -m) in
    x86_64) BIN=build/acs-linux-amd64; NODE_ARCH=x64 ;;
    aarch64) BIN=build/acs-linux-arm64; NODE_ARCH=arm64 ;;
    *) die "arsitektur tidak didukung: $(uname -m)" ;;
esac
REQ_FILES=(update.sh panel/server.js panel/cwmp-gate.js panel/cwmpauth.js panel/vparams.js panel/registry.js panel/public/cwmp.js panel/public/app.js panel/public/catalog.js panel/public/dashboard.js panel/public/icons.js)
if [ "$ACS_ENGINE" = node ]; then
    REQ_FILES+=(engine/server.js engine/soap.js engine/xml.js engine/model.js engine/store.js engine/connreq.js)
else
    REQ_FILES+=("$BIN" web/templates/index.html)
fi
for f in "${REQ_FILES[@]}"; do
    [ -f "$f" ] || die "file tidak ada di paket: $f"
done

CORE=/opt/$NAME
PANEL=/opt/$NAME-panel
NODE_DIR=/opt/$NAME-node
DATA=/var/lib/$NAME-panel
ENGINE_DATA=/var/lib/$NAME-engine
# aturan autentikasi ONU: dibaca gerbang, diubah panel; terpisah dari akun panel
CWMP_DIR=/var/lib/$NAME-cwmp
CWMP_GROUP=$NAME-cwmp
# status pembaruan ditulis root; panel hanya boleh menaruh permintaan di minta/
UPDATE_DIR=/var/lib/$NAME-update
PUSER=${NAME}panel

info "Paket sistem"
MISSING=()
command -v curl >/dev/null || MISSING+=(curl ca-certificates)
command -v xz >/dev/null || MISSING+=(xz-utils)
command -v nft >/dev/null || [ -x /usr/sbin/nft ] || MISSING+=(nftables)
command -v ss >/dev/null || MISSING+=(iproute2)
if [ "$ACS_ENGINE" = go ]; then
    command -v mariadb >/dev/null || MISSING+=(mariadb-server)
fi
if [ ${#MISSING[@]} -gt 0 ]; then
    apt-get update
    DEBIAN_FRONTEND=noninteractive apt-get install -y "${MISSING[@]}"
fi
NFT=$(command -v nft || echo /usr/sbin/nft)

# Hentikan service milik sendiri (saat memperbarui) lalu pastikan port kosong
for s in "$NAME-panel" "$NAME-gate" "$NAME"; do systemctl stop "$s" 2>/dev/null || true; done
for p in "$GATE_PORT" "$ACS_PORT" "$PANEL_PORT"; do
    if [ -n "$(ss -ltnH "sport = :$p")" ]; then
        die "port $p sudah dipakai aplikasi lain (GenieACS memakai 7547). Ganti, contoh: GATE_PORT=7557"
    fi
done

info "Node.js khusus panel (tidak mengubah Node sistem)"
node_ok() { [ -x "$NODE_DIR/bin/node" ] && "$NODE_DIR/bin/node" -e "require('node:sqlite')" >/dev/null 2>&1; }
if ! node_ok; then
    TMP=$(mktemp -d)
    BASE=https://nodejs.org/dist/latest-v22.x
    curl -fsSL -o "$TMP/SHASUMS256.txt" "$BASE/SHASUMS256.txt"
    FILE=$(awk -v s="-linux-$NODE_ARCH.tar.xz" 'index($2, s) { print $2 }' "$TMP/SHASUMS256.txt")
    [ -n "$FILE" ] || die "berkas Node.js tidak ditemukan"
    curl -fsSL -o "$TMP/$FILE" "$BASE/$FILE"
    (cd "$TMP" && grep " $FILE\$" SHASUMS256.txt | sha256sum -c -) || die "checksum Node.js tidak cocok"
    mkdir -p "$NODE_DIR"
    tar -xJf "$TMP/$FILE" -C "$NODE_DIR" --strip-components=1
    rm -rf "$TMP"
    node_ok || die "Node.js tidak bisa dipakai"
fi

info "Database & cadangan (mesin: $ACS_ENGINE)"
umask 077
rand() { od -An -N24 -tx1 /dev/urandom | tr -d ' \n'; }
DB_DSN=
API_KEY=
if [ -f "$CORE/.env" ]; then
    DB_DSN=$(sed -n 's/^DB_DSN=//p' "$CORE/.env" || true)
    API_KEY=$(sed -n 's/^ENGINE_API_KEY=//p' "$CORE/.env" || true)
    [ -n "$API_KEY" ] || API_KEY=$(sed -n 's/^API_KEY=//p' "$CORE/.env" || true)
    BACKUP=/var/backups/$NAME/$(date +%Y%m%d-%H%M%S)
    mkdir -p "$BACKUP"
    if [ -n "$DB_DSN" ] && [ -n "$(ss -ltnH 'sport = :3306')" ]; then
        DB_PW=${DB_DSN#*:}
        DB_PW=${DB_PW%%@*}
        DUMP=$(command -v mariadb-dump || command -v mysqldump || echo /www/server/mysql/bin/mariadb-dump)
        if [ -x "$DUMP" ]; then
            MYSQL_PWD="$DB_PW" "$DUMP" -h127.0.0.1 -u"$NAME" --single-transaction --no-tablespaces "$NAME" > "$BACKUP/acs.sql" || { [ "$ACS_ENGINE" = node ] || die "cadangan database gagal"; }
        fi
    fi
    cp -a "$CORE/.env" "$BACKUP/core.env"
    [ -d "$DATA" ] && cp -a "$DATA" "$BACKUP/panel-data"
    [ -d "$ENGINE_DATA" ] && cp -a "$ENGINE_DATA" "$BACKUP/engine-data"
    info "Cadangan: $BACKUP"
fi
[ -n "$API_KEY" ] || API_KEY=$(rand)
if [ "$ACS_ENGINE" = go ] && [ -z "$DB_DSN" ]; then
    # Database yang sudah jalan (mis. MariaDB bawaan aaPanel) dipakai apa adanya; systemctl hanya bila belum jalan
    db_ok() { mariadb -uroot -e 'select 1' >/dev/null 2>&1; }
    if ! db_ok; then
        [ -n "$(ss -ltnH 'sport = :3306')" ] || systemctl enable --now mariadb >/dev/null 2>&1 || die "MariaDB tidak bisa dijalankan"
        if ! db_ok; then
            [ -t 0 ] || die "tidak bisa masuk MariaDB sebagai root. Pakai: sudo MYSQL_PWD=... ./install.sh"
            read -rsp "Password root MariaDB: " MYSQL_PWD; echo; export MYSQL_PWD
            db_ok || die "password root MariaDB salah"
        fi
    fi
    [ -z "$(mariadb -uroot -N -e "show databases like '$NAME'")" ] || die "database '$NAME' sudah ada dan bukan hasil installer ini. Pakai NAME=lain."
    DB_PASS=$(rand)
    mariadb -uroot <<SQL
CREATE DATABASE \`$NAME\`;
CREATE USER '$NAME'@'localhost' IDENTIFIED BY '$DB_PASS';
CREATE USER '$NAME'@'127.0.0.1' IDENTIFIED BY '$DB_PASS';
GRANT ALL PRIVILEGES ON \`$NAME\`.* TO '$NAME'@'localhost';
GRANT ALL PRIVILEGES ON \`$NAME\`.* TO '$NAME'@'127.0.0.1';
SQL
    DB_DSN="$NAME:$DB_PASS@tcp(127.0.0.1:3306)/$NAME?parseTime=true"
fi
umask 022

info "Menyalin berkas"
id "$NAME" >/dev/null 2>&1 || useradd --system --no-create-home --shell /usr/sbin/nologin "$NAME"
id "$PUSER" >/dev/null 2>&1 || useradd --system --no-create-home --shell /usr/sbin/nologin "$PUSER"
install -d -m 755 "$CORE" "$CORE/engine" "$CORE/web" "$CORE/web/templates" "$PANEL" "$PANEL/public"
install -d -m 700 -o "$NAME" -g "$NAME" "$ENGINE_DATA"
install -d -m 700 -o "$PUSER" -g "$PUSER" "$DATA"
getent group "$CWMP_GROUP" >/dev/null || groupadd --system "$CWMP_GROUP"
id "$NAME-gate" >/dev/null 2>&1 || useradd --system --no-create-home --shell /usr/sbin/nologin "$NAME-gate"
# "mtacs-admin" berjalan lewat runuser (tanpa SupplementaryGroups): berkas WAL buatan gerbang harus bisa dibukanya
usermod -aG "$CWMP_GROUP" "$PUSER"
install -d -m 2770 -o "$PUSER" -g "$CWMP_GROUP" "$CWMP_DIR"
# SQLite membuat berkas 0644; disiapkan 0660 supaya gerbang dan panel sama-sama bisa menulis
[ -f "$CWMP_DIR/cwmp.db" ] || install -m 660 -o "$PUSER" -g "$CWMP_GROUP" /dev/null "$CWMP_DIR/cwmp.db"
if [ "$ACS_ENGINE" = node ]; then
    install -m 644 engine/server.js engine/soap.js engine/xml.js engine/model.js engine/store.js engine/connreq.js "$CORE/engine/"
else
    install -m 755 "$BIN" "$CORE/acs"
    install -m 644 web/templates/index.html "$CORE/web/templates/index.html"
fi
install -m 644 panel/server.js panel/cwmp-gate.js panel/cwmpauth.js panel/vparams.js panel/registry.js panel/README.md "$PANEL/"
install -m 644 panel/public/* "$PANEL/public/"

install -d -m 755 -o root -g root "$UPDATE_DIR"
install -d -m 770 -o root -g "$PUSER" "$UPDATE_DIR/minta"
install -m 755 update.sh "$CORE/update.sh"
# tombol pembaruan hanya aktif bila dipasang dari clone git
if [ -d .git ]; then pwd > "$CORE/source.path"; else rm -f "$CORE/source.path"; fi

write_env() { # berkas grup isi
    (umask 077; printf '%s\n' "$3" > "$1.new")
    chown "root:$2" "$1.new"
    chmod 640 "$1.new"
    mv "$1.new" "$1"
}
if [ "$ACS_ENGINE" = node ]; then
    write_env "$CORE/.env" "$NAME" "ENGINE_PORT=$ACS_PORT
ENGINE_DATA=$ENGINE_DATA
ENGINE_API_KEY=$API_KEY
API_KEY=$API_KEY${DB_DSN:+
DB_DSN=$DB_DSN}"
else
    write_env "$CORE/.env" "$NAME" "ACS_PORT=$ACS_PORT
DB_DSN=$DB_DSN
API_KEY=$API_KEY"
fi
write_env "$PANEL/.env" "$PUSER" "PANEL_PORT=$PANEL_PORT
PANEL_DATA=$DATA
UPDATE_DIR=$UPDATE_DIR
CWMP_DB=$CWMP_DIR/cwmp.db
ACS_UPSTREAM=http://127.0.0.1:$ACS_PORT
ACS_API_KEY=$API_KEY
PANEL_HOSTS=$PANEL_DOMAIN"
printf 'MODEM_SUBNET=%s\nLISTEN_IP=%s\nGATE_PORT=%s\nACS_PORT=%s\nPANEL_PORT=%s\nPANEL_DOMAIN=%s\nACS_ENGINE=%s\n' \
    "$MODEM_SUBNET" "$LISTEN_IP" "$GATE_PORT" "$ACS_PORT" "$PANEL_PORT" "$PANEL_DOMAIN" "$ACS_ENGINE" > "$CONF"

# Log: hanya baris kejadian; isi parameter (termasuk password perangkat) tidak dicatat
cat > "$CORE/run.sh" <<EOF
#!/bin/sh
$CORE/acs 2>&1 | grep --line-buffered -E '^[0-9]{4}/[0-9]{2}/[0-9]{2} .*(Server|server|Connected to|saved/updated|enqueued|Processing Task|Connection Request|Received [A-Za-z]+Response|ailed|rror)|^Starting ACS'
EOF
chmod 755 "$CORE/run.sh"

# Firewall tambahan di tabel sendiri; tidak mengubah ufw atau aturan lain
{
    echo "table inet ${NAME}_guard"
    echo "delete table inet ${NAME}_guard"
    echo "table inet ${NAME}_guard {"
    echo "  chain input {"
    echo "    type filter hook input priority -10; policy accept;"
    echo "    iifname \"lo\" accept"
    echo "    tcp dport $ACS_PORT drop"
    if [ "$MODEM_SUBNET" != any ]; then
        echo "    meta nfproto ipv6 tcp dport $GATE_PORT drop"
        echo "    tcp dport $GATE_PORT ip saddr != { $MODEM_SUBNET } drop"
    fi
    echo "  }"
    echo "}"
} > "$CORE/firewall.nft"
$NFT -c -f "$CORE/firewall.nft" || die "aturan firewall tidak valid"

HARDEN="NoNewPrivileges=yes
CapabilityBoundingSet=
ProtectSystem=strict
ProtectHome=yes
PrivateTmp=yes
PrivateDevices=yes
ProtectKernelTunables=yes
ProtectKernelModules=yes
ProtectControlGroups=yes
RestrictSUIDSGID=yes"

cat > "/etc/systemd/system/$NAME-firewall.service" <<EOF
[Unit]
Description=Firewall ACS $NAME
After=nftables.service ufw.service

[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=$NFT -f $CORE/firewall.nft
ExecStop=$NFT delete table inet ${NAME}_guard

[Install]
WantedBy=multi-user.target
EOF

if [ "$ACS_ENGINE" = node ]; then
cat > "/etc/systemd/system/$NAME.service" <<EOF
[Unit]
Description=Mesin ACS Lite ($NAME)
Requires=$NAME-firewall.service
After=network.target $NAME-firewall.service

[Service]
User=$NAME
Group=$NAME
WorkingDirectory=$CORE/engine
EnvironmentFile=$CORE/.env
ExecStart=$NODE_DIR/bin/node $CORE/engine/server.js
Restart=always
RestartSec=5
$HARDEN
ReadWritePaths=$ENGINE_DATA
IPAddressDeny=any
IPAddressAllow=localhost 10.0.0.0/8 172.16.0.0/12 192.168.0.0/16 100.64.0.0/10

[Install]
WantedBy=multi-user.target
EOF
else
cat > "/etc/systemd/system/$NAME.service" <<EOF
[Unit]
Description=acslite TR-069 ($NAME)
Requires=$NAME-firewall.service
After=network.target mariadb.service mysqld.service $NAME-firewall.service

[Service]
User=$NAME
Group=$NAME
WorkingDirectory=$CORE
EnvironmentFile=$CORE/.env
ExecStart=$CORE/run.sh
Restart=always
RestartSec=5
$HARDEN
IPAddressDeny=any
IPAddressAllow=localhost 10.0.0.0/8 172.16.0.0/12 192.168.0.0/16 100.64.0.0/10

[Install]
WantedBy=multi-user.target
EOF
fi

cat > "/etc/systemd/system/$NAME-gate.service" <<EOF
[Unit]
Description=Gerbang CWMP ($NAME)
Requires=$NAME-firewall.service
After=network-online.target $NAME.service $NAME-firewall.service
Wants=network-online.target

[Service]
User=$NAME-gate
Group=$CWMP_GROUP
UMask=0007
Environment=GATE_PORT=$GATE_PORT GATE_UPSTREAM_PORT=$ACS_PORT CWMP_DB=$CWMP_DIR/cwmp.db
ExecStart=$NODE_DIR/bin/node $PANEL/cwmp-gate.js $LISTEN_IP
Restart=always
RestartSec=5
$HARDEN
ReadWritePaths=$CWMP_DIR

[Install]
WantedBy=multi-user.target
EOF

cat > "/etc/systemd/system/$NAME-panel.service" <<EOF
[Unit]
Description=ACS Panel ($NAME)
After=network.target $NAME.service
StartLimitIntervalSec=0

[Service]
User=$PUSER
Group=$PUSER
SupplementaryGroups=$CWMP_GROUP
UMask=0007
WorkingDirectory=$PANEL
ExecStart=$NODE_DIR/bin/node $PANEL/server.js
Restart=always
RestartSec=5
$HARDEN
ReadWritePaths=$DATA $CWMP_DIR $UPDATE_DIR/minta

[Install]
WantedBy=multi-user.target
EOF

cat > "/etc/systemd/system/$NAME-update.service" <<EOF
[Unit]
Description=Pembaruan ACS ($NAME)

[Service]
Type=oneshot
Environment=HOME=/root NAME=$NAME
ExecStart=/bin/bash $CORE/update.sh
TimeoutStartSec=900
EOF

cat > "/etc/systemd/system/$NAME-update.path" <<EOF
[Unit]
Description=Menunggu tombol pembaruan ($NAME)

[Path]
PathExists=$UPDATE_DIR/minta/update

[Install]
WantedBy=multi-user.target
EOF

cat > "/usr/local/bin/$NAME-update" <<EOF
#!/bin/sh
# Ambil versi terbaru dari git lalu pasang
[ "\$(id -u)" = 0 ] || { echo "jalankan dengan sudo"; exit 1; }
systemctl start $NAME-update.service
r=\$?
cat $UPDATE_DIR/log
exit \$r
EOF
chmod 755 "/usr/local/bin/$NAME-update"

cat > "/usr/local/bin/$NAME-admin" <<EOF
#!/bin/sh
# Tanpa argumen: buat/reset admin. "2fa <username>": buat kunci 2FA
[ "\$(id -u)" = 0 ] || { echo "jalankan dengan sudo"; exit 1; }
cd $PANEL && exec runuser -u $PUSER -- $NODE_DIR/bin/node server.js "\${1:-add-admin}" \${2:+"\$2"}
EOF
chmod 755 "/usr/local/bin/$NAME-admin"

systemctl daemon-reload
systemctl enable "$NAME-firewall" "$NAME" "$NAME-gate" "$NAME-panel" >/dev/null 2>&1
systemctl restart "$NAME-firewall"
if [ -f "$CORE/source.path" ]; then systemctl enable --now "$NAME-update.path" >/dev/null 2>&1; else systemctl disable --now "$NAME-update.path" >/dev/null 2>&1 || true; fi
systemctl restart "$NAME" "$NAME-gate"

count_users() {
    (cd "$PANEL" && runuser -u "$PUSER" -- "$NODE_DIR/bin/node" --no-warnings -e "
const {DatabaseSync}=require('node:sqlite');
try { console.log(new DatabaseSync('$DATA/panel.db').prepare('select count(*) n from users').get().n) } catch { console.log(0) }")
}
HAS_USER=$(count_users)
if [ "$HAS_USER" = 0 ] && [ -t 0 ]; then
    info "Buat akun admin panel"
    "/usr/local/bin/$NAME-admin" || true
    HAS_USER=$(count_users)
fi
systemctl restart "$NAME-panel"
sleep 5

echo
STATUS=0
for s in "$NAME-firewall" "$NAME" "$NAME-gate" "$NAME-panel"; do
    printf '  %-18s %s\n' "$s" "$(systemctl is-active "$s" || true)"
    # panel tanpa akun admin memang menunggu, bukan kegagalan
    systemctl is-active --quiet "$s" || { [ "$s" = "$NAME-panel" ] && [ "$HAS_USER" = 0 ]; } || STATUS=1
done
IP=$LISTEN_IP
[ "$IP" != 0.0.0.0 ] || IP=$(hostname -I | awk '{print $1}')
echo
echo "ACS URL di modem : http://$IP:$GATE_PORT/"
if [ -n "$PANEL_DOMAIN" ]; then
    echo "Panel            : https://$PANEL_DOMAIN  (pasang reverse proxy, lihat nginx-panel.conf.contoh)"
else
    echo "Panel            : dari komputer Anda jalankan: ssh -L $PANEL_PORT:127.0.0.1:$PANEL_PORT user@$IP"
    echo "                   lalu buka http://localhost:$PANEL_PORT"
fi
[ "$HAS_USER" != 0 ] || echo "Akun admin       : sudo $NAME-admin   (panel baru jalan setelah akun dibuat)"
if command -v ufw >/dev/null && ufw status 2>/dev/null | grep -q '^Status: active'; then
    echo
    echo "ufw aktif: izinkan modem dengan  ufw allow from <subnet> to any port $GATE_PORT proto tcp"
fi
[ $STATUS = 0 ] || die "ada service yang tidak jalan; cek: journalctl -u <nama> -e"
if [ -f "$CORE/source.path" ]; then
    git rev-parse --short HEAD > "$UPDATE_DIR/version"
    git remote get-url origin 2>/dev/null | sed -nE 's#.*github\.com[:/]([^/]+/[^/.]+)(\.git)?$#\1#p' > "$UPDATE_DIR/repo" || true
else
    echo "paket $(date +%F)" > "$UPDATE_DIR/version"
fi
