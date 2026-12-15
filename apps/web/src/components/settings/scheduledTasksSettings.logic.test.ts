import {
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ScheduledTaskId,
  ThreadId,
  type ScheduledTask,
} from "@t3tools/contracts";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import type {
  SidebarProjectGroupMember,
  SidebarProjectSnapshot,
} from "../../sidebarProjectGrouping";
import { resolveSettingsScope, type SettingsScopeSearch } from "./settingsScope";
import {
  changeDraftProject,
  matchesScheduledTaskScope,
  resolveScheduledTaskRunDisplay,
  scheduleFromDraft,
  taskToDraft,
  type ScheduledTaskRunThreadShell,
} from "./scheduledTasksSettings.logic";

const laptopId = EnvironmentId.make("laptop");
const serverId = EnvironmentId.make("server");
const environments = [
  { environmentId: laptopId, label: "Laptop" },
  { environmentId: serverId, label: "Server" },
];

function member(id: string, environmentId: EnvironmentId): SidebarProjectGroupMember {
  return {
    id: ProjectId.make(id),
    environmentId,
    title: "T3 Code",
    workspaceRoot: `/repos/${id}`,
    physicalProjectKey: `${environmentId}:/repos/${id}`,
    environmentLabel:
      environments.find((environment) => environment.environmentId === environmentId)?.label ??
      null,
    defaultModelSelection: null,
    scripts: [],
    createdAt: "2026-09-07T00:00:00.000Z",
    updatedAt: "2026-09-07T00:00:00.000Z",
  };
}

const first = member("first", laptopId);
const second = member("second", laptopId);
const third = member("third", serverId);
const other = member("other", serverId);

function group(
  projectKey: string,
  members: readonly SidebarProjectGroupMember[],
): SidebarProjectSnapshot {
  return {
    ...members[0]!,
    projectKey,
    displayName: projectKey,
    memberProjects: members,
    memberProjectRefs: members.map((project) => ({
      environmentId: project.environmentId,
      projectId: project.id,
    })),
    groupedProjectCount: members.length,
    environmentPresence: "mixed",
    allRemoteMembersAreDesktopLocal: false,
    allRemoteMembersAreWsl: false,
    remoteEnvironmentLabels: [],
    pinned: false,
    archived: false,
  };
}

const sameIdElsewhere = member("first", serverId);
const groups = [group("t3code", [first, second, third]), group("other", [other, sameIdElsewhere])];
const tasks = [first, second, third, other, sameIdElsewhere].map((project, index) => ({
  id: `task-${index}`,
  environmentId: project.environmentId,
  projectId: project.id,
}));

describe("scheduled task settings scope", () => {
  it.each<{ search: SettingsScopeSearch; expected: string[] }>([
    { search: {}, expected: ["task-0", "task-1", "task-2", "task-3", "task-4"] },
    { search: { machine: laptopId }, expected: ["task-0", "task-1"] },
    { search: { project: "t3code" }, expected: ["task-0", "task-1", "task-2"] },
    { search: { project: "missing" }, expected: [] },
  ])("lists only matching tasks for $search", ({ search, expected }) => {
    const scope = resolveSettingsScope(search, groups, environments);
    expect(
      tasks
        .filter((task) => matchesScheduledTaskScope(scope, task.environmentId, task.projectId))
        .map((task) => task.id),
    ).toEqual(expected);
  });
});

const legacyTask: ScheduledTask = {
  id: ScheduledTaskId.make("legacy-task"),
  title: "Review issues",
  prompt: "Review open issues",
  enabled: true,
  schedule: { type: "interval", everyMs: 60_000 },
  projectId: ProjectId.make("project"),
  threadId: null,
  workspaceStrategy: { type: "worktree", baseRef: "release" },
  modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
  runtimeMode: "full-access",
  interactionMode: "default",
  createdBy: "user",
  creationSource: "web",
  createdAt: "2026-09-17T00:00:00.000Z",
  updatedAt: "2026-09-17T00:00:00.000Z",
  nextRunAt: null,
  lastRunAt: null,
  lastRunStatus: "never",
  lastRunError: null,
  runCount: 0,
};

describe("fixed-time scheduled tasks", () => {
  it("restores the saved thread and checkout when the project changes back", () => {
    const task: ScheduledTask = {
      ...legacyTask,
      threadId: ThreadId.make("thread:bound"),
      threadMode: "continue",
      workspaceStrategy: { type: "existing_worktree", worktreePath: "/repos/checkout" },
    };
    const moved = changeDraftProject(taskToDraft(task), "project:other", task);
    expect(moved.threadId).toBe("");
    const restored = changeDraftProject(moved, task.projectId, task);
    expect(restored.threadId).toBe("thread:bound");
    expect(restored.existingWorktreePath).toBe("/repos/checkout");
    expect(
      changeDraftProject({ ...moved, threadMode: "new_thread" }, task.projectId, task),
    ).toMatchObject({ threadId: "", existingWorktreePath: "/repos/checkout" });
  });

  it("keeps a fixed run time and rejects a cleared one", () => {
    const draft = taskToDraft({
      ...legacyTask,
      schedule: { type: "fixed_time", timeOfDay: "14:30" },
    });
    expect(scheduleFromDraft(draft)).toEqual({ type: "fixed_time", timeOfDay: "14:30" });
    // A native time input reports "" when it is cleared or only partly filled.
    expect(scheduleFromDraft({ ...draft, timeOfDay: "" })).toBeNull();
  });
});

describe("one-time scheduled tasks", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("round-trips the run time through the local date-time input", () => {
    const runAt = "2026-11-03T17:00:42.000Z";
    const draft = taskToDraft({ ...legacyTask, schedule: { type: "once", runAt } });
    expect(draft.scheduleMode).toBe("once");
    expect(scheduleFromDraft(draft)).toEqual({ type: "once", runAt });
    const moved = scheduleFromDraft({ ...draft, runAt: "2026-11-04T09:30" });
    expect(moved).toEqual({ type: "once", runAt: new Date("2026-11-04T09:30").toISOString() });
    expect(scheduleFromDraft({ ...draft, runAt: "" })).toBeNull();
  });

  it("rejects a time skipped by daylight saving", () => {
    vi.stubEnv("TZ", "America/Los_Angeles");
    const draft = taskToDraft({
      ...legacyTask,
      schedule: { type: "once", runAt: "2027-03-14T18:00:00.000Z" },
    });
    expect(scheduleFromDraft({ ...draft, runAt: "2027-03-14T02:30" })).toBeNull();
  });

  it("keeps the saved offset when an edit stays in an hour that repeats", () => {
    vi.stubEnv("TZ", "America/Los_Angeles");
    // 01:30 PST, the second 01:30 on 2026-11-01.
    const draft = taskToDraft({
      ...legacyTask,
      schedule: { type: "once", runAt: "2026-11-01T09:30:00.000Z" },
    });
    expect(scheduleFromDraft({ ...draft, runAt: "2026-11-01T01:35" })).toEqual({
      type: "once",
      runAt: "2026-11-01T09:35:00.000Z",
    });
  });
});

describe("webhook scheduled tasks", () => {
  const signature = { header: "x-signature", encoding: "base64", prefix: "" } as const;
  const webhookTask: ScheduledTask = {
    ...legacyTask,
    schedule: { type: "webhook", signature },
    webhook: { path: "/api/hooks/legacy-task/token", url: null, hasSecret: true },
  };

  it("keeps a stored secret when the secret field is left blank", () => {
    const draft = taskToDraft(webhookTask);
    expect(draft.scheduleMode).toBe("webhook");
    expect(draft.signatureSecret).toBe("");
    expect(scheduleFromDraft(draft)).toEqual({
      type: "webhook",
      signature,
      maxDeliveryAgeMinutes: null,
      dedupe: {},
    });
    expect(scheduleFromDraft({ ...draft, signatureSecret: " new " })).toEqual({
      type: "webhook",
      signature: { ...signature, secret: "new" },
      maxDeliveryAgeMinutes: null,
      dedupe: {},
    });
  });

  it("sends filters only when the form changed them", () => {
    const filters = [
      { path: "headers.x-github-event", op: "equals", value: "pull_request" },
      { path: "body.action", op: "in", value: ["opened", "reopened"] },
    ] as const;
    const draft = taskToDraft({
      ...webhookTask,
      schedule: { type: "webhook", signature, filters },
    });
    expect(draft.filters.map((filter) => filter.op)).toEqual(["equals", "in"]);
    // A title-only save leaves the key out, so the server keeps whatever is stored now.
    expect(scheduleFromDraft({ ...draft, title: "Renamed" })).not.toHaveProperty("filters");
    expect(scheduleFromDraft({ ...draft, filters: draft.filters.slice(0, 1) })).toMatchObject({
      filters: filters.slice(0, 1),
    });
    // Removing every row is a change, so it clears the stored filters.
    expect(scheduleFromDraft({ ...draft, filters: [] })).toMatchObject({ filters: [] });
    expect(
      scheduleFromDraft({
        ...draft,
        filters: [{ id: "f1", path: "body.action", op: "in", value: " , " }],
      }),
    ).toBeNull();
  });
});

describe("resolveScheduledTaskRunDisplay", () => {
  const boundThreadId = ThreadId.make("bound-thread");
  const baseTask: Pick<
    ScheduledTask,
    "lastRunStatus" | "lastRunAt" | "lastRunError" | "threadId" | "threadMode"
  > = {
    lastRunStatus: "succeeded",
    lastRunAt: "2026-12-15T16:00:00.000Z",
    lastRunError: null,
    threadId: boundThreadId,
    threadMode: "continue",
  };

  function makeShell(
    overrides: Partial<Omit<ScheduledTaskRunThreadShell, "source">> & {
      readonly source?: Partial<ScheduledTaskRunThreadShell["source"]>;
    } = {},
  ): ScheduledTaskRunThreadShell {
    const { source, ...rest } = overrides;
    return {
      latestRun: {
        runId: RunId.make("run-1"),
        status: "completed",
        requestedAt: "2026-12-15T16:00:01.000Z",
        startedAt: "2026-12-15T16:00:02.000Z",
        completedAt: "2026-12-15T16:00:10.000Z",
        assistantMessageId: null,
      },
      blockedOnThreadWait: false,
      hasPendingApprovals: false,
      hasPendingUserInput: false,
      pendingSubagentRequest: null,
      pendingBackgroundTasks: [],
      runningSubagentCount: 0,
      remoteWorking: false,
      ...rest,
      source: {
        status: "completed",
        activityRunStatus: null,
        activeRunId: null,
        ...source,
      },
    };
  }

  it("preserves explicit never, dispatching, and failed task statuses over bound thread state", () => {
    const completedShell = makeShell();
    expect(
      resolveScheduledTaskRunDisplay(
        { ...baseTask, lastRunStatus: "never", lastRunAt: null },
        completedShell,
      ),
    ).toMatchObject({
      dispatch: { kind: "never", tone: "neutral", label: "Never run" },
      boundThread: null,
      dotTone: "neutral",
    });

    expect(
      resolveScheduledTaskRunDisplay({ ...baseTask, lastRunStatus: "running" }, completedShell),
    ).toMatchObject({
      dispatch: {
        kind: "dispatching",
        tone: "info",
        label: "Dispatching",
        detail: "Dispatching to the target thread.",
      },
      boundThread: null,
      dotTone: "info",
    });

    expect(
      resolveScheduledTaskRunDisplay(
        {
          ...baseTask,
          lastRunStatus: "failed",
          lastRunError: "Gate script timed out after 30s.",
        },
        completedShell,
      ),
    ).toMatchObject({
      dispatch: {
        kind: "failed",
        tone: "error",
        label: "Failed",
        detail: "Gate script timed out after 30s.",
      },
      boundThread: null,
      dotTone: "error",
    });
  });

  it("keeps unbound tasks and unavailable bound shells as neutral Dispatched", () => {
    expect(
      resolveScheduledTaskRunDisplay({ ...baseTask, threadId: null }, makeShell()),
    ).toMatchObject({
      dispatch: {
        kind: "dispatched",
        tone: "neutral",
        label: "Dispatched",
        detail: "Dispatch accepted; open the target thread to check run status.",
      },
      boundThread: null,
      dotTone: "neutral",
    });

    expect(
      resolveScheduledTaskRunDisplay({ ...baseTask, threadMode: "new_thread" }, makeShell()),
    ).toMatchObject({
      dispatch: { kind: "dispatched", tone: "neutral", label: "Dispatched" },
      boundThread: null,
      dotTone: "neutral",
    });

    expect(resolveScheduledTaskRunDisplay(baseTask, null)).toMatchObject({
      dispatch: { kind: "dispatched", tone: "neutral", label: "Dispatched" },
      boundThread: null,
      dotTone: "neutral",
    });
  });

  it("separates Dispatched from bound thread queued state", () => {
    const queuedShell = makeShell({
      source: { status: "queued" },
      latestRun: {
        runId: RunId.make("run-q"),
        status: "queued",
        requestedAt: "2026-12-15T16:00:01.000Z",
        startedAt: null,
        completedAt: null,
        assistantMessageId: null,
      },
    });
    expect(resolveScheduledTaskRunDisplay(baseTask, queuedShell)).toMatchObject({
      dispatch: { kind: "dispatched", tone: "neutral", label: "Dispatched" },
      boundThread: { kind: "queued", tone: "warning", label: "Thread queued" },
      dotTone: "warning",
    });

    const queuedBehindActive = makeShell({
      source: { status: "running", activityRunStatus: "running" },
      latestRun: queuedShell.latestRun,
    });
    expect(resolveScheduledTaskRunDisplay(baseTask, queuedBehindActive)).toMatchObject({
      dispatch: { kind: "dispatched", tone: "neutral", label: "Dispatched" },
      boundThread: { kind: "queued", tone: "warning", label: "Thread queued" },
      dotTone: "warning",
    });
  });

  it("reports active, waiting, approval, and input states scoped to the bound thread", () => {
    expect(
      resolveScheduledTaskRunDisplay(baseTask, makeShell({ hasPendingApprovals: true })),
    ).toMatchObject({
      dispatch: { kind: "dispatched", tone: "neutral", label: "Dispatched" },
      boundThread: { kind: "needs_approval", tone: "warning", label: "Thread needs approval" },
      dotTone: "warning",
    });

    expect(
      resolveScheduledTaskRunDisplay(baseTask, makeShell({ pendingSubagentRequest: "user_input" })),
    ).toMatchObject({
      boundThread: { kind: "needs_input", tone: "warning", label: "Thread needs input" },
      dotTone: "warning",
    });

    expect(
      resolveScheduledTaskRunDisplay(
        baseTask,
        makeShell({
          pendingBackgroundTasks: [
            { taskId: "bg-auth", kind: "background_task", needsUserAction: true },
          ],
        }),
      ),
    ).toMatchObject({
      boundThread: { kind: "needs_input", tone: "warning", label: "Thread needs input" },
      dotTone: "warning",
    });

    expect(
      resolveScheduledTaskRunDisplay(
        baseTask,
        makeShell({ source: { status: "running", activityRunStatus: "running" } }),
      ),
    ).toMatchObject({
      dispatch: { kind: "dispatched", tone: "neutral", label: "Dispatched" },
      boundThread: { kind: "running", tone: "info", label: "Thread running" },
      dotTone: "info",
    });

    expect(
      resolveScheduledTaskRunDisplay(
        baseTask,
        makeShell({
          blockedOnThreadWait: true,
          source: { status: "running", activityRunStatus: "running" },
        }),
      ),
    ).toMatchObject({
      boundThread: { kind: "waiting", tone: "info", label: "Thread waiting" },
      dotTone: "info",
    });
  });

  it("reports pending background tasks, running subagents, and remote work on the bound thread", () => {
    expect(
      resolveScheduledTaskRunDisplay(
        baseTask,
        makeShell({
          pendingBackgroundTasks: [{ taskId: "bg-1", kind: "command" }],
        }),
      ),
    ).toMatchObject({
      dispatch: { kind: "dispatched", tone: "neutral", label: "Dispatched" },
      boundThread: {
        kind: "background_tasks",
        tone: "warning",
        label: "Thread: 1 background task",
      },
      dotTone: "warning",
    });

    expect(
      resolveScheduledTaskRunDisplay(
        baseTask,
        makeShell({
          pendingBackgroundTasks: [
            { taskId: "bg-1", kind: "command" },
            { taskId: "bg-2", kind: "subagent" },
          ],
          runningSubagentCount: 1,
        }),
      ),
    ).toMatchObject({
      boundThread: {
        kind: "background_tasks",
        tone: "warning",
        label: "Thread: 2 background tasks",
      },
      dotTone: "warning",
    });

    expect(
      resolveScheduledTaskRunDisplay(baseTask, makeShell({ runningSubagentCount: 1 })),
    ).toMatchObject({
      boundThread: {
        kind: "running_subagents",
        tone: "warning",
        label: "Thread: 1 subagent running",
      },
      dotTone: "warning",
    });

    expect(
      resolveScheduledTaskRunDisplay(baseTask, makeShell({ remoteWorking: true })),
    ).toMatchObject({
      dispatch: { kind: "dispatched", tone: "neutral", label: "Dispatched" },
      boundThread: {
        kind: "remote_working",
        tone: "warning",
        label: "Thread: remote work active",
      },
      dotTone: "warning",
    });
  });

  it("never infers green task completion or task failure from another turn on the bound thread", () => {
    // Even when the bound thread's latest visible turn completed after lastRunAt (e.g. an earlier
    // turn finishing while the scheduled run is queueHeld, or another task completing), keep
    // neutral Dispatched without claiming task completion.
    expect(resolveScheduledTaskRunDisplay(baseTask, makeShell())).toMatchObject({
      dispatch: { kind: "dispatched", tone: "neutral", label: "Dispatched" },
      boundThread: null,
      dotTone: "neutral",
    });

    const latestRun = makeShell().latestRun!;
    expect(
      resolveScheduledTaskRunDisplay(
        baseTask,
        makeShell({ latestRun: { ...latestRun, status: "failed" } }),
      ),
    ).toMatchObject({
      dispatch: { kind: "dispatched", tone: "neutral", label: "Dispatched" },
      boundThread: {
        kind: "latest_turn_failed",
        tone: "neutral",
        label: "Thread latest turn failed",
      },
      dotTone: "neutral",
    });

    expect(
      resolveScheduledTaskRunDisplay(
        baseTask,
        makeShell({ latestRun: { ...latestRun, status: "interrupted" } }),
      ),
    ).toMatchObject({
      boundThread: {
        kind: "latest_turn_interrupted",
        tone: "neutral",
        label: "Thread latest turn interrupted",
      },
      dotTone: "neutral",
    });

    expect(
      resolveScheduledTaskRunDisplay(
        baseTask,
        makeShell({ latestRun: { ...latestRun, status: "cancelled" } }),
      ),
    ).toMatchObject({
      boundThread: {
        kind: "latest_turn_cancelled",
        tone: "neutral",
        label: "Thread latest turn cancelled",
      },
      dotTone: "neutral",
    });
  });
});
