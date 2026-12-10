#!/bin/sh
# Pengerasan acslite yang sudah terpasang (jalankan sekali sebagai root di WSL/Linux).
# Mengganti API key & password database, menjalankan service non-root, menyaring log.
set -eu
[ "$(id -u)" = 0 ] || { echo "jalankan sebagai root"; exit 1; }

# Cadangan (hanya root yang bisa membaca)
B="/root/acslite-backup-$(date +%Y%m%d-%H%M%S)"
umask 077
mkdir -p "$B"
cp -a /opt/acs/.env /etc/systemd/system/acslite.service "$B/"

export MYSQL_PWD="$(sed -n 's/^DB_DSN=[^:]*:\([^@]*\)@.*/\1/p' /opt/acs/.env)"
rand() { od -An -N24 -tx1 /dev/urandom | tr -d ' \n'; }
DBPASS="$(rand)"
APIKEY="$(rand)"
OLDUSER="$(sed -n 's/^DB_DSN=\([^:]*\):.*/\1/p' /opt/acs/.env)"
mariadb-dump -u"$OLDUSER" acs > "$B/acs.sql"

# Akun database khusus, hanya untuk database acs
if [ "$OLDUSER" = root ]; then
    mariadb -uroot <<SQL
CREATE OR REPLACE USER 'acslite'@'localhost' IDENTIFIED BY '$DBPASS';
CREATE OR REPLACE USER 'acslite'@'127.0.0.1' IDENTIFIED BY '$DBPASS';
GRANT ALL PRIVILEGES ON acs.* TO 'acslite'@'localhost';
GRANT ALL PRIVILEGES ON acs.* TO 'acslite'@'127.0.0.1';
SQL
    printf 'ACS_PORT=7547\nDB_DSN=acslite:%s@tcp(127.0.0.1:3306)/acs?parseTime=true\nAPI_KEY=%s\n' "$DBPASS" "$APIKEY" > /opt/acs/.env.new
else
    echo ".env sudah memakai akun khusus; tidak diubah." ; exit 0
fi

# Pengguna sistem tanpa login
id acslite >/dev/null 2>&1 || useradd --system --no-create-home --shell /usr/sbin/nologin acslite
mv /opt/acs/.env.new /opt/acs/.env
chown root:acslite /opt/acs/.env && chmod 640 /opt/acs/.env
chown -R root:root /opt/acs/acs /opt/acs/web
chmod 755 /opt/acs /opt/acs/acs /opt/acs/web /opt/acs/web/templates
chmod 644 /opt/acs/web/templates/*

# Log: hanya baris kejadian; isi parameter (termasuk password perangkat) tidak dicatat
cat > /opt/acs/run.sh <<'EOF'
#!/bin/sh
/opt/acs/acs 2>&1 | grep --line-buffered -E '^[0-9]{4}/[0-9]{2}/[0-9]{2} .*(Server|server|Connected to|saved/updated|enqueued|Processing Task|Connection Request|Received [A-Za-z]+Response|ailed|rror)|^Starting ACS'
EOF
chmod 755 /opt/acs/run.sh

mkdir -p /etc/systemd/system/acslite.service.d
cat > /etc/systemd/system/acslite.service.d/hardening.conf <<'EOF'
[Service]
User=acslite
Group=acslite
ExecStart=
ExecStart=/opt/acs/run.sh
StandardOutput=journal
StandardError=journal
NoNewPrivileges=yes
CapabilityBoundingSet=
ProtectSystem=strict
ProtectHome=yes
PrivateTmp=yes
PrivateDevices=yes
ProtectKernelTunables=yes
ProtectKernelModules=yes
ProtectControlGroups=yes
RestrictSUIDSGID=yes
# Drive Windows tidak terlihat oleh binary
InaccessiblePaths=-/mnt -/run/WSL
# Hanya boleh berbicara dengan jaringan lokal/privat (tidak bisa mengirim data ke internet)
IPAddressDeny=any
IPAddressAllow=localhost 10.0.0.0/8 172.16.0.0/12 192.168.0.0/16
EOF

# root database tidak lagi memakai password: hanya bisa lewat sudo di mesin ini
mariadb -uroot -e "ALTER USER 'root'@'localhost' IDENTIFIED VIA unix_socket"

systemctl daemon-reload
systemctl restart acslite
sleep 3
echo "cadangan: $B"
echo "service : $(systemctl is-active acslite)"
