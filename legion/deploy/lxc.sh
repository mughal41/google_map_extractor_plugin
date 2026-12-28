#!/usr/bin/env bash
# Creates and updates the Legion containers with LXD. No sudo needed if you are in the "lxd" group.
#
#   ./deploy/lxc.sh master <name>                       hub: PostgreSQL + job queue + dashboard
#   ./deploy/lxc.sh worker <name> <egress> <master>     worker registered with a local master
#   ./deploy/lxc.sh update <name>...                    push new code and restart
#
# LEGION_UPLINK=<network card> gives containers a second card on your LAN. Use it when
# they have no internet, which happens when Docker's firewall rules block LXD's bridge.
#
# LEGION_CALL_SIGN=Maverick names the soldier on the dashboard; without it the container's name is used.
#
# <egress> names the public IP a worker browses from. Workers that share an IP
# must share the name, because the daily limit is counted per egress.
set -euo pipefail
cd "$(dirname "$0")/.."

IMAGE=${LEGION_IMAGE:-ubuntu:24.04}
PORT=8700
NODE_BIN=${NODE_BIN:-$(command -v node)}
"$NODE_BIN" -e 'process.exit(+process.versions.node.split(".")[0] >= 24 ? 0 : 1)' \
  || { echo "Node 24+ is needed. Set NODE_BIN=/path/to/node"; exit 1; }

log() { echo "[$(date +%T)] $*"; }
in_ct() { local ct=$1; shift; lxc exec "$ct" -- "$@"; }

launch() { # name memory
  if lxc info "$1" >/dev/null 2>&1; then
    # Never take over a container this script did not create.
    [ "$(lxc config get "$1" user.legion)" = 1 ] || { echo "Container $1 exists and is not an Legion container."; exit 1; }
    lxc start "$1" 2>/dev/null || true
  else
    lxc launch "$IMAGE" "$1" -c user.legion=1 -c limits.memory="$2" -c limits.cpu=2 -c boot.autostart=false </dev/null
  fi
  in_ct "$1" cloud-init status --wait >/dev/null || true
  in_ct "$1" id legion >/dev/null 2>&1 || in_ct "$1" useradd --system --create-home --shell /usr/sbin/nologin legion
  in_ct "$1" install -d -m 750 -o root -g legion /etc/legion
  lxc file push -q --mode 0755 "$NODE_BIN" "$1/usr/local/bin/node"
}

uplink_on() {
  [ -n "${LEGION_UPLINK:-}" ] || return 0
  lxc config device get "$1" uplink parent >/dev/null 2>&1 \
    || lxc config device add "$1" uplink nic nictype=macvlan parent="$LEGION_UPLINK" name=eth1 >/dev/null
  # The lower metric makes this card the way out; eth0 keeps serving *.lxd names.
  in_ct "$1" sh -c 'umask 077; printf "network:\n  version: 2\n  ethernets:\n    eth1:\n      dhcp4: true\n      dhcp6: false\n      accept-ra: false\n      dhcp4-overrides: {route-metric: 50}\n" > /etc/netplan/60-uplink.yaml; netplan apply'
  for _ in $(seq 20); do in_ct "$1" sh -c 'ip route get 1.1.1.1 | grep -q eth1' && return; sleep 1; done
  echo "$1: no address on $LEGION_UPLINK"; exit 1
}

# The master needs the internet to reach VPSs, but nobody on the LAN may open the dashboard through that card.
close_uplink() {
  [ -n "${LEGION_UPLINK:-}" ] || return 0
  in_ct "$1" sh -c 'command -v nft >/dev/null || apt-get -qq install -y nftables >/dev/null
printf "flush ruleset\ntable inet legion {\n  chain input {\n    type filter hook input priority 0; policy accept;\n    iifname \"eth1\" ct state new drop\n  }\n}\n" > /etc/nftables.conf
systemctl enable -q nftables; systemctl restart nftables'
}

push_code() {
  tar -cz --exclude=./test --exclude=./deploy/dist . | in_ct "$1" sh -c \
    'rm -rf /opt/legion.new && mkdir -p /opt/legion.new && tar -xz --no-same-owner -C /opt/legion.new && rm -rf /opt/legion && mv /opt/legion.new /opt/legion'
  in_ct "$1" sh -c 'printf "#!/bin/sh\nset -a; . /etc/legion/legion.env; set +a\ncd /opt/legion && exec runuser -u legion -- node src/cli.ts \"\$@\"\n" > /usr/local/bin/legion && chmod 755 /usr/local/bin/legion'
}

put_env() { # name; content on stdin
  in_ct "$1" sh -c 'umask 027; cat > /etc/legion/legion.env; chgrp legion /etc/legion/legion.env'
}

service() { # name role
  in_ct "$1" sh -c "cp /opt/legion/deploy/legion-$2.service /etc/systemd/system/ && systemctl daemon-reload && systemctl enable -q legion-$2 && systemctl restart legion-$2"
}

create_master() {
  local ct=$1
  log "$ct: creating container"; launch "$ct" 1GiB
  log "$ct: installing PostgreSQL"
  uplink_on "$ct"
  in_ct "$ct" sh -c 'export DEBIAN_FRONTEND=noninteractive; command -v psql >/dev/null && command -v ssh >/dev/null || { apt-get -qq update && apt-get -qq install -y --no-install-recommends postgresql openssh-client >/dev/null; }'
  close_uplink "$ct"
  in_ct "$ct" runuser -u postgres -- sh -c "cd /; psql -qtAc \"select 1 from pg_roles where rolname='legion'\" | grep -q 1 || { createuser legion; createdb -O legion legion; }"
  if ! in_ct "$ct" test -f /etc/legion/legion.env; then
    printf 'LEGION_DATABASE_URL=postgresql:///legion?host=/var/run/postgresql\nLEGION_PORT=%s\nTZ=%s\n' "$PORT" "$(cat /etc/timezone 2>/dev/null || echo UTC)" | put_env "$ct"
  fi
  [ "${PROVISION_ONLY:-}" ] && return
  push_code "$ct"; service "$ct" hub
  lxc config device get "$ct" dashboard listen >/dev/null 2>&1 \
    || lxc config device add "$ct" dashboard proxy "listen=tcp:127.0.0.1:$PORT" "connect=tcp:127.0.0.1:$PORT" >/dev/null
  log "$ct: ready, dashboard at http://localhost:$PORT"
}

create_worker() {
  local ct=$1 egress=$2 master=$3 browser
  log "$ct: creating container"; launch "$ct" 1GiB
  log "$ct: installing headless Chromium"
  uplink_on "$ct"
  browser=$("$NODE_BIN" -e 'const p=JSON.parse(require("fs").readFileSync("node_modules/playwright-core/browsers.json")).browsers.find(b=>b.name==="chromium-headless-shell");console.log(`chromium_headless_shell-${p.revision}`)')
  [ -d "$HOME/.cache/ms-playwright/$browser" ] || "$NODE_BIN" node_modules/playwright/cli.js install --only-shell chromium
  tar -cz -C "$HOME/.cache/ms-playwright" "$browser" | in_ct "$ct" sh -c 'mkdir -p /opt/browsers && tar -xz --no-same-owner -C /opt/browsers'
  push_code "$ct"
  in_ct "$ct" sh -c 'export DEBIAN_FRONTEND=noninteractive; cd /opt/legion && node node_modules/playwright/cli.js install-deps chromium-headless-shell >/var/log/legion-deps.log 2>&1' \
    || { in_ct "$ct" tail -5 /var/log/legion-deps.log; exit 1; }
  [ "${PROVISION_ONLY:-}" ] && return
  if ! in_ct "$ct" test -f /etc/legion/legion.env; then
    local token; token=$(in_ct "$master" legion worker-add "${LEGION_CALL_SIGN:-$ct}" --egress "$egress")
    printf 'LEGION_HUB_URL=http://%s.lxd:%s\nLEGION_WORKER_TOKEN=%s\nPLAYWRIGHT_BROWSERS_PATH=/opt/browsers\n' "$master" "$PORT" "$token" | put_env "$ct"
  fi
  service "$ct" worker
  log "$ct: ready"
}

update() {
  local ct role
  for ct in "$@"; do
    push_code "$ct"
    for role in hub worker; do in_ct "$ct" test -f "/etc/systemd/system/legion-$role.service" && service "$ct" "$role"; done
    log "$ct: updated"
  done
}

case "${1:-}" in
  master) create_master "${2:?name}" ;;
  worker) create_worker "${2:?name}" "${3:?egress}" "${4:?master}" ;;
  update) shift; update "$@" ;;
  *) sed -n '2,16p' "$0"; exit 2 ;;
esac
