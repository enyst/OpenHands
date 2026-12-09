import React from "react";
import { useTranslation } from "react-i18next";
import { BrandButton } from "#/components/features/settings/brand-button";
import { NavigationLink } from "#/components/shared/navigation-link";
import { I18nKey } from "#/i18n/declaration";
import {
  useModelRoles,
  useUpdateModelRoles,
} from "#/hooks/query/use-model-roles";
import { formatCost } from "#/api/model-roles-service/model-roles-service.api";
import { displayApiErrorToast } from "#/utils/custom-toast-handlers";
import { cn } from "#/utils/utils";

/**
 * Shown under the Intelligent interface switch once it is on. Without a
 * helper model the niceties stay off, so this asks for one first, cheapest
 * profile first, with what a typical use costs; with one it says what the
 * helper spent today and links to Model roles.
 */
export function HelperSetup() {
  const { t } = useTranslation("openhands");
  const { data, isLoading } = useModelRoles();
  const update = useUpdateModelRoles();
  const [picked, setPicked] = React.useState<string | null>(null);
  const [limit, setLimit] = React.useState("0.25");

  if (isLoading || !data) return null;
  const helper = data.roles.find((role) => role.role === "helper");

  if (helper?.profile) {
    return (
      <p
        data-testid="helper-setup-done"
        className="max-w-prose pl-12 text-xs text-foreground"
      >
        {t(I18nKey.INTELLIGENT_UI$HELPER_SUMMARY, {
          profile: helper.profile,
          today: formatCost(data.helper.today_cost) ?? "$0",
          limit: formatCost(data.helper.daily_limit),
        })}{" "}
        <NavigationLink
          to="/settings/model-roles"
          className="text-link hover:underline"
        >
          {t(I18nKey.SETTINGS$NAV_MODEL_ROLES)}
        </NavigationLink>
      </p>
    );
  }

  const choice = picked ?? data.choices[0]?.profile ?? null;
  const save = () => {
    if (!choice) return;
    update.mutate(
      {
        helper: choice,
        helper_daily_limit: Math.max(0, Number(limit) || 0),
      },
      {
        onError: (error) =>
          displayApiErrorToast(error, t(I18nKey.INTELLIGENT_UI$UPDATE_FAILED)),
      },
    );
  };

  return (
    <div
      data-testid="helper-setup"
      className="ml-12 flex max-w-2xl flex-col gap-3 rounded-lg border border-border bg-base-secondary p-4"
    >
      <div>
        <p className="text-sm font-medium text-foreground">
          {t(I18nKey.INTELLIGENT_UI$SETUP_TITLE)}
        </p>
        <p className="text-xs text-muted">
          {t(I18nKey.INTELLIGENT_UI$SETUP_HINT)}
        </p>
      </div>
      {data.choices.length === 0 ? (
        <p className="text-xs text-muted">
          {t(I18nKey.INTELLIGENT_UI$NO_PROFILES)}{" "}
          <NavigationLink to="/settings" className="text-link hover:underline">
            {t(I18nKey.SETTINGS$MANAGE_LLM_PROFILES)}
          </NavigationLink>
        </p>
      ) : (
        <ul className="grid grid-cols-1 gap-2 sm:grid-cols-2" role="radiogroup">
          {data.choices.map((option) => (
            <li key={option.profile}>
              <button
                type="button"
                role="radio"
                aria-checked={option.profile === choice}
                data-testid={`helper-choice-${option.profile}`}
                onClick={() => setPicked(option.profile)}
                className={cn(
                  "w-full rounded-md border px-3 py-2 text-left text-xs",
                  option.profile === choice
                    ? "border-foreground ring-1 ring-foreground"
                    : "border-border hover:border-foreground",
                )}
              >
                <span className="block text-sm font-medium text-foreground">
                  {option.profile}
                </span>
                <span className="text-muted">
                  {option.model} ·{" "}
                  {option.cost_per_use === null
                    ? t(I18nKey.INTELLIGENT_UI$PRICE_UNKNOWN)
                    : t(I18nKey.INTELLIGENT_UI$PER_USE, {
                        cost: formatCost(option.cost_per_use),
                      })}
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}
      <label className="flex items-center gap-3 text-xs text-muted">
        {t(I18nKey.INTELLIGENT_UI$DAILY_LIMIT)}
        <input
          data-testid="helper-daily-limit"
          type="number"
          min={0}
          step={0.05}
          value={limit}
          onChange={(event) => setLimit(event.target.value)}
          className="w-24 rounded-md border border-border bg-background px-2 py-1 text-sm text-foreground"
        />
      </label>
      <div>
        <BrandButton
          testId="helper-setup-save"
          variant="primary"
          type="button"
          isDisabled={!choice || update.isPending}
          onClick={save}
        >
          {t(I18nKey.INTELLIGENT_UI$USE_MODEL, { profile: choice ?? "" })}
        </BrandButton>
      </div>
    </div>
  );
}
