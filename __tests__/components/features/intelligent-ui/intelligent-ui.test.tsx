import { afterEach, describe, expect, it, vi } from "vitest";
import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { renderWithProviders } from "test-utils";
import ExperimentalSettingsScreen from "#/routes/experimental-settings";
import ModelRolesSettingsScreen from "#/routes/model-roles-settings";
import { SuggestedReplies } from "#/components/features/intelligent-ui/suggested-replies";
import { ProjectBoard } from "#/components/features/projects/project-board";
import { experimentalFeaturesService } from "#/api/experimental-features-service/experimental-features-service.api";
import {
  modelRolesService,
  type ModelRoleInfo,
  type ModelRolesResponse,
} from "#/api/model-roles-service/model-roles-service.api";
import { PROJECT_ID, RETRY, member } from "../projects/project-fixtures";

vi.mock("#/contexts/active-backend-context", () => ({
  useActiveBackend: () => ({
    backend: { id: "local-1", kind: "local" },
    orgId: null,
  }),
}));

const feature = (enabled: boolean) => ({
  key: "intelligent_ui",
  label: "Intelligent interface",
  description: "A small helper model does little things for you.",
  enabled,
});

const role = (
  name: ModelRoleInfo["role"],
  extra: Partial<ModelRoleInfo> = {},
): ModelRoleInfo => ({
  role: name,
  profile: null,
  model: null,
  status: name === "decisions" ? "default" : "off",
  cost_per_use: null,
  ...extra,
});

const roles = (
  helper: Partial<ModelRoleInfo> = {},
  spend: Partial<ModelRolesResponse["helper"]> = {},
): ModelRolesResponse => ({
  roles: [role("helper", helper), role("decisions"), role("oracle")],
  helper: {
    daily_limit: 0.25,
    today_cost: 0,
    today_uses: 0,
    week_cost: 0,
    week_uses: 0,
    last_ok_at: null,
    last_error: null,
    last_error_at: null,
    ...spend,
  },
  choices: [
    { profile: "small", model: "deepseek/deepseek-chat", cost_per_use: 0.0003 },
    { profile: "big", model: "anthropic/claude-opus-4-5", cost_per_use: 0.02 },
  ],
});

const turnOn = (enabled = true) =>
  vi
    .spyOn(experimentalFeaturesService, "listExperimentalFeatures")
    .mockResolvedValue([feature(enabled)]);

describe("Intelligent interface", () => {
  afterEach(() => vi.restoreAllMocks());

  it("asks for a helper model once turned on, cheapest first, and saves it", async () => {
    turnOn();
    vi.spyOn(modelRolesService, "getModelRoles").mockResolvedValue(roles());
    const update = vi
      .spyOn(modelRolesService, "updateModelRoles")
      .mockResolvedValue(
        roles({
          profile: "big",
          model: "anthropic/claude-opus-4-5",
          status: "ready",
        }),
      );
    const user = userEvent.setup();

    renderWithProviders(<ExperimentalSettingsScreen />);

    const choices = await screen.findAllByRole("radio");
    expect(choices.map((c) => c.getAttribute("data-testid"))).toEqual([
      "helper-choice-small",
      "helper-choice-big",
    ]);
    expect(choices[0]).toHaveAttribute("aria-checked", "true");

    await user.click(screen.getByTestId("helper-choice-big"));
    await user.clear(screen.getByTestId("helper-daily-limit"));
    await user.type(screen.getByTestId("helper-daily-limit"), "0.5");
    await user.click(screen.getByTestId("helper-setup-save"));

    expect(update).toHaveBeenCalledWith({
      helper: "big",
      helper_daily_limit: 0.5,
    });
    expect(await screen.findByTestId("helper-setup-done")).toBeInTheDocument();
  });

  it("reads no model roles while the feature is off", async () => {
    turnOn(false);
    const get = vi.spyOn(modelRolesService, "getModelRoles");

    renderWithProviders(<ExperimentalSettingsScreen />);

    await screen.findByTestId("experimental-switch-intelligent_ui");
    expect(screen.queryByTestId("helper-setup")).not.toBeInTheDocument();
    expect(get).not.toHaveBeenCalled();
  });

  it("says when the niceties are paused for the day", async () => {
    turnOn();
    vi.spyOn(modelRolesService, "getModelRoles").mockResolvedValue(
      roles(
        { profile: "small", model: "deepseek/deepseek-chat", status: "paused" },
        { today_cost: 0.25 },
      ),
    );

    renderWithProviders(<ModelRolesSettingsScreen />);

    expect(await screen.findByTestId("helper-paused")).toBeInTheDocument();
    expect(screen.queryByTestId("helper-failing")).not.toBeInTheDocument();
  });

  it("shows why the helper fails and tests it again", async () => {
    turnOn();
    const failing = roles(
      { profile: "small", model: "deepseek/deepseek-chat", status: "failing" },
      { last_error: "AuthenticationError: 401 invalid key" },
    );
    vi.spyOn(modelRolesService, "getModelRoles").mockResolvedValue(failing);
    const test = vi.spyOn(modelRolesService, "testHelper").mockResolvedValue({
      ok: true,
      roles: roles({ profile: "small", status: "ready" }),
    });
    const user = userEvent.setup();

    renderWithProviders(<ModelRolesSettingsScreen />);

    await user.click(await screen.findByTestId("helper-test-again"));

    expect(test).toHaveBeenCalled();
    await waitFor(() =>
      expect(screen.queryByTestId("helper-failing")).not.toBeInTheDocument(),
    );
  });

  it("puts a suggested reply in the composer, only while the agent waits", async () => {
    turnOn();
    const suggest = vi
      .spyOn(modelRolesService, "suggestedReplies")
      .mockResolvedValue({
        replies: ["Ship it", "Show me the diff"],
        for_event_id: "e1",
        profile: "small",
        model: "deepseek/deepseek-chat",
        cost_per_use: 0.0002,
      });
    const onPick = vi.fn();
    const user = userEvent.setup();

    const { rerender } = renderWithProviders(
      <SuggestedReplies
        conversationId="c1"
        lastEventId="e1"
        waiting={false}
        onPick={onPick}
      />,
    );
    expect(suggest).not.toHaveBeenCalled();

    rerender(
      <SuggestedReplies
        conversationId="c1"
        lastEventId="e1"
        waiting
        onPick={onPick}
      />,
    );
    const chips = await screen.findAllByTestId("suggested-reply");
    expect(chips.map((c) => c.textContent)).toEqual([
      "✦Ship it",
      "✦Show me the diff",
    ]);
    // The mark says who made the replies (the key stands for its text here).
    expect(screen.getAllByTestId("helper-mark")[0]).toHaveAttribute(
      "title",
      "INTELLIGENT_UI$MADE_BY",
    );

    await user.click(chips[1]);
    expect(onPick).toHaveBeenCalledWith("Show me the diff");
  });

  it("shows the helper's summary on a board card only while the helper is ready", async () => {
    turnOn(false);
    const card = {
      ...member(RETRY, "Retry flaky upload"),
      summary: "PR #12 is green and waits for your review",
    };

    const { unmount } = renderWithProviders(
      <ProjectBoard projectId={PROJECT_ID} conversations={[card]} />,
    );
    await screen.findByText("Retry flaky upload");
    expect(
      screen.queryByTestId("project-card-summary"),
    ).not.toBeInTheDocument();
    unmount();

    // On, but the helper is paused for the day: still hidden.
    vi.restoreAllMocks();
    turnOn();
    const paused = vi
      .spyOn(modelRolesService, "getModelRoles")
      .mockResolvedValue(roles({ status: "paused", profile: "small" }));
    const { unmount: unmountPaused } = renderWithProviders(
      <ProjectBoard projectId={PROJECT_ID} conversations={[card]} />,
    );
    await waitFor(() => expect(paused).toHaveBeenCalled());
    await screen.findByText("Retry flaky upload");
    expect(
      screen.queryByTestId("project-card-summary"),
    ).not.toBeInTheDocument();
    unmountPaused();

    vi.restoreAllMocks();
    turnOn();
    vi.spyOn(modelRolesService, "getModelRoles").mockResolvedValue(
      roles({ status: "ready", profile: "small" }),
    );
    renderWithProviders(
      <ProjectBoard projectId={PROJECT_ID} conversations={[card]} />,
    );
    expect(await screen.findByTestId("project-card-summary")).toHaveTextContent(
      "PR #12 is green and waits for your review",
    );
  });
});
