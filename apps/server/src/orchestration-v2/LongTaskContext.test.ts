import { MessageId, RunId, ScheduledTaskId, ThreadId, TurnItemId } from "@t3tools/contracts";
import { withCurrentTaskSnapshot } from "@t3tools/provider-core/server/ProviderAdapter";
import * as Effect from "effect/Effect";
import * as DateTime from "effect/DateTime";
import { assert, it } from "@effect/vitest";
import { MCP_APP_MODEL_CONTEXT_MAX_BYTES } from "../mcpApps/McpAppModelContext.ts";
import { makeLongTaskContext } from "./LongTaskContext.ts";
import type { ReadLongTaskContextResult } from "./LongTaskContextSource.ts";
import type { ProjectionCommandTiming } from "./ProjectionStore.ts";

const threadId = ThreadId.make("executor");
const parent = ThreadId.make("coordinator");
const enabled = { HOME: "/home/test", T3CODE_LONG_TASK_CONTEXT: "1" };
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
const input = {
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
} as const;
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
};

function makeCommand(
  overrides: Partial<ProjectionCommandTiming> & {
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
    assert.strictEqual(yield* off("antigravity", input), input);
    const on = makeLongTaskContext(baseStore, enabled, read);
    for (const message of ["   /compact", "/custom", ""]) {
      const turn = { ...input, message: { ...input.message, text: message } };
      assert.strictEqual(yield* on("antigravity", turn), turn);
    }
    yield* on("claudeAgent", { ...input, resume: true });
    yield* on("codex", { ...input, inlineContextLength: input.message.text.length });
    assert.equal(attempts, 0);
  }),
);

it.effect(
  "keeps user text separate, uses neutral direct-turn wording without regex hints, and refreshes bound context",
  () =>
    Effect.gen(function* () {
      let result: ReadLongTaskContextResult = bound;
      const on = makeLongTaskContext(baseStore, enabled, async () => result);
      for (const driver of ["antigravity", "claudeAgent", "codex", "pi", "opencode"]) {
        const out = yield* on(driver, input);
        assert.strictEqual(out.message, input.message);
        assert.strictEqual(out.appContext[0], input.appContext[0]);
        const rendered = withCurrentTaskSnapshot(out);
        assert.include(rendered, "单套 32 卡");
        assert.include(rendered, "&lt;/external_t3_current_task_0&gt;");
        assert.include(rendered, "2026-12-15T06:00:00.000Z");
        assert.include(
          rendered,
          "对照当前目标区分新决定、事实和探索性想法；核实会改变行动的依据，只同步已经生效的变化。",
        );
        assert.notInclude(rendered, "用户改判时核对原话");
        assert.notInclude(rendered, "关键路径");
        assert.notInclude(rendered, "成本判断可查");
        assert.notInclude(rendered, "执行反馈");
        assert.notInclude(rendered, "other app");
        assert.ok(rendered.endsWith(input.message.text));
      }
      result = {
        ...bound,
        text: "已撤回",
        contentVersion: "ver-2",
        updatedAt: "2026-12-15T07:00:00.000Z",
      };
      const changed = withCurrentTaskSnapshot(yield* on("pi", input));
      assert.include(changed, "当前有效约束正文有更新");
      assert.notInclude(changed, "32 卡");
      result = { status: "unavailable" };
      const unavailable = withCurrentTaskSnapshot(yield* on("pi", input));
      assert.include(unavailable, "无法确认");
      assert.notInclude(unavailable, "已撤回");
      result = { status: "none" };
      const withdrawn = withCurrentTaskSnapshot(yield* on("pi", input));
      assert.include(withdrawn, "不再绑定原长任务");
      assert.notInclude(withdrawn, "已撤回");
      // Once unbound invalidation is emitted, subsequent unbound turns stay silent.
      assert.strictEqual(yield* on("pi", input), input);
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
      yield* makeLongTaskContext(remote, enabled, async () => bound)("codex", input),
      input,
    );
    for (const status of ["unavailable", "none"] as const) {
      const on = makeLongTaskContext(baseStore, enabled, async () => ({ status }));
      assert.strictEqual(yield* on("opencode", input), input);
    }
    const ambiguous = yield* makeLongTaskContext(baseStore, enabled, async () => ({
      status: "ambiguous",
    }))("codex", input);
    assert.include(withCurrentTaskSnapshot(ambiguous), "多个活跃任务");
    const unrelated = yield* makeLongTaskContext(baseStore, enabled, async () => ({
      ...bound,
      coordinatorThreadId: "stranger",
    }))("pi", input);
    assert.notInclude(withCurrentTaskSnapshot(unrelated), "主控最近");
    const failed = makeLongTaskContext(baseStore, enabled, () =>
      Promise.reject(new Error("private")),
    );
    assert.strictEqual(yield* failed("codex", input), input);
  }),
);

it.effect(
  "preserves Unicode across Codex chunks and warns on excess without a partial decision",
  () =>
    Effect.gen(function* () {
      const source = "约束😀".repeat(1200) + "结束";
      const on = makeLongTaskContext(baseStore, enabled, async () => ({ ...bound, text: source }));
      const out = yield* on("codex", input);
      assert.ok(out.appContext.every((n) => Buffer.byteLength(n.text) <= 4000));
      assert.include(out.appContext.map((n) => n.text).join(""), source);
      const large = makeLongTaskContext(baseStore, enabled, async () => ({
        ...bound,
        text: source.repeat(3),
      }));
      assert.include(withCurrentTaskSnapshot(yield* large("codex", input)), "超过宿主");
    }),
);

it.effect(
  "labels pending work on an automatic wake without treating it as a new user decision",
  () =>
    Effect.gen(function* () {
      const on = makeLongTaskContext(baseStore, enabled, async () => bound);
      const message = {
        ...input.message,
        createdBy: "agent" as const,
        creationSource: "server" as const,
      };
      const out = yield* on("antigravity", {
        ...input,
        message,
        providerThread: { pendingBackgroundTasks: [{ kind: "command", taskId: "background" }] },
      });
      const rendered = withCurrentTaskSnapshot(out);
      assert.include(rendered, "后台工作");
      assert.notInclude(rendered, "对照当前目标区分新决定");
      assert.notInclude(rendered, "用户改判");
      assert.notInclude(rendered, "成本判断");
    }),
);

it.effect(
  "replays 2026-12-16 15:09:52 real anomaly on coordinator turns without consuming alert on prepare() or dismissing after 10ms exit=0",
  () =>
    Effect.gen(function* () {
      const ownerId = ThreadId.make("owner-wave5");
      // 2026-12-16 15:09:52 CST == 2026-12-16T07:09:52.000Z
      let nowMs = Date.parse("2026-12-16T07:09:52.000Z");
      let ownerCommands: ProjectionCommandTiming[] = [
        // 14:10:25 CST -> 14:47:21 CST (36m56s), exitCode 3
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
        // 14:49:06 CST -> in-flight (20m46s at 15:09:52 CST)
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
      const coordTurn = {
        ...input,
        threadId: parent,
        message: { ...input.message, text: "检查当前进展" },
      };

      const first = withCurrentTaskSnapshot(yield* on("antigravity", coordTurn));
      assert.include(first, "执行反馈");
      assert.include(first, "wave5-real-mxfp4");
      assert.include(first, "#11");
      assert.include(first, "36m56s");
      assert.include(first, "exit=3");
      assert.include(first, "#12");
      assert.include(first, "20m46s");
      assert.include(first, "57m42s");
      assert.include(first, "窗口内无零退出命令");

      // Re-running prepare() (e.g. after delivery cancel/retry) MUST NOT clear the active anomaly.
      nowMs = Date.parse("2026-12-16T07:10:12.000Z");
      const second = withCurrentTaskSnapshot(yield* on("antigravity", coordTurn));
      assert.include(second, "执行反馈");
      assert.include(second, "21m06s");
      assert.include(second, "36m56s");

      // Adding an unrelated 10ms exit=0 command (e.g. `ls`) MUST NOT clear the recent 36m56s failure!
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
      const afterLs = withCurrentTaskSnapshot(yield* on("antigravity", coordTurn));
      assert.include(afterLs, "执行反馈");
      assert.include(afterLs, "36m56s");
      assert.include(afterLs, "不能自动证明此前失败已通过");

      // Once the failure ages past the recent risk window (>60m) with no new risks, normal turns go silent.
      nowMs = Date.parse("2026-12-16T08:00:00.000Z");
      const agedOut = withCurrentTaskSnapshot(yield* on("antigravity", coordTurn));
      assert.notInclude(agedOut, "执行反馈");
    }),
);

it.effect(
  "matches real delegatedCompletion wakes (without senderThreadId) on start/steer, ignores plain server notifications, and protects core constraints under 16 KiB",
  () =>
    Effect.gen(function* () {
      const ownerId = ThreadId.make("owner-deploy");
      const nowMs = Date.parse("2026-12-16T07:29:58.189Z"); // 15:29:58.189 CST
      let lastCompletedBoundaryAt: DateTime.Utc | null = null;
      let ownerCommands: ProjectionCommandTiming[] = [
        // 18m slow-ok deploy command that exited 0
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

      // 1. Real delegatedCompletion wake shape (15:29:58.189): createdBy=agent, creationSource=server,
      //    NO senderThreadId, NO scheduledTaskId, delegatedCompletion=true -> MUST trigger feedback!
      const realDelegatedWake = {
        ...input,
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
      assert.notInclude(onRealWake, "对照当前目标区分新决定");

      // 2. Plain agent/server provider notification (NO delegatedCompletion, NO senderThreadId, NO scheduledTaskId)
      //    must NOT be misclassified as a child callback!
      const plainServerNotice = {
        ...input,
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

      // 2b. Direct human turn (no delegatedCompletion on message, even if its run owns a cohort)
      //     stays silent on slow-ok blocks and keeps direct-turn guidance.
      const directHumanTurn = {
        ...input,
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
      assert.include(onDirectHuman, "对照当前目标区分新决定");

      // 3. Once coordinator completes a decision-boundary run AFTER the slow-ok finished, patrol stops repeating it.
      lastCompletedBoundaryAt = DateTime.makeUnsafe("2026-12-16T07:29:00.000Z");
      const patrolTurn = {
        ...input,
        threadId: parent,
        message: {
          ...input.message,
          createdBy: "agent" as const,
          creationSource: "server" as const,
          scheduledTaskId: ScheduledTaskId.make("patrol-1"),
        },
      };
      assert.notInclude(withCurrentTaskSnapshot(yield* on("codex", patrolTurn)), "执行反馈");

      // 4. 16,100 B core task state + 36m failure anomaly MUST preserve core constraints and degrade feedback cleanly!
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
      // Build core state so total core notes are ~16,100 bytes (just under 16,384 B cap).
      snapshotText = "核心授权边界_KEEP_ME\n" + "x".repeat(15_750);
      const tightTurn = { ...input, threadId: parent };
      const tightOut = yield* on("codex", tightTurn);
      const tightRendered = withCurrentTaskSnapshot(tightOut);
      const tightNoteBytes = tightOut.appContext
        .filter((n) => n.delivery === "anchor" || n.delivery === "current")
        .reduce((sum, n) => sum + Buffer.byteLength(n.text), 0);
      assert.isAtMost(tightNoteBytes, MCP_APP_MODEL_CONTEXT_MAX_BYTES);
      assert.include(tightRendered, "核心授权边界_KEEP_ME");
      assert.notInclude(tightRendered, "任务快照超过宿主上下文容量");
      assert.include(tightRendered, "执行反馈");
      assert.isTrue(
        tightOut.appContext
          .filter((n) => n.key.startsWith("t3_current_task_"))
          .every((n) => n.delivery === "anchor"),
      );
      assert.isTrue(
        tightOut.appContext
          .filter((n) => n.key.startsWith("t3_task_signal"))
          .every((n) => n.delivery === "current"),
      );

      // Even at 16,370 B where NO telemetry line fits, core constraints STILL survive intact!
      snapshotText = "核心授权边界_EXTREME\n" + "y".repeat(16_015);
      const extremeOut = yield* on("codex", tightTurn);
      const extremeRendered = withCurrentTaskSnapshot(extremeOut);
      const extremeNoteBytes = extremeOut.appContext
        .filter((n) => n.delivery === "anchor" || n.delivery === "current")
        .reduce((sum, n) => sum + Buffer.byteLength(n.text), 0);
      assert.isAtMost(extremeNoteBytes, MCP_APP_MODEL_CONTEXT_MAX_BYTES);
      assert.include(extremeRendered, "核心授权边界_EXTREME");
      assert.notInclude(extremeRendered, "任务快照超过宿主上下文容量");

      // 5. Conflicting main/coordinator identity reports explicit incomplete coverage on patrol without reading owners.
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
      const longBody = "约束块".repeat(600); // > 4000 bytes UTF-8 -> 2 chunks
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
        ...input,
        message: {
          ...input.message,
          createdBy: "agent" as const,
          creationSource: "server" as const,
        },
      };

      // Turn 1: 2 stable anchor chunks (delivery: "anchor"), ZERO transient signal on quiet agent turn.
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
      assert.notInclude(turn1Anchors.map((n) => n.text).join(""), "2026-12-16T08:00:00.000Z");

      // Turn 2: lower state.md changed -> updatedAt advances, semantic contentVersion stays identical.
      // Anchor bytes must be bit-for-bit identical and NO "有更新" transient signal is emitted.
      result = {
        ...bound,
        text: longBody,
        contentVersion: "semantic-v1",
        updatedAt: "2026-12-16T09:30:00.000Z",
      };
      const turn2 = yield* on("codex", agentTurn);
      const turn2Anchors = turn2.appContext.filter((n) => n.key.startsWith("t3_current_task_"));
      const turn2Signals = turn2.appContext.filter((n) => n.key.startsWith("t3_task_signal"));
      assert.deepEqual(turn2Anchors, turn1Anchors);
      assert.equal(turn2Signals.length, 0);

      // Turn 3: constraints shorten from 2 chunks to 1 chunk -> explicit retired-chunk invalidation in t3_task_signal.
      result = {
        ...bound,
        text: "精简后的唯一有效约束",
        contentVersion: "semantic-v2",
        updatedAt: "2026-12-16T09:35:00.000Z",
      };
      const turn3 = yield* on("codex", agentTurn);
      const turn3Anchors = turn3.appContext.filter((n) => n.key.startsWith("t3_current_task_"));
      const turn3Signals = turn3.appContext.filter((n) => n.key.startsWith("t3_task_signal"));
      assert.equal(turn3Anchors.length, 1);
      assert.equal(turn3Anchors[0]?.key, "t3_current_task_0");
      assert.equal(turn3Anchors[0]?.delivery, "anchor");
      assert.equal(turn3Signals.length, 1);
      assert.equal(turn3Signals[0]?.key, "t3_task_signal");
      assert.equal(turn3Signals[0]?.delivery, "current");
      assert.include(turn3Signals[0]?.text ?? "", "由 2 块缩减为 1 块");
      assert.include(turn3Signals[0]?.text ?? "", "t3_current_task_1");

      // Turn 4: task switch -> explicit task-switch invalidation in t3_task_signal.
      result = {
        ...bound,
        directory: "/test/active/other-task",
        text: "新任务约束",
        contentVersion: "other-v1",
        updatedAt: "2026-12-16T09:40:00.000Z",
      };
      const turn4 = yield* on("codex", agentTurn);
      const turn4Signals = turn4.appContext.filter((n) => n.key.startsWith("t3_task_signal"));
      assert.equal(turn4Signals.length, 1);
      assert.include(turn4Signals[0]?.text ?? "", "已切换绑定长任务");

      // Turn 5: unbind -> NO t3_current_task_* anchors, explicit unbind signal in t3_task_signal.
      result = { status: "none" };
      const turn5 = yield* on("codex", agentTurn);
      assert.equal(turn5.appContext.filter((n) => n.key.startsWith("t3_current_task_")).length, 0);
      const turn5Signals = turn5.appContext.filter((n) => n.key.startsWith("t3_task_signal"));
      assert.equal(turn5Signals.length, 1);
      assert.equal(turn5Signals[0]?.delivery, "current");
      assert.include(turn5Signals[0]?.text ?? "", "不再绑定原长任务");

      // Turn 6: still unbound -> completely silent (input returned unchanged).
      assert.strictEqual(yield* on("codex", agentTurn), agentTurn);
    }),
);
