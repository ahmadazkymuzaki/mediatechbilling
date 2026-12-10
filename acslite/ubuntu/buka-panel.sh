#!/bin/bash
# Buka ACS Panel lewat HTTPS di port 7580 (nginx aaPanel, atau nginx Ubuntu bila tanpa aaPanel). Login dari luar wajib 2FA.
#   bash buka-panel.sh [IP-publik-atau-domain ...]
#   BILLING_IP=192.168.1.10 bash buka-panel.sh   # izinkan server Billing di mesin lain (diingat)
set -euo pipefail
die() { echo "GAGAL: $*" >&2; exit 1; }
[ "$(id -u)" = 0 ] || die "jalankan sebagai root"
PORT_LUAR=7580
PANEL=/opt/mtacs-panel
grep -q totpStep $PANEL/server.js 2>/dev/null || die "panel belum versi 2FA; jalankan install.sh dari paket terbaru dulu"

if [ -x /www/server/nginx/sbin/nginx ]; then
    NGINX=/www/server/nginx/sbin/nginx
    CONF=/www/server/panel/vhost/nginx/acs-panel.conf
    muat_ulang() { /etc/init.d/nginx reload; }
else
    [ ! -d /www/server/panel ] || die "pasang nginx dulu dari App Store aaPanel"
    if ! command -v nginx >/dev/null || ! command -v openssl >/dev/null; then
        apt-get update
        DEBIAN_FRONTEND=noninteractive apt-get install -y nginx openssl
    fi
    NGINX=$(command -v nginx)
    CONF=/etc/nginx/conf.d/acs-panel.conf
    muat_ulang() { systemctl enable --now nginx && systemctl reload nginx; }
fi
if [ ! -f $CONF ] && [ -n "$(ss -ltnH "sport = :$PORT_LUAR")" ]; then die "port $PORT_LUAR sudah dipakai"; fi

ALAMAT="$(hostname -I | awk '{print $1}') $*"
HOSTS= SAN=
for a in $ALAMAT; do
    [[ $a =~ ^[a-z0-9.-]+$ ]] || die "alamat tidak valid: $a"
    HOSTS+="${HOSTS:+,}$a:$PORT_LUAR"
    if [[ $a =~ ^[0-9.]+$ ]]; then SAN+="${SAN:+,}IP:$a"; else SAN+="${SAN:+,}DNS:$a"; fi
done

mkdir -p /etc/mtacs-tls
# sertifikat lama dipakai lagi selama alamatnya sama, supaya Billing tidak perlu ditempeli ulang
if [ ! -f /etc/mtacs-tls/panel.crt ] || [ "$(cat /etc/mtacs-tls/san 2>/dev/null)" != "$SAN" ]; then
    (umask 077; openssl req -x509 -nodes -newkey rsa:2048 -days 825 -keyout /etc/mtacs-tls/panel.key \
        -out /etc/mtacs-tls/panel.crt -subj "/CN=${ALAMAT%% *}" -addext "subjectAltName=$SAN" 2>/dev/null)
    echo "$SAN" > /etc/mtacs-tls/san
fi
BILLING_IP=${BILLING_IP:-$(cat /etc/mtacs-tls/billing-ip 2>/dev/null || true)}
if [ -n "$BILLING_IP" ]; then
    [[ $BILLING_IP =~ ^([0-9]{1,3}\.){3}[0-9]{1,3}$ ]] || die "BILLING_IP tidak valid"
    echo "$BILLING_IP" > /etc/mtacs-tls/billing-ip
    API_BILLING="allow $BILLING_IP; deny all; proxy_pass http://127.0.0.1:7548;"
else
    API_BILLING="return 404;"
fi
[ ! -f $CONF ] || cp $CONF /etc/mtacs-tls/nginx.sebelumnya
cat > $CONF <<'NGINX_CONF'
limit_req_zone $binary_remote_addr zone=acslogin:1m rate=10r/m;
server {
    listen 7580 ssl;
    ssl_certificate     /etc/mtacs-tls/panel.crt;
    ssl_certificate_key /etc/mtacs-tls/panel.key;
    ssl_protocols       TLSv1.2 TLSv1.3;
    server_tokens       off;
    client_max_body_size 64k;
    proxy_set_header Host $http_host;
    proxy_set_header X-Real-IP $remote_addr;

    # API untuk Billing: ditutup, kecuali untuk IP server Billing
    location /api/integrations/ { __API_BILLING__ }
    location = /api/login {
        limit_req zone=acslogin burst=5 nodelay;
        proxy_pass http://127.0.0.1:7548;
    }
    location / { proxy_pass http://127.0.0.1:7548; }
}
NGINX_CONF
sed -i "s|__API_BILLING__|$API_BILLING|" $CONF
if ! $NGINX -t; then
    if [ -f /etc/mtacs-tls/nginx.sebelumnya ]; then cp /etc/mtacs-tls/nginx.sebelumnya $CONF; else rm $CONF; fi
    die "konfigurasi nginx ditolak, dibatalkan"
fi
sed -i "s/^PANEL_HOSTS=.*/PANEL_HOSTS=$HOSTS/" $PANEL/.env
sed -i "s/^PANEL_DOMAIN=.*/PANEL_DOMAIN=$HOSTS/" /etc/mtacs.conf
systemctl restart mtacs-panel
muat_ulang
if command -v ufw >/dev/null; then ufw allow $PORT_LUAR/tcp; fi
sleep 3
systemctl is-active mtacs-panel
for a in $ALAMAT; do echo "Panel: https://$a:$PORT_LUAR"; done
[ -z "$BILLING_IP" ] || echo "API Billing dibuka untuk $BILLING_IP. Sertifikat untuk Billing: cat /etc/mtacs-tls/panel.crt"
