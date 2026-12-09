/**
 * Members of this Canvas host (`/auth/*`): who may sign in, with which role,
 * and the invites that let new people in. The Canvas host's auth module owns
 * all of it (members, sessions, invites); the agent-server never sees a
 * member list, only the short-lived tokens the host mints. So these calls go
 * to the page's own origin, like the DigitalOcean bridge (`/mars/*`), and
 * carry the session cookie the host set at sign-in.
 *
 * No ownership: a write member can change every member and invite, a read
 * member can only list members (the host leaves out emails and refuses the
 * rest), and nothing here names a resource a member owns.
 *
 * Every call that changes something sends `X-OH-Auth: 1`. Another site cannot
 * set a custom header without a CORS preflight the host refuses, and the
 * host also checks the Origin, so a page on a sibling subdomain cannot drive
 * these routes with the member's cookie.
 */

import type {
  CreatedInvite,
  CreateInviteRequest,
  CurrentMember,
  GitHubUser,
  Invite,
  Member,
  MemberUpdate,
} from "./members-service.types";

const AUTH_PREFIX = "/auth";
export const AUTH_CSRF_HEADER = "X-OH-Auth";

/** A host answer other than success; `code` is the host's error code. */
export class MembersServiceError extends Error {
  readonly status: number;

  readonly code: string;

  constructor(message: string, status: number, code: string) {
    super(message);
    this.name = "MembersServiceError";
    this.status = status;
    this.code = code;
  }
}

interface ErrorEnvelope {
  error?: { code?: string; message?: string };
}

type FetchImpl = typeof fetch;

const defaultFetch: FetchImpl = (...params) => fetch(...params);

async function request<T>(
  path: string,
  init: { method?: string; body?: unknown } = {},
  fetchImpl: FetchImpl = defaultFetch,
): Promise<T> {
  const method = init.method ?? "GET";
  const headers: Record<string, string> = { Accept: "application/json" };
  if (method !== "GET") headers[AUTH_CSRF_HEADER] = "1";
  if (init.body !== undefined) headers["Content-Type"] = "application/json";

  const response = await fetchImpl(`${AUTH_PREFIX}${path}`, {
    method,
    headers,
    credentials: "same-origin",
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });

  if (response.status === 204) return undefined as T;

  let body: unknown = null;
  try {
    body = await response.json();
  } catch {
    // A non-JSON body (an edge error page, or a Canvas without the auth
    // module serving index.html) falls through to the status line.
  }
  if (!response.ok) {
    const envelope = (body ?? {}) as ErrorEnvelope;
    throw new MembersServiceError(
      envelope.error?.message ?? `${response.status} ${response.statusText}`,
      response.status,
      envelope.error?.code ?? "",
    );
  }
  if (body === null) {
    // 200 with no JSON: not the auth module answering.
    throw new MembersServiceError("unexpected response", response.status, "");
  }
  return body as T;
}

const encode = encodeURIComponent;

/**
 * The host's answer when nobody is signed in (401), or a Canvas without the
 * auth module: no such route (404) or its index page instead of JSON (200).
 * Any other failure (a 5xx, a dropped connection) says nothing about member
 * sign-in, so it stays an error and a cached member is kept.
 */
function isNoMemberAnswer(error: MembersServiceError): boolean {
  return (
    error.status === 401 ||
    error.status === 404 ||
    (error.status >= 200 && error.status < 300)
  );
}

export const membersService = {
  /**
   * The signed-in member, or null when this Canvas has no member sign-in
   * (no auth module: key-only or local mode) or nobody is signed in.
   */
  getCurrentMember: async (
    fetchImpl?: FetchImpl,
  ): Promise<CurrentMember | null> => {
    try {
      const body = await request<{ member: CurrentMember }>(
        "/me",
        {},
        fetchImpl,
      );
      return body.member ?? null;
    } catch (error) {
      if (error instanceof MembersServiceError && isNoMemberAnswer(error)) {
        return null;
      }
      throw error;
    }
  },

  listMembers: async (fetchImpl?: FetchImpl): Promise<Member[]> =>
    (await request<{ members: Member[] }>("/members", {}, fetchImpl)).members,

  updateMember: async (
    id: string,
    update: MemberUpdate,
    fetchImpl?: FetchImpl,
  ): Promise<Member> =>
    request<Member>(
      `/members/${encode(id)}`,
      { method: "PATCH", body: update },
      fetchImpl,
    ),

  /** Sign the member out on every device. */
  revokeMemberSessions: async (
    id: string,
    fetchImpl?: FetchImpl,
  ): Promise<void> =>
    request<void>(
      `/members/${encode(id)}/sessions/revoke`,
      { method: "POST" },
      fetchImpl,
    ),

  /**
   * Look a GitHub account up by login, so the inviter can confirm the person
   * before an invite names their numeric ID. Null when GitHub has no such
   * account.
   */
  lookupGitHubUser: async (
    login: string,
    fetchImpl?: FetchImpl,
  ): Promise<GitHubUser | null> => {
    try {
      return await request<GitHubUser>(
        `/github/users/${encode(login)}`,
        {},
        fetchImpl,
      );
    } catch (error) {
      if (error instanceof MembersServiceError && error.status === 404) {
        return null;
      }
      throw error;
    }
  },

  listInvites: async (fetchImpl?: FetchImpl): Promise<Invite[]> =>
    (await request<{ invites: Invite[] }>("/invites", {}, fetchImpl)).invites,

  /** The URL in the answer is shown once: the host keeps only its digest. */
  createInvite: async (
    invite: CreateInviteRequest,
    fetchImpl?: FetchImpl,
  ): Promise<CreatedInvite> =>
    request<CreatedInvite>(
      "/invites",
      { method: "POST", body: invite },
      fetchImpl,
    ),

  revokeInvite: async (id: string, fetchImpl?: FetchImpl): Promise<void> =>
    request<void>(`/invites/${encode(id)}`, { method: "DELETE" }, fetchImpl),
};
