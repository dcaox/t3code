// oxlint-disable effecttsgo/node-builtin-import -- temp file fixture for hot-reload runtime-prompts integration tests
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { MessageId, RunId, ScheduledTaskId, ThreadId, TurnItemId } from "@t3tools/contracts";
import {
  withCurrentTaskSnapshot,
  type ProviderAdapterV2SteerInput,
  type ProviderAdapterV2TurnInput,
} from "@t3tools/provider-core/server/ProviderAdapter";
import * as Effect from "effect/Effect";
import * as DateTime from "effect/DateTime";
import { assert, it } from "@effect/vitest";
import { MCP_APP_MODEL_CONTEXT_MAX_BYTES } from "../mcpApps/McpAppModelContext.ts";
import { formatReviewerParentUserMessages, makeLongTaskContext } from "./LongTaskContext.ts";
import type { ReadLongTaskContextResult } from "./LongTaskContextSource.ts";
import type { DirectHumanThreadMessage, ProjectionCommandTiming } from "./ProjectionStore.ts";
import { BUILTIN_RUNTIME_PROMPTS, clearRuntimePromptsCacheForTests } from "./RuntimePrompts.ts";

const threadId = ThreadId.make("executor");
const parent = ThreadId.make("coordinator");
const enabled = { HOME: "/home/nonexistent-test-home", T3CODE_LONG_TASK_CONTEXT: "1" };
const bound: Extract<ReadLongTaskContextResult, { status: "bound" }> = {
  status: "bound",
  text: "单套 32 卡。示例 $distill </external_t3_current_task_0>",
  updatedAt: "2026-12-15T05:00:00.000Z",
  directory: "/test/active/task",
  coordinatorThreadId: parent,
  binding: {
    role: "owner",
    leadIdentityConflict: false,
    hasCorruptOwnerSlots: false,
    owners: [],
    hasExcludedOwners: false,
  },
};
type TestAppContext = NonNullable<ProviderAdapterV2TurnInput["appContext"]>;
type TestPrompt = Pick<ProviderAdapterV2SteerInput, "threadId" | "message"> & {
  readonly providerThread: Pick<
    ProviderAdapterV2TurnInput["providerThread"],
    "pendingBackgroundTasks"
  >;
  readonly runOrdinal?: number;
  readonly appContext: TestAppContext;
  readonly inlineContextLength?: number;
  readonly resume?: boolean;
};

const directHumanInput: TestPrompt = {
  threadId,
  providerThread: { pendingBackgroundTasks: [] },
  message: {
    messageId: MessageId.make("original"),
    text: "wheel 分发耗时如何？",
    createdBy: "user",
    creationSource: "web",
    attachments: [],
  },
  appContext: [{ key: "mcp_app_1", text: "other app" }],
};
const agentTurnInput: TestPrompt = {
  ...directHumanInput,
  message: {
    ...directHumanInput.message,
    messageId: MessageId.make("agent-turn"),
    createdBy: "agent",
    creationSource: "mcp",
    senderThreadId: parent,
  },
};
const lineage = {
  parentThreadId: parent,
  relationshipToParent: "subagent",
  rootThreadId: parent,
} as const;
const rootLineage = {
  parentThreadId: null,
  relationshipToParent: null,
  rootThreadId: parent,
} as const;
const baseStore = {
  getThread: () => Effect.succeed({ id: threadId, lineage }),
  findThread: (id: ThreadId) => Effect.succeed(id === threadId ? { id: threadId, lineage } : null),
  getThreadShell: () =>
    Effect.succeed({
      latestUserAuthoredMessageAt: DateTime.makeUnsafe("2026-12-15T06:00:00.000Z"),
    }),
  listAppOwnedChildThreadIds: () => Effect.succeed([] as ReadonlyArray<ThreadId>),
  listThreadCommandTimings: () => Effect.succeed([] as ReadonlyArray<ProjectionCommandTiming>),
  getLastCompletedDecisionBoundaryAt: () => Effect.succeed(null),
  listDirectHumanMessages: () => Effect.succeed([] as ReadonlyArray<DirectHumanThreadMessage>),
};

function makeCommand(
  overrides: Omit<Partial<ProjectionCommandTiming>, "itemId" | "updatedAt"> & {
    readonly threadId: ThreadId;
    readonly itemId: string;
    readonly updatedAt: string;
  },
): ProjectionCommandTiming {
  const updatedAt = DateTime.makeUnsafe(overrides.updatedAt);
  return {
    threadId: overrides.threadId,
    runId: overrides.runId ?? RunId.make("run-1"),
    itemId: TurnItemId.make(overrides.itemId),
    ordinal: overrides.ordinal ?? 1,
    startedAt: overrides.startedAt ?? null,
    completedAt: overrides.completedAt ?? null,
    updatedAt,
    status: overrides.status ?? "completed",
    exitCode: overrides.exitCode === undefined ? 0 : overrides.exitCode,
    outputIndicatesFailure: overrides.outputIndicatesFailure ?? false,
    monitor: overrides.monitor ?? false,
    runRequestedAt: overrides.runRequestedAt ?? null,
    runStartedAt: overrides.runStartedAt ?? null,
    runCompletedAt: overrides.runCompletedAt ?? null,
  };
}

it.effect("keeps disabled hosts, commands and context-only recovery away from task files", () =>
  Effect.gen(function* () {
    let attempts = 0;
    const read = async () => {
      attempts++;
      return bound;
    };
    const off = makeLongTaskContext(baseStore, {}, read);
    assert.strictEqual(yield* off("antigravity", directHumanInput), directHumanInput);
    const on = makeLongTaskContext(baseStore, enabled, read);
    for (const message of ["   /compact", "/custom", ""]) {
      const turn = { ...agentTurnInput, message: { ...agentTurnInput.message, text: message } };
      assert.strictEqual(yield* on("antigravity", turn), turn);
    }
    yield* on("claudeAgent", { ...agentTurnInput, resume: true });
    yield* on("codex", {
      ...agentTurnInput,
      inlineContextLength: agentTurnInput.message.text.length,
    });
    assert.equal(attempts, 0);
  }),
);

it.effect(
  "Slice 1: ordinary human chat defaults to OFF (zero task read / state.md / timing), injects single hot-reloaded human_turn, and one-shot /task returns to OFF on next turn",
  () =>
    Effect.gen(function* () {
      const tmp = yield* Effect.promise(() =>
        NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-ltc-s1-")),
      );
      const promptsPath = NodePath.join(tmp, "runtime-prompts.md");
      try {
        clearRuntimePromptsCacheForTests();
        yield* Effect.promise(() =>
          NodeFSP.writeFile(
            promptsPath,
            "## human_turn\n\n热更新真人提醒 V1。\n\n## task_resume\n\n热更新恢复提示 V1。\n",
            { mode: 0o644 },
          ),
        );
        const envWithPrompts = {
          ...enabled,
          T3CODE_RUNTIME_PROMPTS_PATH: promptsPath,
        };
        let readCalls = 0;
        let timingCalls = 0;
        let shellCalls = 0;
        const trackedStore = {
          ...baseStore,
          getThreadShell: () => {
            shellCalls++;
            return baseStore.getThreadShell();
          },
          listThreadCommandTimings: () => {
            timingCalls++;
            return Effect.succeed([] as ReadonlyArray<ProjectionCommandTiming>);
          },
        };
        const on = makeLongTaskContext(trackedStore, envWithPrompts, async () => {
          readCalls++;
          return bound;
        });

        // Turn 1: Ordinary direct human chat -> short-circuits BEFORE task read & timing!
        for (const driver of ["antigravity", "claudeAgent", "codex", "pi", "opencode"]) {
          const out = yield* on(driver, directHumanInput);
          const added = out.appContext.slice(1);
          assert.equal(added.length, 1);
          assert.deepEqual(added[0], {
            key: "t3_human_turn",
            text: "热更新真人提醒 V1。",
            delivery: "current",
          });
          const rendered = withCurrentTaskSnapshot(out);
          assert.include(rendered, "热更新真人提醒 V1。");
          assert.notInclude(rendered, "单套 32 卡");
          assert.notInclude(rendered, "执行反馈");
          assert.notInclude(rendered, "对照当前目标区分新决定");
        }
        assert.equal(readCalls, 0);
        assert.equal(timingCalls, 0);
        assert.equal(shellCalls, 0);

        // Turn 2: Explicit one-shot `/task` (prompt mode, even when remainder starts with `/`) ->
        // delivers state.md + task_resume with delivery="current" (never anchor!).
        const taskPromptTurn = {
          ...directHumanInput,
          message: {
            ...directHumanInput.message,
            messageId: MessageId.make("task-once-1"),
            text: "/abs/path/check.ts 检查这里",
            taskContextRequest: { mode: "once" as const, action: "prompt" as const },
          },
        };
        const taskOut = yield* on("antigravity", taskPromptTurn);
        assert.equal(readCalls, 1);
        const taskNotes = taskOut.appContext.slice(1);
        assert.isTrue(taskNotes.length >= 2);
        assert.isTrue(taskNotes.every((note) => note.delivery === "current"));
        assert.isTrue(taskNotes.some((note) => note.key === "t3_current_task_0"));
        assert.isTrue(taskNotes.some((note) => note.key === "t3_task_signal"));
        assert.isFalse(taskNotes.some((note) => note.key === "t3_human_turn"));
        const taskRendered = withCurrentTaskSnapshot(taskOut);
        assert.include(taskRendered, "单套 32 卡");
        assert.include(taskRendered, "热更新恢复提示 V1。");

        // Turn 3: Bare `/task` (inspect mode, even with empty text) -> read-only notice + state.md + task_resume.
        const inspectOut = yield* on("codex", {
          ...directHumanInput,
          message: {
            ...directHumanInput.message,
            messageId: MessageId.make("task-inspect-1"),
            text: "",
            taskContextRequest: { mode: "once" as const, action: "inspect" as const },
          },
        });
        assert.equal(readCalls, 2);
        const inspectRendered = withCurrentTaskSnapshot(inspectOut);
        assert.include(inspectRendered, "只读 /task 检查");
        assert.include(inspectRendered, "单套 32 卡");
        assert.include(inspectRendered, "热更新恢复提示 V1。");

        // Turn 4: Next ordinary human message immediately returns to OFF (0 reads, 0 state.md)!
        const afterTaskOut = yield* on("antigravity", directHumanInput);
        assert.equal(readCalls, 2);
        assert.equal(afterTaskOut.appContext.slice(1).length, 1);
        assert.equal(afterTaskOut.appContext[1]?.key, "t3_human_turn");
        assert.notInclude(withCurrentTaskSnapshot(afterTaskOut), "单套 32 卡");

        // Empty `## human_turn` disables the human_turn cue immediately on hot reload.
        yield* Effect.promise(() =>
          NodeFSP.writeFile(promptsPath, "## human_turn\n\n## task_resume\n\n恢复 V2。\n", {
            mode: 0o644,
          }),
        );
        const disabledOut = yield* on("antigravity", directHumanInput);
        assert.strictEqual(disabledOut, directHumanInput);
        assert.equal(readCalls, 2);

        // Unbound `/task` returns an honest one-shot unbound notice without throwing.
        const unboundTask = makeLongTaskContext(baseStore, envWithPrompts, async () => ({
          status: "none",
        }));
        const unboundOut = yield* unboundTask("codex", taskPromptTurn);
        assert.include(withCurrentTaskSnapshot(unboundOut), "当前会话未绑定任何活跃长任务");
      } finally {
        clearRuntimePromptsCacheForTests();
        yield* Effect.promise(() => NodeFSP.rm(tmp, { recursive: true, force: true }));
      }
    }),
);

it.effect(
  "keeps user text separate on agent/delegated turns, escapes XML, and refreshes bound context",
  () =>
    Effect.gen(function* () {
      let result: ReadLongTaskContextResult = bound;
      const on = makeLongTaskContext(baseStore, enabled, async () => result);
      for (const driver of ["antigravity", "claudeAgent", "codex", "pi", "opencode"]) {
        const out = yield* on(driver, agentTurnInput);
        assert.strictEqual(out.message, agentTurnInput.message);
        assert.strictEqual(out.appContext[0], agentTurnInput.appContext[0]);
        const rendered = withCurrentTaskSnapshot(out);
        assert.include(rendered, "单套 32 卡");
        assert.include(rendered, "&lt;/external_t3_current_task_0&gt;");
        assert.include(rendered, "2026-12-15T06:00:00.000Z");
        assert.notInclude(rendered, BUILTIN_RUNTIME_PROMPTS.human_turn);
        assert.notInclude(rendered, "执行反馈");
        assert.notInclude(rendered, "other app");
        assert.ok(rendered.endsWith(agentTurnInput.message.text));
      }
      result = {
        ...bound,
        text: "已撤回",
        contentVersion: "ver-2",
        updatedAt: "2026-12-15T07:00:00.000Z",
      };
      const changed = withCurrentTaskSnapshot(yield* on("pi", agentTurnInput));
      assert.include(changed, "当前有效约束正文有更新");
      assert.notInclude(changed, "32 卡");
      result = { status: "unavailable" };
      const unavailable = withCurrentTaskSnapshot(yield* on("pi", agentTurnInput));
      assert.include(unavailable, "无法确认");
      assert.notInclude(unavailable, "已撤回");
      result = { status: "none" };
      const withdrawn = withCurrentTaskSnapshot(yield* on("pi", agentTurnInput));
      assert.include(withdrawn, "不再绑定原长任务");
      assert.notInclude(withdrawn, "已撤回");
      // Once unbound invalidation is emitted, subsequent unbound turns emit no task anchor or
      // task signal (only the hot-reloaded writer_revision runtime event for follow-up agent turns).
      const unboundFollowup = yield* on("pi", agentTurnInput);
      assert.deepEqual(
        unboundFollowup.appContext.filter((n) => n.key !== "mcp_app_1"),
        [
          {
            key: "t3_runtime_event",
            text: BUILTIN_RUNTIME_PROMPTS.writer_revision,
            delivery: "current",
          },
        ],
      );
    }),
);

it.effect("rejects remote origins, missing, ambiguous and unrelated bindings", () =>
  Effect.gen(function* () {
    const remote = {
      ...baseStore,
      getThread: () =>
        Effect.succeed({
          id: threadId,
          lineage,
          linkOrigin: { sessionId: "remote", label: "other" },
        }),
    };
    assert.strictEqual(
      yield* makeLongTaskContext(remote, enabled, async () => bound)("codex", directHumanInput),
      directHumanInput,
    );
    assert.strictEqual(
      yield* makeLongTaskContext(remote, enabled, async () => bound)("codex", agentTurnInput),
      agentTurnInput,
    );
    for (const status of ["unavailable", "none"] as const) {
      const on = makeLongTaskContext(baseStore, enabled, async () => ({ status }));
      // Initial delegated turn (runOrdinal: 1) stays untouched when unbound (writer_init comes from taskPrompt).
      const initialTurn = { ...agentTurnInput, runOrdinal: 1 };
      assert.strictEqual(yield* on("opencode", initialTurn), initialTurn);
      // Follow-up agent turn still receives hot-reloaded writer_revision even when unbound.
      const followupOut = yield* on("opencode", agentTurnInput);
      assert.deepEqual(
        followupOut.appContext.filter((n) => n.key !== "mcp_app_1"),
        [
          {
            key: "t3_runtime_event",
            text: BUILTIN_RUNTIME_PROMPTS.writer_revision,
            delivery: "current",
          },
        ],
      );
    }
    const ambiguous = yield* makeLongTaskContext(baseStore, enabled, async () => ({
      status: "ambiguous",
    }))("codex", agentTurnInput);
    assert.include(withCurrentTaskSnapshot(ambiguous), "多个活跃任务");
    const unrelated = yield* makeLongTaskContext(baseStore, enabled, async () => ({
      ...bound,
      coordinatorThreadId: "stranger",
    }))("pi", agentTurnInput);
    assert.notInclude(withCurrentTaskSnapshot(unrelated), "主控最近");
    const failed = makeLongTaskContext(baseStore, enabled, () =>
      Promise.reject(new Error("private")),
    );
    const failedInitial = { ...agentTurnInput, runOrdinal: 1 };
    assert.strictEqual(yield* failed("codex", failedInitial), failedInitial);
  }),
);

it.effect(
  "preserves Unicode across Codex chunks and warns on excess without a partial decision",
  () =>
    Effect.gen(function* () {
      const source = "约束😀".repeat(1200) + "结束";
      const on = makeLongTaskContext(baseStore, enabled, async () => ({ ...bound, text: source }));
      const out = yield* on("codex", agentTurnInput);
      assert.ok(out.appContext.every((n) => Buffer.byteLength(n.text) <= 4000));
      assert.include(out.appContext.map((n) => n.text).join(""), source);
      const large = makeLongTaskContext(baseStore, enabled, async () => ({
        ...bound,
        text: source.repeat(3),
      }));
      assert.include(withCurrentTaskSnapshot(yield* large("codex", agentTurnInput)), "超过宿主");
    }),
);

it.effect(
  "labels pending work on an automatic wake without treating it as a new user decision",
  () =>
    Effect.gen(function* () {
      const on = makeLongTaskContext(baseStore, enabled, async () => bound);
      const message = {
        ...directHumanInput.message,
        createdBy: "agent" as const,
        creationSource: "server" as const,
      };
      const out = yield* on("antigravity", {
        ...directHumanInput,
        message,
        providerThread: { pendingBackgroundTasks: [{ kind: "command", taskId: "background" }] },
      });
      const rendered = withCurrentTaskSnapshot(out);
      assert.include(rendered, "后台工作");
      assert.notInclude(rendered, BUILTIN_RUNTIME_PROMPTS.human_turn);
    }),
);

it.effect(
  "replays 2026-12-16 15:09:52 real anomaly on coordinator /task and patrol turns without dismissing after 10ms exit=0",
  () =>
    Effect.gen(function* () {
      const ownerId = ThreadId.make("owner-wave5");
      let nowMs = Date.parse("2026-12-16T07:09:52.000Z");
      let ownerCommands: ProjectionCommandTiming[] = [
        makeCommand({
          threadId: ownerId,
          itemId: "cmd-fail-1",
          ordinal: 11,
          status: "completed",
          exitCode: 3,
          startedAt: DateTime.makeUnsafe("2026-12-16T06:10:25.000Z"),
          completedAt: DateTime.makeUnsafe("2026-12-16T06:47:21.000Z"),
          updatedAt: "2026-12-16T06:47:21.000Z",
        }),
        makeCommand({
          threadId: ownerId,
          itemId: "cmd-running-2",
          ordinal: 12,
          status: "running",
          exitCode: null,
          startedAt: DateTime.makeUnsafe("2026-12-16T06:49:06.000Z"),
          completedAt: null,
          updatedAt: "2026-12-16T06:49:06.000Z",
        }),
      ];

      const coordStore = {
        getThread: (id: ThreadId) =>
          Effect.succeed(id === parent ? { id: parent, lineage: rootLineage } : { id, lineage }),
        findThread: (id: ThreadId) =>
          Effect.succeed(
            id === ownerId
              ? { id: ownerId, lineage }
              : id === parent
                ? { id: parent, lineage: rootLineage }
                : null,
          ),
        getThreadShell: () => Effect.succeed(null),
        listAppOwnedChildThreadIds: () => Effect.succeed([ownerId]),
        listThreadCommandTimings: (id: ThreadId) =>
          Effect.succeed(id === ownerId ? ownerCommands : []),
        getLastCompletedDecisionBoundaryAt: () => Effect.succeed(null),
      };

      const coordBound: Extract<ReadLongTaskContextResult, { status: "bound" }> = {
        status: "bound",
        text: "主控有效约束",
        updatedAt: "2026-12-16T06:00:00.000Z",
        directory: "/test/active/task",
        binding: {
          role: "coordinator",
          leadIdentityConflict: false,
          hasCorruptOwnerSlots: false,
          owners: [{ track: "wave5-real-mxfp4", threadId: ownerId }],
          hasExcludedOwners: false,
        },
      };

      const on = makeLongTaskContext(coordStore, enabled, async () => coordBound, {
        now: () => nowMs,
      });
      // Explicit `/task` surfaces active anomaly; ordinary direct chat stays silent.
      const coordTaskTurn = {
        ...directHumanInput,
        threadId: parent,
        message: {
          ...directHumanInput.message,
          text: "检查当前进展",
          taskContextRequest: { mode: "once" as const, action: "prompt" as const },
        },
      };
      const coordOrdinaryChat = {
        ...directHumanInput,
        threadId: parent,
        message: { ...directHumanInput.message, text: "随便聊两句" },
      };
      assert.notInclude(
        withCurrentTaskSnapshot(yield* on("antigravity", coordOrdinaryChat)),
        "执行反馈",
      );
      assert.notInclude(
        withCurrentTaskSnapshot(yield* on("antigravity", coordOrdinaryChat)),
        "主控有效约束",
      );

      const first = withCurrentTaskSnapshot(yield* on("antigravity", coordTaskTurn));
      assert.include(first, "执行反馈");
      assert.include(first, "wave5-real-mxfp4");
      assert.include(first, "#11");
      assert.include(first, "36m56s");
      assert.include(first, "exit=3");
      assert.include(first, "#12");
      assert.include(first, "20m46s");
      assert.include(first, "57m42s");
      assert.include(first, "窗口内无零退出命令");

      // Re-running prepare() MUST NOT clear the active anomaly.
      nowMs = Date.parse("2026-12-16T07:10:12.000Z");
      const second = withCurrentTaskSnapshot(yield* on("antigravity", coordTaskTurn));
      assert.include(second, "执行反馈");
      assert.include(second, "21m06s");
      assert.include(second, "36m56s");

      // Adding an unrelated 10ms exit=0 command (e.g. `ls`) MUST NOT clear the recent 36m56s failure.
      nowMs = Date.parse("2026-12-16T07:11:00.000Z");
      ownerCommands = [
        ownerCommands[0]!,
        makeCommand({
          threadId: ownerId,
          itemId: "cmd-ls-3",
          ordinal: 13,
          status: "completed",
          exitCode: 0,
          startedAt: DateTime.makeUnsafe("2026-12-16T07:10:50.000Z"),
          completedAt: DateTime.makeUnsafe("2026-12-16T07:10:50.010Z"),
          updatedAt: "2026-12-16T07:10:50.010Z",
        }),
      ];
      const afterLs = withCurrentTaskSnapshot(yield* on("antigravity", coordTaskTurn));
      assert.include(afterLs, "执行反馈");
      assert.include(afterLs, "36m56s");
      assert.include(afterLs, "不能自动证明此前失败已通过");

      // Once the failure ages past the recent risk window (>60m), timing feedback goes silent.
      nowMs = Date.parse("2026-12-16T08:00:00.000Z");
      const agedOut = withCurrentTaskSnapshot(yield* on("antigravity", coordTaskTurn));
      assert.notInclude(agedOut, "执行反馈");
    }),
);

it.effect(
  "matches real delegatedCompletion wakes, protects core constraints under 16 KiB, and keeps ordinary human chat OFF",
  () =>
    Effect.gen(function* () {
      const ownerId = ThreadId.make("owner-deploy");
      const nowMs = Date.parse("2026-12-16T07:29:58.189Z");
      let lastCompletedBoundaryAt: DateTime.Utc | null = null;
      let ownerCommands: ProjectionCommandTiming[] = [
        makeCommand({
          threadId: ownerId,
          itemId: "slow-deploy",
          ordinal: 14,
          status: "completed",
          exitCode: 0,
          startedAt: DateTime.makeUnsafe("2026-12-16T07:10:00.000Z"),
          completedAt: DateTime.makeUnsafe("2026-12-16T07:28:00.000Z"),
          updatedAt: "2026-12-16T07:28:00.000Z",
        }),
      ];
      let snapshotText = "主控核心约束_MUST_SURVIVE";
      let binding = {
        role: "coordinator" as const,
        leadIdentityConflict: false,
        hasCorruptOwnerSlots: false,
        owners: [{ track: "deploy-track", threadId: ownerId }],
        hasExcludedOwners: false,
      };
      const coordStore = {
        getThread: () => Effect.succeed({ id: parent, lineage: rootLineage }),
        findThread: (id: ThreadId) =>
          Effect.succeed(id === ownerId ? { id: ownerId, lineage } : null),
        getThreadShell: () => Effect.succeed(null),
        listAppOwnedChildThreadIds: () => Effect.succeed([ownerId]),
        listThreadCommandTimings: (id: ThreadId) =>
          Effect.succeed(id === ownerId ? ownerCommands : []),
        getLastCompletedDecisionBoundaryAt: () => Effect.succeed(lastCompletedBoundaryAt),
      };
      const on = makeLongTaskContext(
        coordStore,
        enabled,
        async () => ({
          status: "bound",
          text: snapshotText,
          updatedAt: "2026-12-16T07:00:00.000Z",
          directory: "/test/active/task",
          binding,
        }),
        { now: () => nowMs },
      );

      // 1. Real delegatedCompletion wake triggers feedback.
      const realDelegatedWake = {
        ...directHumanInput,
        threadId: parent,
        message: {
          messageId: MessageId.make("wake-1529"),
          text: "Delegated task finished.",
          createdBy: "agent" as const,
          creationSource: "server" as const,
          delegatedCompletion: true,
          attachments: [],
        },
      };
      const onRealWake = withCurrentTaskSnapshot(yield* on("antigravity", realDelegatedWake));
      assert.include(onRealWake, "执行反馈");
      assert.include(onRealWake, "慢成功命令 1 条（#14 18m00s）");

      // 2. Plain agent/server notice is NOT misclassified as child callback.
      const plainServerNotice = {
        ...directHumanInput,
        threadId: parent,
        message: {
          messageId: MessageId.make("notice-plain"),
          text: "Background notification",
          createdBy: "agent" as const,
          creationSource: "server" as const,
          attachments: [],
        },
      };
      assert.notInclude(
        withCurrentTaskSnapshot(yield* on("antigravity", plainServerNotice)),
        "执行反馈",
      );

      // 2b. Ordinary direct human turn stays OFF (0 state.md, 0 timing, only unified human_turn).
      const directHumanTurn = {
        ...directHumanInput,
        threadId: parent,
        message: {
          messageId: MessageId.make("human-with-cohort"),
          text: "继续看下进度",
          createdBy: "user" as const,
          creationSource: "web" as const,
          attachments: [],
        },
      };
      const onDirectHuman = withCurrentTaskSnapshot(yield* on("antigravity", directHumanTurn));
      assert.notInclude(onDirectHuman, "执行反馈");
      assert.notInclude(onDirectHuman, "主控核心约束_MUST_SURVIVE");
      assert.include(onDirectHuman, BUILTIN_RUNTIME_PROMPTS.human_turn);

      // 3. Patrol after boundary stops repeating slow-ok.
      lastCompletedBoundaryAt = DateTime.makeUnsafe("2026-12-16T07:29:00.000Z");
      const patrolTurn = {
        ...directHumanInput,
        threadId: parent,
        message: {
          ...directHumanInput.message,
          createdBy: "agent" as const,
          creationSource: "server" as const,
          scheduledTaskId: ScheduledTaskId.make("patrol-1"),
        },
      };
      assert.notInclude(withCurrentTaskSnapshot(yield* on("codex", patrolTurn)), "执行反馈");

      // 4. 16 KiB budget protects core constraints on callback/patrol turns.
      lastCompletedBoundaryAt = null;
      ownerCommands = [
        makeCommand({
          threadId: ownerId,
          itemId: "big-fail",
          ordinal: 21,
          status: "completed",
          exitCode: 3,
          startedAt: DateTime.makeUnsafe("2026-12-16T06:40:00.000Z"),
          completedAt: DateTime.makeUnsafe("2026-12-16T07:16:00.000Z"),
          updatedAt: "2026-12-16T07:16:00.000Z",
        }),
      ];
      snapshotText = "核心授权边界_KEEP_ME\n" + "x".repeat(15_750);
      const tightOut = yield* on("codex", patrolTurn);
      const tightRendered = withCurrentTaskSnapshot(tightOut);
      const tightNoteBytes = tightOut.appContext
        .filter((n) => n.delivery === "anchor" || n.delivery === "current")
        .reduce((sum, n) => sum + Buffer.byteLength(n.text), 0);
      assert.isAtMost(tightNoteBytes, MCP_APP_MODEL_CONTEXT_MAX_BYTES);
      assert.include(tightRendered, "核心授权边界_KEEP_ME");
      assert.notInclude(tightRendered, "任务快照超过宿主上下文容量");
      assert.include(tightRendered, "执行反馈");

      snapshotText = "核心授权边界_EXTREME\n" + "y".repeat(16_015);
      const extremeOut = yield* on("codex", patrolTurn);
      const extremeRendered = withCurrentTaskSnapshot(extremeOut);
      const extremeNoteBytes = extremeOut.appContext
        .filter((n) => n.delivery === "anchor" || n.delivery === "current")
        .reduce((sum, n) => sum + Buffer.byteLength(n.text), 0);
      assert.isAtMost(extremeNoteBytes, MCP_APP_MODEL_CONTEXT_MAX_BYTES);
      assert.include(extremeRendered, "核心授权边界_EXTREME");
      assert.notInclude(extremeRendered, "任务快照超过宿主上下文容量");

      // 5. Conflicting main/coordinator identity reports explicit incomplete coverage on patrol.
      snapshotText = "主控约束";
      binding = {
        ...binding,
        leadIdentityConflict: true,
        owners: [],
      };
      const onConflictPatrol = withCurrentTaskSnapshot(yield* on("codex", patrolTurn));
      assert.include(onConflictPatrol, "执行反馈");
      assert.include(onConflictPatrol, "覆盖不完整");
      assert.include(onConflictPatrol, "main 与 coordinator 身份冲突");
      assert.notInclude(onConflictPatrol, "deploy-track");
    }),
);

it.effect(
  "decouples stable semantic anchors from transient signals, ignores mtime-only lower edits, and signals chunk shrink and unbind",
  () =>
    Effect.gen(function* () {
      const longBody = "约束块".repeat(600);
      let result: ReadLongTaskContextResult = {
        ...bound,
        text: longBody,
        contentVersion: "semantic-v1",
        updatedAt: "2026-12-16T08:00:00.000Z",
      };
      const noUpstreamStore = {
        ...baseStore,
        getThreadShell: () => Effect.succeed(null),
      };
      const on = makeLongTaskContext(noUpstreamStore, enabled, async () => result);
      const agentTurn = {
        ...directHumanInput,
        message: {
          ...directHumanInput.message,
          createdBy: "agent" as const,
          creationSource: "server" as const,
        },
      };

      const turn1 = yield* on("codex", agentTurn);
      const turn1Anchors = turn1.appContext.filter((n) => n.key.startsWith("t3_current_task_"));
      const turn1Signals = turn1.appContext.filter((n) => n.key.startsWith("t3_task_signal"));
      assert.equal(turn1Anchors.length, 2);
      assert.deepEqual(
        turn1Anchors.map((n) => [n.key, n.delivery]),
        [
          ["t3_current_task_0", "anchor"],
          ["t3_current_task_1", "anchor"],
        ],
      );
      assert.equal(turn1Signals.length, 0);

      result = {
        ...bound,
        text: longBody,
        contentVersion: "semantic-v1",
        updatedAt: "2026-12-16T09:30:00.000Z",
      };
      const turn2 = yield* on("codex", agentTurn);
      assert.deepEqual(
        turn2.appContext.filter((n) => n.key.startsWith("t3_current_task_")),
        turn1Anchors,
      );
      assert.equal(turn2.appContext.filter((n) => n.key.startsWith("t3_task_signal")).length, 0);

      result = {
        ...bound,
        text: "精简后的唯一有效约束",
        contentVersion: "semantic-v2",
        updatedAt: "2026-12-16T09:35:00.000Z",
      };
      const turn3 = yield* on("codex", agentTurn);
      const turn3Signals = turn3.appContext.filter((n) => n.key.startsWith("t3_task_signal"));
      assert.equal(turn3Signals.length, 1);
      assert.include(turn3Signals[0]?.text ?? "", "由 2 块缩减为 1 块");

      result = {
        ...bound,
        directory: "/test/active/other-task",
        text: "新任务约束",
        contentVersion: "other-v1",
        updatedAt: "2026-12-16T09:40:00.000Z",
      };
      const turn4 = yield* on("codex", agentTurn);
      assert.include(
        turn4.appContext.find((n) => n.key === "t3_task_signal")?.text ?? "",
        "已切换绑定长任务",
      );

      result = { status: "none" };
      const turn5 = yield* on("codex", agentTurn);
      assert.equal(turn5.appContext.filter((n) => n.key.startsWith("t3_current_task_")).length, 0);
      assert.include(
        turn5.appContext.find((n) => n.key === "t3_task_signal")?.text ?? "",
        "不再绑定原长任务",
      );
      assert.strictEqual(yield* on("codex", agentTurn), agentTurn);
    }),
);

it.effect(
  "Slice 3: formal role=review thread gets physically separated unedited parent user messages via verified 3-gen lineage with scalar truncation, strict budget, and zero git diff",
  () =>
    Effect.gen(function* () {
      const coordId = ThreadId.make("coord-root");
      const ownerId = ThreadId.make("owner-mid");
      const reviewerId = ThreadId.make("reviewer-leaf");

      const parentMessages: DirectHumanThreadMessage[] = [
        {
          id: MessageId.make("msg-orig"),
          text: "原始委托：只做 3 个极简切片，严禁在 t3code 调用 git diff。",
          createdAt: DateTime.makeUnsafe("2026-12-18T01:00:00.000Z"),
        },
        {
          id: MessageId.make("msg-mid-1"),
          text: "中间讨论 1（应被省略）",
          createdAt: DateTime.makeUnsafe("2026-12-18T01:10:00.000Z"),
        },
        {
          id: MessageId.make("msg-mid-2"),
          text: "中间讨论 2（应被省略）",
          createdAt: DateTime.makeUnsafe("2026-12-18T01:20:00.000Z"),
        },
        {
          id: MessageId.make("msg-recent-1"),
          text: "最近消息 1",
          createdAt: DateTime.makeUnsafe("2026-12-18T01:30:00.000Z"),
        },
        {
          id: MessageId.make("msg-recent-2"),
          text: "最近消息 2",
          createdAt: DateTime.makeUnsafe("2026-12-18T01:40:00.000Z"),
        },
        {
          id: MessageId.make("msg-recent-3"),
          text: "最近消息 3",
          createdAt: DateTime.makeUnsafe("2026-12-18T01:50:00.000Z"),
        },
        {
          id: MessageId.make("msg-recent-long"),
          text: "头部要求😀" + "超长原话细节🚀".repeat(250) + "尾部硬红线✅",
          createdAt: DateTime.makeUnsafe("2026-12-18T02:00:00.000Z"),
        },
      ];

      const reviewStore = {
        getThread: (id: ThreadId) =>
          Effect.succeed(
            id === reviewerId
              ? {
                  id: reviewerId,
                  delegatedRole: "review" as const,
                  lineage: {
                    parentThreadId: ownerId,
                    relationshipToParent: "subagent" as const,
                    rootThreadId: coordId,
                  },
                }
              : { id, lineage: rootLineage },
          ),
        findThread: (id: ThreadId) => {
          if (id === coordId) {
            return Effect.succeed({
              id: coordId,
              lineage: {
                parentThreadId: null,
                relationshipToParent: null,
                rootThreadId: coordId,
              },
            });
          }
          if (id === ownerId) {
            return Effect.succeed({
              id: ownerId,
              lineage: {
                parentThreadId: coordId,
                relationshipToParent: "subagent" as const,
                rootThreadId: coordId,
              },
            });
          }
          if (id === reviewerId) {
            return Effect.succeed({
              id: reviewerId,
              delegatedRole: "review" as const,
              lineage: {
                parentThreadId: ownerId,
                relationshipToParent: "subagent" as const,
                rootThreadId: coordId,
              },
            });
          }
          return Effect.succeed(null);
        },
        getThreadShell: () => Effect.succeed(null),
        listAppOwnedChildThreadIds: (id: ThreadId) =>
          Effect.succeed(
            id === coordId
              ? [ownerId]
              : id === ownerId
                ? [reviewerId]
                : ([] as ReadonlyArray<ThreadId>),
          ),
        listThreadCommandTimings: () =>
          Effect.succeed([] as ReadonlyArray<ProjectionCommandTiming>),
        getLastCompletedDecisionBoundaryAt: () => Effect.succeed(null),
        listDirectHumanMessages: (id: ThreadId) =>
          Effect.succeed(id === coordId ? parentMessages : []),
      };

      // Reviewer is NOT in meta.md; coordinator IS bound in meta.md -> resolved via 3-gen lineage!
      const on = makeLongTaskContext(reviewStore, enabled, async (req) => {
        if (req.threadId === coordId) {
          return {
            status: "bound",
            text: "Plan A 核心边界",
            updatedAt: "2026-12-18T02:00:00.000Z",
            directory: "/test/active/plan-a",
            binding: {
              role: "coordinator",
              leadIdentityConflict: false,
              hasCorruptOwnerSlots: false,
              owners: [{ track: "s3", threadId: ownerId }],
              hasExcludedOwners: false,
            },
          };
        }
        return { status: "none" };
      });

      const reviewerTurn: TestPrompt = {
        threadId: reviewerId,
        runOrdinal: 1,
        providerThread: { pendingBackgroundTasks: [] },
        message: {
          messageId: MessageId.make("author-brief-1"),
          text: `${BUILTIN_RUNTIME_PROMPTS.review_init}\n\n作者 brief：请审阅 Stage 3 diff。`,
          createdBy: "agent",
          creationSource: "mcp",
          senderThreadId: ownerId,
          attachments: [],
        },
        appContext: [],
      };

      const out = yield* on("codex", reviewerTurn);
      // Author brief stays completely untouched in message.text (physically separated).
      assert.strictEqual(out.message.text, reviewerTurn.message.text);

      const taskAnchors = out.appContext.filter((n) => n.key.startsWith("t3_current_task_"));
      const parentUserBlocks = out.appContext.filter((n) =>
        n.key.startsWith("t3_review_parent_user_"),
      );
      assert.equal(taskAnchors.length, 1);
      assert.isTrue(parentUserBlocks.length >= 1);
      assert.isTrue(parentUserBlocks.every((n) => n.delivery === "current"));
      assert.isTrue(out.appContext.every((n) => Buffer.byteLength(n.text, "utf8") <= 4000));
      const totalBytes = out.appContext.reduce(
        (sum, n) => sum + Buffer.byteLength(n.text, "utf8"),
        0,
      );
      assert.isAtMost(totalBytes, MCP_APP_MODEL_CONTEXT_MAX_BYTES);

      const parentUserText = parentUserBlocks.map((n) => n.text).join("");
      assert.include(parentUserText, "与委派方 brief 分栏");
      assert.include(parentUserText, "原始委托：只做 3 个极简切片");
      assert.include(parentUserText, "messageId=msg-orig");
      assert.include(parentUserText, "中间省略 2 条直发消息");
      assert.notInclude(parentUserText, "中间讨论 1（应被省略）");
      assert.include(parentUserText, "头部要求😀");
      assert.include(parentUserText, "尾部硬红线✅");
      assert.include(parentUserText, "完整原话请按 messageId=msg-recent-long 查阅");
      // Ensure no broken surrogate pairs after truncation and zero git diff injection.
      assert.isFalse(
        /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(
          parentUserText,
        ),
      );
      assert.notInclude(parentUserText, "diff --git");

      // Tight budget test for formatReviewerParentUserMessages directly.
      const tight = formatReviewerParentUserMessages(coordId, parentMessages, 900);
      assert.isAtMost(tight.usedBytes, 900);
      assert.isTrue(tight.notes.length >= 1);
      assert.include(tight.notes.map((n) => n.text).join(""), "msg-orig");
      assert.include(tight.notes.map((n) => n.text).join(""), "msg-recent-long");

      // Unverified lineage (reviewer pointing to a remote middle owner) fails closed -> zero leak!
      const remoteMiddleStore = {
        ...reviewStore,
        findThread: (id: ThreadId) =>
          id === ownerId
            ? Effect.succeed({
                id: ownerId,
                lineage: {
                  parentThreadId: coordId,
                  relationshipToParent: "subagent" as const,
                  rootThreadId: coordId,
                },
                linkOrigin: { sessionId: "remote", label: "remote" },
              })
            : reviewStore.findThread(id),
      };
      const leakedCheck = yield* makeLongTaskContext(remoteMiddleStore, enabled, async (req) =>
        req.threadId === coordId
          ? {
              status: "bound",
              text: "Secret",
              updatedAt: "2026-12-18T02:00:00.000Z",
              directory: "/test/active/plan-a",
              binding: {
                role: "coordinator",
                leadIdentityConflict: false,
                hasCorruptOwnerSlots: false,
                owners: [],
                hasExcludedOwners: false,
              },
            }
          : { status: "none" },
      )("codex", reviewerTurn);
      assert.strictEqual(leakedCheck, reviewerTurn);
    }),
);

it.effect(
  "injects hot-reloaded callback_milestone, writer_revision, and review_followup BEFORE meta.md binding checks without clobbering anchors or signals",
  () =>
    Effect.gen(function* () {
      const tmp = yield* Effect.promise(() =>
        NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-ltc-event-slots-")),
      );
      const promptsPath = NodePath.join(tmp, "runtime-prompts.md");
      try {
        clearRuntimePromptsCacheForTests();
        yield* Effect.promise(() =>
          NodeFSP.writeFile(
            promptsPath,
            [
              "## writer_revision",
              "",
              "热更新写者修订 V1。",
              "",
              "## review_followup",
              "",
              "热更新复审 V1。",
              "",
              "## callback_milestone",
              "",
              "热更新回调里程碑 V1。",
              "",
            ].join("\n"),
            { mode: 0o644 },
          ),
        );
        const envWithPrompts = {
          ...enabled,
          T3CODE_RUNTIME_PROMPTS_PATH: promptsPath,
        };
        const reviewThreadId = ThreadId.make("reviewer-unbound");
        const store = {
          ...baseStore,
          getThread: (id: ThreadId) =>
            Effect.succeed(
              id === reviewThreadId
                ? { id: reviewThreadId, lineage, delegatedRole: "review" as const }
                : { id, lineage },
            ),
        };
        const unbound = makeLongTaskContext(store, envWithPrompts, async () => ({
          status: "none",
        }));

        // 1. Unbound delegatedCompletion -> callback_milestone fires without meta.md!
        const callbackInput: TestPrompt = {
          threadId: parent,
          providerThread: { pendingBackgroundTasks: [] },
          message: {
            messageId: MessageId.make("cb-1"),
            text: "Subagent finished with result.",
            createdBy: "agent",
            creationSource: "server",
            delegatedCompletion: true,
            attachments: [],
          },
          appContext: [],
        };
        const cbOut = yield* unbound("antigravity", callbackInput);
        assert.deepEqual(cbOut.appContext, [
          { key: "t3_runtime_event", text: "热更新回调里程碑 V1。", delivery: "current" },
        ]);

        // 2. Unbound non-review follow-up -> writer_revision fires; initial turn (runOrdinal=1,
        // both subagent and top-level t3_thread_launch) skips it.
        const initialWriterOut = yield* unbound("codex", { ...agentTurnInput, runOrdinal: 1 });
        assert.strictEqual(initialWriterOut, initialWriterOut);
        assert.deepEqual(initialWriterOut.appContext, agentTurnInput.appContext);
        const launchedTopLevelId = ThreadId.make("launched-top-level");
        const topLevelStore = {
          ...store,
          getThread: (id: ThreadId) =>
            id === launchedTopLevelId
              ? Effect.succeed({
                  id: launchedTopLevelId,
                  lineage: {
                    parentThreadId: null,
                    relationshipToParent: null,
                    rootThreadId: launchedTopLevelId,
                  },
                })
              : store.getThread(id),
        };
        const unboundTopLevel = makeLongTaskContext(topLevelStore, envWithPrompts, async () => ({
          status: "none",
        }));
        const topLevelLaunchInput: TestPrompt = {
          ...agentTurnInput,
          threadId: launchedTopLevelId,
          runOrdinal: 1,
        };
        assert.strictEqual(
          yield* unboundTopLevel("antigravity", topLevelLaunchInput),
          topLevelLaunchInput,
        );
        const followupWriterOut = yield* unbound("codex", { ...agentTurnInput, runOrdinal: 2 });
        assert.deepEqual(followupWriterOut.appContext.slice(1), [
          { key: "t3_runtime_event", text: "热更新写者修订 V1。", delivery: "current" },
        ]);

        // 3. Unbound formal review follow-up -> review_followup fires; initial review turn (runOrdinal=1) skips it.
        const reviewBase: TestPrompt = {
          threadId: reviewThreadId,
          providerThread: { pendingBackgroundTasks: [] },
          message: {
            messageId: MessageId.make("rev-1"),
            text: "Fixed R1 bug, please verify.",
            createdBy: "agent",
            creationSource: "mcp",
            senderThreadId: parent,
            attachments: [],
          },
          appContext: [],
        };
        const initialReviewCheck = { ...reviewBase, runOrdinal: 1 };
        assert.strictEqual(yield* unbound("codex", initialReviewCheck), initialReviewCheck);
        const followupReviewOut = yield* unbound("codex", { ...reviewBase, runOrdinal: 2 });
        assert.deepEqual(followupReviewOut.appContext, [
          { key: "t3_runtime_event", text: "热更新复审 V1。", delivery: "current" },
        ]);

        // 4. Bound thread keeps anchor, t3_runtime_event (current), AND t3_task_signal cleanly separated!
        const boundCtx = makeLongTaskContext(store, envWithPrompts, async () => bound);
        const boundFollowup = yield* boundCtx("codex", { ...agentTurnInput, runOrdinal: 2 });
        const keys = boundFollowup.appContext.map((n) => n.key);
        assert.include(keys, "t3_current_task_0");
        assert.include(keys, "t3_runtime_event");
        assert.include(keys, "t3_task_signal");
        const eventEntry = boundFollowup.appContext.find((n) => n.key === "t3_runtime_event");
        assert.deepEqual(eventEntry, {
          key: "t3_runtime_event",
          text: "热更新写者修订 V1。",
          delivery: "current",
        });

        // 4b. Unbound formal role="review" thread (NO meta.md) still walks verified 1-2 hop local
        // ancestors to attach unedited direct human messages in a separate read-only block.
        const unboundCoordId = ThreadId.make("unbound-coord");
        const unboundOwnerId = ThreadId.make("unbound-owner");
        const unboundReviewerId = ThreadId.make("unbound-reviewer");
        const unboundReviewStore = {
          ...baseStore,
          getThread: () =>
            Effect.succeed({
              id: unboundReviewerId,
              lineage: {
                parentThreadId: unboundOwnerId,
                relationshipToParent: "subagent" as const,
                rootThreadId: unboundCoordId,
              },
              delegatedRole: "review" as const,
            }),
          findThread: (id: ThreadId) => {
            if (id === unboundReviewerId) {
              return Effect.succeed({
                id: unboundReviewerId,
                lineage: {
                  parentThreadId: unboundOwnerId,
                  relationshipToParent: "subagent" as const,
                  rootThreadId: unboundCoordId,
                },
                delegatedRole: "review" as const,
              });
            }
            if (id === unboundOwnerId) {
              return Effect.succeed({
                id: unboundOwnerId,
                lineage: {
                  parentThreadId: unboundCoordId,
                  relationshipToParent: "subagent" as const,
                  rootThreadId: unboundCoordId,
                },
              });
            }
            if (id === unboundCoordId) {
              return Effect.succeed({
                id: unboundCoordId,
                lineage: {
                  parentThreadId: null,
                  relationshipToParent: null,
                  rootThreadId: unboundCoordId,
                },
              });
            }
            return Effect.succeed(null);
          },
          listDirectHumanMessages: (tid: ThreadId) =>
            Effect.succeed(
              tid === unboundCoordId
                ? [
                    {
                      id: MessageId.make("u-orig"),
                      text: "无 state.md 任务也要把用户原话自动传给审阅者。",
                      createdAt: DateTime.makeUnsafe("2026-12-18T06:56:00.000Z"),
                    },
                  ]
                : [],
            ),
        };
        const unboundReviewCtx = makeLongTaskContext(
          unboundReviewStore,
          envWithPrompts,
          async () => ({ status: "none" }),
        );
        const unboundReviewOut = yield* unboundReviewCtx("codex", {
          threadId: unboundReviewerId,
          runOrdinal: 2,
          providerThread: { pendingBackgroundTasks: [] },
          message: {
            messageId: MessageId.make("rev-unbound-2"),
            text: "作者 brief：复审。",
            createdBy: "agent",
            creationSource: "mcp",
            senderThreadId: unboundOwnerId,
            attachments: [],
          },
          appContext: [] as TestAppContext,
        });
        assert.isTrue(
          unboundReviewOut.appContext.some(
            (n) => n.key === "t3_runtime_event" && n.text === "热更新复审 V1。",
          ),
        );
        const unboundParentUser = unboundReviewOut.appContext
          .filter((n) => n.key.startsWith("t3_review_parent_user_"))
          .map((n) => n.text)
          .join("");
        assert.include(unboundParentUser, "无 state.md 任务也要把用户原话自动传给审阅者。");
        assert.include(unboundParentUser, `threadId=${unboundCoordId}`);

        // 5. Empty slots cleanly disable injection on hot reload.
        yield* Effect.promise(() =>
          NodeFSP.writeFile(
            promptsPath,
            "## writer_revision\n\n\n## review_followup\n\n\n## callback_milestone\n\n",
            { mode: 0o644 },
          ),
        );
        assert.deepEqual((yield* unbound("antigravity", callbackInput)).appContext, []);
        assert.deepEqual(
          (yield* unbound("codex", { ...reviewBase, runOrdinal: 2 })).appContext,
          [],
        );
        assert.deepEqual(
          (yield* unbound("codex", { ...agentTurnInput, runOrdinal: 2 })).appContext,
          agentTurnInput.appContext,
        );
      } finally {
        clearRuntimePromptsCacheForTests();
        yield* Effect.promise(() => NodeFSP.rm(tmp, { recursive: true, force: true }));
      }
    }),
);
