import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import {
  EnvironmentId,
  EventId,
  GuestMessageId,
  GuestShareId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  ScheduledTaskId,
  ThreadId,
  TurnItemId,
  type ModelSelection,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import type { LongTaskMetaBinding } from "./LongTaskContextSource.ts";
import {
  evaluateLongTaskTiming,
  formatCompactLongTaskTimingFeedback,
  formatDurationMs,
  formatLongTaskTimingFeedback,
  summarizeThreadCommands,
  unionDurationMs,
  type LongTaskTimingStore,
  type LongTaskTimingThread,
} from "./LongTaskTiming.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

const coordinatorId = ThreadId.make("thread-coord");
const ownerId = ThreadId.make("thread-owner-wave5");
const rootLineage = {
  parentThreadId: null,
  relationshipToParent: null,
  rootThreadId: coordinatorId,
} as const;
const childLineage = {
  parentThreadId: coordinatorId,
  relationshipToParent: "subagent",
  rootThreadId: coordinatorId,
} as const;

function makeTiming(
  overrides: Omit<Partial<ProjectionStore.ProjectionCommandTiming>, "itemId" | "updatedAt"> & {
    readonly threadId: ThreadId;
    readonly itemId: string;
    readonly updatedAt: string;
  },
): ProjectionStore.ProjectionCommandTiming {
  return {
    threadId: overrides.threadId,
    runId: overrides.runId ?? RunId.make("run-1"),
    itemId: TurnItemId.make(overrides.itemId),
    ordinal: overrides.ordinal ?? 1,
    startedAt: overrides.startedAt ?? null,
    completedAt: overrides.completedAt ?? null,
    updatedAt: DateTime.makeUnsafe(overrides.updatedAt),
    status: overrides.status ?? "completed",
    exitCode: overrides.exitCode === undefined ? 0 : overrides.exitCode,
    outputIndicatesFailure: overrides.outputIndicatesFailure ?? false,
    monitor: overrides.monitor ?? false,
    runRequestedAt: overrides.runRequestedAt ?? null,
    runStartedAt: overrides.runStartedAt ?? null,
    runCompletedAt: overrides.runCompletedAt ?? null,
  };
}

const projectionTestLayer = ProjectionStore.layer.pipe(
  Layer.provide(NodeCrypto.layerDigest),
  Layer.provideMerge(SqlitePersistence.layerMemory),
);

it("computes deduplicated union duration for overlapping, nested and disjoint intervals", () => {
  assert.equal(unionDurationMs([]), 0);
  // 0..10m + 4..12m + 2..8m (nested) + 15..18m (disjoint) => 12m + 3m = 15m (900_000 ms)
  assert.equal(
    unionDurationMs([
      [0, 600_000],
      [240_000, 720_000],
      [120_000, 480_000],
      [900_000, 1_080_000],
      [500_000, 500_000], // zero-length ignored
    ]),
    900_000,
  );
  assert.equal(formatDurationMs(45_000), "45s");
  assert.equal(formatDurationMs(2_216_000), "36m56s");
  assert.equal(formatDurationMs(1_246_000), "20m46s");
  assert.equal(formatDurationMs(3_600_000), "1h00m");
  assert.equal(formatDurationMs(3_725_000), "1h02m05s");
});

it("replays the 2026-12-16 15:09:52 CST real case accurately", () => {
  // 2026-12-16 15:09:52 CST == 2026-12-16T07:09:52.000Z
  const nowMs = Date.parse("2026-12-16T07:09:52.000Z");
  const windowStartMs = Date.parse("2026-12-16T02:25:00.000Z");

  const summary = summarizeThreadCommands(
    [
      // 14:10:25 CST -> 14:47:21 CST (36m56s = 2216s), exitCode 3
      makeTiming({
        threadId: ownerId,
        itemId: "item-1",
        ordinal: 11,
        status: "completed",
        exitCode: 3,
        startedAt: DateTime.makeUnsafe("2026-12-16T06:10:25.000Z"),
        completedAt: DateTime.makeUnsafe("2026-12-16T06:47:21.000Z"),
        updatedAt: "2026-12-16T06:47:21.000Z",
      }),
      // 14:49:06 CST -> still running (20m46s = 1246s)
      makeTiming({
        threadId: ownerId,
        itemId: "item-2",
        ordinal: 12,
        status: "running",
        exitCode: null,
        startedAt: DateTime.makeUnsafe("2026-12-16T06:49:06.000Z"),
        completedAt: null,
        updatedAt: "2026-12-16T06:49:06.000Z",
      }),
    ],
    {
      threadId: ownerId,
      label: "wave5-real-mxfp4",
      tracks: ["wave5-real-mxfp4"],
      nowMs,
      windowStartMs,
    },
  );

  assert.equal(summary.totalCommandCount, 2);
  assert.equal(summary.totalWallClockMs, 3_462_000); // 57m42s
  assert.equal(summary.failedCount, 1);
  assert.equal(summary.failedWallClockMs, 2_216_000); // 36m56s
  assert.equal(summary.mostRecentFailure?.durationMs, 2_216_000);
  assert.equal(summary.mostRecentFailure?.exitCode, 3);
  assert.equal(summary.recentFailedCount, 1);
  assert.equal(summary.longestInFlightMs, 1_246_000); // 20m46s
  assert.equal(summary.inFlightCommands[0]?.timingExact, true);
  assert.equal(summary.lastCompletedZeroExitAtMs, null);
  assert.equal(summary.sinceLastCleanResultMs, null);
  assert.equal(summary.hasNotableAnomaly, true);

  const report = {
    nowMs,
    windowStartMs,
    coverage: "complete" as const,
    incompleteReasons: [],
    coordinator: null,
    owners: [summary],
    hasNotableAnomaly: true,
  };
  const feedback = formatLongTaskTimingFeedback(report, "turn");
  assert.isDefined(feedback);
  assert.include(feedback!, "执行反馈");
  assert.include(feedback!, "wave5-real-mxfp4");
  assert.include(feedback!, "#11");
  assert.include(feedback!, "36m56s");
  assert.include(feedback!, "exit=3");
  assert.include(feedback!, "#12");
  assert.include(feedback!, "20m46s");
  assert.include(feedback!, "57m42s");
  assert.include(feedback!, "窗口内无零退出命令");

  const compact = formatCompactLongTaskTimingFeedback(report, "turn");
  assert.isDefined(compact);
  assert.include(compact!, "wave5-real-mxfp4");
  assert.include(compact!, "失败#11(36m56s)");
  assert.include(compact!, "在途#12(20m46s)");
});

it("does NOT dismiss a recent 36m40s failure when followed by an unrelated 10ms zero-exit command", () => {
  const nowMs = Date.parse("2026-12-16T07:00:00.000Z");
  const windowStartMs = Date.parse("2026-12-16T05:00:00.000Z");

  const summary = summarizeThreadCommands(
    [
      makeTiming({
        threadId: ownerId,
        itemId: "long-test-fail",
        ordinal: 7,
        status: "completed",
        exitCode: 3,
        startedAt: DateTime.makeUnsafe("2026-12-16T06:10:00.000Z"),
        completedAt: DateTime.makeUnsafe("2026-12-16T06:46:40.000Z"),
        updatedAt: "2026-12-16T06:46:40.000Z",
      }),
      // Unrelated 10ms `ls` zero-exit command after the failure
      makeTiming({
        threadId: ownerId,
        itemId: "ls-zero",
        ordinal: 8,
        status: "completed",
        exitCode: 0,
        startedAt: DateTime.makeUnsafe("2026-12-16T06:47:00.000Z"),
        completedAt: DateTime.makeUnsafe("2026-12-16T06:47:00.010Z"),
        updatedAt: "2026-12-16T06:47:00.010Z",
      }),
    ],
    {
      threadId: ownerId,
      label: "wave5-real-mxfp4",
      tracks: ["wave5-real-mxfp4"],
      nowMs,
      windowStartMs,
    },
  );

  assert.equal(summary.recentFailedCount, 1);
  assert.equal(summary.lastCompletedZeroExitAtMs, Date.parse("2026-12-16T06:47:00.010Z"));
  assert.equal(summary.hasNotableAnomaly, true);

  const feedback = formatLongTaskTimingFeedback(
    {
      nowMs,
      windowStartMs,
      coverage: "complete",
      incompleteReasons: [],
      coordinator: null,
      owners: [summary],
      hasNotableAnomaly: true,
    },
    "turn",
  );
  assert.isDefined(feedback);
  assert.include(feedback!, "#7");
  assert.include(feedback!, "36m40s");
  assert.include(feedback!, "不能自动证明此前失败已通过");
});

it("surfaces 40m51.75s unknown-outcome commands with ordinal and does NOT misattribute runStartedAt when startedAt is missing", () => {
  const nowMs = Date.parse("2026-12-16T08:00:00.000Z");
  const windowStartMs = Date.parse("2026-12-16T06:00:00.000Z");

  // 1. Real-shape 40m51.75s command completed with exitCode=null, outputIndicatesFailure=false
  const unknownSummary = summarizeThreadCommands(
    [
      makeTiming({
        threadId: ownerId,
        itemId: "unknown-40m",
        ordinal: 19,
        status: "completed",
        exitCode: null,
        outputIndicatesFailure: false,
        startedAt: DateTime.makeUnsafe("2026-12-16T07:10:00.000Z"),
        completedAt: DateTime.makeUnsafe("2026-12-16T07:50:51.750Z"),
        updatedAt: "2026-12-16T07:50:51.750Z",
      }),
    ],
    {
      threadId: ownerId,
      label: "wave7-unknown",
      tracks: ["wave7-unknown"],
      nowMs,
      windowStartMs,
    },
  );

  assert.equal(unknownSummary.unknownOutcomeCount, 1);
  assert.equal(unknownSummary.recentUnknownOutcomeCount, 1);
  assert.equal(unknownSummary.recentMostRecentUnknownOutcome?.ordinal, 19);
  assert.equal(unknownSummary.recentMostRecentUnknownOutcome?.durationMs, 2_451_750);
  assert.equal(unknownSummary.hasNotableAnomaly, true);

  const unknownFeedback = formatLongTaskTimingFeedback(
    {
      nowMs,
      windowStartMs,
      coverage: "complete",
      incompleteReasons: [],
      coordinator: null,
      owners: [unknownSummary],
      hasNotableAnomaly: true,
    },
    "turn",
  );
  assert.isDefined(unknownFeedback);
  assert.include(unknownFeedback!, "结果未知命令 #19 耗时 40m52s");
  assert.include(unknownFeedback!, "无退出码，不能视为通过或失败");

  // 2. Fresh in-flight command with startedAt=null inside a 2-hour-old run MUST NOT be misreported as 2h in-flight!
  const missingStartSummary = summarizeThreadCommands(
    [
      makeTiming({
        threadId: ownerId,
        itemId: "fresh-no-start",
        ordinal: 25,
        status: "running",
        exitCode: null,
        startedAt: null,
        completedAt: null,
        updatedAt: "2026-12-16T07:59:50.000Z", // 10s ago
        runStartedAt: DateTime.makeUnsafe("2026-12-16T06:00:00.000Z"), // 2h ago
      }),
    ],
    {
      threadId: ownerId,
      label: "long-session-owner",
      tracks: ["long-session-owner"],
      nowMs,
      windowStartMs,
    },
  );

  assert.equal(missingStartSummary.inFlightCommands.length, 1);
  assert.equal(missingStartSummary.inFlightCommands[0]!.timingExact, false);
  assert.equal(missingStartSummary.inFlightCommands[0]!.elapsedMs, 10_000);
  assert.equal(missingStartSummary.inFlightCommands[0]!.runUpperBoundMs, 2 * 60 * 60 * 1000);
  // Must NOT falsely trigger 5m anomaly on normal turn!
  assert.equal(missingStartSummary.hasNotableAnomaly, false);

  // On patrol, it explicitly labels missing start time + run upper bound instead of faking 2h elapsed.
  const missingStartReport = {
    nowMs,
    windowStartMs,
    coverage: "complete" as const,
    incompleteReasons: [],
    coordinator: null,
    owners: [missingStartSummary],
    hasNotableAnomaly: false,
  };
  const patrolMissingStart = formatLongTaskTimingFeedback(missingStartReport, "scheduled-patrol");
  assert.isDefined(patrolMissingStart);
  assert.include(patrolMissingStart!, "缺命令开始时间");
  assert.include(patrolMissingStart!, "最近更新距今 10s");
  assert.include(patrolMissingStart!, "所属轮次已 2h00m");

  // Compact feedback under tight 16 KiB budget MUST also preserve timingExact semantics!
  const compactMissingStart = formatCompactLongTaskTimingFeedback(
    missingStartReport,
    "scheduled-patrol",
  );
  assert.isDefined(compactMissingStart);
  assert.include(compactMissingStart!, "在途#25(更新距今10s)");
  assert.notInclude(compactMissingStart!, "在途#25(10s)");
});

it("deduplicates overlapping parallel failures, ignores monitor commands, and keeps healthy fast commands silent even when aggregate >= 5m", () => {
  const nowMs = Date.parse("2026-12-16T08:00:00.000Z");
  const windowStartMs = Date.parse("2026-12-16T07:00:00.000Z");

  // 1. Overlapping parallel failures + monitor exclusion
  const parallelSummary = summarizeThreadCommands(
    [
      makeTiming({
        threadId: ownerId,
        itemId: "fail-a",
        ordinal: 1,
        status: "cancelled",
        exitCode: null,
        startedAt: DateTime.makeUnsafe("2026-12-16T07:10:00.000Z"),
        completedAt: DateTime.makeUnsafe("2026-12-16T07:20:00.000Z"),
        updatedAt: "2026-12-16T07:20:00.000Z",
      }),
      makeTiming({
        threadId: ownerId,
        itemId: "fail-b",
        ordinal: 2,
        status: "completed",
        exitCode: 0,
        outputIndicatesFailure: true,
        startedAt: DateTime.makeUnsafe("2026-12-16T07:14:00.000Z"),
        completedAt: DateTime.makeUnsafe("2026-12-16T07:22:00.000Z"),
        updatedAt: "2026-12-16T07:22:00.000Z",
      }),
      makeTiming({
        threadId: ownerId,
        itemId: "monitor-1",
        ordinal: 3,
        status: "running",
        exitCode: null,
        monitor: true,
        startedAt: DateTime.makeUnsafe("2026-12-16T06:00:00.000Z"),
        completedAt: null,
        updatedAt: "2026-12-16T06:00:00.000Z",
      }),
    ],
    {
      threadId: ownerId,
      label: "parallel-owner",
      tracks: ["parallel-owner"],
      nowMs,
      windowStartMs,
    },
  );
  // Union of [07:10, 07:20] and [07:14, 07:22] is 12m (720_000 ms), NOT sum 18m!
  assert.equal(parallelSummary.failedCount, 2);
  assert.equal(parallelSummary.failedWallClockMs, 720_000);
  assert.equal(parallelSummary.totalWallClockMs, 720_000);
  assert.equal(parallelSummary.inFlightCommands.length, 0);
  assert.equal(parallelSummary.hasNotableAnomaly, true);

  // 2. 400 healthy fast 1-second commands totaling 6m40s (>= 5m aggregate) -> 100% SILENT across ALL triggers!
  const fastCommands: ProjectionStore.ProjectionCommandTiming[] = [];
  const baseStart = Date.parse("2026-12-16T07:20:00.000Z");
  for (let i = 0; i < 400; i += 1) {
    const s = baseStart + i * 2_000;
    const e = s + 1_000;
    fastCommands.push(
      makeTiming({
        threadId: ownerId,
        itemId: `fast-${i}`,
        ordinal: i + 1,
        status: "completed",
        exitCode: 0,
        startedAt: DateTime.makeUnsafe(s),
        completedAt: DateTime.makeUnsafe(e),
        updatedAt: new Date(e).toISOString(),
      }),
    );
  }
  const healthyAggregate = summarizeThreadCommands(fastCommands, {
    threadId: ownerId,
    label: "healthy-many-fast",
    tracks: ["healthy-many-fast"],
    nowMs,
    windowStartMs,
  });
  assert.equal(healthyAggregate.totalWallClockMs, 400_000); // 6m40s >= 5m!
  assert.equal(healthyAggregate.slowSuccessCommands.length, 0);
  assert.equal(healthyAggregate.hasNotableAnomaly, false);

  const healthyReport = {
    nowMs,
    windowStartMs,
    coverage: "complete" as const,
    incompleteReasons: [],
    coordinator: null,
    owners: [healthyAggregate],
    hasNotableAnomaly: false,
  };
  assert.isUndefined(formatLongTaskTimingFeedback(healthyReport, "turn"));
  assert.isUndefined(formatLongTaskTimingFeedback(healthyReport, "child-callback"));
  assert.isUndefined(formatLongTaskTimingFeedback(healthyReport, "scheduled-patrol"));
});

it("deduplicates slow zero-exit commands strictly by completed decision-boundary runs without missing first patrol or repeating old pairs", () => {
  const nowMs = Date.parse("2026-12-16T09:00:00.000Z");
  const windowStartMs = Date.parse("2026-12-16T07:00:00.000Z");

  const fourSlowCommands = [
    makeTiming({
      threadId: ownerId,
      itemId: "slow-1",
      ordinal: 5,
      status: "completed",
      exitCode: 0,
      startedAt: DateTime.makeUnsafe("2026-12-16T08:05:00.000Z"),
      completedAt: DateTime.makeUnsafe("2026-12-16T08:11:40.000Z"), // 6m40s
      updatedAt: "2026-12-16T08:11:40.000Z",
    }),
    makeTiming({
      threadId: ownerId,
      itemId: "slow-2",
      ordinal: 9,
      status: "completed",
      exitCode: 0,
      startedAt: DateTime.makeUnsafe("2026-12-16T08:15:00.000Z"),
      completedAt: DateTime.makeUnsafe("2026-12-16T08:25:00.000Z"), // 10m00s
      updatedAt: "2026-12-16T08:25:00.000Z",
    }),
    makeTiming({
      threadId: ownerId,
      itemId: "slow-3",
      ordinal: 14,
      status: "completed",
      exitCode: 0,
      startedAt: DateTime.makeUnsafe("2026-12-16T08:28:00.000Z"),
      completedAt: DateTime.makeUnsafe("2026-12-16T08:46:00.000Z"), // 18m00s
      updatedAt: "2026-12-16T08:46:00.000Z",
    }),
    makeTiming({
      threadId: ownerId,
      itemId: "slow-4",
      ordinal: 18,
      status: "completed",
      exitCode: 0,
      startedAt: DateTime.makeUnsafe("2026-12-16T08:47:00.000Z"),
      completedAt: DateTime.makeUnsafe("2026-12-16T08:53:00.000Z"), // 6m00s
      updatedAt: "2026-12-16T08:53:00.000Z",
    }),
  ];

  // 1. All 4 newly seen slow-ok ordinals surface on patrol without Top-3 truncation.
  const summary = summarizeThreadCommands(fourSlowCommands, {
    threadId: ownerId,
    label: "wave7-deploy",
    tracks: ["wave7-deploy"],
    nowMs,
    windowStartMs,
  });
  assert.equal(summary.slowSuccessCommands.length, 4);
  assert.equal(summary.reportableSlowSuccessCommands.length, 4);

  const report = {
    nowMs,
    windowStartMs,
    coverage: "complete" as const,
    incompleteReasons: [],
    coordinator: null,
    owners: [summary],
    hasNotableAnomaly: false,
  };
  assert.isUndefined(formatLongTaskTimingFeedback(report, "turn"));
  const onPatrol = formatLongTaskTimingFeedback(report, "scheduled-patrol");
  assert.isDefined(onPatrol);
  assert.include(onPatrol!, "慢成功命令 4 条");
  assert.include(onPatrol!, "#14 18m00s");
  assert.include(onPatrol!, "#9 10m00s");
  assert.include(onPatrol!, "#5 6m40s");
  assert.include(onPatrol!, "#18 6m00s");

  // 2. Pair of already-seen slow-ok commands (#5, #9) completed BEFORE last completed callback/patrol
  //    MUST NOT be repeated endlessly on subsequent callbacks/patrols!
  const pairAlreadySeen = summarizeThreadCommands([fourSlowCommands[0]!, fourSlowCommands[1]!], {
    threadId: ownerId,
    label: "wave7-deploy",
    tracks: ["wave7-deploy"],
    nowMs,
    windowStartMs,
    lastDecisionBoundaryCompletedAtMs: Date.parse("2026-12-16T08:26:00.000Z"),
  });
  assert.equal(pairAlreadySeen.slowSuccessCommands.length, 2);
  assert.equal(pairAlreadySeen.reportableSlowSuccessCommands.length, 0);
  assert.isUndefined(
    formatLongTaskTimingFeedback(
      {
        nowMs,
        windowStartMs,
        coverage: "complete",
        incompleteReasons: [],
        coordinator: null,
        owners: [pairAlreadySeen],
        hasNotableAnomaly: false,
      },
      "child-callback",
    ),
  );

  // 3. When a 3rd NEW slow-ok command (#14) completes after the 08:26 boundary, ONLY #14 is listed
  //    along with the recent cumulative count (近期累计 3 条).
  const oneNewAfterPair = summarizeThreadCommands(
    [fourSlowCommands[0]!, fourSlowCommands[1]!, fourSlowCommands[2]!],
    {
      threadId: ownerId,
      label: "wave7-deploy",
      tracks: ["wave7-deploy"],
      nowMs,
      windowStartMs,
      lastDecisionBoundaryCompletedAtMs: Date.parse("2026-12-16T08:26:00.000Z"),
    },
  );
  assert.equal(oneNewAfterPair.reportableSlowSuccessCommands.length, 1);
  assert.equal(oneNewAfterPair.reportableSlowSuccessCommands[0]!.ordinal, 14);
  const onNewPatrol = formatLongTaskTimingFeedback(
    {
      nowMs,
      windowStartMs,
      coverage: "complete",
      incompleteReasons: [],
      coordinator: null,
      owners: [oneNewAfterPair],
      hasNotableAnomaly: false,
    },
    "scheduled-patrol",
  );
  assert.isDefined(onNewPatrol);
  assert.include(onNewPatrol!, "慢成功命令 1 条（#14 18m00s；近期累计 3 条）");
  assert.notInclude(onNewPatrol!, "#5");
  assert.notInclude(onNewPatrol!, "#9");

  // 4. Real 11:52:29.925 -> 11:52:51.309 -> 11:56:15.952 -> 12:07:21 -> 12:08:53.346 CST replay:
  //    a slow-ok command (#39000032) that finished AFTER the previous boundary message arrived (11:52:29)
  //    but BEFORE that coordinator run completed (11:56:15) MUST still appear on the next callback (12:08:53)!
  const replayNowMs = Date.parse("2026-12-16T04:08:53.346Z"); // 12:08:53.346 CST
  const replayWindowMs = Date.parse("2026-12-16T02:08:53.346Z");
  const prevBoundaryMsgCreatedAtMs = Date.parse("2026-12-16T03:52:29.925Z"); // 11:52:29.925 CST
  const midRunSlowSummary = summarizeThreadCommands(
    [
      makeTiming({
        threadId: ownerId,
        itemId: "slow-mid-run",
        ordinal: 39000032,
        status: "completed",
        exitCode: 0,
        startedAt: DateTime.makeUnsafe("2026-12-16T03:45:19.309Z"),
        completedAt: DateTime.makeUnsafe("2026-12-16T03:52:51.309Z"), // 11:52:51.309 CST (7m32s)
        updatedAt: "2026-12-16T03:52:51.309Z",
      }),
      makeTiming({
        threadId: ownerId,
        itemId: "slow-after-run",
        ordinal: 40000035,
        status: "completed",
        exitCode: 0,
        startedAt: DateTime.makeUnsafe("2026-12-16T03:58:32.000Z"),
        completedAt: DateTime.makeUnsafe("2026-12-16T04:07:21.000Z"), // 12:07:21 CST (8m49s)
        updatedAt: "2026-12-16T04:07:21.000Z",
      }),
    ],
    {
      threadId: ownerId,
      label: "wave5-owner",
      tracks: ["wave5-owner"],
      nowMs: replayNowMs,
      windowStartMs: replayWindowMs,
      lastDecisionBoundaryCompletedAtMs: prevBoundaryMsgCreatedAtMs,
    },
  );
  assert.deepEqual(
    midRunSlowSummary.reportableSlowSuccessCommands.map((c) => c.ordinal),
    [40000035, 39000032],
  );
  const midRunFeedback = formatLongTaskTimingFeedback(
    {
      nowMs: replayNowMs,
      windowStartMs: replayWindowMs,
      coverage: "complete",
      incompleteReasons: [],
      coordinator: null,
      owners: [midRunSlowSummary],
      hasNotableAnomaly: false,
    },
    "child-callback",
  );
  assert.isDefined(midRunFeedback);
  assert.include(midRunFeedback!, "#39000032 7m32s");
  assert.include(midRunFeedback!, "#40000035 8m49s");
});

it.effect(
  "enforces strict ownership and isolation boundaries with explicit incomplete coverage and zero cross-thread leakage",
  () =>
    Effect.gen(function* () {
      const nowMs = Date.parse("2026-12-16T08:00:00.000Z");
      const queriedThreads: ThreadId[] = [];
      const remoteDelegatedId = ThreadId.make("owner-delegated-remote");
      const guestSharedId = ThreadId.make("owner-guest");
      const unadoptedLinkId = ThreadId.make("owner-link");
      const unrelatedLocalId = ThreadId.make("owner-unrelated");
      const verifiedAppOwnedId = ThreadId.make("owner-app-owned");

      const threads = new Map<ThreadId, LongTaskTimingThread>([
        [coordinatorId, { id: coordinatorId, lineage: rootLineage }],
        [
          remoteDelegatedId,
          {
            id: remoteDelegatedId,
            lineage: childLineage,
            delegatedFrom: {
              environmentId: EnvironmentId.make("remote-env"),
              threadId: coordinatorId,
              taskId: NodeId.make("task-1"),
            },
          },
        ],
        [
          guestSharedId,
          {
            id: guestSharedId,
            lineage: childLineage,
            guestShare: {
              shareId: GuestShareId.make("share-1"),
              access: "read",
              createdAt: DateTime.makeUnsafe("2026-12-16T06:00:00.000Z"),
            },
          },
        ],
        [
          unadoptedLinkId,
          {
            id: unadoptedLinkId,
            lineage: childLineage,
            linkOrigin: { sessionId: "remote-sess", label: "remote" },
          },
        ],
        [
          unrelatedLocalId,
          {
            id: unrelatedLocalId,
            lineage: {
              parentThreadId: ThreadId.make("other-coord"),
              relationshipToParent: "subagent",
              rootThreadId: ThreadId.make("other-coord"),
            },
          },
        ],
        [
          verifiedAppOwnedId,
          {
            id: verifiedAppOwnedId,
            lineage: {
              parentThreadId: null,
              relationshipToParent: null,
              rootThreadId: verifiedAppOwnedId,
            },
          },
        ],
      ]);

      const store: LongTaskTimingStore = {
        findThread: (id) => Effect.succeed(threads.get(id) ?? null),
        listAppOwnedChildThreadIds: () => Effect.succeed([verifiedAppOwnedId]),
        listThreadCommandTimings: (id) => {
          queriedThreads.push(id);
          return Effect.succeed([
            makeTiming({
              threadId: id,
              itemId: `cmd-${id}`,
              status: "completed",
              exitCode: 9,
              startedAt: DateTime.makeUnsafe("2026-12-16T07:10:00.000Z"),
              completedAt: DateTime.makeUnsafe("2026-12-16T07:30:00.000Z"),
              updatedAt: "2026-12-16T07:30:00.000Z",
            }),
          ]);
        },
        getLastCompletedDecisionBoundaryAt: () => Effect.succeed(null),
      };

      // 1. Conflicting main/coordinator identity -> incomplete coverage, NEVER queries any owner thread.
      queriedThreads.length = 0;
      const conflictBinding: LongTaskMetaBinding = {
        role: "coordinator",
        leadIdentityConflict: true,
        hasCorruptOwnerSlots: false,
        owners: [{ track: "verified", threadId: verifiedAppOwnedId }],
        hasExcludedOwners: false,
      };
      const conflictReport = yield* evaluateLongTaskTiming({
        store,
        coordinatorThreadId: coordinatorId,
        coordinatorThread: threads.get(coordinatorId)!,
        binding: conflictBinding,
        nowMs,
      });
      assert.isNotNull(conflictReport);
      assert.equal(conflictReport!.coverage, "incomplete");
      assert.include(conflictReport!.incompleteReasons, "lead-identity-conflict");
      assert.equal(conflictReport!.owners.length, 0);
      assert.deepEqual(queriedThreads, [coordinatorId]);

      // 2. Missing binding -> incomplete coverage, zero reads.
      queriedThreads.length = 0;
      const missingReport = yield* evaluateLongTaskTiming({
        store,
        coordinatorThreadId: coordinatorId,
        coordinatorThread: threads.get(coordinatorId)!,
        binding: undefined,
        nowMs,
      });
      assert.isNotNull(missingReport);
      assert.equal(missingReport!.coverage, "incomplete");
      assert.deepEqual(missingReport!.incompleteReasons, ["missing-binding"]);
      assert.deepEqual(queriedThreads, []);

      // 3. Isolation violations + unverified lineage rejected; only verified app-owned child read.
      queriedThreads.length = 0;
      const mixedBinding: LongTaskMetaBinding = {
        role: "coordinator",
        leadIdentityConflict: false,
        hasCorruptOwnerSlots: false,
        owners: [
          { track: "remote-delegated", threadId: remoteDelegatedId },
          { track: "guest", threadId: guestSharedId },
          { track: "unadopted-link", threadId: unadoptedLinkId },
          { track: "unrelated", threadId: unrelatedLocalId },
          { track: "verified", threadId: verifiedAppOwnedId },
        ],
        hasExcludedOwners: false,
      };
      const mixedReport = yield* evaluateLongTaskTiming({
        store,
        coordinatorThreadId: coordinatorId,
        coordinatorThread: threads.get(coordinatorId)!,
        binding: mixedBinding,
        nowMs,
      });
      assert.isNotNull(mixedReport);
      assert.equal(mixedReport!.coverage, "incomplete");
      assert.include(mixedReport!.incompleteReasons, "owner-isolation-violation");
      assert.include(mixedReport!.incompleteReasons, "owner-lineage-unverified");
      assert.deepEqual(queriedThreads, [coordinatorId, verifiedAppOwnedId]);
      assert.equal(mixedReport!.owners.length, 1);
      assert.equal(mixedReport!.owners[0]!.label, "verified");
    }),
);

it.effect(
  "ProjectionStore.listThreadCommandTimings & getLastCompletedDecisionBoundaryAt read only scalar metadata and ignore ordinary human turns",
  () =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const projectId = ProjectId.make("proj-1");
      const thread = ThreadId.make("thread-sqlite-timing");
      const runId = RunId.make("run-sqlite-1");
      const patrolRunId = RunId.make("run-sqlite-patrol");
      const humanRunId = RunId.make("run-sqlite-human");
      const driver = ProviderDriverKind.make("codex");
      const modelSelection = {
        instanceId: ProviderInstanceId.make("codex"),
        model: "gpt-5.4",
      } satisfies ModelSelection;

      yield* store.apply({
        id: EventId.make("ev-1"),
        threadId: thread,
        occurredAt: DateTime.makeUnsafe("2026-12-16T06:00:00.000Z"),
        type: "thread.created",
        payload: {
          id: thread,
          projectId,
          title: "SQLite timing test",
          providerInstanceId: modelSelection.instanceId,
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          activeProviderThreadId: null,
          lineage: {
            parentThreadId: null,
            relationshipToParent: null,
            rootThreadId: thread,
          },
          forkedFrom: null,
          createdAt: DateTime.makeUnsafe("2026-12-16T06:00:00.000Z"),
          updatedAt: DateTime.makeUnsafe("2026-12-16T06:00:00.000Z"),
          archivedAt: null,
          deletedAt: null,
          lastVisitedAt: null,
          settledOverride: null,
          settledAt: null,
          createdBy: "user",
          creationSource: "web",
        },
      });

      // 1. Completed patrol decision-boundary run at 06:05:00
      yield* store.apply({
        id: EventId.make("ev-2a"),
        threadId: thread,
        runId: patrolRunId,
        nodeId: null,
        driver,
        providerInstanceId: modelSelection.instanceId,
        occurredAt: DateTime.makeUnsafe("2026-12-16T06:05:00.000Z"),
        type: "run.created",
        payload: {
          id: patrolRunId,
          threadId: thread,
          ordinal: 1,
          providerInstanceId: modelSelection.instanceId,
          modelSelection,
          providerThreadId: null,
          userMessageId: MessageId.make("msg-patrol"),
          rootNodeId: null,
          activeAttemptId: null,
          status: "completed",
          requestedAt: DateTime.makeUnsafe("2026-12-16T06:01:00.000Z"),
          startedAt: DateTime.makeUnsafe("2026-12-16T06:01:02.000Z"),
          completedAt: DateTime.makeUnsafe("2026-12-16T06:05:00.000Z"),
          checkpointId: null,
          contextHandoffId: null,
        },
      });
      yield* store.apply({
        id: EventId.make("ev-2a-msg"),
        threadId: thread,
        occurredAt: DateTime.makeUnsafe("2026-12-16T06:01:00.000Z"),
        type: "message.updated",
        payload: {
          id: MessageId.make("msg-patrol"),
          threadId: thread,
          runId: patrolRunId,
          nodeId: null,
          role: "user",
          text: "Scheduled patrol",
          attachments: [],
          streaming: false,
          createdBy: "agent",
          creationSource: "server",
          scheduledTaskId: ScheduledTaskId.make("patrol-check"),
          createdAt: DateTime.makeUnsafe("2026-12-16T06:01:00.000Z"),
          updatedAt: DateTime.makeUnsafe("2026-12-16T06:01:00.000Z"),
        },
      });

      // 2. Later completed ordinary human Q&A run at 06:08:00 — MUST NOT advance decision-boundary cursor!
      yield* store.apply({
        id: EventId.make("ev-2b"),
        threadId: thread,
        runId: humanRunId,
        nodeId: null,
        driver,
        providerInstanceId: modelSelection.instanceId,
        occurredAt: DateTime.makeUnsafe("2026-12-16T06:08:00.000Z"),
        type: "run.created",
        payload: {
          id: humanRunId,
          threadId: thread,
          ordinal: 2,
          providerInstanceId: modelSelection.instanceId,
          modelSelection,
          providerThreadId: null,
          userMessageId: MessageId.make("msg-human"),
          rootNodeId: null,
          activeAttemptId: null,
          status: "completed",
          requestedAt: DateTime.makeUnsafe("2026-12-16T06:06:00.000Z"),
          startedAt: DateTime.makeUnsafe("2026-12-16T06:06:01.000Z"),
          completedAt: DateTime.makeUnsafe("2026-12-16T06:08:00.000Z"),
          checkpointId: null,
          contextHandoffId: null,
        },
      });
      yield* store.apply({
        id: EventId.make("ev-2b-msg"),
        threadId: thread,
        occurredAt: DateTime.makeUnsafe("2026-12-16T06:06:00.000Z"),
        type: "message.updated",
        payload: {
          id: MessageId.make("msg-human"),
          threadId: thread,
          runId: humanRunId,
          nodeId: null,
          role: "user",
          text: "Quick human Q&A",
          attachments: [],
          streaming: false,
          createdBy: "user",
          creationSource: "web",
          createdAt: DateTime.makeUnsafe("2026-12-16T06:06:00.000Z"),
          updatedAt: DateTime.makeUnsafe("2026-12-16T06:06:00.000Z"),
        },
      });

      yield* store.apply({
        id: EventId.make("ev-2"),
        threadId: thread,
        runId,
        nodeId: null,
        driver,
        providerInstanceId: modelSelection.instanceId,
        occurredAt: DateTime.makeUnsafe("2026-12-16T06:10:00.000Z"),
        type: "run.created",
        payload: {
          id: runId,
          threadId: thread,
          ordinal: 3,
          providerInstanceId: modelSelection.instanceId,
          modelSelection,
          providerThreadId: null,
          userMessageId: MessageId.make("msg-1"),
          rootNodeId: null,
          activeAttemptId: null,
          status: "running",
          requestedAt: DateTime.makeUnsafe("2026-12-16T06:10:00.000Z"),
          startedAt: DateTime.makeUnsafe("2026-12-16T06:10:05.000Z"),
          completedAt: null,
          checkpointId: null,
          contextHandoffId: null,
        },
      });

      // Old settled command (before cutoff)
      yield* store.apply({
        id: EventId.make("ev-3"),
        threadId: thread,
        runId,
        nodeId: null,
        driver,
        occurredAt: DateTime.makeUnsafe("2026-12-15T01:00:05.000Z"),
        type: "turn-item.updated",
        payload: {
          type: "command_execution",
          id: TurnItemId.make("item-old"),
          threadId: thread,
          runId,
          nodeId: null,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 1,
          status: "completed",
          title: "old",
          input: "SECRET_OLD_CMD",
          output: "SECRET_OLD_OUT",
          exitCode: 0,
          startedAt: DateTime.makeUnsafe("2026-12-15T01:00:00.000Z"),
          completedAt: DateTime.makeUnsafe("2026-12-15T01:00:05.000Z"),
          updatedAt: DateTime.makeUnsafe("2026-12-15T01:00:05.000Z"),
        },
      });

      // Failed command with sensitive input/output that MUST NEVER appear in timing metadata
      yield* store.apply({
        id: EventId.make("ev-4"),
        threadId: thread,
        runId,
        nodeId: null,
        driver,
        occurredAt: DateTime.makeUnsafe("2026-12-16T06:47:21.000Z"),
        type: "turn-item.updated",
        payload: {
          type: "command_execution",
          id: TurnItemId.make("item-fail"),
          threadId: thread,
          runId,
          nodeId: null,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 2,
          status: "completed",
          title: "SECRET_TITLE",
          input: "API_TOKEN=SECRET_CMD_123 bazel test //...",
          output: "SECRET_STDERR_BODY_456",
          exitCode: 3,
          outputIndicatesFailure: true,
          startedAt: DateTime.makeUnsafe("2026-12-16T06:10:25.000Z"),
          completedAt: DateTime.makeUnsafe("2026-12-16T06:47:21.000Z"),
          updatedAt: DateTime.makeUnsafe("2026-12-16T06:47:21.000Z"),
        },
      });

      // In-flight command started BEFORE cutoff — must still be returned because status = running
      yield* store.apply({
        id: EventId.make("ev-5"),
        threadId: thread,
        runId,
        nodeId: null,
        driver,
        occurredAt: DateTime.makeUnsafe("2026-12-16T05:00:00.000Z"),
        type: "turn-item.updated",
        payload: {
          type: "command_execution",
          id: TurnItemId.make("item-inflight"),
          threadId: thread,
          runId,
          nodeId: null,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 3,
          status: "running",
          title: null,
          input: "SECRET_RUNNING_CMD",
          startedAt: DateTime.makeUnsafe("2026-12-16T05:00:00.000Z"),
          completedAt: null,
          updatedAt: DateTime.makeUnsafe("2026-12-16T05:00:00.000Z"),
        },
      });

      // Non-command item (user_message) — must be ignored
      yield* store.apply({
        id: EventId.make("ev-6"),
        threadId: thread,
        runId,
        nodeId: null,
        driver,
        occurredAt: DateTime.makeUnsafe("2026-12-16T06:50:00.000Z"),
        type: "turn-item.updated",
        payload: {
          type: "user_message",
          id: TurnItemId.make("item-msg"),
          threadId: thread,
          runId,
          nodeId: null,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 4,
          status: "completed",
          title: null,
          messageId: MessageId.make("msg-1"),
          inputIntent: "turn_start",
          text: "SECRET_USER_PROMPT",
          attachments: [],
          createdBy: "user",
          creationSource: "web",
          startedAt: null,
          completedAt: null,
          updatedAt: DateTime.makeUnsafe("2026-12-16T06:50:00.000Z"),
        },
      });

      const timings = yield* store.listThreadCommandTimings(thread, {
        since: DateTime.makeUnsafe("2026-12-16T06:00:00.000Z"),
      });

      assert.equal(timings.length, 2);
      assert.equal(timings[0]!.itemId, TurnItemId.make("item-fail"));
      assert.equal(timings[0]!.ordinal, 2);
      assert.equal(timings[0]!.exitCode, 3);
      assert.equal(timings[0]!.outputIndicatesFailure, true);
      assert.equal(timings[0]!.monitor, false);
      assert.isNotNull(timings[0]!.runRequestedAt);
      assert.isNotNull(timings[0]!.runStartedAt);
      assert.equal(timings[1]!.itemId, TurnItemId.make("item-inflight"));
      assert.equal(timings[1]!.ordinal, 3);
      assert.equal(timings[1]!.status, "running");
      assert.equal(timings[1]!.exitCode, null);

      const lastBoundaryAt = yield* store.getLastCompletedDecisionBoundaryAt(thread);
      assert.isNotNull(lastBoundaryAt);
      // Must return the 06:01:00 patrol message created_at (conservative display-opportunity boundary),
      // NOT the 06:05:00 run completed_at (which could hide commands finished mid-run) and NOT the 06:08:00 human Q&A!
      assert.equal(DateTime.formatIso(lastBoundaryAt!), "2026-12-16T06:01:00.000Z");

      // Verify zero command text, stdout/stderr, title, or prompt body ever leaked into returned metadata.
      const serialized = JSON.stringify(timings);
      assert.notInclude(serialized, "SECRET_");
      assert.notInclude(serialized, "bazel");
      assert.notInclude(serialized, "API_TOKEN");
    }).pipe(Effect.provide(projectionTestLayer)),
);

it.effect(
  "verifies 3-generation coordinator -> owner -> reviewer lineage across Pthreads.lineage and Psubagents.origin=app_owned while rejecting non-isolated intermediates and 4th-gen chains",
  () =>
    Effect.gen(function* () {
      const nowMs = Date.parse("2026-12-18T06:00:00.000Z");
      const ownerA = ThreadId.make("owner-a");
      const reviewerViaLineage = ThreadId.make("reviewer-via-lineage");
      const ownerAppOwned = ThreadId.make("owner-app-owned");
      const reviewerViaAppOwned = ThreadId.make("reviewer-via-app-owned");
      const remoteMiddle = ThreadId.make("owner-remote-middle");
      const reviewerUnderRemote = ThreadId.make("reviewer-under-remote");
      const fourthGen = ThreadId.make("fourth-gen-child");

      const threads = new Map<ThreadId, LongTaskTimingThread>([
        [coordinatorId, { id: coordinatorId, lineage: rootLineage }],
        [ownerA, { id: ownerA, lineage: childLineage }],
        [
          reviewerViaLineage,
          {
            id: reviewerViaLineage,
            delegatedRole: "review",
            lineage: {
              parentThreadId: ownerA,
              relationshipToParent: "subagent",
              rootThreadId: coordinatorId,
            },
          },
        ],
        [
          ownerAppOwned,
          {
            id: ownerAppOwned,
            lineage: {
              parentThreadId: null,
              relationshipToParent: null,
              rootThreadId: ownerAppOwned,
            },
          },
        ],
        [
          reviewerViaAppOwned,
          {
            id: reviewerViaAppOwned,
            delegatedRole: "review",
            lineage: {
              parentThreadId: null,
              relationshipToParent: null,
              rootThreadId: reviewerViaAppOwned,
            },
          },
        ],
        [
          remoteMiddle,
          {
            id: remoteMiddle,
            lineage: childLineage,
            linkOrigin: { sessionId: "remote-sess", label: "remote" },
          },
        ],
        [
          reviewerUnderRemote,
          {
            id: reviewerUnderRemote,
            delegatedRole: "review",
            lineage: {
              parentThreadId: remoteMiddle,
              relationshipToParent: "subagent",
              rootThreadId: coordinatorId,
            },
          },
        ],
        [
          fourthGen,
          {
            id: fourthGen,
            lineage: {
              parentThreadId: reviewerViaLineage,
              relationshipToParent: "subagent",
              rootThreadId: coordinatorId,
            },
          },
        ],
      ]);

      const appOwnedMap = new Map<ThreadId, ReadonlyArray<ThreadId>>([
        [coordinatorId, [ownerAppOwned]],
        [ownerAppOwned, [reviewerViaAppOwned]],
      ]);

      const store: LongTaskTimingStore = {
        findThread: (id) => Effect.succeed(threads.get(id) ?? null),
        listAppOwnedChildThreadIds: (id) => Effect.succeed(appOwnedMap.get(id) ?? []),
        listThreadCommandTimings: (id) =>
          Effect.succeed(
            id === reviewerViaLineage || id === reviewerViaAppOwned
              ? [
                  makeTiming({
                    threadId: id,
                    itemId: `cmd-${id}`,
                    ordinal: 3,
                    status: "running",
                    exitCode: null,
                    startedAt: DateTime.makeUnsafe("2026-12-18T05:50:00.000Z"),
                    completedAt: null,
                    updatedAt: "2026-12-18T05:50:00.000Z",
                  }),
                ]
              : [],
          ),
        getLastCompletedDecisionBoundaryAt: () => Effect.succeed(null),
      };

      // 1. Clean 3-gen chain via BOTH lineage and app_owned -> coverage MUST be "complete" (no 覆盖不完整).
      const cleanReport = yield* evaluateLongTaskTiming({
        store,
        coordinatorThreadId: coordinatorId,
        coordinatorThread: threads.get(coordinatorId)!,
        binding: {
          role: "coordinator",
          leadIdentityConflict: false,
          hasCorruptOwnerSlots: false,
          owners: [
            { track: "impl-a", threadId: ownerA },
            { track: "impl-b", threadId: ownerAppOwned },
          ],
          reviewers: [
            { track: "lineage-rev", threadId: reviewerViaLineage },
            { track: "subagent-rev", threadId: reviewerViaAppOwned },
          ],
          hasExcludedOwners: false,
        },
        nowMs,
      });
      assert.isNotNull(cleanReport);
      assert.equal(cleanReport!.coverage, "complete");
      assert.deepEqual(cleanReport!.incompleteReasons, []);
      assert.deepEqual(
        cleanReport!.owners.map((entry) => entry.label),
        ["impl-a", "impl-b", "reviewer/lineage-rev", "reviewer/subagent-rev"],
      );
      const feedback = formatLongTaskTimingFeedback(cleanReport, "scheduled-patrol");
      assert.isDefined(feedback);
      assert.include(feedback!, "reviewer/lineage-rev");
      assert.include(feedback!, "reviewer/subagent-rev");
      assert.notInclude(feedback!, "覆盖不完整");

      // 2. Non-isolated middle owner or 4th-gen grandchild MUST still fail closed as unverified.
      const rejectedReport = yield* evaluateLongTaskTiming({
        store,
        coordinatorThreadId: coordinatorId,
        coordinatorThread: threads.get(coordinatorId)!,
        binding: {
          role: "coordinator",
          leadIdentityConflict: false,
          hasCorruptOwnerSlots: false,
          owners: [{ track: "too-deep", threadId: fourthGen }],
          reviewers: [{ track: "remote-parent", threadId: reviewerUnderRemote }],
          hasExcludedOwners: false,
        },
        nowMs,
      });
      assert.isNotNull(rejectedReport);
      assert.equal(rejectedReport!.coverage, "incomplete");
      assert.include(rejectedReport!.incompleteReasons, "owner-lineage-unverified");
      assert.equal(rejectedReport!.owners.length, 0);
    }),
);

it.effect(
  "ProjectionStore.listDirectHumanMessages returns only completed web/mobile direct user messages in chronological order",
  () =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const projectId = ProjectId.make("proj-direct-msg");
      const thread = ThreadId.make("thread-direct-msg");
      const driver = ProviderDriverKind.make("codex");
      const modelSelection = {
        instanceId: ProviderInstanceId.make("codex"),
        model: "gpt-6.3-astra",
      } satisfies ModelSelection;

      yield* store.apply({
        id: EventId.make("ev-dm-thread"),
        threadId: thread,
        occurredAt: DateTime.makeUnsafe("2026-12-18T05:00:00.000Z"),
        type: "thread.created",
        payload: {
          id: thread,
          projectId,
          title: "Direct message query test",
          providerInstanceId: modelSelection.instanceId,
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          activeProviderThreadId: null,
          lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: thread },
          forkedFrom: null,
          createdAt: DateTime.makeUnsafe("2026-12-18T05:00:00.000Z"),
          updatedAt: DateTime.makeUnsafe("2026-12-18T05:00:00.000Z"),
          archivedAt: null,
          deletedAt: null,
          lastVisitedAt: null,
          settledOverride: null,
          settledAt: null,
          createdBy: "user",
          creationSource: "web",
        },
      });

      const addMsg = (
        id: string,
        occurredAt: string,
        overrides: Partial<{
          role: "user" | "assistant" | "system";
          streaming: boolean;
          createdBy: "user" | "agent" | "system";
          creationSource: "web" | "mobile" | "mcp" | "server" | "provider";
          text: string;
          scheduledTaskId: ScheduledTaskId;
          senderThreadId: ThreadId;
          delegatedCompletion: { parentRunId: RunId; generation: number; taskIds: NodeId[] };
          guest: boolean;
          taskContextRequest: { readonly mode: "once"; readonly action: "inspect" | "prompt" };
        }>,
      ) =>
        store.apply({
          id: EventId.make(`ev-${id}`),
          threadId: thread,
          driver,
          occurredAt: DateTime.makeUnsafe(occurredAt),
          type: "message.updated",
          payload: {
            id: MessageId.make(id),
            threadId: thread,
            runId: null,
            nodeId: null,
            role: overrides.role ?? "user",
            text: overrides.text ?? `msg-${id}`,
            attachments: [],
            streaming: overrides.streaming ?? false,
            createdBy: overrides.createdBy ?? "user",
            creationSource: overrides.creationSource ?? "web",
            ...(overrides.scheduledTaskId ? { scheduledTaskId: overrides.scheduledTaskId } : {}),
            ...(overrides.senderThreadId ? { senderThreadId: overrides.senderThreadId } : {}),
            ...(overrides.delegatedCompletion
              ? {
                  delegatedCompletion: overrides.delegatedCompletion as never,
                }
              : {}),
            ...(overrides.taskContextRequest
              ? { taskContextRequest: overrides.taskContextRequest }
              : {}),
            ...(overrides.guest
              ? {
                  context: {
                    version: 1 as const,
                    records: [],
                    guest: {
                      guestMessageId: GuestMessageId.make("guest-msg-1"),
                      name: "Guest User",
                      text: "Guest message",
                      shareId: GuestShareId.make("share-1"),
                    },
                  },
                }
              : {}),
            createdAt: DateTime.makeUnsafe(occurredAt),
            updatedAt: DateTime.makeUnsafe(occurredAt),
          },
        });

      // Included: direct web and mobile user messages.
      yield* addMsg("m-web-1", "2026-12-18T05:01:00.000Z", {
        text: "原始委托：只做 3 个切片",
        creationSource: "web",
      });
      yield* addMsg("m-mobile-2", "2026-12-18T05:05:00.000Z", {
        text: "补充要求：严禁 git diff 注入",
        creationSource: "mobile",
      });
      yield* addMsg("m-task-prompt", "2026-12-18T05:06:00.000Z", {
        text: "只核对第 3 个切片",
        creationSource: "web",
        taskContextRequest: { mode: "once", action: "prompt" },
      });

      // Excluded: streaming, assistant, agent, mcp/server, scheduled, senderThreadId, delegatedCompletion, guest, blank, synthetic bare /task inspect.
      yield* addMsg("m-task-inspect", "2026-12-18T05:00:30.000Z", {
        text: "仅只读说明当前绑定长任务的目标、剩余差距与已验证入口，不要启动或修改任何业务工作。",
        creationSource: "web",
        taskContextRequest: { mode: "once", action: "inspect" },
      });
      yield* addMsg("m-streaming", "2026-12-18T05:02:00.000Z", { streaming: true });
      yield* addMsg("m-assistant", "2026-12-18T05:02:30.000Z", { role: "assistant" });
      yield* addMsg("m-agent", "2026-12-18T05:03:00.000Z", { createdBy: "agent" });
      yield* addMsg("m-mcp", "2026-12-18T05:03:10.000Z", { creationSource: "mcp" });
      yield* addMsg("m-server", "2026-12-18T05:03:20.000Z", { creationSource: "server" });
      yield* addMsg("m-sched", "2026-12-18T05:03:30.000Z", {
        scheduledTaskId: ScheduledTaskId.make("sched-1"),
      });
      yield* addMsg("m-peer", "2026-12-18T05:03:40.000Z", {
        senderThreadId: ThreadId.make("other-thread"),
      });
      yield* addMsg("m-callback", "2026-12-18T05:03:50.000Z", {
        delegatedCompletion: {
          parentRunId: RunId.make("run-1"),
          generation: 1,
          taskIds: [NodeId.make("node-1")],
        },
      });
      yield* addMsg("m-guest", "2026-12-18T05:04:00.000Z", { guest: true });
      yield* addMsg("m-blank", "2026-12-18T05:04:10.000Z", { text: "   " });

      const direct = yield* store.listDirectHumanMessages(thread);
      assert.deepEqual(
        direct.map((m) => ({ id: m.id, text: m.text })),
        [
          { id: MessageId.make("m-web-1"), text: "原始委托：只做 3 个切片" },
          { id: MessageId.make("m-mobile-2"), text: "补充要求：严禁 git diff 注入" },
          { id: MessageId.make("m-task-prompt"), text: "只核对第 3 个切片" },
        ],
      );
    }).pipe(Effect.provide(projectionTestLayer)),
);
