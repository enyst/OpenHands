import type { ProjectConversation } from "#/api/projects-service/projects-service.api";
import { getAgentServerClientOptions } from "../agent-server-client-options";

/**
 * The intelligent interface (experimental feature `intelligent_ui`): model
 * roles and the niceties of the helper model. Every route answers 404 while
 * the feature is off.
 *
 * Experimental: these routes ship in enyst/openhands-agent-server first, and
 * the typed `ModelRolesClient` that mirrors them is in its TypeScript client
 * but not in a released package yet. Until one is, this file calls the routes
 * with fetch (listed in no-direct-agent-server-calls.test.ts); the types below
 * are the client's, copied, and go when the package carries them.
 */

export type ModelRoleName = "helper" | "decisions" | "oracle";
export type ModelRoleStatus =
  "off" | "default" | "ready" | "missing" | "paused" | "failing";

export interface ModelRoleInfo {
  role: ModelRoleName;
  profile: string | null;
  model: string | null;
  status: ModelRoleStatus;
  cost_per_use: number | null;
}

export interface HelperSpend {
  daily_limit: number;
  today_cost: number;
  today_uses: number;
  week_cost: number;
  week_uses: number;
  last_ok_at: string | null;
  last_error: string | null;
  last_error_at: string | null;
}

export interface ModelProfileChoice {
  profile: string;
  model: string;
  cost_per_use: number | null;
}

export interface ModelRolesResponse {
  roles: ModelRoleInfo[];
  helper: HelperSpend;
  choices: ModelProfileChoice[];
}

export interface ModelRolesUpdate {
  helper?: string | null;
  decisions?: string | null;
  oracle?: string | null;
  helper_daily_limit?: number;
}

export interface SuggestedReplies {
  replies: string[];
  for_event_id: string | null;
  profile: string | null;
  model: string | null;
  cost_per_use: number | null;
}

/** A board card with the helper's one-line summary (server field `summary`). */
export type SummarizedProjectConversation = ProjectConversation & {
  summary?: string | null;
};

export class ModelRolesRequestError extends Error {
  constructor(
    public readonly status: number,
    detail: string,
  ) {
    super(detail || `Request failed with status ${status}`);
    this.name = "ModelRolesRequestError";
  }
}

async function request<T>(
  method: "GET" | "PATCH" | "POST",
  path: string,
  body?: unknown,
): Promise<T> {
  const { host, apiKey } = getAgentServerClientOptions();
  const response = await fetch(`${host}${path}`, {
    method,
    headers: {
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      ...(apiKey ? { "X-Session-API-Key": apiKey } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!response.ok) {
    let detail = "";
    try {
      const data = (await response.json()) as { detail?: unknown };
      detail = typeof data.detail === "string" ? data.detail : "";
    } catch {
      detail = "";
    }
    throw new ModelRolesRequestError(response.status, detail);
  }
  return (await response.json()) as T;
}

export const modelRolesService = {
  getModelRoles: () => request<ModelRolesResponse>("GET", "/api/model-roles"),
  updateModelRoles: (update: ModelRolesUpdate) =>
    request<ModelRolesResponse>("PATCH", "/api/model-roles", update),
  testHelper: () =>
    request<{ ok: boolean; roles: ModelRolesResponse }>(
      "POST",
      "/api/model-roles/helper/test",
    ),
  suggestedReplies: (conversationId: string) =>
    request<SuggestedReplies>(
      "POST",
      `/api/conversations/${encodeURIComponent(conversationId)}/suggested-replies`,
    ),
};

/** "about $0.0002", "under $0.0001", or null when the price is unknown. */
export function formatCost(dollars: number | null): string | null {
  if (dollars === null) return null;
  if (dollars === 0) return "$0";
  if (dollars < 0.0001) return "< $0.0001";
  if (dollars < 0.01) return `$${dollars.toPrecision(1)}`;
  return `$${dollars.toFixed(2)}`;
}
