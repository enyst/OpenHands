#!/usr/bin/env bash
# Fresh install: prepare a Ubuntu 24.04 host to run OpenHands from our two
# checkouts. Builds nothing and starts nothing; `oh-deploy` does that.
#
#   sudo bash setup.sh
#
# Expects the checkouts named in deploy.env (default /opt/openhands/openhands-
# experimental and /opt/openhands/openhands-agent-server) to exist already.
# Safe to run again: it never overwrites existing config or keys.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
NODE_VERSION="24.22.1"     # matches the Canvas Dockerfile
UV_VERSION="0.13.7"        # matches the agent-server Dockerfile
PUBLIC_HOST="${PUBLIC_HOST:-openhands.liberty-labs.org}"

log() { printf '\n== %s\n' "$*"; }
[ "$(id -u)" -eq 0 ] || { echo "Run as root." >&2; exit 1; }

# Config first, so the checkout paths it names can be checked before anything is installed.
install -d -o root -g root -m 0700 /etc/openhands
[ -f /etc/openhands/deploy.env ] || install -o root -g root -m 0644 "$HERE/deploy.env" /etc/openhands/deploy.env
# shellcheck source=/dev/null
. /etc/openhands/deploy.env
for src in "$CANVAS_SRC" "$AGENT_SERVER_SRC"; do
  git -c safe.directory="$src" -C "$src" rev-parse HEAD >/dev/null 2>&1 \
    || { echo "STOP: no git checkout at $src (set it in /etc/openhands/deploy.env)." >&2; exit 1; }
done

log "System packages"
export DEBIAN_FRONTEND=noninteractive
apt-get update
apt-get install -y --no-install-recommends \
  ca-certificates curl git jq sqlite3 tmux build-essential xz-utils zstd procps \
  age rclone unattended-upgrades

if ! /opt/node/bin/node --version 2>/dev/null | grep -qx "v${NODE_VERSION}"; then
  log "Node.js ${NODE_VERSION} (checksum-verified)"
  case "$(dpkg --print-architecture)" in amd64) a=x64;; arm64) a=arm64;; *) echo "Unsupported arch" >&2; exit 1;; esac
  tmp="$(mktemp -d)"; f="node-v${NODE_VERSION}-linux-${a}.tar.xz"; base="https://nodejs.org/dist/v${NODE_VERSION}"
  curl -fsSLo "$tmp/$f" "$base/$f"; curl -fsSLo "$tmp/SHASUMS256.txt" "$base/SHASUMS256.txt"
  (cd "$tmp" && grep " ${f}\$" SHASUMS256.txt | sha256sum -c -)
  install -d "/opt/node-v${NODE_VERSION}"
  tar -xJf "$tmp/$f" -C "/opt/node-v${NODE_VERSION}" --strip-components=1
  ln -sfn "/opt/node-v${NODE_VERSION}" /opt/node; rm -rf "$tmp"
fi
for b in node npm npx; do ln -sfn "/opt/node/bin/$b" "/usr/local/bin/$b"; done

if ! /usr/local/bin/uv --version 2>/dev/null | grep -q " ${UV_VERSION}\b"; then
  log "uv ${UV_VERSION}"
  curl -fsSL "https://astral.sh/uv/${UV_VERSION}/install.sh" | env UV_INSTALL_DIR=/usr/local/bin UV_NO_MODIFY_PATH=1 sh
fi

if ! command -v cloudflared >/dev/null; then
  log "cloudflared (installed only; README step 4 connects it)"
  curl -fsSL https://pkg.cloudflare.com/cloudflare-public-v2.gpg -o /usr/share/keyrings/cloudflare-public-v2.gpg
  echo 'deb [signed-by=/usr/share/keyrings/cloudflare-public-v2.gpg] https://pkg.cloudflare.com/cloudflared any main' \
    > /etc/apt/sources.list.d/cloudflared.list
  apt-get update && apt-get install -y cloudflared
fi

if ! swapon --show=NAME --noheadings | grep -q .; then
  log "Swap (4 GB; the frontend build needs headroom on a 4 GB host)"
  if fallocate -l 4G /swapfile && chmod 600 /swapfile && mkswap /swapfile >/dev/null && swapon /swapfile; then
    grep -q '^/swapfile ' /etc/fstab || echo '/swapfile none swap sw 0 0' >> /etc/fstab
  else
    echo "WARNING: could not add swap; builds may run out of memory." >&2; rm -f /swapfile
  fi
fi

log "Users"
# openhands runs the services and the agents' shells (no sudo).
id openhands >/dev/null 2>&1 || useradd --system --create-home --home-dir /var/lib/openhands --shell /bin/bash --user-group openhands
# ohbuild runs npm and uv, so install scripts never run as root.
id ohbuild >/dev/null 2>&1 || useradd --system --create-home --home-dir /var/lib/ohbuild --shell /usr/sbin/nologin --user-group ohbuild
id cloudflared >/dev/null 2>&1 || useradd --system --no-create-home --home-dir /nonexistent --shell /usr/sbin/nologin --user-group cloudflared

log "Folders"
install -d -o root -g root -m 0755 /opt/openhands /opt/openhands/bin
install -d -o ohbuild -g ohbuild -m 0755 /opt/openhands/releases /opt/openhands/python
install -d -o openhands -g openhands -m 0700 /var/lib/openhands
install -d -o root -g root -m 0700 /var/backups/openhands
install -d -o cloudflared -g cloudflared -m 0700 /etc/cloudflared-openhands
install -o root -g root -m 0755 "$HERE"/bin/oh-* /opt/openhands/bin/

log "Config and keys"
if [ ! -f /etc/openhands/openhands.env ]; then
  rand() { head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n'; }
  ( umask 077
    sed -e "s|@PUBLIC_HOST@|${PUBLIC_HOST}|" -e "s|@LOCAL_BACKEND_API_KEY@|$(rand)|" \
        -e "s|@OH_SECRET_KEY@|$(rand)|" -e "s|@AUTOMATION_KV_SECRET@|$(rand)|" \
        "$HERE/openhands.env.template" > /etc/openhands/openhands.env )
  NEW_KEYS=1
fi
[ -f /etc/openhands/backup.env ] || install -o root -g root -m 0600 "$HERE/backup.env.template" /etc/openhands/backup.env
[ -f /etc/cloudflared-openhands/tunnel.env ] || install -o cloudflared -g cloudflared -m 0600 /dev/null /etc/cloudflared-openhands/tunnel.env

log "systemd units (installed, not enabled or started)"
install -o root -g root -m 0644 "$HERE"/systemd/*.service "$HERE"/systemd/*.timer "$HERE"/systemd/*.target /etc/systemd/system/
[ -d /run/systemd/system ] && systemctl daemon-reload

log "Done"
if [ -n "${NEW_KEYS:-}" ]; then
  cat <<'EOF'
New keys were generated in /etc/openhands/openhands.env.
SAVE A COPY OF THAT FILE OFF THIS HOST NOW (password manager). Backups do not
contain it, and without OH_SECRET_KEY a restored backup's secrets cannot be read.
EOF
fi
echo "Next: sudo /opt/openhands/bin/oh-deploy   (README: Deploy)"
