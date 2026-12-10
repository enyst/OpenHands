// @vitest-environment node

import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);
const entrypoint = readFileSync(
  path.join(repoRoot, "docker/entrypoint.sh"),
  "utf-8",
);

function secretsBlock(): string {
  const start = entrypoint.indexOf("# >>> canvas-auth-secrets");
  const end = entrypoint.indexOf("# <<< canvas-auth-secrets");
  if (start === -1 || end === -1) {
    throw new Error("Docker canvas-auth-secrets markers are missing");
  }
  return entrypoint.slice(start, end);
}

function runBlock(env: Record<string, string>) {
  const script = [
    "set -uo pipefail",
    "log_error() { printf 'ERROR: %s\\n' \"$*\" >&2; }",
    secretsBlock(),
    // What a service started next (agent-server, automation) inherits.
    "env | grep '^OH_CANVAS_' | sort",
  ].join("\n");
  return spawnSync("bash", ["-c", script], {
    encoding: "utf-8",
    env: { PATH: process.env.PATH ?? "", ...env },
  });
}

describe("Docker sign-in secrets", () => {
  it("drops retired sign-in secrets before any service starts", () => {
    const result = runBlock({
      OH_CANVAS_GITHUB_CLIENT_SECRET: "retired",
      OH_CANVAS_GOOGLE_CLIENT_SECRET: "retired",
      OH_CANVAS_AUTH_SIGNING_KEY: "{jwk}",
      OH_CANVAS_PUBLIC_URL: "https://example.test",
    });

    expect(result.status).toBe(0);
    expect(result.stdout.trim().split("\n")).toEqual([
      "OH_CANVAS_PUBLIC_URL=https://example.test",
    ]);
    // Before any setup utility runs: right after the defaults are loaded.
    expect(entrypoint.indexOf("# >>> canvas-auth-secrets")).toBeLessThan(
      entrypoint.indexOf('PORT="${PORT:-'),
    );
  });

  it("refuses member mode, which the image does not ship", () => {
    const result = runBlock({
      OH_CANVAS_AUTH: "members",
      OH_CANVAS_AUTH_SIGNING_KEY: "{jwk}",
    });

    expect(result.status).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain(
      "OH_CANVAS_AUTH=members is not supported in the Docker image",
    );
  });
});
