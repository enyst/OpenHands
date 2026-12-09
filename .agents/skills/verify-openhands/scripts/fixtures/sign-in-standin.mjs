#!/usr/bin/env node
/**
 * Bounded stand-in for GitHub's and Google's OAuth servers, so a verification
 * run can drive member sign-in (scripts/canvas-auth/) without real OAuth apps
 * or accounts. The Canvas host, its member store, sessions and tokens are
 * real; only the two providers are stood in, by the stand-in the product's
 * own tests use (__tests__/scripts/canvas-auth-stand-in.mjs). It checks what
 * the providers check: client secret, redirect URI, PKCE verifier and
 * single-use codes.
 *
 *   node .agents/skills/verify-openhands/scripts/fixtures/sign-in-standin.mjs \
 *     --run "$OH_VERIFY_RUN" [--seconds 1800] [--no-guest]
 *
 * It turns member sign-in on in the run's saved launcher environment
 * (OH_CANVAS_AUTH=members, both providers pointed at itself, the seeded QA
 * members below, OH_CANVAS_GUEST=1 unless --no-guest) and restores every
 * value it changed on exit; `control-openhands restart` then makes Canvas use
 * it. The run's own origin (http://127.0.0.1:<ingress>) is the issuer and
 * callback origin, so no public URL is set.
 *
 * Nobody signs in until a person is chosen; the provider then answers its
 * authorize step at once with that person:
 *
 *   node .../sign-in-standin.mjs as --run "$OH_VERIFY_RUN" <person>
 *
 * People (PEOPLE below): qa-writer and qa-reader are seeded (write, read);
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
 * `<run>/private/sign-in-standin/` holds standin.json (port, PID, deadline,
 * previous env) and the second-device cookies. Stop with SIGTERM.
 */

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

export const SEED_MEMBERS = "github:910001:write,github:910002:read";

/** The launcher environment for member sign-in against the stand-in at `base`. */
export function signInEnv(base, { guest = true } = {}) {
  return {
    OH_CANVAS_AUTH: "members",
    OH_CANVAS_GITHUB_CLIENT_ID: "qa-github-client",
    OH_CANVAS_GITHUB_CLIENT_SECRET: CLIENT_SECRET,
    OH_CANVAS_GOOGLE_CLIENT_ID: "qa-google-client",
    OH_CANVAS_GOOGLE_CLIENT_SECRET: CLIENT_SECRET,
    OH_CANVAS_AUTH_GITHUB_BASE_URL: `${base}/github`,
    OH_CANVAS_AUTH_GOOGLE_BASE_URL: `${base}/google`,
    OH_CANVAS_SEED_MEMBERS: SEED_MEMBERS,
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
  const standIn = await startProviderStandIn({ port: 0 });
  // Every GitHub person can be looked up by login, invited or not.
  for (const { provider, user } of Object.values(PEOPLE))
    if (provider === "github") standIn.addGitHubUser(user);

  const overrides = signInEnv(standIn.base, { guest: options.guest });
  const env = { ...launcherEnv };
  const previous = applyEnv(env, overrides);
  const metadata = {
    pid: process.pid,
    baseUrl: standIn.base,
    deadline: Math.floor(Date.now() / 1000) + options.seconds,
    clientSecret: CLIENT_SECRET,
    people: Object.keys(PEOPLE),
    previous,
  };

  let stopping = false;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    // Put the run back, unless someone pointed it elsewhere meanwhile.
    const current = readJson(envFile);
    if (current.OH_CANVAS_AUTH_GITHUB_BASE_URL === `${standIn.base}/github`) {
      applyEnv(current, previous);
      writePrivate(envFile, current);
    }
    writePrivate(join(dir, "standin.json"), {
      ...metadata,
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
  writePrivate(join(dir, "standin.json"), metadata);
  console.log(
    JSON.stringify({
      ok: true,
      baseUrl: standIn.base,
      seconds: options.seconds,
      guest: options.guest,
      next: "control-openhands restart, then choose a person with `sign-in-standin.mjs as --run DIR <person>` before each sign-in",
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
    },
  });
  if (!values.run) throw new Error("--run <run directory> is required");
  const seconds = Number(values.seconds);
  if (!Number.isInteger(seconds) || seconds < 1 || seconds > MAX_SECONDS)
    throw new Error(`--seconds must be within 1..${MAX_SECONDS}`);
  return {
    run: values.run,
    seconds,
    guest: !values["no-guest"],
    positionals,
  };
}

async function main() {
  const options = readOptions();
  const [command, person] = options.positionals;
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
