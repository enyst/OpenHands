#!/usr/bin/env node
/**
 * Bounded stand-in for GitHub's and Google's OAuth servers, so a verification
 * run can drive member sign-in (auth/) without real OAuth apps
 * or accounts. The Canvas host, its member store, sessions and tokens are
 * real; only the two providers are stood in, by the stand-in the product's
 * own tests use (__tests__/scripts/canvas-auth-stand-in.mjs). It checks what
 * the providers check: client secret, redirect URI, PKCE verifier and
 * single-use codes.
 *
 *   node .agents/skills/verify-openhands/scripts/fixtures/sign-in-standin.mjs \
 *     --run "$OH_VERIFY_RUN" [--seconds 1800] [--no-guest] [--keyring own|session]
 *
 * It turns member sign-in on in the run's saved launcher environment
 * (OH_CANVAS_AUTH=members, both providers pointed at itself, qa-writer as the first
 * member, OH_CANVAS_GUEST=1 unless --no-guest) and restores every
 * value it changed on exit; `control-openhands restart` then makes Canvas use
 * it. The run's own origin (http://127.0.0.1:<ingress>) is the issuer and
 * callback origin, so no public URL is set.
 *
 * Nobody signs in until a person is chosen; the provider then answers its
 * authorize step at once with that person:
 *
 *   node .../sign-in-standin.mjs as --run "$OH_VERIFY_RUN" <person>
 *
 * People (PEOPLE below): qa-writer is the first write member; qa-reader joins
 * through a read invite from qa-writer (see F33).
 * qa-invitee is a GitHub account that is not a member (for invites);
 * qa-stranger is a GitHub account nobody invited; qa-google, qa-google-other
 * and qa-google-unverified are Google accounts (the last with an unverified
 * email);
 * `nobody` makes the provider refuse (access_denied). Every GitHub person can
 * be looked up by login (Members → Invite).
 *
 * A second device, for checks that need another live session (sign out
 * everywhere, a role lowered elsewhere): `session <person>` signs that person
 * in over HTTP, exactly as a browser would (begin, provider, callback), and
 * keeps the session cookie in the run's private folder; `me <person>` then
 * prints the host's answer to GET /auth/me for that session (`status` 200 or
 * 401). Neither prints the cookie.
 *
 * Client secrets. A checkout whose host reads the GitHub and Google client
 * secrets only from the OS keyring (auth/secrets.mjs exports
 * PROVIDER_SECRETS; enyst/openhands-experimental#11) gets the stand-in secret
 * stored there with that same `secrets.mjs set`, and the run's launcher
 * environment gets the keyring's DBUS_SESSION_BUS_ADDRESS (a saved value,
 * which `control-openhands restart` keeps). By default (`--keyring own`,
 * Linux) the fixture starts a private D-Bus session with an unlocked
 * gnome-keyring for the run (data under sign-in-standin/keyring/) and ends
 * both when it stops; it needs `dbus-daemon`, `gnome-keyring-daemon` and
 * `secret-tool` (Debian/Ubuntu: dbus, gnome-keyring, libsecret-tools).
 * `--keyring session` uses the calling session's keyring instead (its D-Bus
 * Secret Service, or the macOS Keychain): it refuses when that keyring
 * already holds these entries, and removes its own when it stops. Older checkouts read the secrets from the
 * environment, so they get them there and no keyring.
 *
 * The agent-server trusts the host's member tokens only when it knows the
 * host's public key. After `control-openhands restart`:
 *
 *   node .../sign-in-standin.mjs trust --run "$OH_VERIFY_RUN"
 *
 * reads the host's /auth/jwks.json and puts its key into the launcher
 * environment (OH_AUTH_PUBLIC_KEYS_0_KID, _PUBLIC_KEY, _ISSUER, _AUDIENCE
 * agent-server, and _SCOPES_0 api / _SCOPES_1 api:read so read members and
 * Guest get in); one more `control-openhands restart` applies it. It needs an
 * agent-server that accepts tokens (enyst/openhands-agent-server, e.g.
 * `control-openhands launch --new --sdk-path <checkout>`).
 *
 * `<run>/private/sign-in-standin/` holds standin.json (port, PID, deadline,
 * previous env, keyring) and the second-device cookies. Stop with SIGTERM;
 * every value the fixture or `trust` put into the launcher environment is
 * restored.
 */

import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

const MAX_SECONDS = 7200;
export const CLIENT_SECRET = "stand-in-secret";

/** Fixture people. GitHub IDs are far from real small IDs; emails use .test. */
export const PEOPLE = {
  "qa-writer": {
    provider: "github",
    user: {
      id: 910001,
      login: "qa-writer",
      name: "QA Writer",
      avatar_url: null,
    },
  },
  "qa-reader": {
    provider: "github",
    user: {
      id: 910002,
      login: "qa-reader",
      name: "QA Reader",
      avatar_url: null,
    },
  },
  "qa-invitee": {
    provider: "github",
    user: {
      id: 910003,
      login: "qa-invitee",
      name: "QA Invitee",
      avatar_url: null,
    },
  },
  "qa-stranger": {
    provider: "github",
    user: {
      id: 910004,
      login: "qa-stranger",
      name: "QA Stranger",
      avatar_url: null,
    },
  },
  "qa-google": {
    provider: "google",
    user: {
      sub: "qa-google-1",
      email: "qa-google@example.test",
      email_verified: true,
      name: "QA Google",
    },
  },
  "qa-google-other": {
    provider: "google",
    user: {
      sub: "qa-google-3",
      email: "qa-other@example.test",
      email_verified: true,
      name: "QA Other",
    },
  },
  "qa-google-unverified": {
    provider: "google",
    user: {
      sub: "qa-google-2",
      email: "qa-unverified@example.test",
      email_verified: false,
      name: "QA Unverified",
    },
  },
};

/** The launcher environment for member sign-in against the stand-in at `base`. */
export function signInEnv(
  base,
  { guest = true, keyring = false, keyringAddress = null } = {},
) {
  // With a keyring the secrets live there only, never in the environment.
  const secret = keyring ? null : CLIENT_SECRET;
  return {
    OH_CANVAS_AUTH: "members",
    OH_CANVAS_GITHUB_CLIENT_ID: "qa-github-client",
    OH_CANVAS_GITHUB_CLIENT_SECRET: secret,
    OH_CANVAS_GOOGLE_CLIENT_ID: "qa-google-client",
    OH_CANVAS_GOOGLE_CLIENT_SECRET: secret,
    ...(keyringAddress ? { DBUS_SESSION_BUS_ADDRESS: keyringAddress } : {}),
    OH_CANVAS_AUTH_GITHUB_BASE_URL: `${base}/github`,
    OH_CANVAS_AUTH_GOOGLE_BASE_URL: `${base}/google`,
    OH_CANVAS_FIRST_MEMBER: `github:${PEOPLE["qa-writer"].user.id}`,
    OH_CANVAS_GUEST: guest ? "1" : null,
  };
}

const readJson = (file) => JSON.parse(readFileSync(file, "utf8"));
const writePrivate = (file, value) =>
  writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });

/** Apply `overrides` (null deletes) and return the values they replaced. */
export function applyEnv(env, overrides) {
  const previous = {};
  for (const [name, value] of Object.entries(overrides)) {
    previous[name] = env[name] ?? null;
    if (value === null) delete env[name];
    else env[name] = value;
  }
  return previous;
}

/** Whether this checkout's host reads provider secrets only from a keyring. */
export async function readsSecretsFromKeyring(repo) {
  const file = join(repo, "auth", "secrets.mjs");
  if (!existsSync(file)) return false;
  const secrets = await import(pathToFileURL(file).href);
  return "PROVIDER_SECRETS" in secrets;
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { encoding: "utf8", ...options });
  if (result.error?.code === "ENOENT")
    throw new Error(
      `${command} is not installed (Debian/Ubuntu: apt install dbus gnome-keyring libsecret-tools).`,
    );
  if (result.status !== 0)
    throw new Error(
      `${command} failed: ${(result.stderr || result.stdout || "").trim()}`,
    );
  return result.stdout;
}

/**
 * A private D-Bus session with an unlocked gnome-keyring whose data lives in
 * `dir`, so the same keyring (and the host's signing key in it) comes back
 * when the fixture starts again for this run.
 */
function startOwnKeyring(dir) {
  if (process.platform !== "linux")
    throw new Error(
      "--keyring own needs Linux; use --keyring session with your own keyring.",
    );
  mkdirSync(join(dir, "data"), { recursive: true, mode: 0o700 });
  const [address, pid] = run("dbus-daemon", [
    "--session",
    "--fork",
    "--print-address=1",
    "--print-pid=1",
  ])
    .trim()
    .split("\n");
  const busPid = Number(pid);
  try {
    run("gnome-keyring-daemon", ["--unlock", "--components=secrets"], {
      // The keyring password only guards the throwaway data under `dir`.
      input: "sign-in-standin",
      env: {
        PATH: process.env.PATH,
        HOME: dir,
        XDG_DATA_HOME: join(dir, "data"),
        DBUS_SESSION_BUS_ADDRESS: address,
      },
    });
  } catch (error) {
    process.kill(busPid, "SIGTERM");
    throw error;
  }
  // gnome-keyring ends with its bus.
  return { address, busPid };
}

const SECRET_ACCOUNTS = [
  "canvas-auth-github-client-secret",
  "canvas-auth-google-client-secret",
];

/**
 * The calling session's own keyring, through the checkout's store code. It
 * may hold a real host's client secrets under the same names, so the fixture
 * refuses to write over them, and removes its own entries when it stops.
 */
async function sessionKeyring(repo) {
  const { openOsKeychain } = await import(
    pathToFileURL(join(repo, "scripts", "mars-secret-store.mjs")).href
  );
  const store = openOsKeychain({ env: process.env });
  if (!store)
    throw new Error("--keyring session found no keyring in this session.");
  const taken = SECRET_ACCOUNTS.filter((account) => store.read(account));
  if (taken.length)
    throw new Error(
      `This keyring already holds ${taken.join(" and ")}; the stand-in will not overwrite them. Use --keyring own.`,
    );
  return store;
}

/** Store the stand-in client secret with the checkout's own secrets.mjs. */
function storeClientSecrets(repo, address) {
  const tool = join(repo, "auth", "secrets.mjs");
  const env = { ...process.env };
  if (address) env.DBUS_SESSION_BUS_ADDRESS = address;
  for (const name of ["github-client-secret", "google-client-secret"])
    run(process.execPath, [tool, "set", name], { input: CLIENT_SECRET, env });
  return run(process.execPath, [tool, "status"], { env }).trim();
}

function repoRootOf(run) {
  const info = join(run, "run.json");
  if (existsSync(info)) {
    const repo = readJson(info).repo;
    if (repo) return repo;
  }
  // This file sits at <repo>/.agents/skills/verify-openhands/scripts/fixtures/.
  return resolve(dirname(fileURLToPath(import.meta.url)), "../../../../..");
}

async function choose(options, person, { quiet = false } = {}) {
  const file = join(options.run, "private", "sign-in-standin", "standin.json");
  if (!existsSync(file))
    throw new Error("No stand-in for this run: start it first (--run DIR).");
  const { baseUrl, stoppedAt } = readJson(file);
  if (stoppedAt) throw new Error(`The stand-in stopped at ${stoppedAt}.`);
  let body;
  if (person === "nobody") {
    // Both providers refuse until someone is chosen again.
    for (const provider of ["github", "google"]) {
      const res = await fetch(`${baseUrl}/__as`, {
        method: "POST",
        body: JSON.stringify({ provider, user: null }),
      });
      if (!res.ok) throw new Error(`stand-in answered ${res.status}`);
    }
    body = { provider: "github,google", user: null };
  } else {
    const entry = PEOPLE[person];
    if (!entry)
      throw new Error(
        `Unknown person ${person}; one of ${[...Object.keys(PEOPLE), "nobody"].join(", ")}`,
      );
    const res = await fetch(`${baseUrl}/__as`, {
      method: "POST",
      body: JSON.stringify(entry),
    });
    if (!res.ok) throw new Error(`stand-in answered ${res.status}`);
    body = entry;
  }
  if (!quiet)
    console.log(
      JSON.stringify({ ok: true, as: person, provider: body.provider }),
    );
}

function runBase(run) {
  return readJson(join(run, "run.json")).baseUrl;
}

const cookieFile = (run, person) =>
  join(run, "private", "sign-in-standin", `${person}.cookie`);

/** Sign `person` in over HTTP, as a second device, and keep its cookie. */
async function session(options, person) {
  await choose(options, person, { quiet: true });
  const base = runBase(options.run);
  const { provider } = PEOPLE[person];
  const begin = await fetch(`${base}/auth/${provider}/begin`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-OH-Auth": "1",
      Origin: base,
    },
    body: "{}",
  });
  if (!begin.ok) throw new Error(`begin answered ${begin.status}`);
  const { authorize_url } = await begin.json();
  const back = await fetch(authorize_url, { redirect: "manual" });
  const callback = back.headers.get("location");
  if (!callback) throw new Error(`provider answered ${back.status}`);
  const done = await fetch(callback, { redirect: "manual" });
  const setCookie = done.headers.get("set-cookie");
  if (done.status !== 302 || !setCookie) {
    console.log(JSON.stringify({ ok: false, as: person, status: done.status }));
    process.exitCode = 1;
    return;
  }
  writePrivate(cookieFile(options.run, person), {
    cookie: setCookie.split(";")[0],
  });
  console.log(JSON.stringify({ ok: true, as: person, status: done.status }));
}

/** GET /auth/me with the second-device session of `person`. */
async function me(options, person) {
  const file = cookieFile(options.run, person);
  if (!existsSync(file))
    throw new Error(
      `No second-device session for ${person}: run session first.`,
    );
  const { cookie } = readJson(file);
  const res = await fetch(`${runBase(options.run)}/auth/me`, {
    headers: { Cookie: cookie },
  });
  const body = await res.json().catch(() => null);
  console.log(
    JSON.stringify({ ok: res.ok, as: person, status: res.status, body }),
  );
}

/**
 * Make the run's agent-server trust the host's member tokens: put the key
 * the host publishes now into the launcher environment.
 */
async function trust(options) {
  const file = join(options.run, "private", "sign-in-standin", "standin.json");
  if (!existsSync(file))
    throw new Error("No stand-in for this run: start it first (--run DIR).");
  const metadata = readJson(file);
  if (metadata.stoppedAt)
    throw new Error(`The stand-in stopped at ${metadata.stoppedAt}.`);
  const base = runBase(options.run);
  const res = await fetch(`${base}/auth/jwks.json`);
  if (!res.ok)
    throw new Error(
      `${base}/auth/jwks.json answered ${res.status}: restart the run with the stand-in first.`,
    );
  const [key] = (await res.json()).keys ?? [];
  if (!key?.kid) throw new Error("The host publishes no signing key.");
  const envFile = join(options.run, "private", "launcher-env.json");
  const env = readJson(envFile);
  const replaced = applyEnv(env, {
    OH_AUTH_PUBLIC_KEYS_0_KID: key.kid,
    OH_AUTH_PUBLIC_KEYS_0_PUBLIC_KEY: JSON.stringify(key),
    OH_AUTH_PUBLIC_KEYS_0_ISSUER: base,
    OH_AUTH_PUBLIC_KEYS_0_AUDIENCE: "agent-server",
    // Writers' tokens carry `api`, readers' and Guest's `api:read`; the
    // agent-server admits only the scopes listed here (default `api`).
    OH_AUTH_PUBLIC_KEYS_0_SCOPES_0: "api",
    OH_AUTH_PUBLIC_KEYS_0_SCOPES_1: "api:read",
  });
  // The first value seen before the stand-in is what its stop restores.
  writePrivate(file, {
    ...metadata,
    previous: { ...replaced, ...metadata.previous },
  });
  writePrivate(envFile, env);
  console.log(
    JSON.stringify({
      ok: true,
      kid: key.kid,
      changed: replaced.OH_AUTH_PUBLIC_KEYS_0_KID !== key.kid,
      next: "control-openhands restart",
    }),
  );
}

async function serve(options) {
  const dir = join(options.run, "private", "sign-in-standin");
  mkdirSync(dir, { recursive: true });
  chmodSync(dir, 0o700);
  const envFile = join(options.run, "private", "launcher-env.json");
  const launcherEnv = readJson(envFile);
  const repo = repoRootOf(options.run);
  const { startProviderStandIn } = await import(
    pathToFileURL(
      join(repo, "__tests__", "scripts", "canvas-auth-stand-in.mjs"),
    ).href
  );
  let keyring = null;
  if (await readsSecretsFromKeyring(repo)) {
    if (options.keyring === "session") {
      // The macOS Keychain needs no bus; the Secret Service does.
      const address = process.env.DBUS_SESSION_BUS_ADDRESS || null;
      if (!address && process.platform !== "darwin")
        throw new Error(
          "--keyring session needs DBUS_SESSION_BUS_ADDRESS in this shell.",
        );
      keyring = {
        mode: "session",
        address,
        busPid: null,
        store: await sessionKeyring(repo),
      };
    } else {
      keyring = { mode: "own", ...startOwnKeyring(join(dir, "keyring")) };
    }
    try {
      keyring.status = storeClientSecrets(repo, keyring.address);
      keyring.stored = keyring.store ? SECRET_ACCOUNTS : [];
    } catch (error) {
      if (keyring.busPid) process.kill(keyring.busPid, "SIGTERM");
      throw error;
    }
  }
  const standIn = await startProviderStandIn({ port: 0 });
  // Every GitHub person can be looked up by login, invited or not.
  for (const { provider, user } of Object.values(PEOPLE))
    if (provider === "github") standIn.addGitHubUser(user);

  const overrides = signInEnv(standIn.base, {
    guest: options.guest,
    keyring: Boolean(keyring),
    keyringAddress: keyring?.address ?? null,
  });
  const env = { ...launcherEnv };
  const previous = applyEnv(env, overrides);
  const metadata = {
    pid: process.pid,
    baseUrl: standIn.base,
    deadline: Math.floor(Date.now() / 1000) + options.seconds,
    clientSecret: CLIENT_SECRET,
    people: Object.keys(PEOPLE),
    keyring: keyring && { mode: keyring.mode, busPid: keyring.busPid },
    previous,
  };
  const metadataFile = join(dir, "standin.json");

  let stopping = false;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    // `trust` may have added to the values to restore since the start.
    const { previous: toRestore = previous } = readJson(metadataFile);
    // Put the run back, unless someone pointed it elsewhere meanwhile.
    const current = readJson(envFile);
    if (current.OH_CANVAS_AUTH_GITHUB_BASE_URL === `${standIn.base}/github`) {
      applyEnv(current, toRestore);
      writePrivate(envFile, current);
    }
    // A shared keyring gets back what it had: nothing (see sessionKeyring).
    for (const account of keyring?.stored ?? []) {
      try {
        keyring.store.remove(account);
      } catch {
        // Leave it; the run is ending anyway.
      }
    }
    if (keyring?.busPid) {
      try {
        process.kill(keyring.busPid, "SIGTERM");
      } catch {
        // Already gone.
      }
    }
    writePrivate(metadataFile, {
      ...metadata,
      previous: toRestore,
      stoppedAt: new Date().toISOString(),
    });
    await Promise.race([
      standIn.close(),
      new Promise((done) => setTimeout(done, 1000)),
    ]);
    process.exit(0);
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
  setTimeout(stop, options.seconds * 1000).unref();

  writePrivate(envFile, env);
  writePrivate(metadataFile, metadata);
  console.log(
    JSON.stringify({
      ok: true,
      baseUrl: standIn.base,
      seconds: options.seconds,
      guest: options.guest,
      keyring: keyring ? keyring.mode : "environment",
      next: "control-openhands restart, `sign-in-standin.mjs trust --run DIR` and restart again for agent-server access, then choose a person with `sign-in-standin.mjs as --run DIR <person>` before each sign-in",
    }),
  );
}

function readOptions() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      run: { type: "string", default: process.env.OH_VERIFY_RUN },
      seconds: { type: "string", default: "1800" },
      "no-guest": { type: "boolean", default: false },
      keyring: { type: "string", default: "own" },
    },
  });
  if (!values.run) throw new Error("--run <run directory> is required");
  const seconds = Number(values.seconds);
  if (!Number.isInteger(seconds) || seconds < 1 || seconds > MAX_SECONDS)
    throw new Error(`--seconds must be within 1..${MAX_SECONDS}`);
  if (!["own", "session"].includes(values.keyring))
    throw new Error("--keyring must be own or session");
  return {
    run: values.run,
    seconds,
    guest: !values["no-guest"],
    keyring: values.keyring,
    positionals,
  };
}

async function main() {
  const options = readOptions();
  const [command, person] = options.positionals;
  if (command === "trust") return trust(options);
  const commands = { as: choose, session, me };
  if (command in commands) {
    if (!person) throw new Error(`${command} needs a person`);
    if (command !== "as" && !(person in PEOPLE))
      throw new Error(`Unknown person ${person}`);
    return commands[command](options, person);
  }
  if (command) throw new Error(`Unknown command ${command}`);
  return serve(options);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main().catch((error) => {
    console.error(
      JSON.stringify({ ok: false, error: String(error?.message ?? error) }),
    );
    process.exit(1);
  });
}
