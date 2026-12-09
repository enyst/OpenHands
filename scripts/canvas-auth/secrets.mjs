#!/usr/bin/env node
/**
 * The member sign-in secrets: the GitHub and Google OAuth client secrets and
 * the token signing key. A real host keeps them in the Canvas host's secret
 * store (scripts/mars-secret-store.mjs, the one that already keeps the
 * DigitalOcean sign-ins): the Secret Service through `secret-tool` on Linux,
 * the Keychain on macOS, else a file encrypted with `OH_SECRET_KEY`.
 *
 * Each secret also has an environment variable. It wins when set, so
 * development and the stand-in tests need no keyring, but nothing the host
 * starts may inherit it: launchers pass children `withoutAuthSecrets(env)`.
 *
 * Store a secret (the value comes on stdin, never on the command line):
 *
 *   node scripts/canvas-auth/secrets.mjs set github-client-secret
 *   node scripts/canvas-auth/secrets.mjs set google-client-secret
 *   node scripts/canvas-auth/secrets.mjs status
 *
 * Run it as the user the Canvas host runs as, with the same environment
 * (`DBUS_SESSION_BUS_ADDRESS` for the Secret Service, or `OH_SECRET_KEY` and
 * `OH_CANVAS_AUTH_STATE_DIR` for the encrypted file), so it opens the same
 * store the host will read.
 */

import { homedir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { openSecretStore } from "../mars-secret-store.mjs";

/** Secret-store account and environment override for each secret. */
export const AUTH_SECRETS = {
  "github-client-secret": {
    account: "canvas-auth-github-client-secret",
    envName: "OH_CANVAS_GITHUB_CLIENT_SECRET",
  },
  "google-client-secret": {
    account: "canvas-auth-google-client-secret",
    envName: "OH_CANVAS_GOOGLE_CLIENT_SECRET",
  },
  "signing-key": {
    account: "canvas-auth-signing-key",
    envName: "OH_CANVAS_AUTH_SIGNING_KEY",
  },
};

/** The environment a child process gets: the same, minus every auth secret. */
export function withoutAuthSecrets(env) {
  const copy = { ...env };
  for (const { envName } of Object.values(AUTH_SECRETS)) delete copy[envName];
  return copy;
}

/**
 * A secret's value and where it came from: the environment first, then the
 * store. `{ value: null, source: null }` when neither has it.
 *
 * @param {keyof typeof AUTH_SECRETS} name
 * @param {{ env: Record<string, string | undefined>, secretStore: { read: (account: string) => string | null, label?: string } }} options
 */
export function readAuthSecret(name, { env, secretStore }) {
  const { account, envName } = AUTH_SECRETS[name];
  const fromEnv = env[envName]?.trim();
  if (fromEnv) return { value: fromEnv, source: envName };
  const stored = secretStore.read(account)?.trim();
  if (stored) {
    return { value: stored, source: secretStore.label ?? "secret store" };
  }
  return { value: null, source: null };
}

/** Where the host keeps its auth state; matches resolveAuthConfig. */
export function authStateDir(env) {
  return (
    env.OH_CANVAS_AUTH_STATE_DIR?.trim() ||
    env.OH_CANVAS_SAFE_STATE_DIR?.trim() ||
    path.join(homedir(), ".openhands", "agent-canvas")
  );
}

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8").trim();
}

async function main(argv) {
  const [command, name] = argv;
  const store = openSecretStore({
    env: process.env,
    dir: authStateDir(process.env),
  });
  if (command === "status") {
    console.log(`store: ${store.label}`);
    for (const [secret, { account }] of Object.entries(AUTH_SECRETS)) {
      const present = Boolean(store.read(account));
      console.log(`${secret} (${account}): ${present ? "stored" : "missing"}`);
    }
    return 0;
  }
  if (command === "set" && name && name in AUTH_SECRETS) {
    if (!store.isPersistent) {
      console.error(
        "No persistent secret store here: start a Secret Service session (DBUS_SESSION_BUS_ADDRESS) or set OH_SECRET_KEY.",
      );
      return 1;
    }
    const value = await readStdin();
    if (!value) {
      console.error("Give the value on stdin.");
      return 1;
    }
    store.write(AUTH_SECRETS[name].account, value);
    console.log(`${name} stored in ${store.label}.`);
    return 0;
  }
  console.error(
    `usage: secrets.mjs status | set <${Object.keys(AUTH_SECRETS).join("|")}>`,
  );
  return 2;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  process.exitCode = await main(process.argv.slice(2));
}
