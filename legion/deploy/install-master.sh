#!/usr/bin/env bash
# Installs the General in an Ubuntu 24.04 container or VPS, from GitHub. Run it there as root.
# Run it again to update. Data, password and settings stay.
#
#   LEGION_TZ=Asia/Karachi ./install-master.sh [legion.example.com]
#
# With a domain, Caddy serves the dashboard over HTTPS and gets the certificate by itself.
# The domain must point to this machine, and ports 80 and 443 must reach it.
set -euo pipefail

DOMAIN=${1:-}
REPO=${LEGION_REPO:-https://github.com/mughal41/google_map_extractor_plugin.git}
BRANCH=${LEGION_BRANCH:-headless-fleet}
SOURCE=/opt/legion-source
PORT=8700
export DEBIAN_FRONTEND=noninteractive NEEDRESTART_SUSPEND=1 NPM_CONFIG_UPDATE_NOTIFIER=false

log() { echo "[$(date +%T)] $*"; }
apt_get() { apt-get -o DPkg::Lock::Timeout=300 -qq "$@" >/dev/null; }

[ "$(id -u)" = 0 ] || { echo "Run this as root"; exit 1; }
[[ -z $DOMAIN || $DOMAIN =~ ^([A-Za-z0-9-]+\.)+[A-Za-z0-9-]+$ ]] || { echo "Write the domain like legion.example.com"; exit 1; }

log "Installing PostgreSQL and tools"
apt_get update
apt_get install -y --no-install-recommends postgresql openssh-client git curl ca-certificates xz-utils gnupg tzdata

log "Downloading Legion"
if [ -d "$SOURCE/.git" ]; then
  git -C "$SOURCE" remote set-url origin "$REPO"
  git -C "$SOURCE" fetch -q --depth 1 origin "$BRANCH"
  git -C "$SOURCE" reset -q --hard FETCH_HEAD
else
  git clone -q --depth 1 --branch "$BRANCH" "$REPO" "$SOURCE"
fi
ln -sfn "$SOURCE/legion" /opt/legion

case "$(uname -m)" in x86_64) arch=x64 ;; aarch64) arch=arm64 ;; *) echo "Unsupported processor"; exit 1 ;; esac
if ! /usr/local/bin/node -e 'process.exit(+process.versions.node.split(".")[0] >= 24 ? 0 : 1)' 2>/dev/null; then
  log "Installing Node.js 24"
  # Left in /tmp, which the system clears by itself.
  dir=$(mktemp -d)
  curl -fsS -o "$dir/sums" https://nodejs.org/dist/latest-v24.x/SHASUMS256.txt
  file=$(grep -o "node-v24[0-9.]*-linux-$arch.tar.xz" "$dir/sums" | head -1)
  curl -fsS -o "$dir/$file" "https://nodejs.org/dist/latest-v24.x/$file"
  (cd "$dir" && grep " $file\$" sums | sha256sum -c --quiet -)
  tar -xJf "$dir/$file" --no-same-owner --strip-components=1 -C /usr/local --exclude='*.md' --exclude='*/LICENSE'
fi

log "Installing packages"
(cd /opt/legion && PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 npm ci --omit=dev --no-audit --no-fund --loglevel=error)

log "Preparing the database"
id legion >/dev/null 2>&1 || useradd --system --create-home --shell /usr/sbin/nologin legion
install -d -m 750 -o root -g legion /etc/legion
runuser -u postgres -- sh -c "cd /; psql -qtAc \"select 1 from pg_roles where rolname='legion'\" | grep -q 1 || { createuser legion; createdb -O legion legion; }"
if [ ! -f /etc/legion/legion.env ]; then
  (umask 027; printf 'LEGION_DATABASE_URL=postgresql:///legion?host=/var/run/postgresql\nLEGION_HOST=127.0.0.1\nLEGION_PORT=%s\nTZ=%s\n' "$PORT" "${LEGION_TZ:-UTC}" > /etc/legion/legion.env)
  chgrp legion /etc/legion/legion.env
fi
printf '#!/bin/sh\nset -a; . /etc/legion/legion.env; set +a\ncd /opt/legion && exec runuser -u legion -- /usr/local/bin/node src/cli.ts "$@"\n' > /usr/local/bin/legion
chmod 755 /usr/local/bin/legion
install -m 644 /opt/legion/deploy/legion-hub.service /etc/systemd/system/
systemctl daemon-reload
systemctl enable -q legion-hub
systemctl restart legion-hub

if [ -n "$DOMAIN" ]; then
  log "Setting up HTTPS for $DOMAIN"
  if [ ! -f /etc/apt/sources.list.d/caddy-stable.list ]; then
    curl -fsS https://dl.cloudsmith.io/public/caddy/stable/gpg.key | gpg --dearmor --yes -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
    curl -fsS -o /etc/apt/sources.list.d/caddy-stable.list https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt
    chmod 644 /usr/share/keyrings/caddy-stable-archive-keyring.gpg /etc/apt/sources.list.d/caddy-stable.list
    apt_get update
  fi
  apt_get install -y caddy
  # LXD passes visitors on from 127.0.0.1 and names their real address with the PROXY protocol.
  cat > /etc/caddy/Caddyfile <<CADDY
{
	servers {
		listener_wrappers {
			proxy_protocol {
				allow 127.0.0.1/32
			}
			tls
		}
	}
}

# Written out, because the redirect Caddy adds by itself does not follow the settings above.
http://$DOMAIN {
	redir https://$DOMAIN{uri} permanent
}

$DOMAIN {
	encode zstd gzip
	header Strict-Transport-Security max-age=31536000
	# Soldiers come through SSH tunnels, never this way.
	respond /api/worker/* 404
	reverse_proxy 127.0.0.1:$PORT
}
CADDY
  caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile >/dev/null 2>&1 || { echo "The Caddy settings are not valid"; exit 1; }
  systemctl enable -q caddy
  systemctl restart caddy
fi

ready=
for _ in $(seq 30); do
  if curl -fsS "http://127.0.0.1:$PORT/healthz" >/dev/null 2>&1; then ready=1; break; fi
  sleep 1
done
[ "$ready" ] || { journalctl -u legion-hub -n 15 --no-pager; echo "The hub did not start"; exit 1; }
log "Legion is running. Set the dashboard password now: legion password"
[ -z "$DOMAIN" ] || log "Then open https://$DOMAIN"
