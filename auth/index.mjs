/**
 * Member sign-in for the Canvas host: GitHub and Google login, member
 * accounts with a read or write role, sessions, and the short-lived access
 * tokens backends verify. The host is the issuer; backends only check
 * signatures.
 *
 * No ownership. No record here refers to a conversation, project or any
 * other resource, and no check compares a member with a resource: a read
 * member may read everything, a write member may change everything,
 * including the member list.
 *
 * Off unless `OH_CANVAS_AUTH=members`. It is mounted the way the DigitalOcean
 * bridge is (scripts/mars-web-bridge.mjs) and keeps a narrow surface:
 *
 *   handleHttp(req, res)       — serves everything under /auth
 *   guardPage(req, res)        — sends a page navigation with no session to sign-in
 *   gateAutomation(req, res)   — role check in front of /api/automation/*
 *   gateAgentServer(req, res)  — a member's cookie becomes a Bearer token to the agent-server
 *   gateAgentServerUpgrade(req, socket) — the same for WebSocket upgrades
 *   stripSessionCookie(req)    — called on every request the host forwards
 *   authorize(req)             — the principal a request carries, or null
 *   mint(principal, audience)  — an access token for that principal
 *
 * Cookie-authenticated routes that change something require an exact Origin
 * match and the `X-OH-Auth: 1` header: liberty-labs.org subdomains share a
 * site, so SameSite=Lax alone would let a sibling send requests carrying the
 * cookie.
 *
 * Settings (environment):
 *   OH_CANVAS_AUTH=members             turn it on
 *   OH_CANVAS_PUBLIC_URL / PUBLIC_URL  the origin people use; issuer and callbacks
 *   OH_CANVAS_GITHUB_CLIENT_ID         GitHub OAuth app
 *   OH_CANVAS_GOOGLE_CLIENT_ID         Google OAuth client
 *   (client secrets)                   only in the OS keyring, never the
 *                                      environment: see secrets.mjs
 *   OH_CANVAS_SEED_MEMBERS             github:<id>:<role>,... accepted without an invite
 *   OH_CANVAS_FIRST_MEMBER             github:<id>, a seeded write member
 *   OH_CANVAS_GUEST=1                  offer "Look around as guest" (a read member)
 *   OH_CANVAS_AUTH_AUDIENCES           token audiences (default agent-server,automation)
 *   OH_CANVAS_AUTH_SIGNING_KEY         private P-384 JWK (else kept in the secret store)
 *   OH_CANVAS_AUTH_STATE_DIR           where members.sqlite and audit.jsonl live
 */

import { randomBytes, timingSafeEqual } from "node:crypto";

import {
  isLoopbackBind,
  isLoopbackHostname,
  parseHttpHostHeader,
  parseHttpOriginHeader,
} from "../scripts/bind-host.mjs";
import { readRequestBody } from "../scripts/http-body.mjs";
import {
  openOsKeychain,
  openSecretStore,
} from "../scripts/mars-secret-store.mjs";
import {
  classifyAutomationRequest,
  takesServiceToken,
} from "./automation-gate.mjs";
import {
  PAGE_CSP,
  SIGN_IN_SCRIPT,
  pageCopy,
  pageLanguage,
  renderCallbackError,
  renderSignInPage,
} from "./pages.mjs";
import { ProviderError, createPkce, resolveProviders } from "./providers.mjs";
import {
  authStateDir,
  dropAuthSecrets,
  missingKeyringReason,
  SIGNING_KEY_ENV_NAME,
} from "./secrets.mjs";
import {
  GUEST_ID,
  SESSION_ABSOLUTE_MS,
  GUEST_SESSION_MS,
  StoreError,
  openMemberStore,
  parseSeedMembers,
} from "./store.mjs";
import { createTokenIssuer, loadSigningKey } from "./tokens.mjs";
import { openWriteLog } from "./write-log.mjs";

export const AUTH_PREFIX = "/auth";
export const CSRF_HEADER = "x-oh-auth";
/**
 * The route every launcher points at the agent-server. The hosts attach a
 * member's agent-server token only to requests bound for that same upstream.
 */
export const AGENT_SERVER_ROUTE = "/api";
const SIGN_IN_PATH = `${AUTH_PREFIX}/sign-in`;
const ATTEMPT_TTL_MS = 10 * 60 * 1000;
const MAX_ATTEMPTS = 1000;
const BODY_LIMIT_BYTES = 16 * 1024;
const RATE_WINDOW_MS = 10 * 60 * 1000;
const GUEST_SIGN_INS_PER_WINDOW = 20;
const BEGINS_PER_WINDOW = 60;

const WRITE = "write";
const READ = "read";

class HttpError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const STORE_ERROR_STATUS = {
  invalid: 400,
  forbidden: 403,
  not_found: 404,
  conflict: 409,
  last_writer: 409,
};

function safeEqual(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && timingSafeEqual(x, y);
}

function readCookie(req, name) {
  const header = req.headers?.cookie;
  if (typeof header !== "string") return null;
  let found = null;
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq < 0 || part.slice(0, eq).trim() !== name) continue;
    // Two cookies of the same name (one planted by a sibling subdomain): trust neither.
    if (found !== null) return null;
    found = part.slice(eq + 1).trim();
  }
  return found;
}

/** The Cookie header without `name`, so a backend never sees that cookie. */
function withoutCookie(header, name) {
  if (typeof header !== "string") return header;
  const kept = header
    .split(";")
    .filter((part) => {
      const eq = part.indexOf("=");
      return eq < 0 || part.slice(0, eq).trim() !== name;
    })
    .map((part) => part.trim())
    .filter(Boolean);
  return kept.length > 0 ? kept.join("; ") : undefined;
}

const AGENT_SERVER_AUDIENCE = "agent-server";
// A cached token is reused while it has at least this long left.
const TOKEN_REUSE_MARGIN_MS = 60 * 1000;
const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);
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

// eslint-disable-next-line no-control-regex -- refusing control characters is the point
const UNSAFE_PATH_CHARS = /[\x00-\x1f\x7f\\]/;

/** A local path to come back to after sign-in; anything else becomes the default. */
export function safeReturnPath(value, fallback = "/") {
  if (typeof value !== "string" || value.length > 1024) return fallback;
  if (!value.startsWith("/") || value.startsWith("//")) return fallback;
  if (UNSAFE_PATH_CHARS.test(value)) return fallback;
  try {
    const decoded = decodeURIComponent(value);
    if (decoded.startsWith("//") || UNSAFE_PATH_CHARS.test(decoded))
      return fallback;
    const parsed = new URL(value, "https://local.invalid");
    if (parsed.origin !== "https://local.invalid") return fallback;
    // Dot segments can normalize "/a/..//host" into a protocol-relative path.
    if (parsed.pathname.startsWith("//")) return fallback;
    if (parsed.pathname.startsWith(`${AUTH_PREFIX}/`)) return fallback;
    return parsed.pathname + parsed.search + parsed.hash;
  } catch {
    return fallback;
  }
}

function toIso(ms) {
  return ms === null || ms === undefined ? null : new Date(ms).toISOString();
}

/** The settings the module runs with, or null when members are off. */
export function resolveAuthConfig({
  env = process.env,
  host,
  port,
  basePath = "/",
}) {
  if (env.OH_CANVAS_AUTH?.trim() !== "members") return null;
  const configured = (env.OH_CANVAS_PUBLIC_URL || env.PUBLIC_URL || "").trim();
  let publicOrigin;
  if (configured) {
    const parsed = new URL(configured);
    if (parsed.protocol !== "https:" && !isLoopbackHostname(parsed.hostname)) {
      throw new Error(
        `OH_CANVAS_PUBLIC_URL must be https (got ${configured}).`,
      );
    }
    publicOrigin = parsed.origin;
  } else if (isLoopbackBind(host) && port) {
    publicOrigin = `http://127.0.0.1:${port}`;
  } else {
    throw new Error(
      "OH_CANVAS_AUTH=members needs OH_CANVAS_PUBLIC_URL (or PUBLIC_URL) on a non-loopback host, so sign-in callbacks have one fixed address.",
    );
  }
  const seeds = parseSeedMembers(env.OH_CANVAS_SEED_MEMBERS);
  const first = env.OH_CANVAS_FIRST_MEMBER?.trim();
  if (first) {
    const match = /^github:(\d{1,20})$/.exec(first);
    if (!match) {
      throw new Error("OH_CANVAS_FIRST_MEMBER must be github:<numeric id>.");
    }
    seeds.push({ provider: "github", subject: match[1], role: "write" });
  }
  const audiences = String(
    env.OH_CANVAS_AUTH_AUDIENCES ?? "agent-server,automation",
  )
    .split(",")
    .map((a) => a.trim())
    .filter(Boolean);
  const stateDir = authStateDir(env);
  const base =
    !basePath || basePath === "/" ? "" : basePath.replace(/\/+$/, "");
  return {
    publicOrigin,
    secure: publicOrigin.startsWith("https://"),
    seeds,
    guest: env.OH_CANVAS_GUEST?.trim() === "1",
    audiences,
    stateDir,
    homePath: `${base}/`,
  };
}

/**
 * Mount member sign-in, or return null when `OH_CANVAS_AUTH` is not
 * `members`. Throws on a configuration that would let nobody in or point
 * callbacks nowhere.
 *
 * @param {object} options
 * @param {Record<string, string | undefined>} [options.env]
 * @param {string} options.host Bind host
 * @param {number} [options.port] Listen port (loopback default origin)
 * @param {string} [options.basePath]
 * @param {string | null} [options.sessionApiKey] The legacy shared key: a write machine credential
 * @param {typeof fetch} [options.fetchImpl]
 * @param {() => number} [options.now]
 * @param {{ read: Function, write: Function, isPersistent: boolean } | null} [options.secretStore]
 * @param {(m: string) => void} [options.log]
 */
export function mountCanvasAuth({
  env = process.env,
  host,
  port,
  basePath = "/",
  sessionApiKey = null,
  fetchImpl = globalThis.fetch,
  now = Date.now,
  secretStore = null,
  log = (message) => console.warn(`[canvas-auth] ${message}`),
} = {}) {
  // Before anything else runs, and so before any keyring tool inherits this
  // process's environment: keep the signing-key override for this process
  // only, and take every auth secret out of the environment itself.
  const signingKey = env[SIGNING_KEY_ENV_NAME];
  dropAuthSecrets(env);
  if (env !== process.env) dropAuthSecrets(process.env);
  const config = resolveAuthConfig({ env, host, port, basePath });
  if (!config) return null;
  const legacyKey =
    sessionApiKey ||
    env.LOCAL_BACKEND_API_KEY?.trim() ||
    env.SESSION_API_KEY?.trim() ||
    null;
  return createCanvasAuth({
    env: signingKey ? { ...env, [SIGNING_KEY_ENV_NAME]: signingKey } : env,
    config,
    sessionApiKey: legacyKey,
    fetchImpl,
    now,
    secretStore,
    log,
  });
}

/**
 * @param {object} options
 * @param {Record<string, string | undefined>} options.env
 * @param {NonNullable<ReturnType<typeof resolveAuthConfig>>} options.config
 * @param {string | null} [options.sessionApiKey]
 * @param {typeof fetch} [options.fetchImpl]
 * @param {() => number} [options.now]
 * @param {{ read: Function, write: Function, isPersistent: boolean } | null} [options.secretStore]
 * @param {{ read: (account: string) => string | null, label?: string } | null} [options.keyring]
 *   Where the provider client secrets are read; the OS keyring unless given
 * @param {(m: string) => void} [options.log]
 * @param {string} [options.storeFile]
 */
export function createCanvasAuth({
  env,
  config,
  sessionApiKey = null,
  fetchImpl = globalThis.fetch,
  now = Date.now,
  secretStore = null,
  keyring = openOsKeychain({ env }),
  log = () => {},
  storeFile = undefined,
}) {
  const providers = resolveProviders(env, {
    fetchImpl,
    keyring,
    keyringMissing: missingKeyringReason({ env }),
    log,
  });
  if (providers.size === 0 && !config.guest) {
    log(
      "no GitHub or Google client is configured and guest is off, so nobody can sign in.",
    );
  }
  const store = openMemberStore({ dir: config.stateDir, file: storeFile, now });
  const added = store.seed(config.seeds);
  if (added.length) log(`added ${added.length} seeded member(s).`);
  store.syncGuest(config.guest);
  if (store.activeWriters() === 0) {
    log(
      "there is no active write member yet; set OH_CANVAS_SEED_MEMBERS or OH_CANVAS_FIRST_MEMBER.",
    );
  }
  const writeLog = openWriteLog({
    dir: storeFile === ":memory:" ? null : config.stateDir,
    now,
    log,
  });
  const key = loadSigningKey({
    env,
    secretStore:
      secretStore ?? openSecretStore({ env, dir: config.stateDir, log }),
    log,
  });
  const issuer = createTokenIssuer({ key, issuer: config.publicOrigin, now });
  const cookieName = config.secure ? "__Host-oh_session" : "oh_session";
  const automationKey =
    env.OPENHANDS_AUTOMATION_API_KEY?.trim() ||
    env.AUTOMATION_LOCAL_API_KEY?.trim() ||
    sessionApiKey ||
    null;

  /** Sign-ins in progress, keyed by the state the provider echoes back. */
  const attempts = new Map();
  const rate = new Map();

  function pruneAttempts() {
    const t = now();
    for (const [state, attempt] of attempts) {
      if (attempt.expiresAt <= t) attempts.delete(state);
    }
  }

  function clientIp(req) {
    const remote = req.socket?.remoteAddress ?? "";
    const forwarded = req.headers["cf-connecting-ip"];
    // cloudflared (and only a local process) reaches a loopback bind; trust its header there.
    if (
      typeof forwarded === "string" &&
      isLoopbackBind(remote.replace(/^::ffff:/, ""))
    ) {
      return forwarded.trim().slice(0, 64);
    }
    return remote;
  }

  function limited(bucket, req, max) {
    const t = now();
    const k = `${bucket}:${clientIp(req)}`;
    const entry = rate.get(k);
    if (!entry || entry.resetAt <= t) {
      rate.set(k, { count: 1, resetAt: t + RATE_WINDOW_MS });
      if (rate.size > 10_000) {
        for (const [name, value] of rate)
          if (value.resetAt <= t) rate.delete(name);
      }
      return false;
    }
    entry.count += 1;
    return entry.count > max;
  }

  // ── Principals ──────────────────────────────────────────────────────────

  function memberPrincipal(member, sessionId = null) {
    return {
      kind: "member",
      id: member.id,
      subject: `member:${member.id}`,
      name: member.display_name,
      role: member.role,
      isGuest: member.is_guest,
      sessionId,
    };
  }

  const LEGACY_KEY_PRINCIPAL = Object.freeze({
    kind: "key",
    id: "legacy",
    subject: "key:legacy",
    name: "Legacy session key",
    role: WRITE,
    isGuest: false,
    sessionId: null,
  });

  function sessionFromCookie(req) {
    const secret = readCookie(req, cookieName);
    if (!secret) return null;
    return store.resolveSession(secret);
  }

  /**
   * The principal a request carries: a member session cookie, a bearer token
   * this host signed (for `audience`), or the legacy shared key. Null when
   * none is valid.
   *
   * @param {import("node:http").IncomingMessage} req
   * @param {{ audience?: string, cookie?: boolean }} [options]
   */
  function authorize(req, { audience = null, cookie = true } = {}) {
    const authorization = req.headers.authorization;
    if (
      audience &&
      typeof authorization === "string" &&
      /^Bearer\s+/i.test(authorization)
    ) {
      const claims = issuer.verify(
        authorization.replace(/^Bearer\s+/i, "").trim(),
        audience,
      );
      if (!claims) return null;
      if (claims.sub === LEGACY_KEY_PRINCIPAL.subject)
        return LEGACY_KEY_PRINCIPAL;
      const memberId = String(claims.sub).replace(/^member:/, "");
      const member = store.getMember(memberId);
      // A disabled member's last token keeps no power at the host.
      if (member?.status !== "active") return null;
      return memberPrincipal({
        ...member,
        role: claims.scope === "api" && member.role === WRITE ? WRITE : READ,
      });
    }
    const legacy = req.headers["x-session-api-key"];
    if (sessionApiKey && typeof legacy === "string") {
      return safeEqual(legacy, sessionApiKey) ? LEGACY_KEY_PRINCIPAL : null;
    }
    if (cookie) {
      const resolved = sessionFromCookie(req);
      if (resolved)
        return memberPrincipal(resolved.member, resolved.session.id);
    }
    return null;
  }

  function mint(principal, audience) {
    if (!config.audiences.includes(audience)) {
      throw new HttpError(
        400,
        "invalid",
        `Unknown audience ${JSON.stringify(audience)}.`,
      );
    }
    return issuer.mint({
      subject: principal.subject,
      name: principal.name,
      role: principal.role,
      audience,
    });
  }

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

  // ── HTTP helpers ────────────────────────────────────────────────────────

  function send(res, status, body, headers = {}) {
    const payload = body === null ? "" : JSON.stringify(body);
    res.writeHead(status, {
      "Cache-Control": "no-store",
      ...(body === null
        ? {}
        : { "Content-Type": "application/json; charset=utf-8" }),
      ...headers,
    });
    res.end(payload);
  }

  function sendError(res, error) {
    if (error instanceof StoreError) {
      send(res, STORE_ERROR_STATUS[error.code] ?? 400, {
        error: { code: error.code, message: error.message },
      });
      return;
    }
    if (error instanceof HttpError) {
      send(res, error.status, {
        error: { code: error.code, message: error.message },
      });
      return;
    }
    log(`unexpected error: ${error?.stack ?? error}`);
    send(res, 500, {
      error: { code: "internal", message: "Something went wrong." },
    });
  }

  function sendHtml(res, status, html, extraHeaders = {}) {
    res.writeHead(status, {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "Content-Security-Policy": PAGE_CSP,
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
      ...extraHeaders,
    });
    res.end(html);
  }

  function sessionCookie(secret, maxAgeMs) {
    return (
      `${cookieName}=${secret}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${Math.floor(maxAgeMs / 1000)}` +
      (config.secure ? "; Secure" : "")
    );
  }

  function clearedCookie() {
    return `${cookieName}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${config.secure ? "; Secure" : ""}`;
  }

  /**
   * Exact Origin plus the custom header: what every cookie route that
   * changes something requires.
   */
  function isSameOriginWrite(req) {
    return req.headers[CSRF_HEADER] === "1" && isOwnOrigin(req);
  }

  /** The request's Origin is this host's own origin. */
  function isOwnOrigin(req) {
    const origin = parseHttpOriginHeader(req.headers.origin);
    if (!origin) return false;
    const raw = String(req.headers.origin).trim().toLowerCase();
    if (raw === config.publicOrigin) return true;
    // Loopback development: the page's own loopback origin.
    const hostHeader = parseHttpHostHeader(req.headers.host);
    return Boolean(
      hostHeader &&
      isLoopbackHostname(origin.hostname) &&
      origin.host === hostHeader.host &&
      !config.secure,
    );
  }

  async function readJson(req) {
    let raw;
    try {
      raw = await readRequestBody(req, BODY_LIMIT_BYTES);
    } catch {
      throw new HttpError(
        400,
        "invalid",
        "The request body is too large or incomplete.",
      );
    }
    if (raw.length === 0) return {};
    try {
      const value = JSON.parse(raw.toString("utf8"));
      if (!value || typeof value !== "object" || Array.isArray(value))
        throw new Error();
      return value;
    } catch {
      throw new HttpError(
        400,
        "invalid",
        "The request body must be a JSON object.",
      );
    }
  }

  function requireMember(req, role = READ) {
    const resolved = sessionFromCookie(req);
    if (!resolved)
      throw new HttpError(401, "unauthenticated", "Sign in first.");
    const principal = memberPrincipal(resolved.member, resolved.session.id);
    if (role === WRITE && principal.role !== WRITE) {
      throw new HttpError(403, "forbidden", "This needs a write member.");
    }
    return { principal, member: resolved.member, session: resolved.session };
  }

  // ── Views ───────────────────────────────────────────────────────────────

  function profileUrl(identity) {
    return identity.provider === "github" && identity.display_login
      ? `https://github.com/${encodeURIComponent(identity.display_login)}`
      : null;
  }

  function memberView(member, { full }) {
    const base = {
      id: member.id,
      display_name: member.display_name,
      avatar_url: member.avatar_url,
      role: member.role,
      is_guest: member.is_guest,
    };
    if (!full) return base;
    return {
      ...base,
      status: member.status,
      email: member.email,
      identities: member.identities.map((identity) => ({
        provider: identity.provider,
        subject: identity.subject,
        display_login: identity.display_login,
        profile_url: profileUrl(identity),
      })),
      signed_in: member.signed_in,
      last_seen: toIso(member.last_seen),
    };
  }

  function inviteView(invite) {
    return {
      id: invite.id,
      role: invite.role,
      for_provider: invite.for_provider,
      for_subject: invite.for_subject,
      display: invite.display,
      expires_at: toIso(invite.expires_at),
      created_by: invite.created_by,
      used_at: toIso(invite.used_at),
    };
  }

  function inviteUrl(secret) {
    return `${config.publicOrigin}${SIGN_IN_PATH}#invite=${secret}`;
  }

  // ── Sign-in flow ────────────────────────────────────────────────────────

  async function beginSignIn(req, res, providerId) {
    const copy = pageCopy(pageLanguage(req.headers["accept-language"]));
    const provider = providers.get(providerId);
    if (!provider) throw new HttpError(404, "not_found", copy.methodOff);
    if (limited("begin", req, BEGINS_PER_WINDOW)) {
      throw new HttpError(429, "rate_limited", copy.rateLimited);
    }
    const body = await readJson(req);
    let invite = null;
    if (
      body.invite !== undefined &&
      body.invite !== null &&
      body.invite !== ""
    ) {
      invite = store.peekInvite(body.invite);
      if (!invite) throw new HttpError(400, "invalid", copy.badInvite);
      if (invite.for_provider !== providerId) {
        throw new HttpError(
          400,
          "invalid",
          copy.wrongProvider.replace(
            "{provider}",
            invite.for_provider === "github" ? "GitHub" : "Google",
          ),
        );
      }
    }
    pruneAttempts();
    if (attempts.size >= MAX_ATTEMPTS) {
      throw new HttpError(429, "rate_limited", copy.rateLimited);
    }
    const { verifier, challenge } = createPkce();
    const state = randomBytes(24).toString("base64url");
    const nonce = randomBytes(24).toString("base64url");
    const redirectUri = `${config.publicOrigin}${AUTH_PREFIX}/${providerId}/callback`;
    attempts.set(state, {
      provider: providerId,
      verifier,
      nonce,
      redirectUri,
      inviteSecret: invite ? body.invite : null,
      returnTo: safeReturnPath(body.return_to, config.homePath),
      expiresAt: now() + ATTEMPT_TTL_MS,
    });
    send(res, 200, {
      authorize_url: provider.authorizeUrl({
        state,
        challenge,
        redirectUri,
        nonce,
      }),
    });
  }

  async function finishSignIn(req, res, providerId, url) {
    const provider = providers.get(providerId);
    const language = pageLanguage(req.headers["accept-language"]);
    const copy = pageCopy(language);
    const signInPath = SIGN_IN_PATH;
    const refuse = (message, status = 400) =>
      sendHtml(
        res,
        status,
        renderCallbackError({ message, signInPath, language }),
      );
    const params = url.searchParams;
    const state = params.get("state");
    const code = params.get("code");
    const attempt = state ? attempts.get(state) : null;
    // Claim the attempt once: a replayed or late return finds nothing.
    if (attempt) attempts.delete(state);
    if (
      !provider ||
      !attempt ||
      attempt.provider !== providerId ||
      attempt.expiresAt <= now()
    ) {
      refuse(copy.expired);
      return;
    }
    if (params.has("error") || !code || params.getAll("code").length !== 1) {
      refuse(copy.cancelled);
      return;
    }
    let identity;
    try {
      identity = await provider.identify({
        code,
        verifier: attempt.verifier,
        redirectUri: attempt.redirectUri,
        nonce: attempt.nonce,
      });
    } catch (error) {
      // Never log codes, tokens or provider bodies.
      log(
        `${providerId} sign-in failed: ${error instanceof ProviderError ? error.message : "unexpected error"}`,
      );
      refuse(copy.providerFailure.replace("{provider}", () => provider.label));
      return;
    }
    if (identity.provider === "google" && identity.emailVerified !== true) {
      refuse(copy.unverified, 403);
      return;
    }
    let member = store.findMemberByIdentity(
      identity.provider,
      identity.subject,
    );
    let redeemed = null;
    if (!member && attempt.inviteSecret) {
      redeemed = store.redeemInvite(attempt.inviteSecret, identity);
      member = redeemed?.member ?? null;
    }
    if (!member) {
      writeLog.record(null, "sign_in.refused", {
        provider: identity.provider,
        subject: identity.subject,
        reason: attempt.inviteSecret ? "invite_mismatch" : "not_member",
      });
      refuse(attempt.inviteSecret ? copy.mismatch : copy.notMember, 403);
      return;
    }
    if (member.status !== "active") {
      refuse(copy.disabled, 403);
      return;
    }
    member = store.recordSignIn(member.id, identity);
    const session = store.createSession(member.id, {
      userAgent: req.headers["user-agent"],
      ip: clientIp(req),
    });
    const actor = memberPrincipal(member);
    if (redeemed) {
      writeLog.record(actor, "invite.redeem", {
        invite: redeemed.invite.id,
        member: member.id,
        role: member.role,
      });
    }
    writeLog.record(actor, "sign_in", {
      provider: identity.provider,
      session: session.id,
    });
    res.writeHead(302, {
      Location: attempt.returnTo,
      "Set-Cookie": sessionCookie(session.secret, SESSION_ABSOLUTE_MS),
      "Cache-Control": "no-store",
      "Referrer-Policy": "no-referrer",
    });
    res.end();
  }

  async function guestSignIn(req, res) {
    const copy = pageCopy(pageLanguage(req.headers["accept-language"]));
    if (!config.guest) throw new HttpError(404, "not_found", copy.guestOff);
    if (limited("guest", req, GUEST_SIGN_INS_PER_WINDOW)) {
      throw new HttpError(429, "rate_limited", copy.rateLimited);
    }
    const body = await readJson(req);
    const session = store.createSession(GUEST_ID, {
      guest: true,
      userAgent: req.headers["user-agent"],
      ip: clientIp(req),
    });
    writeLog.record(memberPrincipal(store.getMember(GUEST_ID)), "sign_in", {
      provider: "guest",
      session: session.id,
    });
    send(
      res,
      200,
      { return_to: safeReturnPath(body.return_to, config.homePath) },
      { "Set-Cookie": sessionCookie(session.secret, GUEST_SESSION_MS) },
    );
  }

  // ── Router ──────────────────────────────────────────────────────────────

  async function route(req, res) {
    const url = new URL(req.url ?? "/", "http://host.invalid");
    const p = url.pathname;
    const method = (req.method ?? "GET").toUpperCase();
    const isGet = method === "GET" || method === "HEAD";

    if (!isGet && !isSameOriginWrite(req)) {
      throw new HttpError(403, "forbidden", "Cross-site request refused.");
    }

    if (isGet && (p === SIGN_IN_PATH || p === `${SIGN_IN_PATH}/`)) {
      sendHtml(
        res,
        200,
        renderSignInPage({
          language: pageLanguage(req.headers["accept-language"]),
          providers: [...providers.values()].map((pr) => ({
            id: pr.id,
            label: pr.label,
          })),
          guest: config.guest,
        }),
      );
      return;
    }
    if (isGet && p === `${SIGN_IN_PATH}.js`) {
      res.writeHead(200, {
        "Content-Type": "application/javascript; charset=utf-8",
        "Cache-Control": "no-cache",
        "X-Content-Type-Options": "nosniff",
      });
      res.end(SIGN_IN_SCRIPT);
      return;
    }
    if (isGet && p === `${AUTH_PREFIX}/jwks.json`) {
      send(res, 200, issuer.jwks(), { "Cache-Control": "public, max-age=300" });
      return;
    }
    if (isGet && p === `${AUTH_PREFIX}/config`) {
      send(res, 200, {
        providers: [...providers.keys()],
        guest: config.guest,
        issuer: config.publicOrigin,
        audiences: config.audiences,
      });
      return;
    }

    let match = /^\/auth\/(github|google)\/(begin|callback)$/.exec(p);
    if (match) {
      const [, providerId, step] = match;
      if (step === "begin" && method === "POST")
        return beginSignIn(req, res, providerId);
      if (step === "callback" && isGet)
        return finishSignIn(req, res, providerId, url);
      throw new HttpError(405, "invalid", "Method not allowed.");
    }

    if (p === `${AUTH_PREFIX}/guest` && method === "POST")
      return guestSignIn(req, res);

    if (p === `${AUTH_PREFIX}/invites/peek` && method === "POST") {
      const copy = pageCopy(pageLanguage(req.headers["accept-language"]));
      const body = await readJson(req);
      const invite = store.peekInvite(body.invite);
      if (!invite) throw new HttpError(404, "not_found", copy.badInvite);
      send(res, 200, {
        role: invite.role,
        for_provider: invite.for_provider,
        for_subject:
          invite.for_provider === "google" ? invite.for_subject : null,
        display: invite.display,
        expires_at: toIso(invite.expires_at),
      });
      return;
    }

    if (p === `${AUTH_PREFIX}/sign-out` && method === "POST") {
      const resolved = sessionFromCookie(req);
      if (resolved) {
        store.revokeSession(resolved.session.id);
        writeLog.record(memberPrincipal(resolved.member), "sign_out", {
          session: resolved.session.id,
        });
      }
      send(res, 204, null, { "Set-Cookie": clearedCookie() });
      return;
    }

    if (p === `${AUTH_PREFIX}/me` && isGet) {
      const { member } = requireMember(req);
      send(res, 200, { member: memberView(member, { full: false }) });
      return;
    }

    if (p === `${AUTH_PREFIX}/token` && method === "POST") {
      const { principal } = requireMember(req);
      const body = await readJson(req);
      const audience =
        typeof body.audience === "string" ? body.audience : config.audiences[0];
      const { token, expiresAt } = mint(principal, audience);
      send(res, 200, {
        token,
        expires_at: toIso(expiresAt),
        role: principal.role,
      });
      return;
    }

    if (p === `${AUTH_PREFIX}/members` && isGet) {
      const { principal } = requireMember(req);
      const full = principal.role === WRITE;
      send(res, 200, {
        members: store
          .listMembers({ includeGuest: config.guest })
          .filter((m) => full || m.status === "active")
          .map((m) => memberView(m, { full })),
      });
      return;
    }

    match = /^\/auth\/members\/([^/]+)$/.exec(p);
    if (match && method === "PATCH") {
      const { principal } = requireMember(req, WRITE);
      const body = await readJson(req);
      const change = {};
      if (body.role !== undefined) change.role = body.role;
      if (body.status !== undefined) change.status = body.status;
      const member = store.updateMember(decodeURIComponent(match[1]), change);
      writeLog.record(principal, "member.update", {
        member: member.id,
        ...change,
      });
      send(res, 200, { member: memberView(member, { full: true }) });
      return;
    }

    match = /^\/auth\/members\/([^/]+)\/sessions\/revoke$/.exec(p);
    if (match && method === "POST") {
      const { principal } = requireMember(req, WRITE);
      const memberId = decodeURIComponent(match[1]);
      const count = store.revokeMemberSessions(memberId);
      writeLog.record(principal, "member.sessions_revoke", {
        member: memberId,
        sessions: count,
      });
      send(res, 204, null);
      return;
    }

    match = /^\/auth\/github\/users\/([^/]+)$/.exec(p);
    if (match && isGet) {
      requireMember(req, WRITE);
      const login = decodeURIComponent(match[1]);
      if (!/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/.test(login)) {
        throw new HttpError(400, "invalid", "That is not a GitHub login.");
      }
      const github = providers.get("github");
      if (!github)
        throw new HttpError(
          404,
          "not_found",
          "GitHub sign-in is not configured.",
        );
      let user;
      try {
        user = await github.lookupUser(login);
      } catch (error) {
        log(`GitHub user lookup failed: ${error.message}`);
        throw new HttpError(
          502,
          "upstream",
          "GitHub did not answer. Try again.",
        );
      }
      if (!user)
        throw new HttpError(
          404,
          "not_found",
          "GitHub has no user by that name.",
        );
      send(res, 200, user);
      return;
    }

    if (p === `${AUTH_PREFIX}/invites` && isGet) {
      requireMember(req, WRITE);
      send(res, 200, { invites: store.listInvites().map(inviteView) });
      return;
    }

    if (p === `${AUTH_PREFIX}/invites` && method === "POST") {
      const { principal } = requireMember(req, WRITE);
      const body = await readJson(req);
      if (!providers.has(body.for_provider)) {
        throw new HttpError(
          400,
          "invalid",
          "That sign-in method is not configured, so the invite could not be used.",
        );
      }
      const display =
        body.display && typeof body.display === "object"
          ? {
              login:
                typeof body.display.login === "string"
                  ? body.display.login.slice(0, 64)
                  : null,
              name:
                typeof body.display.name === "string"
                  ? body.display.name.slice(0, 128)
                  : null,
              avatar_url:
                typeof body.display.avatar_url === "string" &&
                /^https:\/\//.test(body.display.avatar_url)
                  ? body.display.avatar_url.slice(0, 512)
                  : null,
            }
          : null;
      const { invite, secret } = store.createInvite({
        role: body.role,
        forProvider: body.for_provider,
        forSubject: body.for_subject,
        display,
        createdBy: principal.id,
      });
      writeLog.record(principal, "invite.create", {
        invite: invite.id,
        role: invite.role,
        for_provider: invite.for_provider,
        for_subject: invite.for_subject,
      });
      send(res, 201, { invite: inviteView(invite), url: inviteUrl(secret) });
      return;
    }

    match = /^\/auth\/invites\/([^/]+)$/.exec(p);
    if (match && method === "DELETE") {
      const { principal } = requireMember(req, WRITE);
      const inviteId = decodeURIComponent(match[1]);
      store.revokeInvite(inviteId);
      writeLog.record(principal, "invite.revoke", { invite: inviteId });
      send(res, 204, null);
      return;
    }

    throw new HttpError(404, "not_found", "No such auth route.");
  }

  function isAuthPath(url) {
    const p = String(url ?? "").split("?")[0];
    return p === AUTH_PREFIX || p.startsWith(`${AUTH_PREFIX}/`);
  }

  return {
    config,
    store,
    authorize,
    mint,
    cookieName,

    /**
     * Take the member session cookie off a request the host is about to
     * forward. Every proxy path calls this last, so no backend (agent-server,
     * automation, the dev server, an editor, a runtime port) ever holds a
     * member's session, whatever else it is given.
     */
    stripSessionCookie(req) {
      const cookie = withoutCookie(req.headers.cookie, cookieName);
      if (cookie === undefined) delete req.headers.cookie;
      else req.headers.cookie = cookie;
    },

    /** Serve /auth/*; false for any other path. */
    handleHttp(req, res) {
      if (!isAuthPath(req.url)) return false;
      const method = (req.method ?? "GET").toUpperCase();
      route(req, res)
        .then(() => {
          // A sign-out or member change ends that member's open sockets now.
          if (!SAFE_METHODS.has(method)) sweepMemberSockets();
        })
        .catch((error) => {
          if (res.headersSent) {
            res.destroy();
            return;
          }
          sendError(res, error);
        });
      return true;
    },

    /**
     * Send a page navigation with no member session to sign-in. Only HTML
     * navigations are redirected; API, asset and socket requests carry
     * their own credentials and backends answer them.
     */
    guardPage(req, res) {
      const method = (req.method ?? "GET").toUpperCase();
      if (method !== "GET" && method !== "HEAD") return false;
      const dest = req.headers["sec-fetch-dest"];
      const accept = String(req.headers.accept ?? "");
      const isNavigation = dest
        ? dest === "document"
        : accept.includes("text/html");
      if (!isNavigation) return false;
      if (sessionFromCookie(req)) return false;
      const returnTo = safeReturnPath(req.url, config.homePath);
      res.writeHead(302, {
        Location: `${SIGN_IN_PATH}?return_to=${encodeURIComponent(returnTo)}`,
        "Cache-Control": "no-store",
      });
      res.end();
      return true;
    },

    /**
     * Role check in front of the automation service. Returns true when it
     * answered (refused) the request; otherwise it has swapped the caller's
     * credential for the local key and the proxy forwards it.
     */
    gateAutomation(req, res) {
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
                message:
                  "This request must come from the OpenHands page itself.",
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
    },

    /**
     * In front of every request forwarded to the agent-server (not pages,
     * not automation). Returns true when it answered (refused) the request;
     * otherwise the request carries the member's token and the proxy
     * forwards it.
     */
    gateAgentServer(req, res) {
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
    },

    /** The same for a WebSocket upgrade; true when it refused the socket. */
    gateAgentServerUpgrade(req, socket) {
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
    },

    dispose() {
      clearInterval(socketSweep);
      store.close();
    },
  };
}
