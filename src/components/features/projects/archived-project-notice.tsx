import { useTranslation } from "react-i18next";
import { Archive } from "lucide-react";
import { I18nKey } from "#/i18n/declaration";

/**
 * Says that a project is archived and how its content can still be used:
 * its conversations are read-only, and any agent can read them and reuse
 * what they hold.
 */
export function ArchivedProjectNotice({
  projectName,
  inConversation = false,
}: {
  projectName: string;
  /** Shown in one of the project's conversations, in place of the composer. */
  inConversation?: boolean;
}) {
  const { t } = useTranslation("openhands");
  return (
    <div
      data-testid="archived-project-notice"
      className="flex gap-2.5 rounded-lg border border-border-subtle bg-surface px-4 py-3"
    >
      <Archive
        width={14}
        height={14}
        aria-hidden
        className="mt-0.5 shrink-0 text-muted"
      />
      <div className="min-w-0">
        <p className="text-xs font-semibold text-foreground">
          {inConversation
            ? t(I18nKey.PROJECTS$ARCHIVED_CONVERSATION_TITLE, {
                name: projectName,
              })
            : t(I18nKey.PROJECTS$ARCHIVED_TITLE)}
        </p>
        <p className="mt-0.5 text-xs text-muted">
          {t(I18nKey.PROJECTS$ARCHIVED_DESCRIPTION)}
        </p>
      </div>
    </div>
  );
}
