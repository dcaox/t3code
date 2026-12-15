import {
  EnvironmentId,
  RunId,
  ThreadId,
  ScheduledTaskId,
  type ScheduledTask,
} from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";

import type { ScheduledTaskRunThreadShell } from "../settings/scheduledTasksSettings.logic";

const state = vi.hoisted(() => ({
  allowed: true,
  toggle: vi.fn(),
  run: vi.fn(),
  tasks: [] as ScheduledTask[],
  threadShell: null as ScheduledTaskRunThreadShell | null,
}));
vi.mock(import("../../state/session"), async (importOriginal) => ({
  ...(await importOriginal()),
  useEnvironmentScope: () => state.allowed,
  readEnvironmentScope: () => state.allowed,
}));
vi.mock(import("@effect/atom-react"), async (importOriginal) => ({
  ...(await importOriginal()),
  useAtomValue: (() => state.allowed) as never,
}));
vi.mock(import("@tanstack/react-router"), async (importOriginal) => ({
  ...(await importOriginal()),
  useNavigate: () => vi.fn(),
}));
vi.mock(import("../../state/use-atom-command"), async (importOriginal) => {
  const { serverEnvironment } = await import("../../state/server");
  return {
    ...(await importOriginal()),
    useAtomCommand: ((command: unknown) =>
      command === serverEnvironment.setScheduledTaskEnabled ? state.toggle : state.run) as never,
  };
});
vi.mock(import("../../state/query"), async (importOriginal) => ({
  ...(await importOriginal()),
  useEnvironmentQuery: (() => ({ data: { tasks: state.tasks }, error: null })) as never,
}));
vi.mock(import("../../state/entities"), async (importOriginal) => ({
  ...(await importOriginal()),
  useQuietThreadShell: (() => state.threadShell) as never,
}));

import { act, render as renderUi } from "../../../test/render";
import { ThreadAutomationsPanel } from "./ThreadAutomationsPanel";
const environmentId = EnvironmentId.make("remote");
const threadId = ThreadId.make("thread");
const task = {
  id: ScheduledTaskId.make("task"),
  threadId,
  title: "Daily review",
  enabled: true,
  schedule: { type: "interval", everyMs: 60000 },
  lastRunStatus: "never",
} as ScheduledTask;

async function setup() {
  state.allowed = true;
  state.toggle.mockReset().mockResolvedValue({ _tag: "Success" });
  state.run.mockReset().mockResolvedValue({ _tag: "Success" });
  state.tasks = [task];
  state.threadShell = null;

  await using stack = new AsyncDisposableStack();
  const screen = stack.use(await renderUi(null));
  const container = screen.container;
  async function renderPanel() {
    await act(
      async () =>
        await screen.rerender(
          <ThreadAutomationsPanel environmentId={environmentId} threadId={threadId} />,
        ),
    );
  }

  const byLabel = (label: string) =>
    container.querySelector<HTMLElement>(`[aria-label="${label}"]`)!;

  const environment = stack.move();
  return {
    container,
    renderPanel,
    byLabel,
    [Symbol.asyncDispose]: () => environment.disposeAsync(),
  };
}
it.each([true, false])("runs scheduled work only with task permission (%s)", async (allowed) => {
  await using fixture = await setup();
  const { renderPanel, byLabel } = fixture;
  state.allowed = allowed;
  await renderPanel();
  await act(async () => byLabel("Run Daily review now").click());
  expect(state.run).toHaveBeenCalledTimes(allowed ? 1 : 0);
});

it("separates dispatch status from queued, background, and remote bound-thread state", async () => {
  await using fixture = await setup();
  const { container, renderPanel } = fixture;
  state.tasks = [
    {
      ...task,
      lastRunStatus: "succeeded",
      lastRunAt: "2026-12-15T16:00:00.000Z",
      lastRunError: null,
    },
  ];
  const queuedShell: ScheduledTaskRunThreadShell = {
    latestRun: {
      runId: RunId.make("run-q"),
      status: "queued",
      requestedAt: "2026-12-15T16:00:01.000Z",
      startedAt: null,
      completedAt: null,
      assistantMessageId: null,
    },
    blockedOnThreadWait: false,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    pendingSubagentRequest: null,
    pendingBackgroundTasks: [],
    runningSubagentCount: 0,
    remoteWorking: false,
    source: { status: "queued", activityRunStatus: null, activeRunId: null },
  };
  state.threadShell = queuedShell;
  await renderPanel();
  expect(container.textContent).toContain("Dispatched · Thread queued");
  expect(container.querySelector(".bg-amber-500")).not.toBeNull();
  expect(container.querySelector(".bg-emerald-500")).toBeNull();

  state.threadShell = {
    ...queuedShell,
    latestRun: {
      runId: RunId.make("run-q"),
      status: "completed",
      requestedAt: "2026-12-15T16:00:01.000Z",
      startedAt: "2026-12-15T16:00:02.000Z",
      completedAt: "2026-12-15T16:00:10.000Z",
      assistantMessageId: null,
    },
    pendingBackgroundTasks: [{ taskId: "bg-1", kind: "background_task" }],
    source: { status: "completed", activityRunStatus: null, activeRunId: null },
  };
  await renderPanel();
  expect(container.textContent).toContain("Dispatched · Thread: 1 background task");
  expect(container.querySelector(".bg-amber-500")).not.toBeNull();
  expect(container.querySelector(".bg-emerald-500")).toBeNull();

  state.threadShell = {
    ...state.threadShell,
    pendingBackgroundTasks: [],
    remoteWorking: true,
  };
  await renderPanel();
  expect(container.textContent).toContain("Dispatched · Thread: remote work active");
  expect(container.querySelector(".bg-amber-500")).not.toBeNull();
  expect(container.querySelector(".bg-emerald-500")).toBeNull();

  state.threadShell = {
    ...state.threadShell,
    remoteWorking: false,
  };
  await renderPanel();
  expect(container.textContent).toContain("Dispatched");
  expect(container.querySelector(".bg-emerald-500")).toBeNull();
});
