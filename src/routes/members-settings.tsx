import React from "react";
import { useTranslation } from "react-i18next";
import type {
  Invite,
  Member,
  MemberRole,
} from "#/api/members-service/members-service.types";
import { MembersServiceError } from "#/api/members-service/members-service.api";
import { InviteForm } from "#/components/features/settings/members-settings/invite-form";
import {
  InviteList,
  inviteWho,
} from "#/components/features/settings/members-settings/invite-list";
import { MemberListItem } from "#/components/features/settings/members-settings/member-list-item";
import { SecretListItemSkeleton } from "#/components/features/settings/secrets-settings/secret-list-item";
import { ConfirmationModal } from "#/components/shared/modals/confirmation-modal";
import {
  useRevokeInvite,
  useRevokeMemberSessions,
  useUpdateMember,
} from "#/hooks/mutation/use-members-mutations";
import {
  useCurrentMember,
  useMemberInvites,
  useMembers,
} from "#/hooks/query/use-members";
import { I18nKey } from "#/i18n/declaration";
import { Typography } from "#/ui/typography";
import { displayErrorToast } from "#/utils/custom-toast-handlers";
import { extensionModuleEmptyStateClassName } from "#/utils/extension-module-card-classes";
import {
  settingsListScrollContainerClassName,
  settingsListTableHeadClassName,
  settingsListTableHeaderCellClassName,
} from "#/utils/settings-list-classes";
import { cn } from "#/utils/utils";

export const handle = { hideTitle: true };

type PendingConfirmation =
  | { kind: "disable"; member: Member }
  | { kind: "sign-out"; member: Member }
  | { kind: "revoke-invite"; invite: Invite };

/**
 * Members of this Canvas: everyone who can sign in, their access, and
 * whether they are signed in now. Write members also change access, disable
 * people, sign them out everywhere, and invite new people. Read members (and
 * Guest) see who is in and with which access, nothing more: the host sends
 * them no sign-in state, logins or emails. There are no owners: any write member can manage
 * any member, including other write members.
 */
export function MembersSettingsScreen() {
  const { t } = useTranslation("openhands");
  const { data: me, isLoading: isLoadingMe } = useCurrentMember();
  const canManage = me?.role === "write";
  const members = useMembers(!!me);
  const invites = useMemberInvites(canManage);
  const updateMember = useUpdateMember();
  const revokeSessions = useRevokeMemberSessions();
  const revokeInvite = useRevokeInvite();
  const [confirmation, setConfirmation] =
    React.useState<PendingConfirmation | null>(null);

  const showError = (error: unknown) => {
    if (error instanceof MembersServiceError && error.code === "last_writer") {
      displayErrorToast(t(I18nKey.MEMBERS$LAST_WRITER));
      return;
    }
    displayErrorToast(error instanceof Error ? error.message : null);
  };

  const changeRole = (member: Member, role: MemberRole) =>
    updateMember.mutate(
      { id: member.id, update: { role } },
      { onError: showError },
    );

  const enable = (member: Member) =>
    updateMember.mutate(
      { id: member.id, update: { status: "active" } },
      { onError: showError },
    );

  const confirm = () => {
    if (!confirmation) return;
    const done = { onSettled: () => setConfirmation(null), onError: showError };
    if (confirmation.kind === "disable") {
      updateMember.mutate(
        { id: confirmation.member.id, update: { status: "disabled" } },
        done,
      );
    } else if (confirmation.kind === "sign-out") {
      revokeSessions.mutate(confirmation.member.id, done);
    } else {
      revokeInvite.mutate(confirmation.invite.id, done);
    }
  };

  const isBusy =
    updateMember.isPending ||
    revokeSessions.isPending ||
    revokeInvite.isPending;

  let confirmationText = "";
  if (confirmation?.kind === "disable") {
    confirmationText = t(I18nKey.MEMBERS$CONFIRM_DISABLE, {
      name: confirmation.member.display_name,
    });
  } else if (confirmation?.kind === "sign-out") {
    confirmationText = t(I18nKey.MEMBERS$CONFIRM_SIGN_OUT, {
      name: confirmation.member.display_name,
    });
  } else if (confirmation?.kind === "revoke-invite") {
    confirmationText = t(I18nKey.MEMBERS$CONFIRM_REVOKE_INVITE, {
      who: inviteWho(confirmation.invite),
    });
  }

  const header = (
    <div className="min-w-0 space-y-1">
      <Typography.H2>{t(I18nKey.SETTINGS$NAV_MEMBERS)}</Typography.H2>
      <p
        data-testid="settings-page-subtitle"
        className="text-sm leading-5 text-tertiary-light"
      >
        {t(I18nKey.SETTINGS$PAGE_MEMBERS_SUBLINE)}
      </p>
    </div>
  );

  if (!isLoadingMe && !me) {
    return (
      <div
        data-testid="members-settings-screen"
        className="flex flex-col gap-6"
      >
        {header}
        <div
          data-testid="members-not-available"
          className={extensionModuleEmptyStateClassName}
        >
          <p className="text-sm text-muted">
            {t(I18nKey.MEMBERS$NOT_AVAILABLE)}
          </p>
        </div>
      </div>
    );
  }

  return (
    <div data-testid="members-settings-screen" className="flex flex-col gap-6">
      {header}

      {me && !canManage ? (
        <p data-testid="members-read-only-note" className="text-sm text-muted">
          {t(I18nKey.MEMBERS$READ_ONLY_NOTE)}
        </p>
      ) : null}

      {isLoadingMe || members.isLoading ? (
        <ul>
          <SecretListItemSkeleton />
          <SecretListItemSkeleton />
          <SecretListItemSkeleton />
        </ul>
      ) : null}

      {members.isError ? (
        <p role="alert" className="text-sm text-status-error">
          {t(I18nKey.MEMBERS$LOAD_FAILED)}
        </p>
      ) : null}

      {members.data ? (
        <div className={settingsListScrollContainerClassName}>
          <table
            data-testid="members-table"
            className="w-full min-w-full table-fixed"
          >
            <thead className={settingsListTableHeadClassName}>
              <tr>
                <th
                  className={cn(settingsListTableHeaderCellClassName, "w-1/2")}
                >
                  {t(I18nKey.MEMBERS$COLUMN_MEMBER)}
                </th>
                <th className={settingsListTableHeaderCellClassName}>
                  {t(I18nKey.MEMBERS$COLUMN_ROLE)}
                </th>
                {canManage ? (
                  <th className={settingsListTableHeaderCellClassName}>
                    {t(I18nKey.MEMBERS$COLUMN_STATUS)}
                  </th>
                ) : null}
                {canManage ? (
                  <th
                    className={cn(
                      settingsListTableHeaderCellClassName,
                      "text-right",
                    )}
                  >
                    {t(I18nKey.SETTINGS$ACTIONS)}
                  </th>
                ) : null}
              </tr>
            </thead>
            <tbody>
              {members.data.map((member) => (
                <MemberListItem
                  key={member.id}
                  member={member}
                  isSelf={member.id === me?.id}
                  canManage={canManage}
                  isBusy={isBusy}
                  onChangeRole={(role) => changeRole(member, role)}
                  onDisable={() => setConfirmation({ kind: "disable", member })}
                  onEnable={() => enable(member)}
                  onSignOutEverywhere={() =>
                    setConfirmation({ kind: "sign-out", member })
                  }
                />
              ))}
            </tbody>
          </table>
        </div>
      ) : null}

      {canManage ? (
        <>
          <InviteForm />
          {invites.data ? (
            <InviteList
              invites={invites.data}
              onRevoke={(invite) =>
                setConfirmation({ kind: "revoke-invite", invite })
              }
            />
          ) : null}
        </>
      ) : null}

      {confirmation ? (
        <ConfirmationModal
          text={confirmationText}
          onConfirm={confirm}
          onCancel={() => setConfirmation(null)}
          isConfirming={isBusy}
        />
      ) : null}
    </div>
  );
}

export default MembersSettingsScreen;
