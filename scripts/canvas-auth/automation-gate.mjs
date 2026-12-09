/**
 * Route classes for the automation service behind `/api/automation`.
 *
 * The automation service only knows its local API key, and its code stays as
 * it is (decided 9 Dec 2026). So the host is its enforcement point: each
 * request is matched against this table, a member whose role does not meet
 * the class is refused, and an allowed request goes on with the local key.
 * A route that is not in the table is refused, so a new automation route
 * cannot become reachable by accident.
 *
 * Source: the route map's automation section (OpenHands/automation 60c95f2).
 * Paths are relative to `/api/automation`.
 */

export const AUTOMATION_PREFIX = "/api/automation";

const ID = "[^/]+";

/** [methods, path pattern, class]. "public" needs no member at all. */
const TABLE = [
  // Liveness, version and docs, as for the agent-server.
  [["GET", "HEAD"], `/(health|ready|sdk-version|server_info)`, "public"],
  [["GET", "HEAD"], `/(docs|redoc|openapi\\.json)(/.*)?`, "public"],
  // Inbound webhooks from outside; the service checks their signatures.
  [["POST"], `/v1/events/${ID}/${ID}`, "public"],

  // Automations
  [["GET"], `/v1`, "read"],
  [["GET"], `/v1/(tags|capabilities)`, "read"],
  [["GET"], `/v1/plugin-spec/preflight`, "read"],
  [["POST"], `/v1/validate`, "read"],
  [["POST"], `/v1`, "write"],
  [["POST"], `/v1/plugin-spec`, "write"],
  [["POST"], `/v1/preset/(prompt|plugin)`, "write"],

  // Drafts
  [["GET"], `/v1/drafts(/${ID})?`, "read"],
  [["POST"], `/v1/drafts`, "write"],
  [["PATCH", "DELETE"], `/v1/drafts/${ID}`, "write"],
  [["POST"], `/v1/drafts/${ID}/dispatch`, "write"],

  // Uploads
  [["GET"], `/v1/uploads(/${ID})?`, "read"],
  [["POST"], `/v1/uploads`, "write"],
  [["DELETE"], `/v1/uploads/${ID}`, "write"],

  // Factories
  [
    ["GET"],
    `/v1/factories(/${ID}(/outcome-keys|/outcomes/values|/outcomes/aggregate|/aggregate)?)?`,
    "read",
  ],
  [["POST"], `/v1/factories`, "write"],
  [["PATCH", "DELETE"], `/v1/factories/${ID}`, "write"],
  [["PUT", "DELETE"], `/v1/factories/${ID}/outcome-keys/${ID}`, "write"],

  // Webhooks
  [["GET"], `/v1/webhooks(/${ID})?`, "read"],
  [["POST"], `/v1/webhooks`, "write"],
  [["POST"], `/v1/webhooks/${ID}/rotate-secret`, "write"],
  [["PATCH", "DELETE"], `/v1/webhooks/${ID}`, "write"],

  // Git sync
  [["GET"], `/v1/git-sync/status`, "read"],
  [["PUT"], `/v1/git-sync/config`, "write"],
  [["POST"], `/v1/git-sync/(check|sync)`, "write"],

  // Key-value state
  [["GET"], `/v1/kv(/${ID}(/len)?)?`, "read"],
  [["POST"], `/v1/kv/batch`, "write"],
  [["PUT", "PATCH", "DELETE"], `/v1/kv/${ID}`, "write"],
  [["POST"], `/v1/kv/${ID}/(incr|decr|lpush|rpush|lpop|rpop)`, "write"],

  // Events, telemetry
  [["GET"], `/v1/events/${ID}/requested-types`, "read"],
  [["POST"], `/v1/telemetry/consent`, "write"],

  // Run callbacks and service-key routes
  [["POST"], `/v1/runs/${ID}/(complete|phase|cancel)`, "write"],
  [["POST"], `/v1/outcomes`, "write"],
  [["GET"], `/v1/(service/factories|usage)`, "write"],

  // One automation (after the fixed /v1/* names above, which it would match)
  [["GET"], `/v1/${ID}(/runs|/changes|/tarball)?`, "read"],
  [["PATCH", "DELETE"], `/v1/${ID}`, "write"],
  [["POST"], `/v1/${ID}/(run-as|dispatch)`, "write"],
].map(([methods, pattern, routeClass]) => ({
  methods: new Set(methods),
  pattern: new RegExp(`^${pattern}/?$`),
  routeClass,
}));

/**
 * Routes that also take the automation service's own per-run token
 * (`AUTOMATION_KV_TOKEN` and the outcomes token, HS256 with the service's KV
 * secret). A run sends it as a bearer the host cannot verify; the host
 * forwards it unchanged and the service checks it, so it never gains the
 * local key's power.
 */
const SERVICE_TOKEN_PATTERN = /^\/v1\/(kv(\/.*)?|outcomes)\/?$/;

/** Whether a request path is one that takes the service's per-run token. */
export function takesServiceToken(url) {
  const rest = String(url ?? "")
    .split("?")[0]
    .slice(AUTOMATION_PREFIX.length);
  try {
    return SERVICE_TOKEN_PATTERN.test(decodeURIComponent(rest));
  } catch {
    return false;
  }
}

/**
 * The class of an automation request, or null when the host does not know
 * the route (refused).
 *
 * @param {string} method
 * @param {string} url Full request URL path (with `/api/automation`), query allowed
 * @returns {"public" | "read" | "write" | null}
 */
export function classifyAutomationRequest(method, url) {
  const pathOnly = String(url ?? "").split("?")[0];
  if (
    pathOnly !== AUTOMATION_PREFIX &&
    !pathOnly.startsWith(`${AUTOMATION_PREFIX}/`)
  ) {
    return null;
  }
  const rest = pathOnly.slice(AUTOMATION_PREFIX.length) || "/";
  let decoded;
  try {
    decoded = decodeURIComponent(rest);
  } catch {
    return null;
  }
  // An encoded slash or a dot segment could make the service route the
  // request differently from the match below, so neither is let through.
  if (/%2f|%5c/i.test(rest) || /(^|\/)\.\.?(\/|$)/.test(decoded)) return null;
  const upper = String(method ?? "GET").toUpperCase();
  const asGet = upper === "HEAD" ? "GET" : upper;
  for (const route of TABLE) {
    if (
      (route.methods.has(upper) || route.methods.has(asGet)) &&
      route.pattern.test(decoded)
    ) {
      return route.routeClass;
    }
  }
  return null;
}
