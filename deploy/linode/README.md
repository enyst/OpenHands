# OpenHands on the Liberty Labs Linode

This guide runs our fork of OpenHands directly on the Linode, without Docker, and serves it at **https://openhands.liberty-labs.org** through a Cloudflare Tunnel. The server opens no web ports: the tunnel connects out to Cloudflare, so the Linode firewall can keep allowing only SSH.

```text
Browser ── https ──> Cloudflare ── tunnel ──> cloudflared (Linode)
                                                  │
                                                  ▼
                                    ingress  127.0.0.1:8000   (Canvas UI + proxy, Node)
                                       ├── /api/automation ─> automation    127.0.0.1:18001 (Python, SQLite)
                                       └── /api, /sockets  ─> agent-server  127.0.0.1:18000 (Python, our fork)
```

## What goes where

| Path | Owner | What |
| --- | --- | --- |
| `/opt/openhands/<clones>` | `ohbuild` | The two repo clones. `oh-update` finds them wherever they are under `/opt/openhands`, using each clone's origin URL. |
| `/opt/openhands/venvs/` | `ohbuild` | Python venvs: `agent-server` and `automation`. Both are symlinks to timestamped builds. |
| `/opt/openhands/bin/` | `root` | `oh-run`, `oh-update`, `oh-backup` |
| `/var/lib/openhands/` | `openhands` (0700) | **All data**: conversations, settings, the encrypted secrets store, the automation DB and workspaces. It is also the agents' home. |
| `/etc/openhands/openhands.env` | `root` (0600) | Keys and settings. It is generated once. **Without `OH_SECRET_KEY`, the saved secrets cannot be decrypted.** |
| `/etc/openhands/versions.env` | `root` | Which repos, refs and folders to run |
| `/etc/cloudflared-openhands/tunnel.env` | `cloudflared` (0600) | The tunnel token |
| `/var/backups/openhands/` | `root` (0700) | Nightly backups, kept for 14 days |

There are three users. `openhands` runs the services, and the agents run their shell commands as this user too. It has no sudo, it cannot write our code in `/opt`, and systemd hides `/root`, `/home`, `/etc/openhands`, the backups and the tunnel token from it. `ohbuild` runs `npm ci` and `uv`, so install scripts never run as root. `cloudflared` runs the tunnel.

## 1. Get these files onto the Linode

They are in this folder (`deploy/linode/`). If the clone in `/opt/openhands` already has that folder:

```sh
cd /opt/openhands/openhands-experimental/deploy/linode    # adjust to the clone's folder name
```

Otherwise, copy the folder over with `scp -r`.

## 2. Check the clones that are already there

The clones in `/opt/openhands` were made by hand. `oh-update` uses them as they are. It does the following:

- It finds each clone by its origin URL. If you want to name the folders yourself, set `CANVAS_DIR` and `AGENT_SERVER_DIR` in `versions.env`.
- It changes their ownership to `ohbuild` so builds can run unprivileged. The change is easy to undo.
- It **stops if a clone has uncommitted changes**, and never resets or cleans anything.
- It checks out the ref from `versions.env` (`main` by default) as a detached HEAD.

If something else is already listening on ports 8000, 18000 or 18001, stop it first, for example the stack GPT may have started.

## 3. Run the setup

```sh
sudo bash setup.sh
```

The first run takes 10 to 15 minutes; most of it is the frontend build. When it finishes, these should work:

```sh
systemctl status 'openhands-*'
curl -s http://127.0.0.1:8000/alive              # {"status":"ok"}
journalctl -u openhands-agent-server -f          # logs, one unit at a time or together
```

The setup also adds 4 GB of swap, because 4 GB of RAM is tight for the build plus running agents. It turns on unattended security updates too.

## 4. Put it on openhands.liberty-labs.org (Cloudflare)

This is the one step in the Cloudflare dashboard. It creates the DNS record for the subdomain and leaves the Liberty Labs Worker untouched.

1. Go to Cloudflare **Zero Trust → Networks → Tunnels → Create a tunnel**, choose **Cloudflared**, and name it `openhands-linode`.
2. Copy the token from the install command it shows (the long string after `--token`). Don't run that command: our unit keeps the token out of the process list.
3. Put the token in the tunnel file and start the tunnel:
   ```sh
   sudo sh -c 'printf "TUNNEL_TOKEN=%s\n" "PASTE_TOKEN" > /etc/cloudflared-openhands/tunnel.env'
   sudo systemctl enable --now cloudflared-openhands
   ```
4. In the tunnel's **Public Hostname** tab, add `openhands.liberty-labs.org` with service `HTTP` and URL `127.0.0.1:8000`.
5. Optional, but recommended until OAuth lands: add a **Cloudflare Access** application for that hostname that allows only your email (and invited members). Right now the only lock is one shared API key.

Then open https://openhands.liberty-labs.org. The first screen asks for an API key. That key is:

```sh
sudo grep LOCAL_BACKEND_API_KEY /etc/openhands/openhands.env
```

The first-run screen also offers "Send anonymous usage data", and the box is ticked. Untick it. The server side is already set to `DO_NOT_TRACK=1`.

## Updating

Change a ref in `/etc/openhands/versions.env` if you need to, then:

```sh
sudo /opt/openhands/bin/oh-update
```

It builds the Python venvs alongside the running ones and switches them only after they install and import cleanly. The last two builds are kept. The frontend is rebuilt in place, then all three services restart. `/opt/openhands/DEPLOYED` records the exact commits that are running.

## Backups

`openhands-backup.timer` runs at 03:30 UTC. It writes `/var/backups/openhands/openhands-<time>.tar.zst`, which contains `/var/lib/openhands`, `/etc/openhands`, and consistent copies of every SQLite database in `sqlite/`. Restore from those copies, not from the live `.db` files in the archive.

These backups live on the same disk. They protect against mistakes, not against losing the Linode. For copies off the machine, turn on Linode Backups (about $5 a month), or later sync the folder to R2.

```sh
sudo systemctl start openhands-backup     # run one now
ls -lh /var/backups/openhands/
```

## What the agents can and cannot reach

Without Docker, the agents run on the host as `openhands`. They can do the following:

- read and write `/var/lib/openhands`, which includes every conversation and the secrets store,
- see the keys in `openhands.env` through their own process environment,
- reach the network.

They cannot do the following:

- use sudo or setuid binaries,
- write anywhere outside `/var/lib/openhands`, `/tmp` (private) and the shared memory folder,
- read `/root` (including your SSH keys), `/home`, `/etc/openhands`, the backups or the tunnel token.

All the agents' processes share a memory cap of about 3 GB.

VS Code and the browser tool are off for v1, because neither is installed on the host.

## Tested

On 8 December 2026, I ran this in a scratch Linux container (no systemd), using the current `main` of both forks. The test covered the following:

- `oh-update`, on root-owned clones that sat directly in `/opt/openhands` as `openhands-experimental` and `openhands-agent-server`. It found both, took them over for `ohbuild`, built the frontend, and built both venvs. The agent-server venv uses the fork plus the SDK at upstream `1647af0`, version 1.66.0. The automation venv uses 1.39.0.
- All three services, run through `oh-run` as the `openhands` user. `/alive` returned ok. `/api` without the key returned 401, and with the key 200. The automation API returned 200. A request with Host `evil.example` got 403, and the key did not appear in the served HTML.
- The UI, in a headless browser. It showed the API-key screen, accepted the key, and moved on to the first-run screens.
- `oh-backup`.

I didn't test the following: systemd itself (the hardening lines could block something an agent needs; `journalctl` will show it), cloudflared, and a real agent conversation, because no model key was set.
