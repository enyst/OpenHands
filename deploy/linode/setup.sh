#!/usr/bin/env bash
# OpenHands on the Liberty Labs Linode (Ubuntu 24.04), run directly with systemd.
#
# Run as root from this folder:   sudo ./setup.sh
# Safe to run again: every step checks what is already there.
#
# What it does:
#   1. System packages, pinned Node.js and uv
#   2. Users: `openhands` runs the services, `ohbuild` owns code and builds it
#   3. Folders: code in /opt/openhands, data in /var/lib/openhands, config in /etc/openhands
#   4. Secrets: generated once into /etc/openhands/openhands.env (root only)
#   5. Code: clone, build the frontend, build two Python venvs (oh-update)
#   6. systemd units for the three services, nightly backup, and cloudflared
#
# It does NOT start cloudflared or touch Cloudflare. See README.md, step 4.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
NODE_VERSION="24.22.1"     # matches the Canvas Dockerfile
UV_VERSION="0.13.7"        # matches the agent-server Dockerfile
PUBLIC_HOST="${PUBLIC_HOST:-openhands.liberty-labs.org}"

log() { printf '\n== %s\n' "$*"; }
[ "$(id -u)" -eq 0 ] || { echo "Run as root." >&2; exit 1; }
. /etc/os-release
[ "${VERSION_ID:-}" = "24.04" ] || echo "WARNING: written for Ubuntu 24.04, this is ${PRETTY_NAME:-unknown}."

# ── 1. Packages ──────────────────────────────────────────────────────────────
log "System packages"
export DEBIAN_FRONTEND=noninteractive
apt-get update
apt-get install -y --no-install-recommends \
  ca-certificates curl git jq sqlite3 tmux build-essential xz-utils \
  procps unattended-upgrades zstd

# Node.js, pinned, checksum-verified, from nodejs.org.
if ! /opt/node/bin/node --version 2>/dev/null | grep -qx "v${NODE_VERSION}"; then
  log "Node.js ${NODE_VERSION}"
  arch="$(dpkg --print-architecture)"; case "$arch" in amd64) narch=x64;; arm64) narch=arm64;; *) echo "Unsupported arch $arch" >&2; exit 1;; esac
  tmp="$(mktemp -d)"
  base="https://nodejs.org/dist/v${NODE_VERSION}"
  file="node-v${NODE_VERSION}-linux-${narch}.tar.xz"
  curl -fsSLo "$tmp/$file" "$base/$file"
  curl -fsSLo "$tmp/SHASUMS256.txt" "$base/SHASUMS256.txt"
  (cd "$tmp" && grep " ${file}\$" SHASUMS256.txt | sha256sum -c -)
  rm -rf "/opt/node-v${NODE_VERSION}"
  mkdir -p "/opt/node-v${NODE_VERSION}"
  tar -xJf "$tmp/$file" -C "/opt/node-v${NODE_VERSION}" --strip-components=1
  ln -sfn "/opt/node-v${NODE_VERSION}" /opt/node
  rm -rf "$tmp"
fi
for b in node npm npx; do ln -sfn "/opt/node/bin/$b" "/usr/local/bin/$b"; done

# uv, pinned, from Astral's versioned installer.
if ! /usr/local/bin/uv --version 2>/dev/null | grep -q " ${UV_VERSION}\b"; then
  log "uv ${UV_VERSION}"
  curl -fsSL "https://astral.sh/uv/${UV_VERSION}/install.sh" \
    | env UV_INSTALL_DIR=/usr/local/bin UV_NO_MODIFY_PATH=1 sh
fi

# cloudflared from Cloudflare's apt repository (installed, not started here).
if ! command -v cloudflared >/dev/null; then
  log "cloudflared"
  curl -fsSL https://pkg.cloudflare.com/cloudflare-public-v2.gpg -o /usr/share/keyrings/cloudflare-public-v2.gpg
  echo 'deb [signed-by=/usr/share/keyrings/cloudflare-public-v2.gpg] https://pkg.cloudflare.com/cloudflared any main' \
    > /etc/apt/sources.list.d/cloudflared.list
  apt-get update
  apt-get install -y cloudflared
fi

# 4 GB of RAM is tight for the frontend build plus agents: add 4 GB of swap once.
if ! swapon --show=NAME --noheadings | grep -q .; then
  log "Swap (4 GB)"
  fallocate -l 4G /swapfile && chmod 600 /swapfile && mkswap /swapfile >/dev/null && swapon /swapfile
  grep -q '^/swapfile ' /etc/fstab || echo '/swapfile none swap sw 0 0' >> /etc/fstab
fi

# Security updates install themselves; reboots stay manual.
systemctl enable --now unattended-upgrades >/dev/null 2>&1 || true

# ── 2. Users ─────────────────────────────────────────────────────────────────
log "Users"
# openhands: runs the services and the agents' shells. No sudo, no login password.
id openhands >/dev/null 2>&1 || useradd --system --create-home --home-dir /var/lib/openhands \
  --shell /bin/bash --user-group openhands
# ohbuild: owns /opt/openhands and runs npm/uv builds, so install scripts
# never run as root and the service user cannot rewrite the server's code.
id ohbuild >/dev/null 2>&1 || useradd --system --create-home --home-dir /var/lib/ohbuild \
  --shell /usr/sbin/nologin --user-group ohbuild
# cloudflared: runs the tunnel; its token is unreadable by openhands.
id cloudflared >/dev/null 2>&1 || useradd --system --no-create-home --home-dir /nonexistent \
  --shell /usr/sbin/nologin --user-group cloudflared

# ── 3. Folders ───────────────────────────────────────────────────────────────
log "Folders"
install -d -o ohbuild -g ohbuild -m 0755 /opt/openhands /opt/openhands/src /opt/openhands/venvs /opt/openhands/python
install -d -o root -g root -m 0755 /opt/openhands/bin
install -d -o openhands -g openhands -m 0700 /var/lib/openhands
install -d -o openhands -g openhands -m 0700 \
  /var/lib/openhands/.openhands \
  /var/lib/openhands/.openhands/agent-canvas \
  /var/lib/openhands/.openhands/agent-canvas/conversations \
  /var/lib/openhands/.openhands/agent-canvas/bash_events \
  /var/lib/openhands/.openhands/agent-canvas/workspaces \
  /var/lib/openhands/.openhands/automation \
  /var/lib/openhands/.openhands/storage \
  /var/lib/openhands/.openhands/workspaces \
  /var/lib/openhands/projects
install -d -o root -g root -m 0700 /etc/openhands /var/backups/openhands
install -d -o cloudflared -g cloudflared -m 0700 /etc/cloudflared-openhands

install -o root -g root -m 0755 "$HERE"/bin/oh-run "$HERE"/bin/oh-update "$HERE"/bin/oh-backup /opt/openhands/bin/

# ── 4. Config and secrets ────────────────────────────────────────────────────
log "Config and secrets"
if [ ! -f /etc/openhands/versions.env ]; then
  install -o root -g root -m 0644 "$HERE/versions.env" /etc/openhands/versions.env
fi
if [ ! -f /etc/openhands/openhands.env ]; then
  rand() { head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n'; }
  umask 077
  sed -e "s|@PUBLIC_HOST@|${PUBLIC_HOST}|" \
      -e "s|@LOCAL_BACKEND_API_KEY@|$(rand)|" \
      -e "s|@OH_SECRET_KEY@|$(rand)|" \
      -e "s|@AUTOMATION_KV_SECRET@|$(rand)|" \
      "$HERE/openhands.env.template" > /etc/openhands/openhands.env
  chmod 0600 /etc/openhands/openhands.env
  echo "Generated /etc/openhands/openhands.env. Back up this file: the data is useless without OH_SECRET_KEY."
fi
if [ ! -f /etc/cloudflared-openhands/tunnel.env ]; then
  umask 077
  printf 'TUNNEL_TOKEN=\n' > /etc/cloudflared-openhands/tunnel.env
  chown cloudflared:cloudflared /etc/cloudflared-openhands/tunnel.env
  chmod 0600 /etc/cloudflared-openhands/tunnel.env
fi

# ── 5. systemd units ─────────────────────────────────────────────────────────
log "systemd units"
install -o root -g root -m 0644 "$HERE"/systemd/*.service "$HERE"/systemd/*.timer "$HERE"/systemd/*.target /etc/systemd/system/
systemctl daemon-reload

# ── 6. Code and build ────────────────────────────────────────────────────────
log "Fetch and build the code (this takes a while the first time)"
/opt/openhands/bin/oh-update --no-restart

systemctl enable openhands.target openhands-backup.timer
systemctl start openhands.target openhands-backup.timer

log "Done"
cat <<EOF
Services:   systemctl status 'openhands-*'
Logs:       journalctl -u openhands-agent-server -u openhands-automation -u openhands-ingress -f
Local test: curl -s http://127.0.0.1:8000/alive
API key for the UI (until OAuth lands):  grep LOCAL_BACKEND_API_KEY /etc/openhands/openhands.env
Next:       README.md step 4 (Cloudflare Tunnel) puts it on https://${PUBLIC_HOST}
EOF
