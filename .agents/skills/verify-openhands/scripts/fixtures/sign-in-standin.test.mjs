// @vitest-environment node
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, test } from "vitest";

const FIXTURE = fileURLToPath(
  new URL("./sign-in-standin.mjs", import.meta.url),
);
const REPO = fileURLToPath(new URL("../../../../../", import.meta.url));

const cleanups = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()();
});

function fakeRun() {
  const run = mkdtempSync(join(tmpdir(), "sign-in-standin-"));
  mkdirSync(join(run, "private"));
  writeFileSync(
    join(run, "run.json"),
    JSON.stringify({ repo: REPO, baseUrl: "http://127.0.0.1:9" }),
  );
  writeFileSync(
    join(run, "private", "launcher-env.json"),
    JSON.stringify({ KEEP: "1", OH_CANVAS_GUEST: "0" }),
  );
  return run;
}

const readEnv = (run) =>
  JSON.parse(readFileSync(join(run, "private", "launcher-env.json"), "utf8"));

function start(run, extra = []) {
  const child = spawn(process.execPath, [FIXTURE, "--run", run, ...extra], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  const exited = new Promise((resolve) => child.on("exit", resolve));
  cleanups.push(async () => {
    child.kill("SIGTERM");
    await exited;
  });
  const ready = new Promise((resolve, reject) => {
    let out = "";
    child.stdout.on("data", (chunk) => {
      out += chunk;
      if (out.includes("\n")) resolve(JSON.parse(out.split("\n")[0]));
    });
    child.on("exit", (code) => reject(new Error(`exited ${code}`)));
  });
  return { child, ready, exited };
}

test("turns member sign-in on for the run and restores the environment on exit", async () => {
  const run = fakeRun();
  const { child, ready, exited } = start(run);
  const line = await ready;
  assert.equal(line.ok, true);

  const env = readEnv(run);
  assert.equal(env.OH_CANVAS_AUTH, "members");
  assert.equal(env.OH_CANVAS_AUTH_GITHUB_BASE_URL, `${line.baseUrl}/github`);
  assert.equal(env.OH_CANVAS_GUEST, "1");
  assert.equal(env.KEEP, "1");

  // A chosen person is who the provider's authorize step answers with.
  const chosen = spawnSync(
    process.execPath,
    [FIXTURE, "as", "--run", run, "qa-writer"],
    { encoding: "utf8" },
  );
  assert.equal(chosen.status, 0, chosen.stderr);
  const authorize = await fetch(
    `${line.baseUrl}/github/login/oauth/authorize?redirect_uri=${encodeURIComponent("http://127.0.0.1:9/auth/github/callback")}&state=s`,
    { redirect: "manual" },
  );
  assert.match(authorize.headers.get("location"), /[?&]code=/);
  const lookup = await fetch(`${line.baseUrl}/github/api/users/qa-invitee`);
  assert.equal((await lookup.json()).id, 910003);

  child.kill("SIGTERM");
  await exited;
  assert.deepEqual(readEnv(run), { KEEP: "1", OH_CANVAS_GUEST: "0" });
});

test("--no-guest leaves guest off and an unknown person is refused", async () => {
  const run = fakeRun();
  const { ready } = start(run, ["--no-guest"]);
  await ready;
  assert.equal(readEnv(run).OH_CANVAS_GUEST, undefined);
  const chosen = spawnSync(
    process.execPath,
    [FIXTURE, "as", "--run", run, "qa-nobody"],
    { encoding: "utf8" },
  );
  assert.equal(chosen.status, 1);
  assert.match(chosen.stderr, /Unknown person qa-nobody/);
});
