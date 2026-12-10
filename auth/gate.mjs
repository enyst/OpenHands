/**
 * The member gates in front of the backends: a member's session cookie
 * becomes a short-lived agent-server token on forwarded requests and
 * sockets, writes and sockets must come from the page's own origin, open
 * member sockets close when their session ends, and the automation service
 * gets a role check per route.
 *
 * No ownership here either: the gates compare a member's role with a route,
 * never a member with a resource.
 */

import {
  classifyAutomationRequest,
  takesServiceToken,
} from "./automation-gate.mjs";
import { readCookie, withoutCookie } from "./cookies.mjs";

const WRITE = "write";

const AGENT_SERVER_AUDIENCE = "agent-server";
// A cached token is reused while it has at least this long left.
const TOKEN_REUSE_MARGIN_MS = 60 * 1000;
export const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);
// Open member sockets are checked against their session this often (and
// right after any change made through /auth).
const SOCKET_SWEEP_MS = 10 * 1000;
// The agent-server's workspace cookie outlives a sign-out; members never need
// it, because the host sends a fresh token with every workspace request.
const WORKSPACE_SESSION_PATH = "/api/auth/workspace-session";

/** The path as the agent-server will route it (percent-decoded). */
function isWorkspaceSessionPath(url) {
  const raw = String(url ?? "").split("?")[0];
  try {
    return decodeURIComponent(raw) === WORKSPACE_SESSION_PATH;
  } catch {
    return false;
  }
}

/**
 * @param {object} options
 * @param {{ audiences: string[] }} options.config
 * @param {{ resolveSession: Function }} options.store
 * @param {string} options.cookieName
 * @param {(req: import("node:http").IncomingMessage) => any} options.sessionFromCookie
 * @param {(member: any, sessionId?: string | null) => any} options.memberPrincipal
 * @param {(req: import("node:http").IncomingMessage, options?: object) => any} options.authorize
 * @param {(principal: any, audience: string) => { token: string, expiresAt: number }} options.mint
 * @param {(req: import("node:http").IncomingMessage) => boolean} options.isOwnOrigin
 * @param {(res: import("node:http").ServerResponse, status: number, body: unknown, headers?: object) => void} options.send
 * @param {{ record: Function }} options.writeLog
 * @param {string | null} options.automationKey
 */
export function createGates({
  config,
  store,
  cookieName,
  sessionFromCookie,
  memberPrincipal,
  authorize,
  mint,
  isOwnOrigin,
  send,
  writeLog,
  automationKey,
}) {
  // Tokens minted for requests the host forwards, by session id.
  const forwardTokens = new Map();

  function forwardTokenFor(principal, sessionId) {
    const t = Date.now();
    const cached = forwardTokens.get(sessionId);
    if (
      cached &&
      cached.role === principal.role &&
      cached.expiresAt - t > TOKEN_REUSE_MARGIN_MS
    ) {
      return cached.token;
    }
    for (const [id, entry] of forwardTokens) {
      if (entry.expiresAt - t <= TOKEN_REUSE_MARGIN_MS)
        forwardTokens.delete(id);
    }
    const { token, expiresAt } = mint(principal, AGENT_SERVER_AUDIENCE);
    forwardTokens.set(sessionId, { token, expiresAt, role: principal.role });
    return token;
  }

  /**
   * Prepare a request the host forwards to the agent-server. One that brings
   * its own credential (a Bearer token or the session key: agents, scripts)
   * goes on as it came. Otherwise a member's session cookie becomes a
   * short-lived Bearer token for the agent-server, so the page never holds
   * the shared key or a token. The session is checked on every request, so
   * sign-out, a disabled member or a changed role ends access at once here.
   *
   * A request that changes something, and every socket, must come from this
   * host's own origin: the cookie alone would let a page on a sibling
   * subdomain act as the member. A read that names another origin is refused
   * too, since the agent-server allows credentialed cross-origin reads;
   * navigations and same-origin GETs send no Origin and pass. The session
   * cookie itself never reaches the backend.
   *
   * Returns null when no member session is involved; otherwise the member,
   * the method and whether the request was refused.
   */
  function prepareAgentServerRequest(req, { upgrade }) {
    const bringsCredential = Boolean(
      req.headers.authorization || req.headers["x-session-api-key"],
    );
    const secret = bringsCredential ? null : readCookie(req, cookieName);
    const resolved = bringsCredential ? null : sessionFromCookie(req);
    const cookie = withoutCookie(req.headers.cookie, cookieName);
    if (cookie === undefined) delete req.headers.cookie;
    else req.headers.cookie = cookie;
    if (!resolved) return null;
    const principal = memberPrincipal(resolved.member, resolved.session.id);
    const method = (req.method ?? "GET").toUpperCase();
    const changes = upgrade || !SAFE_METHODS.has(method);
    const namesOrigin = req.headers.origin !== undefined;
    if ((changes || namesOrigin) && !isOwnOrigin(req)) {
      return { principal, method, changes, refused: true };
    }
    if (!config.audiences.includes(AGENT_SERVER_AUDIENCE)) return null;
    req.headers.authorization = `Bearer ${forwardTokenFor(principal, resolved.session.id)}`;
    return { principal, method, changes, refused: false, secret };
  }

  // Member sockets the host let through, with the session that opened them.
  const memberSockets = new Set();

  /** Close every member socket whose session ended or whose role changed. */
  function sweepMemberSockets() {
    for (const entry of memberSockets) {
      // A check, not use: an idle open socket must not keep its session alive.
      const resolved = store.resolveSession(entry.secret, { touch: false });
      if (!resolved || resolved.member.role !== entry.role) {
        memberSockets.delete(entry);
        entry.socket.destroy();
      }
    }
  }
  const socketSweep = setInterval(sweepMemberSockets, SOCKET_SWEEP_MS);
  socketSweep.unref?.();

  /**
   * Role check in front of the automation service. Returns true when it
   * answered (refused) the request; otherwise it has swapped the caller's
   * credential for the local key and the proxy forwards it.
   */
  function gateAutomation(req, res) {
    const routeClass = classifyAutomationRequest(req.method, req.url);
    if (routeClass === "public") {
      delete req.headers.authorization;
      delete req.headers.cookie;
      delete req.headers["x-session-api-key"];
      return false;
    }
    if (!routeClass) {
      send(res, 403, {
        error: {
          code: "forbidden",
          message: "This automation route is not available.",
        },
      });
      return true;
    }
    let principal = authorize(req, {
      audience: "automation",
      cookie: false,
    });
    // The Canvas page itself: a member's session cookie, with no credential
    // of its own. Like the agent-server routes, a write must come from this
    // host's own origin. The cookie never reaches the service either way.
    if (
      !principal &&
      !req.headers.authorization &&
      !req.headers["x-session-api-key"]
    ) {
      const resolved = sessionFromCookie(req);
      if (resolved) {
        const method = (req.method ?? "GET").toUpperCase();
        if (
          (routeClass === WRITE || !SAFE_METHODS.has(method)) &&
          !isOwnOrigin(req)
        ) {
          send(res, 403, {
            error: {
              code: "forbidden",
              message: "This request must come from the OpenHands page itself.",
            },
          });
          return true;
        }
        principal = memberPrincipal(resolved.member, resolved.session.id);
      }
    }
    if (
      !principal &&
      /^Bearer\s+\S/i.test(String(req.headers.authorization ?? "")) &&
      takesServiceToken(req.url)
    ) {
      // A run's own scoped token: the service verifies it; it goes on
      // unchanged, without the local key.
      delete req.headers.cookie;
      delete req.headers["x-session-api-key"];
      return false;
    }
    if (!principal) {
      send(res, 401, {
        error: { code: "unauthenticated", message: "Sign in first." },
      });
      return true;
    }
    if (routeClass === WRITE && principal.role !== WRITE) {
      send(res, 403, {
        error: { code: "forbidden", message: "This needs a write member." },
      });
      return true;
    }
    delete req.headers.authorization;
    delete req.headers.cookie;
    if (automationKey) req.headers["x-session-api-key"] = automationKey;
    else delete req.headers["x-session-api-key"];
    if (routeClass === WRITE) {
      const route = String(req.url ?? "").split("?")[0];
      const method = req.method;
      res.on("finish", () => {
        writeLog.record(principal, "automation.write", {
          method,
          route,
          status: res.statusCode,
        });
      });
    }
    return false;
  }

  /**
   * In front of every request forwarded to the agent-server (not pages,
   * not automation). Returns true when it answered (refused) the request;
   * otherwise the request carries the member's token and the proxy
   * forwards it.
   */
  function gateAgentServer(req, res) {
    const outcome = prepareAgentServerRequest(req, { upgrade: false });
    if (!outcome) return false;
    const route = String(req.url ?? "").split("?")[0];
    if (!outcome.refused) {
      // No workspace cookie for a member: it would outlive their session.
      // Their workspace requests carry a fresh token instead.
      if (isWorkspaceSessionPath(req.url)) {
        send(res, 204, null);
        return true;
      }
      // Writes are logged with the member who made them; the agent-server
      // itself only sees a token.
      if (outcome.changes) {
        res.on("finish", () => {
          writeLog.record(outcome.principal, "agent_server.write", {
            method: outcome.method,
            route,
            status: res.statusCode,
          });
        });
      }
      return false;
    }
    writeLog.record(outcome.principal, "agent_server.refused", {
      method: outcome.method,
      route,
      reason: "origin",
    });
    send(res, 403, {
      error: {
        code: "forbidden",
        message: "This request must come from the OpenHands page itself.",
      },
    });
    return true;
  }

  /** The same for a WebSocket upgrade; true when it refused the socket. */
  function gateAgentServerUpgrade(req, socket) {
    const outcome = prepareAgentServerRequest(req, { upgrade: true });
    if (!outcome) return false;
    if (!outcome.refused) {
      const entry = {
        socket,
        secret: outcome.secret,
        role: outcome.principal.role,
      };
      memberSockets.add(entry);
      socket.once("close", () => memberSockets.delete(entry));
      return false;
    }
    writeLog.record(outcome.principal, "agent_server.refused", {
      method: "WEBSOCKET",
      route: String(req.url ?? "").split("?")[0],
      reason: "origin",
    });
    socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
    return true;
  }

  return {
    gateAutomation,
    gateAgentServer,
    gateAgentServerUpgrade,
    sweepMemberSockets,
    dispose() {
      clearInterval(socketSweep);
    },
  };
}
