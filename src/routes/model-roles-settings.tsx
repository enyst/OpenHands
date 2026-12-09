import React from "react";
import { useTranslation } from "react-i18next";
import { BrandButton } from "#/components/features/settings/brand-button";
import { SettingsDropdownInput } from "#/components/features/settings/settings-dropdown-input";
import { NavigationLink } from "#/components/shared/navigation-link";
import { I18nKey } from "#/i18n/declaration";
import {
  useIntelligentUi,
  useModelRoles,
  useTestHelper,
  useUpdateModelRoles,
} from "#/hooks/query/use-model-roles";
import {
  formatCost,
  type ModelRoleInfo,
  type ModelRoleName,
  type ModelRoleStatus,
} from "#/api/model-roles-service/model-roles-service.api";
import {
  displayApiErrorToast,
  displayErrorToast,
  displaySuccessToast,
} from "#/utils/custom-toast-handlers";
import { cn } from "#/utils/utils";

const NONE = "__none__";

const ROLE_LABELS: Record<ModelRoleName, [I18nKey, I18nKey]> = {
  helper: [
    I18nKey.INTELLIGENT_UI$ROLE_HELPER,
    I18nKey.INTELLIGENT_UI$ROLE_HELPER_USE,
  ],
  decisions: [
    I18nKey.INTELLIGENT_UI$ROLE_DECISIONS,
    I18nKey.INTELLIGENT_UI$ROLE_DECISIONS_USE,
  ],
  oracle: [
    I18nKey.INTELLIGENT_UI$ROLE_ORACLE,
    I18nKey.INTELLIGENT_UI$ROLE_ORACLE_USE,
  ],
};

const STATUS_LABELS: Record<ModelRoleStatus, I18nKey> = {
  off: I18nKey.INTELLIGENT_UI$STATUS_OFF,
  default: I18nKey.INTELLIGENT_UI$STATUS_DEFAULT,
  ready: I18nKey.INTELLIGENT_UI$STATUS_READY,
  missing: I18nKey.INTELLIGENT_UI$STATUS_MISSING,
  paused: I18nKey.INTELLIGENT_UI$STATUS_PAUSED,
  failing: I18nKey.INTELLIGENT_UI$STATUS_FAILING,
};

function StatusPill({ status }: { status: ModelRoleStatus }) {
  const { t } = useTranslation("openhands");
  return (
    <span
      data-testid="model-role-status"
      data-status={status}
      className={cn(
        "rounded-full px-2 py-0.5 text-xs",
        status === "ready" && "bg-success/15 text-success",
        (status === "paused" || status === "missing") &&
          "bg-warning/15 text-warning",
        status === "failing" && "bg-danger/15 text-danger",
        (status === "off" || status === "default") &&
          "bg-surface-deep text-muted",
      )}
    >
      {t(STATUS_LABELS[status])}
    </span>
  );
}

/**
 * Settings › Model roles: the side models of the intelligent interface. Each
 * role points at one of the user's saved LLM profiles, picked from a list, so
 * nobody needs to know a profile's conventional name.
 */
function ModelRolesSettingsScreen() {
  const { t } = useTranslation("openhands");
  const enabled = useIntelligentUi();
  const { data, isLoading } = useModelRoles();
  const update = useUpdateModelRoles();
  const test = useTestHelper();
  const [limit, setLimit] = React.useState<string | null>(null);

  if (!enabled) {
    return (
      <p data-testid="model-roles-off" className="text-sm text-muted">
        {t(I18nKey.INTELLIGENT_UI$TURN_ON_FIRST)}{" "}
        <NavigationLink
          to="/settings/experimental"
          className="text-link hover:underline"
        >
          {t(I18nKey.SETTINGS$NAV_EXPERIMENTAL)}
        </NavigationLink>
      </p>
    );
  }
  if (isLoading || !data) return null;

  const save = (change: Parameters<typeof update.mutate>[0]) =>
    update.mutate(change, {
      onError: (error) =>
        displayApiErrorToast(error, t(I18nKey.INTELLIGENT_UI$UPDATE_FAILED)),
    });

  const options = (role: ModelRoleInfo) => [
    {
      key: NONE,
      label: t(
        role.role === "decisions"
          ? I18nKey.INTELLIGENT_UI$OPTION_DEFAULT_JUDGE
          : I18nKey.INTELLIGENT_UI$OPTION_OFF,
      ),
    },
    ...data.choices.map((choice) => ({
      key: choice.profile,
      label: `${choice.profile} · ${choice.model}`,
    })),
  ];

  const helper = data.roles.find((role) => role.role === "helper");
  const spend = data.helper;

  return (
    <div
      data-testid="model-roles-screen"
      className="flex max-w-3xl flex-col gap-6"
    >
      <p className="text-sm text-muted">
        {t(I18nKey.INTELLIGENT_UI$PAGE_INTRO)}
      </p>

      {helper?.status === "paused" ? (
        <p
          data-testid="helper-paused"
          className="rounded-md border border-warning/60 bg-warning/10 px-3 py-2 text-sm text-warning"
        >
          {t(I18nKey.INTELLIGENT_UI$PAUSED_BANNER, {
            limit: formatCost(spend.daily_limit),
          })}
        </p>
      ) : null}
      {helper?.status === "failing" ? (
        <div
          data-testid="helper-failing"
          className="flex flex-wrap items-center gap-3 rounded-md border border-danger/60 bg-danger/10 px-3 py-2 text-sm text-danger"
        >
          <span className="flex-1">
            {t(I18nKey.INTELLIGENT_UI$FAILING_BANNER, {
              error: spend.last_error ?? "",
            })}
          </span>
          <BrandButton
            testId="helper-test-again"
            variant="secondary"
            type="button"
            isDisabled={test.isPending}
            onClick={() =>
              test.mutate(undefined, {
                onSuccess: ({ ok }) =>
                  ok
                    ? displaySuccessToast(t(I18nKey.INTELLIGENT_UI$TEST_OK))
                    : displayErrorToast(t(I18nKey.INTELLIGENT_UI$TEST_FAILED)),
              })
            }
          >
            {t(I18nKey.INTELLIGENT_UI$TEST_AGAIN)}
          </BrandButton>
        </div>
      ) : null}

      <ul className="flex flex-col divide-y divide-border border-y border-border">
        {data.roles.map((role) => {
          const [label, use] = ROLE_LABELS[role.role];
          return (
            <li
              key={role.role}
              data-testid={`model-role-${role.role}`}
              className="flex flex-col gap-3 py-4 md:flex-row md:items-start md:justify-between"
            >
              <div className="flex min-w-0 flex-1 flex-col gap-1">
                <span className="flex items-center gap-2 text-sm font-medium text-foreground">
                  {label && t(label)} <StatusPill status={role.status} />
                </span>
                <span className="text-xs text-muted">{t(use)}</span>
                {role.cost_per_use !== null ? (
                  <span className="text-xs text-muted">
                    {t(I18nKey.INTELLIGENT_UI$PER_USE, {
                      cost: formatCost(role.cost_per_use),
                    })}
                  </span>
                ) : null}
              </div>
              <SettingsDropdownInput
                wrapperClassName="md:w-72"
                testId={`model-role-input-${role.role}`}
                name={`model-role-input-${role.role}`}
                ariaLabel={t(label)}
                items={options(role)}
                selectedKey={role.profile ?? NONE}
                isDisabled={update.isPending}
                onSelectionChange={(key) => {
                  const value = key?.toString();
                  if (!value) return;
                  const profile = value === NONE ? null : value;
                  if (profile !== role.profile) save({ [role.role]: profile });
                }}
              />
            </li>
          );
        })}
      </ul>

      <div className="flex flex-col gap-2" data-testid="helper-spend">
        <span className="text-sm text-foreground">
          {t(I18nKey.INTELLIGENT_UI$SPEND, {
            today: formatCost(spend.today_cost) ?? "$0",
            limit: formatCost(spend.daily_limit),
            uses: spend.week_uses,
            week: formatCost(spend.week_cost) ?? "$0",
          })}
        </span>
        <progress
          data-testid="helper-spend-meter"
          className="h-1.5 w-64 accent-foreground"
          max={spend.daily_limit || 1}
          value={Math.min(spend.today_cost, spend.daily_limit || 1)}
        />
        <label className="flex items-center gap-3 text-xs text-muted">
          {t(I18nKey.INTELLIGENT_UI$DAILY_LIMIT)}
          <input
            data-testid="model-roles-daily-limit"
            type="number"
            min={0}
            step={0.05}
            value={limit ?? String(spend.daily_limit)}
            onChange={(event) => setLimit(event.target.value)}
            onBlur={() => {
              if (limit === null) return;
              const value = Math.max(0, Number(limit) || 0);
              setLimit(null);
              if (value !== spend.daily_limit)
                save({ helper_daily_limit: value });
            }}
            className="w-24 rounded-md border border-border bg-background px-2 py-1 text-sm text-foreground"
          />
        </label>
      </div>
    </div>
  );
}

export default ModelRolesSettingsScreen;
