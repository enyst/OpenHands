import React from "react";
import { useTranslation } from "react-i18next";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { ModalBackdrop } from "#/components/shared/modals/modal-backdrop";
import {
  MODAL_MAX_WIDTH_VIEWPORT,
  ModalBody,
} from "#/components/shared/modals/modal-body";
import { ConfirmationModal } from "#/components/shared/modals/confirmation-modal";
import { BrandButton } from "#/components/features/settings/brand-button";
import { I18nKey } from "#/i18n/declaration";
import ProjectsService, {
  isArchivedProject,
  supportsProjectEndings,
  type Project,
} from "#/api/projects-service/projects-service.api";
import { useActiveBackend } from "#/contexts/active-backend-context";
import {
  projectsQueryRoot,
  useProjectConversations,
} from "#/hooks/query/use-projects";
import { displayApiErrorToast } from "#/utils/custom-toast-handlers";
import {
  formControlFieldClassName,
  formControlMultilineFieldClassName,
} from "#/utils/form-control-classes";
import { cn } from "#/utils/utils";

/** The two ways a project ends: archived to read, or deleted. */
export type ProjectEnding = "archive" | "delete";

interface EditProjectModalProps {
  project: Project;
  onClose: () => void;
  /** After the project was archived or deleted. */
  onEnded: (ending: ProjectEnding) => void;
  /** Open straight on that confirmation; cancelling it closes. */
  confirming?: ProjectEnding;
}

/** Rename a project, change its goal, archive it or delete it. */
export function EditProjectModal({
  project,
  onClose,
  onEnded,
  confirming: confirmingAtOpen,
}: EditProjectModalProps) {
  const { t } = useTranslation("openhands");
  const queryClient = useQueryClient();
  const { backend } = useActiveBackend();
  const [name, setName] = React.useState(project.name);
  const [goal, setGoal] = React.useState(project.description);
  const [confirming, setConfirming] = React.useState(confirmingAtOpen);
  const { data: board } = useProjectConversations(project.id);
  const count = board
    ? board.conversations.length + (board.coordinator ? 1 : 0)
    : null;
  const refresh = () =>
    queryClient.invalidateQueries({ queryKey: projectsQueryRoot(backend) });
  // Archiving or deleting changes the project's conversations too: their
  // cached details still name the project until they are read again.
  const refreshConversations = () =>
    Promise.all([
      queryClient.invalidateQueries({ queryKey: ["user", "conversations"] }),
      queryClient.invalidateQueries({ queryKey: ["user", "conversation"] }),
    ]);
  const cancelConfirmation = () =>
    confirmingAtOpen ? onClose() : setConfirming(undefined);

  const save = useMutation({
    mutationFn: () =>
      ProjectsService.updateProject(project.id, {
        name: name.trim(),
        description: goal.trim(),
      }),
    meta: { disableToast: true },
    onSuccess: () => {
      refresh();
      onClose();
    },
    onError: (error) =>
      displayApiErrorToast(error, t(I18nKey.PROJECTS$UPDATE_FAILED)),
  });
  // An older server can't archive, and its Delete keeps the conversations.
  const endings = supportsProjectEndings(project);
  const end = useMutation({
    mutationFn: async (ending: ProjectEnding) => {
      if (ending === "archive")
        await ProjectsService.archiveProject(project.id);
      // Consent to delete the conversations only when the confirmation
      // said they go.
      else
        await ProjectsService.deleteProject(project.id, {
          withConversations: endings,
        });
      return ending;
    },
    meta: { disableToast: true },
    onSuccess: async (ending) => {
      await Promise.all([refresh(), refreshConversations()]);
      onEnded(ending);
    },
    onError: (error) => {
      cancelConfirmation();
      displayApiErrorToast(error, t(I18nKey.PROJECTS$UPDATE_FAILED));
    },
  });

  const busy = save.isPending || end.isPending;
  // An archived project is read-only: no rename, no new goal.
  const archived = isArchivedProject(project);
  const canSave = name.trim().length > 0 && !busy && !archived;
  if (confirming) {
    const deleting = confirming === "delete";
    return (
      <ConfirmationModal
        text={t(
          deleting
            ? endings
              ? I18nKey.PROJECTS$DELETE_CONFIRM
              : I18nKey.PROJECTS$DELETE_KEEPS_CONVERSATIONS_CONFIRM
            : I18nKey.PROJECTS$ARCHIVE_CONFIRM,
          { name: project.name, count: count ?? "…" },
        )}
        confirmText={t(
          deleting ? I18nKey.BUTTON$DELETE : I18nKey.ACTION$CONFIRM_ARCHIVE,
        )}
        isConfirming={end.isPending}
        onCancel={cancelConfirmation}
        onConfirm={() => end.mutate(confirming)}
      />
    );
  }

  return (
    <ModalBackdrop onClose={onClose} aria-label={t(I18nKey.PROJECTS$EDIT)}>
      <ModalBody
        width="md"
        testID="edit-project-modal"
        className={cn("items-stretch", MODAL_MAX_WIDTH_VIEWPORT)}
      >
        <form
          className="flex flex-col gap-4"
          onSubmit={(event) => {
            event.preventDefault();
            if (canSave) save.mutate();
          }}
        >
          <h2 className="text-lg font-medium text-foreground">
            {t(I18nKey.PROJECTS$EDIT)}
          </h2>
          <label className="flex flex-col gap-1.5 text-sm text-foreground">
            {t(I18nKey.PROJECTS$NAME)}
            <input
              data-testid="edit-project-name"
              className={formControlFieldClassName}
              value={name}
              maxLength={256}
              required
              readOnly={archived}
              onChange={(event) => setName(event.target.value)}
            />
          </label>
          <label className="flex flex-col gap-1.5 text-sm text-foreground">
            {t(I18nKey.PROJECTS$GOAL)}
            <textarea
              data-testid="edit-project-goal"
              className={cn(
                formControlMultilineFieldClassName,
                "min-h-24 px-3 py-2 text-sm text-contrast",
              )}
              value={goal}
              maxLength={4096}
              readOnly={archived}
              onChange={(event) => setGoal(event.target.value)}
            />
          </label>
          <div className="flex flex-wrap justify-between gap-2">
            <span className="flex gap-2">
              {archived || !endings ? null : (
                <BrandButton
                  testId="edit-project-archive"
                  type="button"
                  variant="secondary"
                  isDisabled={busy}
                  onClick={() => setConfirming("archive")}
                >
                  {t(I18nKey.PROJECTS$ARCHIVE)}
                </BrandButton>
              )}
              <BrandButton
                testId="edit-project-delete"
                type="button"
                variant="danger"
                isDisabled={busy}
                onClick={() => setConfirming("delete")}
              >
                {t(I18nKey.PROJECTS$DELETE)}
              </BrandButton>
            </span>
            <span className="flex gap-2">
              <BrandButton type="button" variant="secondary" onClick={onClose}>
                {t(I18nKey.BUTTON$CANCEL)}
              </BrandButton>
              {archived ? null : (
                <BrandButton
                  testId="edit-project-save"
                  type="submit"
                  variant="primary"
                  isDisabled={!canSave}
                  aria-busy={save.isPending}
                >
                  {t(I18nKey.BUTTON$SAVE)}
                </BrandButton>
              )}
            </span>
          </div>
        </form>
      </ModalBody>
    </ModalBackdrop>
  );
}
