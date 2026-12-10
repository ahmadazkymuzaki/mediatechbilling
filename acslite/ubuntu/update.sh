#!/bin/bash
# Ambil versi terbaru dari git lalu pasang. Dijalankan service mtacs-update
# (tombol di panel, atau perintah "mtacs-update"). Tidak menerima masukan dari panel.
set -euo pipefail
NAME=${NAME:-mtacs}
CORE=${CORE:-/opt/$NAME}
DIR=${UPDATE_DIR:-/var/lib/$NAME-update}
rm -f "$DIR/minta/update"
exec 9>"$DIR/lock"
flock -n 9 || { echo "pembaruan lain sedang berjalan"; exit 0; }
umask 022
exec >"$DIR/log" 2>&1

status() { printf '{"state":"%s","at":"%s","message":"%s"}\n' "$1" "$(date -u +%FT%TZ)" "$2" >"$DIR/status.tmp"; mv "$DIR/status.tmp" "$DIR/status.json"; echo "==> $2"; }
gagal() { status gagal "$1"; exit 1; }

status berjalan "Mengambil versi terbaru"
SRC=$(cat "$CORE/source.path" 2>/dev/null) || gagal "instalasi ini bukan dari git, lihat panduan"
cd "$SRC"
git checkout -q main || gagal "folder sumber diubah manual"
git pull -q --ff-only || gagal "tidak bisa mengambil dari git, cek jaringan dan deploy key"
NEW=$(git rev-parse --short HEAD)
OLD=$(cat "$DIR/version" 2>/dev/null || true)
if [ "$NEW" = "$OLD" ]; then status selesai "Sudah versi terbaru ($NEW)"; exit 0; fi

status berjalan "Memasang versi $NEW"
if NAME=$NAME bash install.sh </dev/null; then status selesai "Diperbarui ke versi $NEW"; exit 0; fi

git cat-file -e "$OLD^{commit}" 2>/dev/null || gagal "pemasangan gagal dan tidak ada versi lama untuk dikembalikan"
echo "==> Mengembalikan versi $OLD"
git checkout -q "$OLD" || gagal "pemasangan gagal, versi lama tidak bisa diambil"
if NAME=$NAME bash install.sh </dev/null; then PESAN="Versi $NEW gagal dipasang, dikembalikan ke $OLD"
else PESAN="Versi $NEW gagal dan pengembalian ke $OLD juga gagal, periksa server"; fi
git checkout -q main
# jangan tinggalkan layanan dalam keadaan mati
systemctl start "$NAME" "$NAME-gate" "$NAME-panel" || true
gagal "$PESAN"
