import {
  getRegisteredBackends,
  setActiveSelection,
  setRegisteredBackends,
} from "./backend-registry/active-store";
import {
  MEMBER_BACKEND_ID,
  SEEDED_DEFAULT_BACKEND_ID,
  makeMemberLocalBackend,
} from "./backend-registry/default-backend";

/**
 * Member sign-in on this Canvas host (scripts/canvas-auth, on when the host
 * runs with `OH_CANVAS_AUTH=members`). A signed-in member holds only the
 * host's session cookie. The host checks it on every request it forwards to
 * the agent-server and sends a short-lived token in its place, so the page
 * needs no API key: none is typed, stored or sent.
 *
 * Same-origin calls to the host's `/auth` routes, like the Members page's.
 */

export const MEMBER_ME_PATH = "/auth/me";
export const MEMBER_SIGN_IN_PATH = "/auth/sign-in";

/**
 * - `member`: someone is signed in; backend calls carry their role.
 * - `signed_out`: this host has member sign-in and nobody is signed in.
 * - `unavailable`: no member sign-in here (key-only or local mode).
 */
export type MemberSignIn = "member" | "signed_out" | "unavailable";

export async function getMemberSignIn(): Promise<MemberSignIn> {
  const response = await fetch(MEMBER_ME_PATH, {
    headers: { Accept: "application/json" },
    credentials: "same-origin",
  });
  if (response.status === 401) return "signed_out";
  if (!response.ok) return "unavailable";
  let body: { member?: unknown } | null = null;
  try {
    body = (await response.json()) as { member?: unknown } | null;
  } catch {
    // Without the auth module the path falls through to the app's HTML.
  }
  if (!body || typeof body !== "object" || !body.member) return "unavailable";
  registerMemberBackend();
  return "member";
}

/**
 * Point the page at the member backend: this origin's agent-server, keyless.
 * Without a baked key the launcher seeds no backend, so a member's first
 * visit adds it. A key saved before member sign-in is dropped from it (the
 * host would forward a stale or shared key as it is, instead of the
 * member's token); backends on other hosts are left as they are.
 */
function registerMemberBackend(): void {
  const backends = getRegisteredBackends();
  const origin = typeof window === "undefined" ? null : window.location.origin;
  const existing = backends.find(
    (b) => b.kind === "local" && !b.marsSessionId && b.host === origin,
  );
  if (existing) {
    if (existing.apiKey) {
      setRegisteredBackends(
        backends.map((b) => (b === existing ? { ...b, apiKey: "" } : b)),
      );
    }
    return;
  }
  const id = backends.some((b) => b.id === SEEDED_DEFAULT_BACKEND_ID)
    ? MEMBER_BACKEND_ID
    : SEEDED_DEFAULT_BACKEND_ID;
  const backend = makeMemberLocalBackend(id);
  if (!backend) return;
  setRegisteredBackends([...backends, backend]);
  if (backends.length === 0) {
    setActiveSelection({ backendId: backend.id, orgId: null });
  }
}

export function buildMemberSignInRedirect(
  returnTo = typeof window === "undefined"
    ? "/"
    : `${window.location.pathname}${window.location.search}${window.location.hash}`,
): string {
  return `${MEMBER_SIGN_IN_PATH}?${new URLSearchParams({ return_to: returnTo }).toString()}`;
}

export function redirectToMemberSignIn(): void {
  if (typeof window === "undefined") return;
  window.location.assign(buildMemberSignInRedirect());
}
