import React from "react";
import { useTranslation } from "react-i18next";
import type {
  Invite,
  Member,
  MemberRole,
} from "#/api/members-service/members-service.types";
import { isAuthRefusal } from "#/api/members-service/members-service.api";
import { BrandButton } from "#/components/features/settings/brand-button";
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
  useMemberInvites,
  useMembers,
  useMemberSession,
} from "#/hooks/query/use-members";
import { I18nKey } from "#/i18n/declaration";
import { Typography } from "#/ui/typography";
import { extensionModuleEmptyStateClassName } from "#/utils/extension-module-card-classes";
import {
  settingsListScrollContainerClassName,
  settingsListTableHeadClassName,
  settingsListTableHeaderCellClassName,
} from "#/utils/settings-list-classes";
import { cn } from "#/utils/utils";

export const handle = { hideTitle: true };

/** The Canvas host's own sign-in page (scripts/canvas-auth). */
const SIGN_IN_PATH = "/auth/sign-in";
const MEMBERS_POLL_MS = 30_000;

function LoadFailed({
  testId,
  onRetry,
}: {
  testId: string;
  onRetry: () => void;
}) {
  const { t } = useTranslation("openhands");
  return (
    <div className="flex items-center gap-3">
      <p
        role="alert"
        data-testid={testId}
        className="text-sm text-status-error"
      >
        {t(I18nKey.MEMBERS$LOAD_FAILED)}
      </p>
      <BrandButton type="button" variant="secondary" onClick={onRetry}>
        {t(I18nKey.BUTTON$RETRY)}
      </BrandButton>
    </div>
  );
}

type PendingConfirmation =
  | { kind: "disable"; member: Member }
  | { kind: "sign-out"; member: Member }
  | { kind: "revoke-invite"; invite: Invite };

/**
 * Members of this Canvas: everyone who can sign in, their access, and
 * whether they are signed in now. Write members also change access, disable
 * people, sign them out everywhere, and invite new people. Read members (and
 * Guest) see who is in and with which access, nothing more: the host sends
 * them no sign-in state, logins or emails. There are no owners: any write
 * member can manage any member, including other write members.
 *
 * When the host refuses a read (the session ended, or the role was lowered
 * elsewhere), the page hides what it loaded under the old session at once
 * and asks who is signed in again (useMembers).
 */
export function MembersSettingsScreen() {
  const { t } = useTranslation("openhands");
  // Checked as often as the list, so a role lowered or a session ended
  // elsewhere takes the controls away within one poll.
  const session = useMemberSession({ refetchInterval: MEMBERS_POLL_MS });
  const me = session.data?.member ?? null;
  const isLoadingMe = session.isLoading;
  const canManage = me?.role === "write";
  const members = useMembers(!!me);
  const invites = useMemberInvites(canManage);
  const updateMember = useUpdateMember();
  const revokeSessions = useRevokeMemberSessions();
  const revokeInvite = useRevokeInvite();
  const [confirmation, setConfirmation] =
    React.useState<PendingConfirmation | null>(null);

  const changeRole = (member: Member, role: MemberRole) =>
    updateMember.mutate({ id: member.id, update: { role } });

  const enable = (member: Member) =>
    updateMember.mutate({ id: member.id, update: { status: "active" } });

  const confirm = () => {
    if (!confirmation) return;
    // A refusal is toasted with the host's own reason (the query client's
    // mutation error handler), e.g. that the last write member must stay.
    const done = { onSettled: () => setConfirmation(null) };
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
    let body: React.ReactNode;
    if (session.isError) {
      // The host did not answer: an outage, not "no sign-in" or "signed out".
      body = (
        <LoadFailed
          testId="members-unavailable"
          onRetry={() => void session.refetch()}
        />
      );
    } else if (session.data?.signInAvailable) {
      body = (
        <div
          data-testid="members-signed-out"
          className={extensionModuleEmptyStateClassName}
        >
          <p className="text-sm text-muted">{t(I18nKey.MEMBERS$SIGNED_OUT)}</p>
          <a href={SIGN_IN_PATH} className="text-sm text-content-2 underline">
            {t(I18nKey.MEMBERS$SIGN_IN)}
          </a>
        </div>
      );
    } else {
      body = (
        <div
          data-testid="members-not-available"
          className={extensionModuleEmptyStateClassName}
        >
          <p className="text-sm text-muted">
            {t(I18nKey.MEMBERS$NOT_AVAILABLE)}
          </p>
        </div>
      );
    }
    return (
      <div
        data-testid="members-settings-screen"
        className="flex flex-col gap-6"
      >
        {header}
        {body}
      </div>
    );
  }

  // What the host refused under the current session is not shown, even if
  // an earlier fetch loaded it; the session is being checked again.
  const memberRows = isAuthRefusal(members.error) ? undefined : members.data;
  const pendingInvites =
    canManage && !isAuthRefusal(invites.error) ? invites.data : undefined;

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

      {members.isError && !isAuthRefusal(members.error) ? (
        <LoadFailed
          testId="members-load-failed"
          onRetry={() => void members.refetch()}
        />
      ) : null}

      {memberRows ? (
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
              {memberRows.map((member) => (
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
          {pendingInvites ? (
            <InviteList
              invites={pendingInvites}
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
