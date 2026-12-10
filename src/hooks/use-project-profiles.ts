import { useCallback } from "react";
import { useProjectsEnabled } from "#/hooks/query/use-projects";

/**
 * Agent profiles the Agent Server makes for a project's coordinator and its
 * workers (SDK `project_profiles.PROJECT_PROFILE_NAMES`; the server finds them
 * by these names too). A normal conversation started from one gets neither
 * the role's prompt nor the project tools, which only a project launch adds.
 */
export const PROJECT_AGENT_PROFILE_NAMES: ReadonlySet<string> = new Set([
  "project-coordinator",
  "project-worker",
]);

/**
 * LLM profiles Projects keeps for its own calls: the auto-resolve judge's
 * (SDK `RESOLUTION_JUDGE_PROFILE_NAME`), made as a copy of a conversation's
 * LLM so it often runs the same model as the conversation.
 */
export const PROJECT_LLM_PROFILE_NAMES: ReadonlySet<string> = new Set([
  "resolution_judge",
]);

function useIsReserved(
  names: ReadonlySet<string>,
): (profile: { name: string }) => boolean {
  const projectsEnabled = useProjectsEnabled();
  return useCallback(
    (profile) => projectsEnabled && names.has(profile.name),
    [names, projectsEnabled],
  );
}

/**
 * Whether an agent profile is reserved for Projects, so the pickers for
 * normal conversations leave it out. It stays editable in Settings. Always
 * false while Projects is off, so the app is unchanged for everyone else.
 */
export function useIsProjectAgentProfile() {
  return useIsReserved(PROJECT_AGENT_PROFILE_NAMES);
}

/**
 * Whether an LLM profile is reserved for Projects, so the model pickers
 * neither offer it nor name a conversation after it. It stays editable in
 * Settings. Always false while Projects is off.
 */
export function useIsProjectLlmProfile() {
  return useIsReserved(PROJECT_LLM_PROFILE_NAMES);
}
