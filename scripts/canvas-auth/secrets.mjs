#!/usr/bin/env node
/**
 * The GitHub and Google OAuth client secrets live in the operating system's
 * keyring and nowhere else: the macOS Keychain, or the Secret Service through
 * `secret-tool` on Linux (scripts/mars-secret-store.mjs drives both). Not the
 * environment, not the encrypted secrets file, not memory. With no keyring,
 * or no readable entry, that provider's sign-in stays off; each provider is
 * checked on its own.
 *
 * Store or check a secret (the value comes on stdin, never on the command
 * line):
 *
 *   node scripts/canvas-auth/secrets.mjs set github-client-secret
 *   node scripts/canvas-auth/secrets.mjs set google-client-secret
 *   node scripts/canvas-auth/secrets.mjs status
 *
 * Run it as the user the Canvas host runs as, in the same session, so it
 * reaches the keyring the host will read. On Linux that means the same
 * `DBUS_SESSION_BUS_ADDRESS` and an unlocked keyring.
 *
 * The token signing key is not one of these: the host makes it itself and
 * keeps it in its usual secret store (tokens.mjs).
 */

import { existsSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { openOsKeychain } from "../mars-secret-store.mjs";

/** Keyring account for each provider's client secret. */
export const PROVIDER_SECRETS = {
  github: "canvas-auth-github-client-secret",
  google: "canvas-auth-google-client-secret",
};

/**
 * Environment names that must never reach a process the host starts. The
 * client secrets are not read from the environment any more; they are listed
 * so an old setting cannot leak to an agent either.
 */
const SECRET_ENV_NAMES = [
  "OH_CANVAS_GITHUB_CLIENT_SECRET",
  "OH_CANVAS_GOOGLE_CLIENT_SECRET",
  "OH_CANVAS_AUTH_SIGNING_KEY",
];

/** The environment a child process gets: the same, minus every auth secret. */
export function withoutAuthSecrets(env) {
  const copy = { ...env };
  for (const name of SECRET_ENV_NAMES) delete copy[name];
  return copy;
}

/** Remove the auth secrets from `env` itself (the host's own environment). */
export function dropAuthSecrets(env) {
  for (const name of SECRET_ENV_NAMES) delete env[name];
}

/**
 * Why this host has no keyring, in words that say what to fix.
 *
 * @param {{ env?: Record<string, string | undefined>, platform?: string }} [options]
 */
export function missingKeyringReason({
  env = process.env,
  platform = process.platform,
} = {}) {
  if (platform === "darwin") {
    return "the macOS Keychain tool /usr/bin/security is missing.";
  }
  if (platform === "linux") {
    return env.DBUS_SESSION_BUS_ADDRESS
      ? "secret-tool is not installed (Debian/Ubuntu: apt install libsecret-tools, plus a Secret Service such as gnome-keyring)."
      : "there is no D-Bus session (DBUS_SESSION_BUS_ADDRESS is unset). Run the host in a session with an unlocked Secret Service, e.g. gnome-keyring-daemon --unlock --components=secrets.";
  }
  return `there is no supported keyring on ${platform}.`;
}

/**
 * A provider's client secret from the keyring, or why there is none.
 *
 * @param {keyof typeof PROVIDER_SECRETS} provider
 * @param {{ read: (account: string) => string | null } | null} keyring
 * @returns {{ value: string } | { value: null, reason: string }}
 */
export function readProviderSecret(provider, keyring) {
  if (!keyring) return { value: null, reason: "no keyring" };
  try {
    const value = keyring.read(PROVIDER_SECRETS[provider])?.trim();
    return value
      ? { value }
      : { value: null, reason: `no ${PROVIDER_SECRETS[provider]} entry` };
  } catch (error) {
    return {
      value: null,
      reason: error instanceof Error ? error.message : String(error),
    };
  }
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

const SET_NAMES = {
  "github-client-secret": "github",
  "google-client-secret": "google",
};

async function main(argv) {
  const keyring = openOsKeychain({ env: process.env, exists: existsSync });
  const out = console.log;
  const err = console.error;
  const [command, name] = argv;
  const known =
    command === "status" || (command === "set" && name in SET_NAMES);
  if (!known) {
    err(
      `usage: secrets.mjs status | set <${Object.keys(SET_NAMES).join("|")}>`,
    );
    return 2;
  }
  if (!keyring) {
    err(`No keyring: ${missingKeyringReason()}`);
    return 1;
  }
  if (command === "status") {
    out(`keyring: ${keyring.label}`);
    for (const provider of /** @type {const} */ (["github", "google"])) {
      const found = readProviderSecret(provider, keyring);
      out(
        `${provider}-client-secret (${PROVIDER_SECRETS[provider]}): ${
          found.value ? "stored" : found.reason
        }`,
      );
    }
    return 0;
  }
  const value = await readStdin();
  if (!value) {
    err("Give the value on stdin.");
    return 1;
  }
  try {
    keyring.write(PROVIDER_SECRETS[SET_NAMES[name]], value);
  } catch (error) {
    err(
      `${error instanceof Error ? error.message : String(error)}\nIs the keyring unlocked for this user?`,
    );
    return 1;
  }
  out(`${name} stored in ${keyring.label}.`);
  return 0;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  process.exitCode = await main(process.argv.slice(2));
}
