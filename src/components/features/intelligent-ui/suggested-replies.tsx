import { useTranslation } from "react-i18next";
import { I18nKey } from "#/i18n/declaration";
import { useSuggestedReplies } from "#/hooks/query/use-model-roles";
import { HelperMark } from "./helper-mark";

/**
 * Up to three replies the helper model suggests under the composer once the
 * agent waits for the user. A tap puts the reply in the composer to send or
 * edit; nothing is sent for the user.
 */
export function SuggestedReplies({
  conversationId,
  lastEventId,
  waiting,
  onPick,
}: {
  conversationId: string | undefined;
  lastEventId: string | undefined;
  waiting: boolean;
  onPick: (reply: string) => void;
}) {
  const { t } = useTranslation("openhands");
  const { data } = useSuggestedReplies(conversationId, lastEventId, waiting);
  if (!waiting || !data?.replies.length) return null;

  return (
    <div
      data-testid="suggested-replies"
      role="group"
      aria-label={t(I18nKey.INTELLIGENT_UI$SUGGESTED_REPLIES)}
      className="mx-1 mb-2 flex flex-wrap gap-2"
    >
      {data.replies.map((reply) => (
        <button
          key={reply}
          type="button"
          data-testid="suggested-reply"
          onClick={() => onPick(reply)}
          className="rounded-full border border-dashed border-border bg-background px-3 py-1 text-xs text-foreground hover:border-foreground"
        >
          <HelperMark model={data.model} costPerUse={data.cost_per_use} />
          {reply}
        </button>
      ))}
    </div>
  );
}
