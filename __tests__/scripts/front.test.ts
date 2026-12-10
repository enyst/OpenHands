import { mkdtempSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { connect as netConnect, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { server as mswServer } from "#/mocks/node";

import { buildConfig, parseArgs, startFront } from "../../front/server.mjs";
import { entryScript, frontEnv } from "../../front/launch.mjs";

// Real sockets to real local servers: no request mocking here.
beforeAll(() => mswServer.close());
afterAll(() => mswServer.listen({ onUnhandledFrame: "bypass" }));

const loopbackHost = "127.0.0.1";

type Seen = {
  upstream: string;
  url: string;
  cookie?: string;
  authorization?: string;
};

function listen(server: Server): Promise<number> {
  return new Promise((resolve) => {
    server.listen(0, loopbackHost, () =>
      resolve((server.address() as AddressInfo).port),
    );
  });
}

function close(server: Server): Promise<void> {
  return new Promise((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections?.();
  });
}

/** An upstream that records what reached it and refuses sockets. */
function recordingUpstream(name: string, seen: Seen[]): Server {
  const record = (req: IncomingMessage) =>
    seen.push({
      upstream: name,
      url: req.url!,
      ...(req.headers.cookie ? { cookie: req.headers.cookie } : {}),
      ...(req.headers.authorization
        ? { authorization: req.headers.authorization }
        : {}),
    });
  const server = createServer((req, res) => {
    record(req);
    res.writeHead(200, { "Content-Type": "text/plain" });
    res.end(name);
  });
  server.on("upgrade", (req, socket) => {
    record(req);
    socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
  });
  return server;
}

describe("front/server.mjs configuration", () => {
  it("refuses to start unless member sign-in is on and both the agent-server and pages are given", () => {
    const args = parseArgs([
      "--route",
      "/api=http://127.0.0.1:18000",
      "--default",
      "http://127.0.0.1:3001",
    ]);
    expect(() => buildConfig(args, {})).toThrow(/OH_CANVAS_AUTH=members/);
    expect(() =>
      buildConfig(parseArgs(["--default", "http://127.0.0.1:3001"]), {
        OH_CANVAS_AUTH: "members",
      }),
    ).toThrow(/needs the agent-server/);
    expect(() =>
      buildConfig(parseArgs(["--route", "/api=http://127.0.0.1:18000"]), {
        OH_CANVAS_AUTH: "members",
      }),
    ).toThrow(/needs the pages/);
    expect(buildConfig(args, { OH_CANVAS_AUTH: "members" })).toMatchObject({
      port: 8000,
      host: "127.0.0.1",
      routes: { "/api": "http://127.0.0.1:18000" },
      defaultBackend: "http://127.0.0.1:3001",
    });
  });

  it("is what a launcher starts in the ingress's place when members are on", () => {
    expect(entryScript("/repo", { OH_CANVAS_AUTH: "members" })).toMatch(
      /front[/\\]server\.mjs$/,
    );
    expect(entryScript("/repo", {})).toBe(
      path.join("/repo", "scripts", "ingress.mjs"),
    );
    expect(
      frontEnv(
        { sessionApiKey: "stack-key", stateDir: "/state", secretKey: "sk" },
        { OH_CANVAS_AUTH_SIGNING_KEY: "jwk" },
      ),
    ).toEqual({
      SESSION_API_KEY: "stack-key",
      OH_CANVAS_AUTH_STATE_DIR: "/state",
      OH_SECRET_KEY: "sk",
      OH_CANVAS_AUTH_SIGNING_KEY: "jwk",
    });
  });
});

describe("front/server.mjs with its upstreams", () => {
  const seen: Seen[] = [];
  const agentServer = recordingUpstream("agent-server", seen);
  const pages = recordingUpstream("pages", seen);
  const editor = recordingUpstream("editor", seen);
  let front: Server;
  let origin: string;
  let port: number;

  beforeAll(async () => {
    const agentServerPort = await listen(agentServer);
    const pagesPort = await listen(pages);
    const editorPort = await listen(editor);
    // A fixed port: sign-in on loopback uses it for the page's own origin.
    const probe = createServer();
    const frontPort = await listen(probe);
    await close(probe);
    const env: Record<string, string> = {
      OH_CANVAS_AUTH: "members",
      OH_CANVAS_GUEST: "1",
      OH_CANVAS_SECRET_STORE: "memory",
      OH_CANVAS_AUTH_STATE_DIR: mkdtempSync(path.join(tmpdir(), "front-")),
    };
    const config = buildConfig(
      parseArgs([
        "--port",
        String(frontPort),
        "--route",
        `/api=http://${loopbackHost}:${agentServerPort}`,
        "--route",
        `/vscode=http://${loopbackHost}:${editorPort}`,
        "--default",
        `http://${loopbackHost}:${pagesPort}`,
      ]),
      env,
    );
    front = await startFront(config, { env });
    port = (front.address() as AddressInfo).port;
    origin = `http://${loopbackHost}:${port}`;
  });

  afterAll(async () => {
    await close(front);
    await Promise.all([close(agentServer), close(pages), close(editor)]);
  });

  async function guestSession(): Promise<string> {
    const response = await fetch(`${origin}/auth/guest`, {
      method: "POST",
      headers: { Origin: origin, "X-OH-Auth": "1" },
      redirect: "manual",
    });
    return response.headers.getSetCookie()[0].split(";")[0];
  }

  function upgrade(url: string, headers: string): Promise<string> {
    return new Promise((resolve) => {
      const sock = netConnect({ host: loopbackHost, port }, () => {
        sock.write(
          `GET ${url} HTTP/1.1\r\n` +
            `Host: ${loopbackHost}:${port}\r\n` +
            headers +
            "Upgrade: websocket\r\n" +
            "Connection: Upgrade\r\n" +
            "Sec-WebSocket-Version: 13\r\n" +
            "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n",
        );
      });
      sock.once("data", (data) => {
        sock.destroy();
        resolve(data.toString("latin1").split("\r\n")[0]);
      });
      sock.on("error", () => resolve(""));
    });
  }

  it("answers /auth itself and sends a page navigation without a session to sign-in", async () => {
    seen.length = 0;
    const config = await fetch(`${origin}/auth/config`);
    expect(await config.json()).toMatchObject({ guest: true });
    const page = await fetch(`${origin}/settings`, {
      headers: { Accept: "text/html" },
      redirect: "manual",
    });
    expect(page.status).toBe(302);
    expect(page.headers.get("location")).toBe(
      "/auth/sign-in?return_to=%2Fsettings",
    );
    expect(seen).toEqual([]);
  });

  it("gives a member's token to the agent-server only, and the session cookie to no upstream", async () => {
    const session = await guestSession();
    const cookie = `${session}; theme=dark`;
    seen.length = 0;

    // The front is under test here, not an agent-server API call.
    // eslint-disable-next-line local/no-direct-agent-server-fetch
    await fetch(`${origin}/api/conversations`, { headers: { Cookie: cookie } });
    await fetch(`${origin}/assets/app.js`, { headers: { Cookie: cookie } });
    await fetch(`${origin}/vscode/`, { headers: { Cookie: cookie } });
    const socketHeaders = `Cookie: ${cookie}\r\nOrigin: ${origin}\r\n`;
    await upgrade("/api/sockets/events", socketHeaders);
    await upgrade("/vscode/socket", socketHeaders);

    expect(seen).toEqual([
      {
        upstream: "agent-server",
        url: "/api/conversations",
        cookie: "theme=dark",
        authorization: expect.stringMatching(/^Bearer /),
      },
      { upstream: "pages", url: "/assets/app.js", cookie: "theme=dark" },
      { upstream: "editor", url: "/vscode/", cookie: "theme=dark" },
      {
        upstream: "agent-server",
        url: "/api/sockets/events",
        cookie: "theme=dark",
        authorization: expect.stringMatching(/^Bearer /),
      },
      { upstream: "editor", url: "/vscode/socket", cookie: "theme=dark" },
    ]);
  });

  it("refuses a member's socket from another origin, and every automation socket", async () => {
    const session = await guestSession();
    seen.length = 0;

    const foreign = await upgrade(
      "/api/sockets/events",
      `Cookie: ${session}\r\nOrigin: https://evil.example\r\n`,
    );
    const automation = await upgrade(
      "/api/automation/v1/events",
      `Cookie: ${session}\r\nOrigin: ${origin}\r\n`,
    );

    expect(foreign).toBe("HTTP/1.1 403 Forbidden");
    expect(automation).toBe("HTTP/1.1 403 Forbidden");
    expect(seen).toEqual([]);
  });

  it("passes a request that brings its own credential on as it came", async () => {
    seen.length = 0;
    // eslint-disable-next-line local/no-direct-agent-server-fetch
    await fetch(`${origin}/api/conversations`, {
      headers: { "X-Session-API-Key": "agent-key" },
    });
    expect(seen).toEqual([
      { upstream: "agent-server", url: "/api/conversations" },
    ]);
  });
});
