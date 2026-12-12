# Run OpenHands Experimental on a Linode

On Ubuntu, the owner signs in through Cloudflare Access. The tunnel reaches a private reverse proxy over a Unix socket. The proxy sends pages to Canvas and API/WebSocket traffic to Agent Server. Both services listen on loopback. The public website runs separately.

## Set up a host

- Use the non-root `openhands` account, home `/var/lib/openhands` (0700), shell `/usr/sbin/nologin`. Install Bash, Git, tmux, the Node/npm versions in Canvas's `package.json`, uv and the operator-pinned Python. Get the hardened units, proxy configuration and verified SSH identity from private operator material.
- Set up a private D-Bus session, Secret Service and `secret-tool` for the service user. Provision credentials from the operator's native store via protected stdin. Keep values out of commands, env files and logs. After reboot, re-establish the private bus and unlock the collection before starting credential-dependent processes. Check a lookup as the service user with output suppressed. A running daemon alone does not prove unlock. Canvas reads GitHub and Google client secrets from the native keyring at process start when member sign-in is enabled.
- Canvas starts `node scripts/static-server.mjs --host 127.0.0.1 --port "$CANVAS_PORT" --dir build --disable-telemetry` from its built source. Agent Server starts the built venv's `python -m openhands.agent_server --host 127.0.0.1 --port "$AGENT_PORT"` from the service home. Keep the project and conversation worktrees under the configured workspace root for previews.
- Preserve the owner-only Access policy, origin bootstrap, session-key authentication, trust and disabled `backends.add` setting. Member and Guest sign-in stay off.

On a fresh data directory, enable the six Projects-related settings through the authenticated Agent Server API. The keys are `projects`, `ask_user`, `conversation_reactions`, `conversation_mentions`, `message_edits` and `marketplace`. For each key, send `PATCH /api/settings/experimental/{key}` with `{"enabled":true}`. Check the six values with `GET /api/settings/experimental`. These settings persist with the service data. After a restore, check the recovered values.

## Build the reviewed pair

Clone `enyst/openhands-experimental` and `enyst/openhands-agent-server` (the full SDK monorepo). Fetch canonical refs. In an unprivileged shell with a clean home and no provider credentials, set the source paths, full reviewed pins, Python executable and a fresh absolute build path. Venv scripts embed that path.

```bash
set -euo pipefail
mkdir "$BUILD_DIR"
mkdir "$BUILD_DIR/canvas" "$BUILD_DIR/agent"
export_source() {
  local repo=$1 pin=$2 dest=$3
  test "$(git -C "$repo" rev-parse --verify "$pin^{commit}")" = "$pin"
  git -C "$repo" merge-base --is-ancestor "$pin" origin/main
  git -C "$repo" archive "$pin" | tar -x -C "$dest"
}
export_source "$CANVAS_SRC" "$CANVAS_PIN" "$BUILD_DIR/canvas"
export_source "$AGENT_SRC" "$AGENT_PIN" "$BUILD_DIR/agent"

(cd "$BUILD_DIR/canvas" && HUSKY=0 ELECTRON_SKIP_BINARY_DOWNLOAD=1 npm ci && npm run build)
(cd "$BUILD_DIR/agent" && UV_PROJECT_ENVIRONMENT="$BUILD_DIR/venv" \
  UV_LINK_MODE=copy uv sync --frozen --all-packages --no-dev --no-editable --python "$PYTHON")
test -s "$BUILD_DIR/canvas/build/index.html"
"$BUILD_DIR/venv/bin/python" -I -c 'import openhands.agent_server.api'
```

If the VM lacks the objects, transfer the exact exports from a verified checkout and compare their digests. Record both pins, lockfile digests and build paths. Make the installed builds operator-owned and readable/executable by the service.

## Deploy, check and roll back

1. Identify the live pair from the Canvas process directory and Agent Server interpreter. Review the **full** diff from each live pin, including intervening merges. Build and smoke-test the candidate pair with isolated state and fixtures.
2. Wait for zero running, confirmation-waiting or deleting conversations and no active app, backend or origin connections. Take a consistent encrypted operator backup and record its digest. Retain the old builds and effective units.
3. Add one drop-in per service. Set Canvas's `WorkingDirectory`. Reset Agent Server's `ExecStart=` and supply the same command with the new interpreter. Recheck idle, then switch.

   ```bash
   sudo systemctl daemon-reload
   sudo systemctl restart "$AGENT_UNIT" "$CANVAS_UNIT"
   systemctl is-active "$AGENT_UNIT" "$CANVAS_UNIT"
   curl -fsS "http://127.0.0.1:$AGENT_PORT/ready" >/dev/null
   ```

4. Match both process paths and the served assets to the new builds. Open Canvas through Access, load the configured backend and check that Add Backend is hidden. Expect 200 from the same-origin conversation API, 401 directly without its key, and Access login redirects for the public app and API when signed out.
5. In disposable fixtures, run Bash with a scripted loopback model and check `TMUX_PANE`. Open a known file in a Git worktree conversation. Both global and conversation-scoped archive requests should return 403. Delete the fixtures and record the verified pins.
6. **Roll back on failure.** Remove only this switch's drop-ins or restore their saved predecessors. Reload systemd, restart both services and repeat the same checks against the previous pins. Leave the tunnel and keyring running.

## Turn on member sign-in (future rollout)

Keep Access owner-only while staging this change. Save the current proxy routes, Canvas bootstrap and both units together so the owner can recover the session-key setup.

1. **Put the front in the path.** Run `node front/server.mjs` from the built source as its own service on a new loopback port: `--host 127.0.0.1 --port "$FRONT_PORT" --route "/api=$AGENT_URL" --route "/server_info=$AGENT_URL" --route "/sockets=$AGENT_URL" --default "$CANVAS_URL"`, where `$CANVAS_URL` is the existing keyless static server and every upstream is on loopback (the front refuses anything else). Stage it privately first. Then point the proxy's pages, `/auth/*`, `/api/*`, `/server_info` and `/sockets/*` upgrades at the front, preserving the browser Origin and the upgrade. Set `OH_ALLOWED_HOSTS` to the public host name. Remove shared-key injection from the browser and its proxy path. The front exchanges the member cookie for a short-lived bearer token on HTTP requests and socket upgrades, and keeps `/api` closed while Agent Server accepts a request with no credential.
2. **Configure the front and the providers.** In the front's environment only, set `OH_CANVAS_AUTH=members`, `OH_CANVAS_PUBLIC_URL` to the public HTTPS origin, and `OH_CANVAS_FIRST_MEMBER=github:<numeric-id>` for the first writer. That writer can invite other people from the Members page. The front keeps their memberships and roles in the existing member database across restarts. Guest starts off; a write member can turn it on or off on the Members page. Set `OH_CANVAS_GITHUB_CLIENT_ID` and `OH_CANVAS_GOOGLE_CLIENT_ID`. Register the matching callbacks at `/auth/github/callback` and `/auth/google/callback` on that origin. In the front service user's unlocked D-Bus session, pipe each provider secret from the operator's native store into `node auth/secrets.mjs set github-client-secret` or `set google-client-secret`. Select `OH_CANVAS_SECRET_STORE=keychain` and verify native storage with `node auth/secrets.mjs status`. Start the front and check that `/auth/config` lists both providers and `guest: false`.
3. **Configure Agent Server trust and auditing.** From the front's `/auth/jwks.json`, pin the public JWK and its `kid` in an unused `OH_AUTH_PUBLIC_KEYS_<index>_` entry. Set `PUBLIC_KEY` to the single JWK as JSON, `KID` to its ID, `ISSUER` to the exact public origin, and `AUDIENCE=agent-server`. Leave `SCOPES_*` unset: the Agent Server admits write (`api`) and read (`api:read`) tokens by default ([#19](https://github.com/enyst/openhands-agent-server/pull/19)); remove any `SCOPES_*` lines an earlier setup added, but only once the Agent Server runs #19. To roll the Agent Server back to an older build, first put back `SCOPES_0=api` and `SCOPES_1=api:read`, or read members and Guest are refused. Restart Agent Server. From then on it logs every write to `auth_log.jsonl` in its state folder (`/var/lib/openhands/.openhands`); there is nothing to configure. Deploy this with an Agent Server that has no `OH_WRITE_LOG_PATH` setting ([#16](https://github.com/enyst/openhands-agent-server/pull/16)); an older one refuses to start without it. If an older build already kept a log, append it first with `cat "$OH_WRITE_LOG_PATH" >> /var/lib/openhands/.openhands/auth_log.jsonl`. To roll back, append the new file to the old one and set `OH_WRITE_LOG_PATH` again for the older Server.
4. **Verify before admitting members.** Through the intended proxy, check that a writer can open a conversation, receive socket events and perform a write that appears in the write log with the member's name. Before admitting readers, use a reviewed server build that keeps idle conversations asleep on read. Verify ordinary reads and a 403 for writes with an isolated read-member fixture. Verify signed-out denial. Once the operator approves admission, widen Cloudflare Access only to the intended identities and admit them in Canvas with the agreed roles. If checks fail, restore owner-only Access first, then the saved routes, bootstrap and units. [Reader-role fix](https://github.com/enyst/openhands-agent-server/pull/11)

## Restore from encrypted private R2 backup — rehearsal pending

Preserve conversations, events, settings, databases, workspace files, unpublished Git work and the encrypted native keyring. Include the pin manifest and private unit/route configuration. Stop writers for the snapshot or take database-aware backups. Clean clones, packages, builds and venvs are rebuildable. For the planned R2 workflow, encrypt to the operator’s public recipient before upload. Copy only ciphertext to a versioned object in a private bucket with bucket-scoped credentials supplied by the operator’s native-store integration. Keep its checksum and recovery identity off-host.

1. On a replacement host, recreate the service identity and layout. Keep services stopped and the tunnel closed.
2. On the operator Mac, select the exact private R2 object, authenticated R2 remote, independent ciphertext checksum and matching recovery identity. For a gzip tar archive encrypted to a native-store age identity, download to a fresh archive path and verify its checksum first.

   ```bash
   set -euo pipefail
   umask 077
   rclone copyto "$R2_OBJECT" "$ARCHIVE"
   printf '%s  %s\n' "$EXPECTED_SHA256" "$ARCHIVE" | shasum -a 256 -c -
   ```

   Inspect the trusted archive paths privately. Stream recovery into a new operator-only directory over the pinned SSH connection. The remote operator needs permission to preserve ownership and metadata.

   ```bash
   set -euo pipefail
   security find-generic-password -s "$RECOVERY_SERVICE" -a "$RECOVERY_ACCOUNT" -w |
     age --decrypt -i - "$ARCHIVE" |
     ssh -o StrictHostKeyChecking=yes "$VERIFIED_REPLACEMENT" \
       'umask 077 && stage=$(mktemp -d "$HOME/restore.XXXXXXXX") && tar --numeric-owner --acls --xattrs -xzpf - -C "$stage" && echo "$stage"'
   ```

3. Check database integrity and file ownership. Move existing state aside, install recovered state, unlock the collection and rebuild the recorded pair. Open a known conversation and preview, and verify a credential through normal use. Reconnect the protected route after the local checks pass.

**Verification, 9 December 2026.** The native pair was built from both locks and switched on the pilot. Owner access, anonymous denial, the terminal and worktree fixtures were checked. Two cold starts completed GitHub and Google sign-in against isolated provider stand-ins using a separate Linux keyring. Live member OAuth, a host reboot, rollback of this pair and a replacement-host restore from R2 remain untested.
