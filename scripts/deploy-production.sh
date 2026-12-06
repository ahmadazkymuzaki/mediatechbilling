#!/usr/bin/env bash
# ==============================================================================
# MediaTechBilling — Safe & Reproducible Linux Production Deployment Script
# Includes pre-deploy backup, platform-native npm ci, native module checks,
# health check gating, graceful PM2 reload, and automatic rollback on failure.
# ==============================================================================
set -euo pipefail

APP_DIR="${APP_DIR:-$(pwd)}"
PM2_APP_NAME="${PM2_APP_NAME:-mediatech-billing}"
BACKUP_ROOT="${BACKUP_ROOT:-$APP_DIR/backups/deployments}"
TS="$(date +%Y%m%d_%H%M%S)"
BACKUP_DIR="$BACKUP_ROOT/$TS"

echo "=== [1/7] Pre-Deployment Environment Check ==="
NODE_VER="$(node -v)"
echo "Node.js: $NODE_VER | OS: $(uname -s)/$(uname -m)"
node -e "const v=process.version.slice(1).split('.').map(Number); if(v[0]<20||(v[0]===20&&v[1]<9)){console.error('ERROR: Node.js >= 20.9.0 required'); process.exit(1);}"

if [ ! -f "$APP_DIR/package.json" ] || [ ! -f "$APP_DIR/package-lock.json" ]; then
  echo "ERROR: package.json or package-lock.json missing in $APP_DIR"
  exit 1
fi

echo "=== [2/7] Creating Pre-Deployment Backups ($BACKUP_DIR) ==="
mkdir -p "$BACKUP_DIR"
[ -f "$APP_DIR/data/billing.db" ] && cp -a "$APP_DIR/data/billing.db"* "$BACKUP_DIR/" || true
[ -f "$APP_DIR/.env" ] && cp -a "$APP_DIR/.env" "$BACKUP_DIR/.env" && chmod 600 "$BACKUP_DIR/.env" || true
[ -f "$APP_DIR/settings.json" ] && cp -a "$APP_DIR/settings.json" "$BACKUP_DIR/settings.json" || true
[ -d "$APP_DIR/fcm" ] && cp -a "$APP_DIR/fcm" "$BACKUP_DIR/fcm" && chmod 700 "$BACKUP_DIR/fcm" || true

# Archive current source code (excluding heavy runtime dirs) for instant rollback
tar --exclude='node_modules' --exclude='data' --exclude='logs' --exclude='backups' \
    --exclude='whatsapp-session' --exclude='private_uploads' --exclude='.env' \
    --exclude='settings.json' --exclude='fcm' \
    -czf "$BACKUP_DIR/source-snapshot.tar.gz" -C "$APP_DIR" .

rollback() {
  echo "!!! DEPLOYMENT VALIDATION FAILED — INITIATING ROLLBACK !!!"
  tar -xzf "$BACKUP_DIR/source-snapshot.tar.gz" -C "$APP_DIR"
  [ -f "$BACKUP_DIR/.env" ] && cp -a "$BACKUP_DIR/.env" "$APP_DIR/.env"
  [ -f "$BACKUP_DIR/settings.json" ] && cp -a "$BACKUP_DIR/settings.json" "$APP_DIR/settings.json"
  [ -d "$BACKUP_DIR/fcm" ] && cp -a "$BACKUP_DIR/fcm/." "$APP_DIR/fcm/"
  if command -v pm2 >/dev/null 2>&1; then
    pm2 reload "$PM2_APP_NAME" --update-env || true
  fi
  echo "!!! ROLLBACK COMPLETE — Previous release restored from $BACKUP_DIR !!!"
  exit 1
}

echo "=== [3/7] Installing Production Dependencies (Linux Native Binaries) ==="
# Never copy Windows node_modules; always install with optional deps enabled for Sharp libvips
cd "$APP_DIR"
npm ci --omit=dev --include=optional || rollback

echo "=== [4/7] Securing Sensitive File Permissions ==="
[ -f "$APP_DIR/.env" ] && chmod 600 "$APP_DIR/.env" || true
[ -d "$APP_DIR/fcm" ] && chmod 700 "$APP_DIR/fcm" || true
[ -f "$APP_DIR/fcm/service-account.json" ] && chmod 600 "$APP_DIR/fcm/service-account.json" || true

echo "=== [5/7] Verifying Native Modules (Sharp, SQLite3, Bcrypt) & Health Check ==="
node scripts/production-healthcheck.js || rollback

echo "=== [6/7] Graceful PM2 Reload ==="
if command -v pm2 >/dev/null 2>&1; then
  pm2 reload "$PM2_APP_NAME" --update-env || rollback
  sleep 3
  pm2 status "$PM2_APP_NAME"
else
  echo "WARNING: PM2 not found; please restart service manager manually."
fi

echo "=== [7/7] Post-Deployment Health Check ==="
node scripts/production-healthcheck.js || rollback

echo "✅ DEPLOYMENT SUCCEEDED — Backup stored at $BACKUP_DIR"
