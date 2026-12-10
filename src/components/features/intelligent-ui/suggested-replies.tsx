import { useEffect } from "react";
import { useSuggestedReplies } from "#/hooks/query/use-model-roles";
import { useComposerSuggestionStore } from "#/stores/composer-suggestion-store";

/**
 * Asks the helper model for a next message once the agent waits for the
 * user and hands the first one to the composer, which shows it as ghost
 * text; Tab takes it into the input. Nothing is sent for the user.
 */
export function SuggestedReplies({
  conversationId,
  lastEventId,
  waiting,
}: {
  conversationId: string | undefined;
  lastEventId: string | undefined;
  waiting: boolean;
}) {
  const { data } = useSuggestedReplies(conversationId, lastEventId, waiting);
  const setSuggestion = useComposerSuggestionStore((s) => s.setSuggestion);
  const suggestion = waiting ? (data?.replies[0] ?? null) : null;

  useEffect(() => {
    setSuggestion(suggestion);
  }, [suggestion, setSuggestion]);
  useEffect(() => () => setSuggestion(null), [setSuggestion]);

  return null;
}
