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

describe("Docker sign-in secrets", () => {
  it("starts the services with no sign-in secret and keeps the signing key for the static server", () => {
    const script = [
      "set -uo pipefail",
      secretsBlock(),
      // What a service started next (agent-server, automation) inherits.
      "env | grep '^OH_CANVAS_' | sort",
      'printf "kept=%s\\n" "$CANVAS_AUTH_SIGNING_KEY"',
    ].join("\n");

    const result = spawnSync("bash", ["-c", script], {
      encoding: "utf-8",
      env: {
        PATH: process.env.PATH ?? "",
        OH_CANVAS_AUTH: "members",
        OH_CANVAS_GITHUB_CLIENT_SECRET: "retired",
        OH_CANVAS_GOOGLE_CLIENT_SECRET: "retired",
        OH_CANVAS_AUTH_SIGNING_KEY: "{jwk}",
      },
    });

    expect(result.status).toBe(0);
    expect(result.stdout.trim().split("\n")).toEqual([
      "OH_CANVAS_AUTH=members",
      "kept={jwk}",
    ]);
    // Before any setup utility runs: right after the defaults are loaded.
    expect(entrypoint.indexOf("# >>> canvas-auth-secrets")).toBeLessThan(
      entrypoint.indexOf('PORT="${PORT:-'),
    );
    // Every static server (main and public-mode) issues tokens with that key.
    const launches = entrypoint.match(
      /^.*node \/opt\/agent-canvas\/static-server\.mjs/gm,
    );
    expect(launches).toHaveLength(2);
    for (const line of launches ?? []) {
      expect(line).toContain(
        'OH_CANVAS_AUTH_SIGNING_KEY="$CANVAS_AUTH_SIGNING_KEY"',
      );
    }
  });
});
