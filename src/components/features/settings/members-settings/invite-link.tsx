import React from "react";
import { useTranslation } from "react-i18next";
import { Check, Copy } from "lucide-react";
import { BrandButton } from "#/components/features/settings/brand-button";
import { I18nKey } from "#/i18n/declaration";
import { formControlFieldClassName } from "#/utils/form-control-classes";
import { cn } from "#/utils/utils";

interface InviteLinkProps {
  url: string;
  who: string;
  onDone: () => void;
}

/**
 * The link a new invite answers with. The host keeps only a digest of its
 * secret, so this is the one time it can be shown.
 */
export function InviteLink({ url, who, onDone }: InviteLinkProps) {
  const { t } = useTranslation("openhands");
  const field = React.useRef<HTMLInputElement>(null);
  const [copyState, setCopyState] = React.useState<
    "idle" | "copied" | "failed"
  >("idle");

  const copy = async () => {
    try {
      // Browsers keep the clipboard to HTTPS and localhost.
      await navigator.clipboard.writeText(url);
      setCopyState("copied");
    } catch {
      field.current?.focus();
      field.current?.select();
      setCopyState("failed");
    }
  };

  return (
    <div data-testid="invite-link" className="flex flex-col gap-2">
      <p className="text-sm text-content-2">
        {t(I18nKey.MEMBERS$INVITE_READY, { who })}
      </p>
      <div className="flex items-center gap-2">
        <input
          ref={field}
          data-testid="invite-link-url"
          readOnly
          value={url}
          aria-label={t(I18nKey.MEMBERS$INVITE_READY, { who })}
          onFocus={(event) => event.currentTarget.select()}
          className={cn(formControlFieldClassName, "min-w-0 flex-1 font-mono")}
        />
        <BrandButton
          testId="invite-link-copy"
          type="button"
          variant="secondary"
          onClick={copy}
          startContent={
            copyState === "copied" ? (
              <Check aria-hidden className="size-4" />
            ) : (
              <Copy aria-hidden className="size-4" />
            )
          }
        >
          {copyState === "copied"
            ? t(I18nKey.MEMBERS$COPIED)
            : t(I18nKey.MEMBERS$COPY_LINK)}
        </BrandButton>
      </div>
      <p className="text-xs text-muted">
        {copyState === "failed"
          ? t(I18nKey.MEMBERS$COPY_FAILED)
          : t(I18nKey.MEMBERS$INVITE_SHOWN_ONCE)}
      </p>
      <div>
        <BrandButton
          testId="invite-link-done"
          type="button"
          variant="primary"
          onClick={onDone}
        >
          {t(I18nKey.MEMBERS$DONE)}
        </BrandButton>
      </div>
    </div>
  );
}
