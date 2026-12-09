import { useQuery } from "@tanstack/react-query";
import { membersService } from "#/api/members-service/members-service.api";
import { MEMBERS_QUERY_KEYS } from "./query-keys";

/**
 * The member signed in to this Canvas host, or null when the host has no
 * member sign-in (key-only or local mode) or nobody is signed in. Gates the
 * Members page and its nav entry.
 */
export const useCurrentMember = () =>
  useQuery({
    queryKey: MEMBERS_QUERY_KEYS.currentMember,
    queryFn: () => membersService.getCurrentMember(),
    staleTime: 1000 * 60,
    retry: false,
    // Read on every settings page for the nav; the Members page says so in
    // place, and a failed refresh keeps the cached member.
    meta: { disableToast: true },
  });

export const useMembers = (enabled = true) =>
  useQuery({
    queryKey: MEMBERS_QUERY_KEYS.list,
    queryFn: () => membersService.listMembers(),
    enabled,
    // The page says so in place.
    meta: { disableToast: true },
    // "Signed in now" goes stale as sessions start and end elsewhere.
    refetchInterval: 1000 * 30,
  });

/** Pending invites; only write members may list them. */
export const useMemberInvites = (enabled: boolean) =>
  useQuery({
    queryKey: MEMBERS_QUERY_KEYS.invites,
    queryFn: () => membersService.listInvites(),
    enabled,
  });

/** A GitHub account by login, to confirm before inviting it; null if none. */
export const useGitHubUserLookup = (login: string | null) =>
  useQuery({
    queryKey: MEMBERS_QUERY_KEYS.githubUser(login ?? ""),
    queryFn: () => membersService.lookupGitHubUser(login ?? ""),
    enabled: !!login,
    staleTime: 1000 * 60 * 5,
    retry: false,
    // The invite form says so in place.
    meta: { disableToast: true },
  });
