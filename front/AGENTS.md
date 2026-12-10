# The front

`front/server.mjs` is the one process people reach when member sign-in is on
(`OH_CANVAS_AUTH=members`). It is a front door, in the sense smolpaws uses for
its bridges: a standalone process that owns who you are, talks to the
agent-server only over its REST and socket API, and keeps no state about
conversations.

## What it owns

- `/auth/*`: sign-in, invites, guest, the members API, tokens, JWKS
  (`auth/index.mjs`).
- The page guard: a navigation without a session goes to sign-in.
- The gates (`auth/gate.mjs`): a member's session cookie becomes a 15-minute
  agent-server token on `/api` requests and sockets, the exact-Origin rule on
  writes and sockets, the member socket sweep, and the role check on
  `/api/automation/*`.
- The members database, sessions, signing key and provider secrets. No other
  process reads them.

## What it does not own

- Pages. Static files, `index.html` injection and the SPA fallback stay in the
  upstream `scripts/static-server.mjs` (or the dev server), unchanged. The
  front forwards to it with `--default`.
- Conversations, events, files, roles of routes, and the write log of
  agent-server writes. Those are the agent-server's, which stays a thin REST
  interface over the SDK.
- Any upstream file in `scripts/`. Import their helpers (`proxy-utils.mjs`,
  `bind-host.mjs`); do not add front or auth hooks to them, so they merge
  cleanly from upstream.

## Layout

| Folder                | Role                                               |
| --------------------- | -------------------------------------------------- |
| `front/`              | the process: routing, listening, start-up          |
| `auth/`               | library: sign-in, members, tokens, gates           |
| `automation/` (later) | library: the automation queue the front will serve |

## Rules

- Behind the front, the agent-server and the pages listen on loopback only.
  A route that reaches the agent-server without passing the front gives
  members a 401 and gives nobody else anything they should have.
- Only the `/api` upstream gets a member's token. Other routes get the
  request with the session cookie taken off and nothing added.
- With members on, the DigitalOcean web bridge and the Docker image are not
  supported. That is a deliberate cut: our deployment runs one local backend.
