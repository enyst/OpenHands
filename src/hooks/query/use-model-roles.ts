import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  modelRolesService,
  type ModelRolesResponse,
  type ModelRolesUpdate,
} from "#/api/model-roles-service/model-roles-service.api";
import { useActiveBackend } from "#/contexts/active-backend-context";
import { useIsExperimentalFeatureEnabled } from "#/hooks/query/use-experimental-features";

export const INTELLIGENT_UI_FEATURE = "intelligent_ui";

export const useIntelligentUi = () =>
  useIsExperimentalFeatureEnabled(INTELLIGENT_UI_FEATURE);

const modelRolesKey = (backendId: string) =>
  ["model-roles", backendId] as const;

/** The user's model roles and the helper's spend, while the feature is on. */
export const useModelRoles = () => {
  const enabled = useIntelligentUi();
  const { backend } = useActiveBackend();
  return useQuery<ModelRolesResponse, Error>({
    queryKey: modelRolesKey(backend.id),
    queryFn: modelRolesService.getModelRoles,
    enabled: enabled && backend.kind === "local",
    staleTime: 1000 * 30,
  });
};

/**
 * Whether the helper may show its niceties: the feature is on and the
 * helper is ready (not off, paused for the day or failing).
 */
export const useHelperReady = () => {
  const enabled = useIntelligentUi();
  const { data } = useModelRoles();
  return (
    enabled &&
    !!data?.roles.some((r) => r.role === "helper" && r.status === "ready")
  );
};

export const useUpdateModelRoles = () => {
  const queryClient = useQueryClient();
  const { backend } = useActiveBackend();
  return useMutation({
    mutationFn: (update: ModelRolesUpdate) =>
      modelRolesService.updateModelRoles(update),
    meta: { disableToast: true },
    onSuccess: (roles) =>
      queryClient.setQueryData(modelRolesKey(backend.id), roles),
  });
};

export const useTestHelper = () => {
  const queryClient = useQueryClient();
  const { backend } = useActiveBackend();
  return useMutation({
    mutationFn: modelRolesService.testHelper,
    meta: { disableToast: true },
    onSuccess: ({ roles }) =>
      queryClient.setQueryData(modelRolesKey(backend.id), roles),
  });
};

/**
 * Replies the user might send next, for the agent's latest message
 * (`lastEventId` changes when a new one arrives). Off unless the feature is
 * on, the Helper is ready, and the agent is waiting for the user.
 */
export const useSuggestedReplies = (
  conversationId: string | undefined,
  lastEventId: string | undefined,
  waiting: boolean,
) => {
  const { data: roles, isEnabled: rolesEnabled } = useModelRoles();
  const helper = roles?.roles.find((role) => role.role === "helper");
  const { backend } = useActiveBackend();
  return useQuery({
    queryKey: ["suggested-replies", backend.id, conversationId, lastEventId],
    queryFn: () => modelRolesService.suggestedReplies(conversationId!),
    enabled:
      rolesEnabled &&
      helper?.status === "ready" &&
      waiting &&
      Boolean(conversationId && lastEventId),
    staleTime: Infinity,
    retry: false,
  });
};
