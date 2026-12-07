#!/usr/bin/env bash
# =============================================================================
# MediaTech Billing — Safe Ubuntu + aaPanel Web Server & Firewall Audit Script
# =============================================================================
# Prinsip Keamanan (Sections 9 & 10):
# - 100% READ-ONLY AUDIT secara default (TIDAK mengubah aturan UFW/nftables atau me-restart SSH/aaPanel).
# - Mendeteksi otomatis Web Server aktual (Nginx vs Apache), port aaPanel aktual, port SSH aktual,
#   port aplikasi MediaTech Billing, serta mengecek apakah database/Redis terekspos ke publik (0.0.0.0).
#
# Cara jalankan di terminal Ubuntu VPS:
#   bash scripts/audit-ubuntu-aapanel-security.sh
# =============================================================================
set -u

echo "=================================================================="
echo " MEDIATECH BILLING — UBUNTU & AAPANEL INFRASTRUCTURE AUDIT"
echo " Waktu Audit : $(TZ='Asia/Jakarta' date '+%Y-%m-%d %H:%M:%S WIB')"
echo "=================================================================="

# 1. OS & Kernel
if [ -f /etc/os-release ]; then
    . /etc/os-release
    echo "[OS]          : ${PRETTY_NAME:-Ubuntu}"
fi
echo "[Kernel]      : $(uname -sr)"

# 2. Deteksi Port Penting (SSH & aaPanel) agar TIDAK PERNAH terkunci!
SSH_PORT=$(ss -tlnp 2>/dev/null | awk '/sshd/ {print $4}' | awk -F: '{print $NF}' | sort -u | tr '\n' ' ')
[ -z "$SSH_PORT" ] && SSH_PORT="22 (default)"
AAPANEL_PORT="Tidak terdeteksi"
if [ -f /www/server/panel/data/port.pl ]; then
    AAPANEL_PORT=$(tr -d ' \r\n' < /www/server/panel/data/port.pl)
fi
echo "[SSH Port]    : ${SSH_PORT}"
echo "[aaPanel Port]: ${AAPANEL_PORT}"

# 3. Deteksi Web Server Aktual (Nginx vs Apache)
echo ""
echo "--- [1] AUDIT WEB SERVER AKTUAL ---"
if pgrep -x nginx >/dev/null 2>&1; then
    NGINX_BIN=$(command -v nginx || echo "/www/server/nginx/sbin/nginx")
    echo "[AKTIF] Nginx terdeteksi (${NGINX_BIN})"
    $NGINX_BIN -v 2>&1 || true
    if [ -d /www/server/panel/vhost/nginx ]; then
        echo "  -> Direktori vhost aaPanel Nginx ditemukan: /www/server/panel/vhost/nginx"
        if [ -f /www/server/panel/vhost/nginx/00_mediatech_limit_zones.conf ]; then
            echo "  -> [OK] Zone rate-limit Nginx MediaTech sudah terpasang."
        else
            echo "  -> [REKOMENDASI] Salin deploy/aapanel/nginx-http-zones.conf ke /www/server/panel/vhost/nginx/00_mediatech_limit_zones.conf"
        fi
    fi
elif pgrep -x apache2 >/dev/null 2>&1 || pgrep -x httpd >/dev/null 2>&1; then
    echo "[AKTIF] Apache/httpd terdeteksi."
    echo "  -> [REKOMENDASI] Sertakan deploy/aapanel/apache-site-security.conf pada konfigurasi vhost aaPanel."
else
    echo "[PERHATIAN] Tidak mendeteksi proses nginx maupun apache2/httpd yang berjalan."
fi

# 4. Audit Eksposur Port Publik (Database, Redis, Node.js Backend)
echo ""
echo "--- [2] AUDIT PORT LISTENING & EKSPOSUR DATABASE ---"
if command -v ss >/dev/null 2>&1; then
    ss -tlnp 2>/dev/null | grep -E ':(22|80|443|3306|5432|6379|27017|4555|8855|3001|7800|8888)\b' || true

    for DB_PORT in 3306 5432 6379 27017; do
        EXPOSED=$(ss -tln 2>/dev/null | awk '{print $4}' | grep -E "(0\.0\.0\.0|\\*|::):${DB_PORT}$" || true)
        if [ -n "$EXPOSED" ]; then
            echo "  -> [PERINGATAN TINGGI] Port layanan internal ${DB_PORT} bind ke publik (${EXPOSED})! Batasi ke 127.0.0.1 atau tutup di UFW."
        else
            echo "  -> [AMAN] Port ${DB_PORT} tidak terekspos ke publik."
        fi
    done
fi

# 5. Audit Status Firewall (UFW / nftables)
echo ""
echo "--- [3] AUDIT FIREWALL (UFW / NFTABLES) ---"
if command -v ufw >/dev/null 2>&1; then
    echo "[UFW Status]:"
    ufw status verbose 2>/dev/null || echo "  (Jalankan skrip ini dengan sudo untuk melihat detail aturan UFW)"
fi

if command -v nft >/dev/null 2>&1; then
    NFT_LINES=$(nft list ruleset 2>/dev/null | wc -l || echo 0)
    echo "[nftables]    : Terpasang (${NFT_LINES} baris aturan terlihat)"
fi

echo ""
echo "--- [4] PANDUAN PERINTAH UFW AMAN (JANGAN JALANKAN SEBELUM CEK PORT SSH & AAPANEL!) ---"
echo "  # Pastikan port SSH (${SSH_PORT}) dan aaPanel (${AAPANEL_PORT}) DIIZINKAN lebih dulu:"
echo "  # sudo ufw allow ${SSH_PORT}/tcp comment 'SSH Admin'"
if [ "$AAPANEL_PORT" != "Tidak terdeteksi" ]; then
    echo "  # sudo ufw allow ${AAPANEL_PORT}/tcp comment 'aaPanel Management'"
fi
echo "  # sudo ufw allow 80/tcp comment 'HTTP Web'"
echo "  # sudo ufw allow 443/tcp comment 'HTTPS Web'"
echo "  # sudo ufw deny 3306/tcp comment 'Block Public MySQL'"
echo "  # sudo ufw deny 6379/tcp comment 'Block Public Redis'"
echo "=================================================================="
