# OpenHands on the Liberty Labs Linode

This runs our fork directly on Ubuntu 24.04 with systemd, without Docker. The public address is **https://openhands.liberty-labs.org**, through a Cloudflare Tunnel, so the Linode keeps no web ports open. The runbook covers three jobs: fresh install, deploy (and roll back), and recovery on a replacement VM.

```text
Cloudflare ── tunnel ──> cloudflared ──> ingress 127.0.0.1:8000 (Canvas UI + proxy)
                                             ├─ /api/automation ─> automation   127.0.0.1:18001
                                             └─ /api, /sockets  ─> agent-server 127.0.0.1:18000
```

| Path | What |
| --- | --- |
| `/opt/openhands/openhands-experimental`, `/opt/openhands/openhands-agent-server` | The two checkouts. They are only ever read, so update them yourself (for example `git pull --ff-only`). The paths are set in `/etc/openhands/deploy.env`. |
| `/opt/openhands/releases/<id>/` | One built release: both commits, exported, plus the frontend build, both venvs and a `RELEASE` file listing every pin |
| `/opt/openhands/current`, `previous` | Symlinks to the running release and the one before it |
| `/opt/openhands/DEPLOYED` | Pins of the running release. It is written only after verification passes. |
| `/var/lib/openhands/` | All data: conversations, settings, the encrypted secrets store, the automation DB and workspaces. The `openhands` user owns it, mode 0700. |
| `/etc/openhands/openhands.env` | Keys (root, 0600). **Keep a copy off the host.** Backups don't include it, and nothing restores without it. |

There are three users. The services and the agents' shells run as `openhands`, which has no sudo. systemd makes the OS and `/opt` read-only for it, and hides `/root`, `/home`, `/etc/openhands`, the backups and the tunnel token. Builds run as `ohbuild`. The tunnel runs as `cloudflared`.

## 1. Fresh install

You need the two checkouts in `/opt/openhands`. If their folder names differ from the defaults, edit `deploy.env` first.

```sh
cd /opt/openhands/openhands-experimental/deploy/linode
sudo bash setup.sh
```

The script installs pinned Node 24.22.1, uv 0.13.7, `age`, `rclone` and `cloudflared`. It also adds swap, creates the users and folders, and generates the keys once. It installs the systemd units but **builds, enables and starts nothing**. If `/etc/openhands/openhands.env` already exists, it is kept as it is.

**Then save `/etc/openhands/openhands.env` in your password manager.**

## 2. Deploy, redeploy, roll back

```sh
sudo /opt/openhands/bin/oh-deploy                     # the commits the checkouts are on
sudo /opt/openhands/bin/oh-deploy <canvas> <agent>    # specific commits
sudo /opt/openhands/bin/oh-deploy --build-only        # build only; nothing running changes
sudo /opt/openhands/bin/oh-deploy --switch <id>       # deploy a release already built
sudo /opt/openhands/bin/oh-deploy --rollback          # back to the previous release
```

A deploy runs these steps:

1. Export the two pinned commits with `git archive` into a new release folder, then build there. The running release is untouched.
2. Switch `current`, then restart the three services.
3. Run `oh-verify`. It checks that each service runs from the new release, that the ingress serves that release's frontend build, and that the agent-server reports that release's version. It also checks that the API returns 401 without the key and 200 with it, and that automation answers.
4. If all of that passes, write `DEPLOYED` and enable the units for boot. If not, switch back to the previous release, restart, verify again and exit with an error.

Three releases are kept, including `current` and `previous`. The first deploy takes 10 to 15 minutes.

### Experimental features

After every verified deploy, `oh-deploy` runs `oh-features`, which turns on the features listed in `EXPERIMENTAL_FEATURES` in `deploy.env`. The list is Projects and everything around it except factories: `projects ask_user conversation_reactions conversation_mentions message_edits marketplace`.

These are not environment variables. They are server settings stored with the data in `/var/lib/openhands/.openhands/settings.json`, and the UI reads them from the server. That means they survive restarts and come back with a restore. `oh-features` sets them through the API (`PATCH /api/settings/experimental/<key>` with `{"enabled": true}`) and skips any key the running server doesn't have. It only turns features on. Run it on its own at any time with `sudo /opt/openhands/bin/oh-features`.

## 3. Cloudflare Tunnel (once, separate)

1. In Cloudflare **Zero Trust → Networks → Tunnels**, create a Cloudflared tunnel and copy its token. Don't run the install command it shows.
2. Store the token and start the tunnel:
   ```sh
   sudo sh -c 'printf "TUNNEL_TOKEN=%s\n" "PASTE_TOKEN" > /etc/cloudflared-openhands/tunnel.env'
   sudo systemctl enable --now cloudflared-openhands
   ```
3. Add the public hostname `openhands.liberty-labs.org`, pointing at `HTTP` `127.0.0.1:8000`.
4. Until OAuth lands, the only lock is one shared API key (`LOCAL_BACKEND_API_KEY`). Putting Cloudflare Access in front of the hostname is recommended.

## 4. Backups to R2

Backups are encrypted with `age` to a public key. The matching private key stays off the host, so the server can write backups it cannot read. Archives go to a private R2 bucket. The script refuses to run until a remote is configured.

Do this once:

1. On your own machine, run `age-keygen -o openhands-backup.key`. Put the file in your password manager, and note the `age1...` public key it prints.
2. In Cloudflare, create the R2 bucket `openhands-backups`. Then create an R2 API token with **Object Read & Write** on that bucket only.
3. On the Linode, create `/etc/openhands/rclone.conf` (root, 0600):
   ```ini
   [r2]
   type = s3
   provider = Cloudflare
   access_key_id = ...
   secret_access_key = ...
   endpoint = https://<ACCOUNT_ID>.r2.cloudflarestorage.com
   no_check_bucket = true
   ```
   In `/etc/openhands/backup.env`, set `BACKUP_REMOTE=r2:openhands-backups/linode` and `AGE_RECIPIENT=age1...`.
4. Run `sudo /opt/openhands/bin/oh-backup` once.
5. **Turn on the nightly timer only after one restore has worked** (section 5): `sudo systemctl enable --now openhands-backup.timer`.

Each archive contains the data folder, consistent copies of the SQLite databases, the `DEPLOYED` pins, and fingerprints of the keys. It does not contain the keys themselves. Remote copies are kept for 30 days.

## 5. Recover on a replacement VM

1. Create the VM, clone the two checkouts into `/opt/openhands`, and put your saved `openhands.env` at `/etc/openhands/openhands.env` (root, 0600) **before** running setup.
2. Run `sudo bash setup.sh` (section 1). It keeps the keys file you just placed.
3. Recreate `rclone.conf` and `backup.env` (section 4), and copy the age private key to `/root/age-key.txt`.
4. Restore with the services stopped (on a new VM they are):
   ```sh
   sudo /opt/openhands/bin/oh-restore --identity /root/age-key.txt --latest
   ```
   This refuses if any service is running, or if the key fingerprints don't match `openhands.env`. Existing data is moved aside, never deleted. At the end it prints the release pins.
5. Deploy those pins, then check data you know:
   ```sh
   sudo /opt/openhands/bin/oh-deploy <canvas_commit> <agent_server_commit>
   sudo /opt/openhands/bin/oh-verify --conversation <id> --secret <name>
   shred -u /root/age-key.txt
   ```

## What has been tested, and what hasn't

On 8 December 2026, I ran the following in a scratch Linux container, on root-owned checkouts at the default paths:

- **Install:** `setup.sh` from scratch.
- **Deploy:** a deploy that verified.
- **Switch and roll back:** `--build-only` of a second release while the first kept serving, then `--switch` and `--rollback`, both verified.
- **Failed deploy:** a deploy to a deliberately broken release failed verification, then rolled back on its own, and `DEPLOYED` kept the old release.
- **Restore rehearsal:**
  1. Created a conversation and a saved secret, then ran `oh-backup` to an R2 stand-in (a local rclone remote).
  2. Deleted every OpenHands path and user.
  3. Did a fresh install with the saved keys, then `oh-restore --latest` and `oh-deploy` of the backed-up pins.
  4. The same conversation opened, and the secret decrypted to its original value.
- **Restore refusals:** `oh-restore` refused while services were running, and refused with a non-matching `OH_SECRET_KEY`.

What it doesn't prove yet:

- **systemd itself.** The container has none, so a test-only stand-in started the units the same way (as `openhands`, with the environment file, through `oh-run`). The hardening lines in the unit files are untested.
- **Real R2 and the tunnel.**
- **An agent conversation that talks to a model.**

The next step is one restore onto a disposable Linode, following section 5.
