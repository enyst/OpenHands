// @vitest-environment node
import { spawn, spawnSync } from "node:child_process";
import { createPublicKey, generateKeyPairSync, verify } from "node:crypto";
import { mkdtempSync, readFileSync } from "node:fs";
import { EventEmitter } from "node:events";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  afterEach,
  beforeAll,
  afterAll,
  describe,
  expect,
  it,
  vi,
} from "vitest";

import { classifyAutomationRequest } from "../../auth/automation-gate.mjs";
import {
  createCanvasAuth,
  resolveAuthConfig,
  safeReturnPath,
} from "../../auth/index.mjs";
import { takeAuthSecrets, withoutAuthSecrets } from "../../auth/secrets.mjs";
import { openMemberStore } from "../../auth/store.mjs";
import {
  createEncryptedFileStore,
  createMemoryStore,
} from "../../scripts/mars-secret-store.mjs";
import { server as mswServer } from "#/mocks/node";
import {
  STAND_IN_CLIENT_SECRET,
  startProviderStandIn,
} from "./canvas-auth-stand-in.mjs";
import { createTestKeyring } from "./test-keyring.mjs";

type StandIn = Awaited<ReturnType<typeof startProviderStandIn>>;
type Auth = ReturnType<typeof createCanvasAuth>;

const ENGEL = {
  id: 900001,
  login: "enyst",
  name: "Engel",
  avatar_url: "https://avatars.example/e",
};
const ROSA = {
  id: 4242,
  login: "rosa",
  name: "Rosa",
  avatar_url: "https://avatars.example/r",
};
const MALLORY = {
  id: 666,
  login: "mallory",
  name: "Mallory",
  avatar_url: null,
};
const LEGACY_KEY = "legacy-session-key";
const AUTOMATION_KEY = "automation-local-key";

let standIn: StandIn;

// These tests talk to real local servers, so the app's request mocks step aside.
beforeAll(async () => {
  mswServer.close();
  standIn = await startProviderStandIn();
});
afterAll(async () => {
  await standIn.close();
  mswServer.listen({ onUnhandledFrame: "bypass" });
});

interface Host {
  origin: string;
  auth: Auth;
  stateDir: string;
  forwarded: {
    url: string;
    key: string | undefined;
    authorization: string | undefined;
  }[];
  /** What reached the agent-server stand-in behind the host. */
  toAgentServer: {
    method: string;
    url: string;
    key: string | undefined;
    authorization: string | undefined;
    cookie: string | undefined;
  }[];
  close: () => Promise<void>;
}

const hosts: Host[] = [];
afterEach(async () => {
  while (hosts.length) await hosts.pop()!.close();
});

/** A test keyring holding both stand-in client secrets. */
function keyringWithSecrets() {
  const { keyring } = createTestKeyring();
  keyring.write("canvas-auth-github-client-secret", STAND_IN_CLIENT_SECRET);
  keyring.write("canvas-auth-google-client-secret", STAND_IN_CLIENT_SECRET);
  return keyring;
}

async function startHost(
  extraEnv: Record<string, string> = {},
  {
    keyring = keyringWithSecrets(),
    secretStore = createMemoryStore(),
    log = () => {},
  }: {
    keyring?: ReturnType<typeof createTestKeyring>["keyring"] | null;
    secretStore?: {
      read: (account: string) => string | null;
      write: (account: string, value: string) => unknown;
      isPersistent: boolean;
    };
    log?: (m: string) => void;
  } = {},
): Promise<Host> {
  const stateDir =
    extraEnv.OH_CANVAS_AUTH_STATE_DIR ??
    mkdtempSync(join(tmpdir(), "canvas-auth-"));
  const forwarded: Host["forwarded"] = [];
  const toAgentServer: Host["toAgentServer"] = [];
  let auth: Auth | null = null;
  const server: Server = createServer((req, res) => {
    if (auth!.handleHttp(req, res)) return;
    if ((req.url ?? "").startsWith("/api/automation")) {
      if (auth!.gateAutomation(req, res)) return;
      forwarded.push({
        url: req.url!,
        key: req.headers["x-session-api-key"] as string | undefined,
        authorization: req.headers.authorization,
      });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end("{}");
      return;
    }
    if ((req.url ?? "").startsWith("/api/")) {
      if (auth!.gateAgentServer(req, res)) return;
      toAgentServer.push({
        method: req.method!,
        url: req.url!,
        key: req.headers["x-session-api-key"] as string | undefined,
        authorization: req.headers.authorization,
        cookie: req.headers.cookie,
      });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end("{}");
      return;
    }
    if (auth!.guardPage(req, res)) return;
    res.writeHead(200, { "Content-Type": "text/html" });
    res.end("<html>app</html>");
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const port = (server.address() as { port: number }).port;
  const env = {
    OH_CANVAS_AUTH: "members",
    OH_CANVAS_AUTH_STATE_DIR: stateDir,
    OH_CANVAS_GITHUB_CLIENT_ID: "gh-client",
    OH_CANVAS_AUTH_GITHUB_BASE_URL: standIn.githubBase,
    OH_CANVAS_GOOGLE_CLIENT_ID: "google-client",
    OH_CANVAS_AUTH_GOOGLE_BASE_URL: standIn.googleBase,
    OH_CANVAS_FIRST_MEMBER: `github:${ENGEL.id}`,
    OPENHANDS_AUTOMATION_API_KEY: AUTOMATION_KEY,
    ...extraEnv,
  };
  const config = resolveAuthConfig({ env, host: "127.0.0.1", port });
  auth = createCanvasAuth({
    env,
    config: config!,
    sessionApiKey: LEGACY_KEY,
    secretStore,
    keyring,
    log,
  });
  const host: Host = {
    origin: `http://127.0.0.1:${port}`,
    auth,
    stateDir,
    forwarded,
    toAgentServer,
    close: async () => {
      await new Promise((done) => server.close(done));
      auth!.dispose();
    },
  };
  hosts.push(host);
  return host;
}

/** A browser: keeps the session cookie and sends Origin + X-OH-Auth on writes. */
function browser(host: Host) {
  let cookie: string | null = null;
  const send = async (
    method: string,
    path: string,
    body?: unknown,
    headers: Record<string, string> = {},
  ) => {
    const response = await fetch(`${host.origin}${path}`, {
      method,
      redirect: "manual",
      headers: {
        ...(cookie ? { Cookie: cookie } : {}),
        ...(method === "GET"
          ? {}
          : {
              Origin: host.origin,
              "X-OH-Auth": "1",
              "Content-Type": "application/json",
            }),
        ...headers,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const setCookie = response.headers.get("set-cookie");
    if (setCookie) {
      const pair = setCookie.split(";")[0];
      cookie = pair.endsWith("=") ? null : pair;
    }
    return response;
  };
  return {
    send,
    get: (path: string, headers?: Record<string, string>) =>
      send("GET", path, undefined, headers),
    post: (path: string, body?: unknown, headers?: Record<string, string>) =>
      send("POST", path, body ?? {}, headers),
    patch: (path: string, body: unknown) => send("PATCH", path, body),
    del: (path: string) => send("DELETE", path),
    get cookie() {
      return cookie;
    },
    /** Run the whole provider round trip; returns the callback response. */
    async signIn(
      provider: "github" | "google",
      user: object,
      { invite }: { invite?: string } = {},
    ) {
      standIn.signInAs(provider, user);
      const begin = await this.post(`/auth/${provider}/begin`, {
        invite,
        return_to: "/conversations/abc",
      });
      if (!begin.ok) return begin;
      const { authorize_url } = await begin.json();
      const atProvider = await fetch(authorize_url, { redirect: "manual" });
      const callback = new URL(atProvider.headers.get("location")!);
      return send("GET", callback.pathname + callback.search);
    },
  };
}

async function signedInWriter(host: Host) {
  const engel = browser(host);
  const response = await engel.signIn("github", ENGEL);
  expect(response.status).toBe(302);
  return engel;
}

/** Turn Guest on, as a write member does on the Members page. */
async function turnGuestOn(writer: ReturnType<typeof browser>) {
  const response = await writer.patch("/auth/members/guest", {
    status: "active",
  });
  expect(response.status).toBe(200);
}

async function invite(by: ReturnType<typeof browser>, body: object) {
  const response = await by.post("/auth/invites", body);
  expect(response.status).toBe(201);
  const created = await response.json();
  return {
    ...created,
    secret: new URL(created.url).hash.replace("#invite=", ""),
  };
}

function decodeJwt(token: string) {
  const [header, payload] = token
    .split(".")
    .slice(0, 2)
    .map((part) => JSON.parse(Buffer.from(part, "base64url").toString()));
  return { header, payload };
}

describe("sign-in", () => {
  it("signs the first GitHub writer in on a fresh store, refreshes their profile and returns them where they started", async () => {
    const host = await startHost();
    const engel = browser(host);

    const callback = await engel.signIn("github", ENGEL);

    expect(callback.status).toBe(302);
    expect(callback.headers.get("location")).toBe("/conversations/abc");
    expect(callback.headers.get("set-cookie")).toMatch(
      /^oh_session=.+; Path=\/; HttpOnly; SameSite=Lax; Max-Age=7776000$/,
    );
    const me = await (await engel.get("/auth/me")).json();
    expect(me.member).toMatchObject({
      display_name: "Engel",
      avatar_url: ENGEL.avatar_url,
      role: "write",
      is_guest: false,
    });
  });

  it("ignores a retired bulk setting that names a non-member", async () => {
    const host = await startHost({
      OH_CANVAS_SEED_MEMBERS: `github:${MALLORY.id}:write`,
    });
    const mallory = browser(host);

    const callback = await mallory.signIn("github", MALLORY);

    expect(callback.status).toBe(403);
    expect(await callback.text()).toContain("not a member");
    expect(mallory.cookie).toBeNull();
  });

  it("retains a writer and an invited reader when restarted without bootstrap", async () => {
    const first = await startHost();
    const writer = await signedInWriter(first);
    const reader = browser(first);
    const invitation = await invite(writer, {
      role: "read",
      for_provider: "github",
      for_subject: String(ROSA.id),
    });
    expect(
      (await reader.signIn("github", ROSA, { invite: invitation.secret }))
        .status,
    ).toBe(302);
    const writerBefore = (await (await writer.get("/auth/me")).json()).member;
    const readerBefore = (await (await reader.get("/auth/me")).json()).member;
    await hosts.pop()!.close();

    const restarted = await startHost({
      OH_CANVAS_AUTH_STATE_DIR: first.stateDir,
      OH_CANVAS_FIRST_MEMBER: "",
    });
    const writerAgain = await signedInWriter(restarted);
    const readerAgain = browser(restarted);
    expect((await readerAgain.signIn("github", ROSA)).status).toBe(302);
    expect(
      (await (await writerAgain.get("/auth/me")).json()).member,
    ).toMatchObject({
      id: writerBefore.id,
      role: "write",
    });
    expect(
      (await (await readerAgain.get("/auth/me")).json()).member,
    ).toMatchObject({
      id: readerBefore.id,
      role: "read",
    });
  });

  it("finishes a provider return only once", async () => {
    const host = await startHost();
    const engel = browser(host);
    standIn.signInAs("github", ENGEL);
    const { authorize_url } = await (
      await engel.post("/auth/github/begin", {})
    ).json();
    const callback = new URL(
      (await fetch(authorize_url, { redirect: "manual" })).headers.get(
        "location",
      )!,
    );

    const first = await fetch(
      `${host.origin}${callback.pathname}${callback.search}`,
      { redirect: "manual" },
    );
    const replay = await fetch(
      `${host.origin}${callback.pathname}${callback.search}`,
      { redirect: "manual" },
    );

    expect(first.status).toBe(302);
    expect(replay.status).toBe(400);
    expect(await replay.text()).toContain("no longer open");
  });

  it("refuses a return the provider marked as an error", async () => {
    const host = await startHost();
    const engel = browser(host);

    const callback = await engel.signIn("github", null as unknown as object);

    expect(callback.status).toBe(400);
    expect(engel.cookie).toBeNull();
  });

  it("keeps a return path on this host", () => {
    expect(safeReturnPath("/conversations/1?x=1")).toBe("/conversations/1?x=1");
    for (const bad of [
      "https://evil.example/",
      "//evil.example",
      "/\\evil.example",
      "/%2F%2Fevil.example",
      "/auth/token",
      "/a/..//evil.example",
    ]) {
      expect(safeReturnPath(bad)).toBe("/");
    }
  });
});

describe("invites", () => {
  it("lets only the named GitHub account redeem an invite, once, at the invite's role", async () => {
    const host = await startHost();
    const engel = await signedInWriter(host);
    const created = await invite(engel, {
      role: "read",
      for_provider: "github",
      for_subject: String(ROSA.id),
      display: { login: "rosa" },
    });
    expect(created.url).toBe(
      `${host.origin}/auth/sign-in#invite=${created.secret}`,
    );

    const mallory = await browser(host).signIn("github", MALLORY, {
      invite: created.secret,
    });
    const rosa = browser(host);
    const accepted = await rosa.signIn("github", ROSA, {
      invite: created.secret,
    });
    const again = await browser(host).post("/auth/github/begin", {
      invite: created.secret,
    });

    expect(mallory.status).toBe(403);
    expect(accepted.status).toBe(302);
    expect((await (await rosa.get("/auth/me")).json()).member.role).toBe(
      "read",
    );
    expect(again.status).toBe(400);
    expect((await (await engel.get("/auth/invites")).json()).invites).toEqual(
      [],
    );
  });

  it("binds a Google invite to the verified email's stable subject", async () => {
    const host = await startHost();
    const engel = await signedInWriter(host);
    const created = await invite(engel, {
      role: "write",
      for_provider: "google",
      for_subject: "Ana@Example.com",
    });
    const ana = {
      sub: "google-sub-ana",
      email: "ana@example.com",
      name: "Ana",
    };

    const unverified = await browser(host).signIn(
      "google",
      { ...ana, email_verified: false },
      { invite: created.secret },
    );
    const first = await browser(host).signIn("google", ana, {
      invite: created.secret,
    });
    // Same Google account later, no invite: found by sub.
    const later = browser(host);
    const second = await later.signIn("google", {
      ...ana,
      email: "ana.renamed@example.com",
    });

    expect(unverified.status).toBe(403);
    expect(first.status).toBe(302);
    expect(second.status).toBe(302);
    expect((await (await later.get("/auth/me")).json()).member).toMatchObject({
      display_name: "Ana",
      role: "write",
    });
  });

  it("refuses an invite for someone who is already a member, and can be revoked", async () => {
    const host = await startHost();
    const engel = await signedInWriter(host);

    const duplicate = await engel.post("/auth/invites", {
      role: "read",
      for_provider: "github",
      for_subject: String(ENGEL.id),
    });
    const created = await invite(engel, {
      role: "read",
      for_provider: "github",
      for_subject: String(ROSA.id),
    });
    const revoked = await engel.del(`/auth/invites/${created.invite.id}`);
    const after = await browser(host).signIn("github", ROSA, {
      invite: created.secret,
    });

    expect(duplicate.status).toBe(409);
    expect((await duplicate.json()).error.code).toBe("conflict");
    expect(revoked.status).toBe(204);
    expect(after.status).toBe(400);
  });

  it("looks a GitHub login up for a write member only", async () => {
    const host = await startHost();
    const engel = await signedInWriter(host);
    await turnGuestOn(engel);
    standIn.addGitHubUser(ROSA);
    const guest = browser(host);
    await guest.post("/auth/guest", {});

    const found = await engel.get("/auth/github/users/rosa");
    const missing = await engel.get("/auth/github/users/nobody-here");
    const forGuest = await guest.get("/auth/github/users/rosa");

    expect(await found.json()).toMatchObject({
      id: String(ROSA.id),
      login: "rosa",
      html_url: "https://github.com/rosa",
    });
    expect(missing.status).toBe(404);
    expect(forGuest.status).toBe(403);
  });
});

describe("cross-site requests", () => {
  it("refuses a cookie write without the exact Origin and the custom header", async () => {
    const host = await startHost();
    const engel = await signedInWriter(host);
    const body = {
      role: "read",
      for_provider: "github",
      for_subject: String(ROSA.id),
    };

    const sibling = await engel.post("/auth/invites", body, {
      Origin: "https://blog.liberty-labs.org",
    });
    const noHeader = await engel.post("/auth/invites", body, {
      "X-OH-Auth": "",
    });
    const noOrigin = await fetch(`${host.origin}/auth/token`, {
      method: "POST",
      headers: { Cookie: engel.cookie!, "X-OH-Auth": "1" },
    });

    expect([sibling.status, noHeader.status, noOrigin.status]).toEqual([
      403, 403, 403,
    ]);
    expect(
      (await engel.get("/auth/invites").then((r) => r.json())).invites,
    ).toEqual([]);
  });
});

describe("access tokens", () => {
  it("mints a 15-minute ES384 token the published key verifies, scoped by role", async () => {
    const host = await startHost();
    const engel = await signedInWriter(host);
    await turnGuestOn(engel);
    const guest = browser(host);
    await guest.post("/auth/guest", {});
    const jwks = await (await fetch(`${host.origin}/auth/jwks.json`)).json();

    const write = await (
      await engel.post("/auth/token", { audience: "agent-server" })
    ).json();
    const read = await (
      await guest.post("/auth/token", { audience: "agent-server" })
    ).json();
    const unknown = await engel.post("/auth/token", { audience: "elsewhere" });

    const { header, payload } = decodeJwt(write.token);
    const key = createPublicKey({ key: jwks.keys[0], format: "jwk" });
    const [h, p, s] = write.token.split(".");
    expect(
      verify(
        "sha384",
        Buffer.from(`${h}.${p}`),
        { key, dsaEncoding: "ieee-p1363" },
        Buffer.from(s, "base64url"),
      ),
    ).toBe(true);
    expect(header).toMatchObject({ alg: "ES384", kid: jwks.keys[0].kid });
    expect(payload).toMatchObject({
      iss: host.origin,
      aud: "agent-server",
      name: "Engel",
      scope: "api",
    });
    expect(payload.sub).toMatch(/^member:/);
    expect(payload.exp - payload.nbf).toBe(900);
    expect(decodeJwt(read.token).payload).toMatchObject({
      sub: "member:guest",
      scope: "api:read",
    });
    expect(unknown.status).toBe(400);
  });

  it("mints nothing without a session", async () => {
    const host = await startHost();
    expect((await browser(host).post("/auth/token", {})).status).toBe(401);
  });
});

describe("agent-server requests", () => {
  // The host forwards these; the agent-server stand-in records what arrives.
  const raw = (host: Host, path: string, init: RequestInit) =>
    fetch(`${host.origin}${path}`, init);

  it("sends a member's session on as a role-scoped token and never forwards the session cookie", async () => {
    const host = await startHost();
    const engel = await signedInWriter(host);
    await turnGuestOn(engel);
    const guest = browser(host);
    await guest.post("/auth/guest", {});

    await engel.get("/api/settings", { Cookie: `${engel.cookie}; theme=dark` });
    await engel.get("/api/conversations/search");
    await guest.get("/api/settings");
    await engel.post("/api/conversations", {}, { "X-OH-Auth": "" });
    await raw(host, "/api/settings", {
      headers: { "X-Session-API-Key": LEGACY_KEY, Cookie: engel.cookie! },
    });
    await raw(host, "/api/settings", {});

    const [settings, search, guestRead, write, legacy, anonymous] =
      host.toAgentServer;
    const token = settings.authorization!.replace(/^Bearer /, "");
    expect(decodeJwt(token).payload).toMatchObject({
      aud: "agent-server",
      name: "Engel",
      scope: "api",
    });
    // One token serves the member's requests until it nears expiry.
    expect(search.authorization).toBe(settings.authorization);
    expect(write.authorization).toBe(settings.authorization);
    expect(write.method).toBe("POST");
    expect(
      decodeJwt(guestRead.authorization!.replace(/^Bearer /, "")).payload,
    ).toMatchObject({ sub: "member:guest", scope: "api:read" });
    // Our cookie stays at the host; other cookies go on.
    expect(settings.cookie).toBe("theme=dark");
    expect(search.cookie).toBeUndefined();
    // A request with its own credential goes on as it came.
    expect(legacy).toMatchObject({
      key: LEGACY_KEY,
      authorization: undefined,
      cookie: undefined,
    });
    expect(anonymous.authorization).toBeUndefined();
    const log = readFileSync(join(host.stateDir, "audit.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    // The agent-server logs its own writes; the front does not repeat them.
    expect(log.map((e) => e.action)).not.toContain("agent_server.write");
  });

  it("refuses a member's write, socket or named-origin read from another origin", async () => {
    const host = await startHost();
    const engel = await signedInWriter(host);

    const fromSibling = await raw(host, "/api/conversations", {
      method: "POST",
      headers: { Cookie: engel.cookie!, Origin: "http://sibling.localhost" },
    });
    const withoutOrigin = await raw(host, "/api/conversations", {
      method: "DELETE",
      headers: { Cookie: engel.cookie! },
    });
    const readFromSibling = await raw(
      host,
      "/api/conversations/abc/workspace/a.txt",
      {
        headers: { Cookie: engel.cookie!, Origin: "http://sibling.localhost" },
      },
    );
    const ended: string[] = [];
    const socket = { end: (reply: string) => ended.push(reply) };
    const siblingSocket = host.auth.gateAgentServerUpgrade(
      {
        method: "GET",
        url: "/sockets/events/abc",
        headers: {
          cookie: engel.cookie!,
          origin: "http://sibling.localhost",
          host: new URL(host.origin).host,
        },
      } as never,
      socket as never,
    );

    expect(
      [fromSibling, withoutOrigin, readFromSibling].map((r) => r.status),
    ).toEqual([403, 403, 403]);
    expect(siblingSocket).toBe(true);
    expect(ended).toEqual([expect.stringContaining("403 Forbidden")]);
    expect(host.toAgentServer).toEqual([]);
  });

  it("ends a member's access, open sockets included, at sign-out, and mints no workspace cookie", async () => {
    const host = await startHost();
    const engel = await signedInWriter(host);
    const sessionCookie = engel.cookie!;
    const socket = Object.assign(new EventEmitter(), {
      end: vi.fn(),
      destroy: vi.fn(),
    });
    const ownRequest = {
      method: "GET",
      url: "/sockets/events/abc",
      headers: {
        cookie: sessionCookie,
        origin: host.origin,
        host: new URL(host.origin).host,
      } as Record<string, string>,
    };

    const workspaceSession = await engel.post("/api/auth/workspace-session");
    const encodedWorkspaceSession = await engel.post(
      "/api/auth/%77orkspace-session",
    );
    const ownSocket = host.auth.gateAgentServerUpgrade(
      ownRequest as never,
      socket as never,
    );
    await engel.post("/auth/sign-out", {});
    await vi.waitFor(() => expect(socket.destroy).toHaveBeenCalled());
    await raw(host, "/api/settings", { headers: { Cookie: sessionCookie } });

    // Answered by the host: the agent-server never mints a cookie for a member.
    expect(workspaceSession.status).toBe(204);
    expect(encodedWorkspaceSession.status).toBe(204);
    expect(ownSocket).toBe(false);
    expect(ownRequest.headers.authorization).toMatch(/^Bearer /);
    expect(ownRequest.headers.cookie).toBeUndefined();
    // The revoked session gets no token.
    expect(host.toAgentServer).toEqual([
      expect.objectContaining({
        url: "/api/settings",
        authorization: undefined,
      }),
    ]);
  });
});

describe("members", () => {
  it("ends a member's sessions when their role changes, and never removes the last writer", async () => {
    const host = await startHost();
    const engel = await signedInWriter(host);
    const created = await invite(engel, {
      role: "write",
      for_provider: "github",
      for_subject: String(ROSA.id),
    });
    const rosa = browser(host);
    await rosa.signIn("github", ROSA, { invite: created.secret });
    const rosaId = (await (await rosa.get("/auth/me")).json()).member.id;
    const engelId = (await (await engel.get("/auth/me")).json()).member.id;

    const lowered = await engel.patch(`/auth/members/${rosaId}`, {
      role: "read",
    });
    const rosaAfter = await rosa.get("/auth/me");
    const lastWriter = await engel.patch(`/auth/members/${engelId}`, {
      status: "disabled",
    });

    expect((await lowered.json()).member).toMatchObject({
      role: "read",
      status: "active",
    });
    expect(rosaAfter.status).toBe(401);
    expect(lastWriter.status).toBe(409);
    expect((await lastWriter.json()).error.code).toBe("last_writer");
  });

  it("shows read members names and roles only, and write members everything", async () => {
    const host = await startHost();
    const engel = await signedInWriter(host);
    await turnGuestOn(engel);
    const guest = browser(host);
    await guest.post("/auth/guest", {});

    const full = (await (await engel.get("/auth/members")).json()).members;
    const limited = (await (await guest.get("/auth/members")).json()).members;

    const engelRow = full.find((m: { is_guest: boolean }) => !m.is_guest);
    expect(engelRow).toMatchObject({
      status: "active",
      signed_in: true,
      identities: [
        {
          provider: "github",
          display_login: "enyst",
          profile_url: "https://github.com/enyst",
        },
      ],
    });
    expect(engelRow.last_seen).toMatch(/^\d{4}-\d\d-\d\dT/);
    expect(limited.map((m: object) => Object.keys(m).sort())).toEqual(
      Array(limited.length).fill([
        "avatar_url",
        "display_name",
        "id",
        "is_guest",
        "role",
      ]),
    );
  });

  it("signs a member out everywhere and keeps a write log of who changed what", async () => {
    const host = await startHost();
    const engel = await signedInWriter(host);
    const second = await signedInWriter(host);
    const engelId = (await (await engel.get("/auth/me")).json()).member.id;

    expect(
      (await engel.post(`/auth/members/${engelId}/sessions/revoke`)).status,
    ).toBe(204);

    expect((await second.get("/auth/me")).status).toBe(401);
    const log = readFileSync(join(host.stateDir, "audit.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    expect(log.map((e) => e.action)).toEqual([
      "sign_in",
      "sign_in",
      "member.sessions_revoke",
    ]);
    expect(log[2]).toMatchObject({
      actor: { id: engelId, name: "Engel", role: "write" },
      member: engelId,
      sessions: 2,
    });
  });

  it("signs out the current device", async () => {
    const host = await startHost();
    const engel = await signedInWriter(host);
    const oldCookie = engel.cookie!;

    const out = await engel.post("/auth/sign-out");

    expect(out.status).toBe(204);
    expect(out.headers.get("set-cookie")).toContain("Max-Age=0");
    expect(
      (
        await fetch(`${host.origin}/auth/me`, {
          headers: { Cookie: oldCookie },
        })
      ).status,
    ).toBe(401);
  });
});

describe("guest", () => {
  it("is a listed member that starts off and a write member turns on and off", async () => {
    const host = await startHost();
    const engel = await signedInWriter(host);
    const signInPage = async () =>
      (await fetch(`${host.origin}/auth/sign-in`)).text();
    const config = async () =>
      (await (await fetch(`${host.origin}/auth/config`)).json()).guest;

    const listed = (await (await engel.get("/auth/members")).json()).members;
    const whileOff = await browser(host).post("/auth/guest", {});
    const offPage = await signInPage();
    const offConfig = await config();

    await turnGuestOn(engel);
    const guest = browser(host);
    const signIn = await guest.post("/auth/guest", {});
    const onPage = await signInPage();
    const onConfig = await config();

    const off = await engel.patch("/auth/members/guest", {
      status: "disabled",
    });

    expect(listed.find((m: { id: string }) => m.id === "guest")).toMatchObject({
      display_name: "Guest",
      role: "read",
      status: "disabled",
      is_guest: true,
    });
    expect([whileOff.status, offConfig]).toEqual([404, false]);
    expect(offPage).not.toContain("data-guest");
    expect([signIn.status, onConfig]).toEqual([200, true]);
    expect(onPage).toContain("data-guest");
    expect(off.status).toBe(200);
    // Turning Guest off ends every guest session at once.
    expect((await guest.get("/auth/me")).status).toBe(401);
    expect((await browser(host).post("/auth/guest", {})).status).toBe(404);
  });

  it("signs a visitor in as the read member Guest, whose role cannot be raised", async () => {
    const host = await startHost();
    const engel = await signedInWriter(host);
    await turnGuestOn(engel);
    const guest = browser(host);

    const response = await guest.post("/auth/guest", {
      return_to: "/projects",
    });
    const raise = await engel.patch("/auth/members/guest", { role: "write" });

    expect(await response.json()).toEqual({ return_to: "/projects" });
    expect(response.headers.get("set-cookie")).toContain("Max-Age=86400");
    expect((await (await guest.get("/auth/me")).json()).member).toMatchObject({
      id: "guest",
      role: "read",
      is_guest: true,
    });
    expect(raise.status).toBe(400);
    expect(
      (
        await guest.post("/auth/invites", {
          role: "write",
          for_provider: "github",
          for_subject: "1",
        })
      ).status,
    ).toBe(403);
  });
});

describe("pages", () => {
  it("sends a page navigation without a session to sign-in, and lets API calls through", async () => {
    const host = await startHost();

    const page = await fetch(`${host.origin}/conversations/1`, {
      redirect: "manual",
      headers: { Accept: "text/html" },
    });
    const asset = await fetch(`${host.origin}/assets/app.js`, {
      redirect: "manual",
      headers: { Accept: "*/*" },
    });
    const engel = await signedInWriter(host);
    const signedIn = await engel.get("/conversations/1", {
      Accept: "text/html",
    });

    expect(page.status).toBe(302);
    expect(page.headers.get("location")).toBe(
      "/auth/sign-in?return_to=%2Fconversations%2F1",
    );
    expect(asset.status).toBe(200);
    expect(signedIn.status).toBe(200);
  });

  it("uses the browser language on the sign-in page and callback errors", async () => {
    const host = await startHost();
    const headers = { "Accept-Language": "sv, en;q=0.3, ar-EG;q=0.8" };
    const signIn = await fetch(`${host.origin}/auth/sign-in`, { headers });
    const html = await signIn.text();
    expect(html).toContain('lang="ar" dir="rtl"');
    expect(html).toContain("تسجيل الدخول باستخدام GitHub");
    expect(html).toContain("تابع إلى مساحة العمل والمحادثات.");

    const callback = await fetch(`${host.origin}/auth/github/callback`, {
      headers,
    });
    expect(callback.status).toBe(400);
    expect(await callback.text()).toContain("انتهت محاولة تسجيل الدخول");

    const traditional = await fetch(`${host.origin}/auth/sign-in`, {
      headers: { "Accept-Language": "zh-Hant-HK" },
    });
    expect(await traditional.text()).toContain('lang="zh-TW"');
    const fallback = await fetch(`${host.origin}/auth/sign-in`, {
      headers: { "Accept-Language": "sv-SE" },
    });
    expect(await fallback.text()).toContain('lang="en"');
  });

  it("serves a sign-in page with a strict policy and one button per configured provider", async () => {
    const host = await startHost();
    const response = await fetch(`${host.origin}/auth/sign-in`);
    const html = await response.text();

    expect(response.headers.get("content-security-policy")).toContain(
      "script-src 'self'",
    );
    expect(html).toContain('<svg class="brand" aria-hidden="true"');
    expect(html).toContain("prefers-color-scheme: light");
    expect(html).toContain("Continue to your workspace and conversations.");
    expect(html).toContain('data-provider="github"');
    expect(html).toContain('data-provider="google"');
    expect(html).not.toContain("<script>");
    const script = await (await fetch(`${host.origin}/auth/sign-in.js`)).text();
    expect(() => new Function(script)).not.toThrow();
  });
});

describe("automation gate", () => {
  it("classifies automation routes, refusing unknown and path-trick routes", () => {
    expect(classifyAutomationRequest("GET", "/api/automation/v1?limit=5")).toBe(
      "read",
    );
    expect(
      classifyAutomationRequest("POST", "/api/automation/v1/validate"),
    ).toBe("read");
    expect(classifyAutomationRequest("GET", "/api/automation/v1/drafts")).toBe(
      "read",
    );
    expect(
      classifyAutomationRequest("POST", "/api/automation/v1/abc/dispatch"),
    ).toBe("write");
    expect(classifyAutomationRequest("GET", "/api/automation/v1/usage")).toBe(
      "write",
    );
    expect(
      classifyAutomationRequest("POST", "/api/automation/v1/events/org/github"),
    ).toBe("public");
    expect(classifyAutomationRequest("GET", "/api/automation/health")).toBe(
      "public",
    );
    expect(
      classifyAutomationRequest("POST", "/api/automation/v1/unknown/thing"),
    ).toBeNull();
    expect(
      classifyAutomationRequest("GET", "/api/automation/v1/a%2F..%2Fusage"),
    ).toBeNull();
    expect(
      classifyAutomationRequest("GET", "/api/automation/v1/../v1/usage"),
    ).toBeNull();
    // Encoded letters name the route the service will see.
    expect(classifyAutomationRequest("GET", "/api/automation/v1/%75sage")).toBe(
      "write",
    );
  });

  it("lets a read token read and refuses its writes; forwards allowed calls with the local key only", async () => {
    const host = await startHost();
    const engel = await signedInWriter(host);
    await turnGuestOn(engel);
    const guest = browser(host);
    await guest.post("/auth/guest", {});
    const readToken = (
      await (await guest.post("/auth/token", { audience: "automation" })).json()
    ).token;
    const writeToken = (
      await (await engel.post("/auth/token", { audience: "automation" })).json()
    ).token;
    const agentServerToken = (
      await (
        await engel.post("/auth/token", { audience: "agent-server" })
      ).json()
    ).token;
    const call = (
      method: string,
      path: string,
      headers: Record<string, string>,
      // The host's gate is under test here, not an agent-server API call.
      // eslint-disable-next-line local/no-direct-agent-server-fetch
    ) => fetch(`${host.origin}/api/automation${path}`, { method, headers });

    const readList = await call("GET", "/v1", {
      Authorization: `Bearer ${readToken}`,
    });
    const readDispatch = await call("POST", "/v1/abc/dispatch", {
      Authorization: `Bearer ${readToken}`,
    });
    const writeDispatch = await call("POST", "/v1/abc/dispatch", {
      Authorization: `Bearer ${writeToken}`,
    });
    const wrongAudience = await call("GET", "/v1", {
      Authorization: `Bearer ${agentServerToken}`,
    });
    // The Canvas page itself: the member's cookie and no credential.
    const cookieOnly = await call("GET", "/v1", { Cookie: engel.cookie! });
    const cookieWriteFromSibling = await call("POST", "/v1/abc/dispatch", {
      Cookie: engel.cookie!,
      Origin: "http://sibling.localhost",
    });
    const legacy = await call("DELETE", "/v1/abc", {
      "X-Session-API-Key": LEGACY_KEY,
    });

    expect([
      readList.status,
      readDispatch.status,
      writeDispatch.status,
      wrongAudience.status,
      cookieOnly.status,
      cookieWriteFromSibling.status,
      legacy.status,
    ]).toEqual([200, 403, 200, 401, 200, 403, 200]);
    expect(host.forwarded).toEqual([
      {
        url: "/api/automation/v1",
        key: AUTOMATION_KEY,
        authorization: undefined,
      },
      {
        url: "/api/automation/v1/abc/dispatch",
        key: AUTOMATION_KEY,
        authorization: undefined,
      },
      {
        url: "/api/automation/v1",
        key: AUTOMATION_KEY,
        authorization: undefined,
      },
      {
        url: "/api/automation/v1/abc",
        key: AUTOMATION_KEY,
        authorization: undefined,
      },
    ]);
    const log = readFileSync(join(host.stateDir, "audit.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    expect(
      log
        .filter((e) => e.action === "automation.write")
        .map((e) => [e.actor.name, e.method, e.route, e.status]),
    ).toEqual([
      ["Engel", "POST", "/api/automation/v1/abc/dispatch", 200],
      ["Legacy session key", "DELETE", "/api/automation/v1/abc", 200],
    ]);
  });
});

describe("automation run tokens", () => {
  it("passes a run's own token through unchanged on KV and outcome routes only", async () => {
    const host = await startHost();
    const runToken = "eyJhbGciOiJIUzI1NiJ9.run.token";
    const call = (method: string, path: string) =>
      // The host's gate is under test here, not an agent-server API call.
      // eslint-disable-next-line local/no-direct-agent-server-fetch
      fetch(`${host.origin}/api/automation${path}`, {
        method,
        headers: { Authorization: `Bearer ${runToken}` },
      });

    const kv = await call("PUT", "/v1/kv/progress");
    const outcomes = await call("POST", "/v1/outcomes");
    const elsewhere = await call("POST", "/v1/abc/dispatch");

    expect([kv.status, outcomes.status, elsewhere.status]).toEqual([
      200, 200, 401,
    ]);
    expect(host.forwarded).toEqual([
      {
        url: "/api/automation/v1/kv/progress",
        key: undefined,
        authorization: `Bearer ${runToken}`,
      },
      {
        url: "/api/automation/v1/outcomes",
        key: undefined,
        authorization: `Bearer ${runToken}`,
      },
    ]);
  });
});

describe("provider secrets", () => {
  it("takes a client secret from the OS keyring only, never the environment or the encrypted file", async () => {
    const { keyring } = createTestKeyring();
    const secretFile = createEncryptedFileStore({
      dir: mkdtempSync(join(tmpdir(), "canvas-auth-file-")),
      secretKey: "test-secret-key",
    });
    secretFile.write(
      "canvas-auth-github-client-secret",
      STAND_IN_CLIENT_SECRET,
    );
    const fakeSecretsEverywhere = {
      OH_CANVAS_GITHUB_CLIENT_SECRET: STAND_IN_CLIENT_SECRET,
    };

    const before = await startHost(fakeSecretsEverywhere, {
      keyring,
      secretStore: secretFile,
    });
    const beforeConfig = await (
      await fetch(`${before.origin}/auth/config`)
    ).json();
    const beforeBegin = await browser(before).post("/auth/github/begin", {});
    keyring.write("canvas-auth-github-client-secret", STAND_IN_CLIENT_SECRET);
    const after = await startHost(fakeSecretsEverywhere, {
      keyring,
      secretStore: secretFile,
    });
    const afterConfig = await (
      await fetch(`${after.origin}/auth/config`)
    ).json();
    const signIn = await browser(after).signIn("github", ENGEL);

    expect(beforeConfig.providers).toEqual([]);
    expect(beforeBegin.status).toBe(404);
    expect(afterConfig.providers).toEqual(["github"]);
    expect(signIn.status).toBe(302);
  });

  it("turns each provider on by its own entry, and says what is missing", async () => {
    const { keyring } = createTestKeyring();
    keyring.write("canvas-auth-google-client-secret", STAND_IN_CLIENT_SECRET);
    const messages: string[] = [];

    const host = await startHost({}, { keyring, log: (m) => messages.push(m) });
    const noKeyring = await startHost({}, { keyring: null });
    const config = await (await fetch(`${host.origin}/auth/config`)).json();
    const none = await (await fetch(`${noKeyring.origin}/auth/config`)).json();

    expect(config.providers).toEqual(["google"]);
    expect(none.providers).toEqual([]);
    expect(messages.join("\n")).toMatch(
      /github sign-in is off: entry missing in Secret Service/,
    );
  });

  it("keeps the secrets out of every process a launcher starts except the front", () => {
    const env = {
      PATH: "/usr/bin",
      OH_CANVAS_GITHUB_CLIENT_ID: "gh-client",
      OH_CANVAS_GITHUB_CLIENT_SECRET: "gh-secret",
      OH_CANVAS_GOOGLE_CLIENT_SECRET: "google-secret",
      OH_CANVAS_AUTH_SIGNING_KEY: "{}",
    };

    expect(withoutAuthSecrets(env)).toEqual({
      PATH: "/usr/bin",
      OH_CANVAS_GITHUB_CLIENT_ID: "gh-client",
    });
  });

  // The subprocess finds the test keyring through PATH, which only the Linux
  // Secret Service path honours; macOS would reach the developer's Keychain.
  it.runIf(process.platform === "linux")(
    "stores a secret with the setup command only where a keyring is, and says what to fix otherwise",
    () => {
      const script = join(process.cwd(), "auth/secrets.mjs");
      const run = (env: Record<string, string | undefined>, args: string[]) =>
        spawnSync(process.execPath, [script, ...args], {
          input: "a-client-secret",
          encoding: "utf8",
          env: { ...process.env, ...env },
        });
      const testKeyring = createTestKeyring();

      const noSession = run({ DBUS_SESSION_BUS_ADDRESS: "" }, [
        "set",
        "github-client-secret",
      ]);
      const stored = run(testKeyring.env, ["set", "github-client-secret"]);
      const status = run(testKeyring.env, ["status"]);

      expect(noSession.status).toBe(1);
      expect(noSession.stderr).toMatch(/No keyring: there is no D-Bus session/);
      expect(stored.status).toBe(0);
      expect(testKeyring.keyring.read("canvas-auth-github-client-secret")).toBe(
        "a-client-secret",
      );
      expect(status.status).toBe(1);
      expect(status.stdout).toMatch(/github-client-secret .*: stored/);
      expect(status.stdout).toMatch(/google-client-secret .*: entry missing/);
      expect(run(testKeyring.env, ["set", "google-client-secret"]).status).toBe(
        0,
      );
      expect(run(testKeyring.env, ["status"]).status).toBe(0);
    },
  );

  it("logs a fixed reason when the keyring refuses, never the keyring tool's own words", async () => {
    const messages: string[] = [];
    const refusing = {
      ...createTestKeyring().keyring,
      read(): string | null {
        throw new Error("Secret Service refused to read: leaked-bytes-123");
      },
    };

    const host = await startHost(
      {},
      { keyring: refusing, log: (m) => messages.push(m) },
    );
    const config = await (await fetch(`${host.origin}/auth/config`)).json();

    expect(config.providers).toEqual([]);
    expect(messages.join("\n")).toMatch(
      /github sign-in is off: keyring refused access/,
    );
    expect(messages.join("\n")).not.toContain("leaked-bytes-123");
  });

  it("stops on an unreadable signing key with a fixed message, never the keyring tool's words", async () => {
    const refusing = {
      ...createMemoryStore(),
      label: "Secret Service",
      read(): string | null {
        throw new Error("Secret Service refused to read: leaked-bytes-456");
      },
    };

    const failure = await startHost({}, { secretStore: refusing }).then(
      () => null,
      (error: Error) => error.message,
    );

    expect(failure).toMatch(
      /could not read the token signing key \(canvas-auth-signing-key\) from Secret Service/,
    );
    expect(failure).not.toContain("leaked-bytes-456");
  });

  it("gives a launcher's sign-in secrets back to the front alone", () => {
    const launcherEnv: Record<string, string | undefined> = {
      PATH: "/usr/bin",
      OH_CANVAS_GITHUB_CLIENT_SECRET: "retired",
      OH_CANVAS_AUTH_SIGNING_KEY: "{}",
    };

    const forFront = takeAuthSecrets(launcherEnv);

    expect(launcherEnv).toEqual({ PATH: "/usr/bin" });
    expect(forFront).toEqual({ OH_CANVAS_AUTH_SIGNING_KEY: "{}" });
  });

  // A real front process, so the order is what is tested: secrets leave the
  // environment before the first keyring tool runs.
  it.runIf(process.platform === "linux")(
    "lets no keyring tool the front runs inherit a sign-in secret, and still honours the signing-key override",
    async () => {
      const testKeyring = createTestKeyring();
      testKeyring.keyring.write(
        "canvas-auth-github-client-secret",
        STAND_IN_CLIENT_SECRET,
      );
      const { privateKey } = generateKeyPairSync("ec", {
        namedCurve: "P-384",
      });
      const jwk = privateKey.export({ format: "jwk" });
      const port = 20000 + Math.floor(Math.random() * 20000);
      const front = spawn(
        process.execPath,
        [
          join(process.cwd(), "front/server.mjs"),
          "--port",
          String(port),
          "--route",
          "/api=http://127.0.0.1:9",
          "--default",
          "http://127.0.0.1:8",
        ],
        {
          stdio: "ignore",
          env: {
            ...process.env,
            ...testKeyring.env,
            OH_CANVAS_AUTH: "members",
            OH_CANVAS_AUTH_STATE_DIR: mkdtempSync(join(tmpdir(), "ia-")),
            OH_CANVAS_FIRST_MEMBER: `github:${ENGEL.id}`,
            OH_CANVAS_GITHUB_CLIENT_ID: "gh-client",
            OH_CANVAS_GOOGLE_CLIENT_ID: "google-client",
            OH_CANVAS_GITHUB_CLIENT_SECRET: "retired-github",
            OH_CANVAS_GOOGLE_CLIENT_SECRET: "retired-google",
            OH_CANVAS_AUTH_SIGNING_KEY: JSON.stringify(jwk),
          },
        },
      );
      try {
        let config: { providers: string[] } | null = null;
        for (let i = 0; i < 100 && !config; i += 1) {
          config = await fetch(`http://127.0.0.1:${port}/auth/config`)
            .then((r) => r.json())
            .catch(() => null);
          if (!config) await new Promise((r) => setTimeout(r, 50));
        }
        const jwks = await (
          await fetch(`http://127.0.0.1:${port}/auth/jwks.json`)
        ).json();

        expect(config?.providers).toEqual(["github"]);
        expect(jwks.keys[0].x).toBe(jwk.x);
        expect(testKeyring.inherited()).toEqual([]);
      } finally {
        front.kill();
      }
    },
  );
});

describe("configuration", () => {
  it("stays off unless members are turned on, and needs a public origin off loopback", () => {
    expect(
      resolveAuthConfig({ env: {}, host: "127.0.0.1", port: 8000 }),
    ).toBeNull();
    expect(() =>
      resolveAuthConfig({
        env: { OH_CANVAS_AUTH: "members" },
        host: "0.0.0.0",
        port: 8000,
      }),
    ).toThrow(/OH_CANVAS_PUBLIC_URL/);
    expect(() =>
      resolveAuthConfig({
        env: {
          OH_CANVAS_AUTH: "members",
          OH_CANVAS_FIRST_MEMBER: "invalid-bootstrap",
        },
        host: "127.0.0.1",
        port: 8000,
      }),
    ).toThrow(/OH_CANVAS_FIRST_MEMBER/);
    expect(
      resolveAuthConfig({
        env: {
          OH_CANVAS_AUTH: "members",
          PUBLIC_URL: "https://openhands.liberty-labs.org",
        },
        host: "127.0.0.1",
        port: 8000,
      }),
    ).toMatchObject({
      publicOrigin: "https://openhands.liberty-labs.org",
      secure: true,
    });
  });
});

describe("member store sessions", () => {
  it("slides a session on use, but not on a check that is not use", () => {
    let t = Date.UTC(2026, 11, 9);
    const store = openMemberStore({
      dir: mkdtempSync(join(tmpdir(), "canvas-auth-store-")),
      now: () => t,
    });
    const id = store.addFirstMember(String(ENGEL.id));
    const { secret, expiresAt } = store.createSession(id);

    t += 60 * 60 * 1000;
    // The host's socket sweep: still valid, and nothing moves.
    expect(store.resolveSession(secret, { touch: false })?.session).toEqual({
      id: expect.any(String),
      expiresAt,
    });
    expect(store.resolveSession(secret)?.session.expiresAt).toBeGreaterThan(
      expiresAt,
    );
    store.close();
  });
});
