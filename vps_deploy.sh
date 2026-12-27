#!/usr/bin/env bash
set -euo pipefail

# RinTradeView One-Command VPS Installer (Ubuntu 22.04 / 24.04, VDSina / EU VPS)
# Usage:
#   With domain (auto HTTPS via Let's Encrypt):
#     bash vps_deploy.sh yourdomain.ru
#   Without domain (HTTP on server IP, port 80):
#     bash vps_deploy.sh

DOMAIN="${1:-}"
APP_DIR="/opt/rintradeview"
REPO_URL="https://github.com/GrinchEpta/RinTradeView.git"

echo "=== [1/5] Installing Docker, Git & UFW ==="
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq curl git ca-certificates ufw

if ! command -v docker >/dev/null 2>&1; then
  curl -fsSL https://get.docker.com | sh
fi
systemctl enable --now docker

echo "=== [2/5] Cloning / Updating RinTradeView ==="
if [ -d "$APP_DIR/.git" ]; then
  git -C "$APP_DIR" fetch origin main
  git -C "$APP_DIR" reset --hard origin/main
else
  rm -rf "$APP_DIR"
  git clone --depth 1 "$REPO_URL" "$APP_DIR"
fi

mkdir -p "$APP_DIR/data" "$APP_DIR/caddy_data" "$APP_DIR/caddy_config"

echo "=== [3/5] Writing Caddyfile & docker-compose.yml ==="
if [ -n "$DOMAIN" ]; then
  cat > "$APP_DIR/Caddyfile" <<EOF
${DOMAIN} {
    encode gzip zstd
    reverse_proxy rintradeview:7860 {
        flush_interval -1
    }
}
EOF
else
  cat > "$APP_DIR/Caddyfile" <<'EOF'
:80 {
    encode gzip zstd
    reverse_proxy rintradeview:7860 {
        flush_interval -1
    }
}
EOF
fi

cat > "$APP_DIR/docker-compose.yml" <<'EOF'
services:
  rintradeview:
    build: .
    container_name: rintradeview
    restart: unless-stopped
    environment:
      - PORT=7860
    volumes:
      - ./data:/app/data
    expose:
      - "7860"

  caddy:
    image: caddy:2-alpine
    container_name: rintradeview-caddy
    restart: unless-stopped
    ports:
      - "80:80"
      - "443:443"
    volumes:
      - ./Caddyfile:/etc/caddy/Caddyfile:ro
      - ./caddy_data:/data
      - ./caddy_config:/config
    depends_on:
      - rintradeview
EOF

echo "=== [4/5] Configuring Firewall (22, 80, 443) ==="
ufw allow 22/tcp >/dev/null 2>&1 || true
ufw allow 80/tcp >/dev/null 2>&1 || true
ufw allow 443/tcp >/dev/null 2>&1 || true
ufw --force enable >/dev/null 2>&1 || true

echo "=== [5/5] Building & Starting RinTradeView 24/7 ==="
cd "$APP_DIR"
docker compose up -d --build

echo ""
echo "=========================================="
echo "  RinTradeView успешно запущен 24/7!"
if [ -n "$DOMAIN" ]; then
  echo "  URL: https://${DOMAIN}"
else
  IP=$(curl -fsS https://api.ipify.org || hostname -I | awk '{print $1}')
  echo "  URL: http://${IP}"
fi
echo "=========================================="
