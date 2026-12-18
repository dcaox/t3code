import {
  ThreadId,
  type OrchestrationV2AppThread,
  type OrchestrationV2TurnItemStatus,
  type RunId,
  type TurnItemId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type { LongTaskMetaBinding } from "./LongTaskContextSource.ts";
import type { ProjectionCommandTiming, ProjectionStoreV2Error } from "./ProjectionStore.ts";

export type LongTaskTimingThread = Pick<
  OrchestrationV2AppThread,
  "id" | "lineage" | "guestShare" | "linkOrigin" | "workflowRun" | "delegatedFrom" | "delegatedRole"
>;

export interface LongTaskTimingStore {
  readonly findThread: (
    id: ThreadId,
  ) => Effect.Effect<LongTaskTimingThread | null, ProjectionStoreV2Error>;
  readonly listAppOwnedChildThreadIds: (
    threadId: ThreadId,
  ) => Effect.Effect<ReadonlyArray<ThreadId>, ProjectionStoreV2Error>;
  readonly listThreadCommandTimings: (
    threadId: ThreadId,
    options?: { readonly since?: DateTime.Utc },
  ) => Effect.Effect<ReadonlyArray<ProjectionCommandTiming>, ProjectionStoreV2Error>;
  readonly getLastCompletedDecisionBoundaryAt?: (
    threadId: ThreadId,
  ) => Effect.Effect<DateTime.Utc | null, ProjectionStoreV2Error>;
}

export type LongTaskTimingTrigger = "turn" | "child-callback" | "scheduled-patrol";

export type LongTaskTimingIncompleteReason =
  | "missing-binding"
  | "lead-identity-conflict"
  | "coordinator-isolation-violation"
  | "corrupt-owner-slot"
  | "excluded-owner-conflict"
  | "owner-thread-missing"
  | "owner-isolation-violation"
  | "owner-lineage-unverified"
  | "timing-read-failed";

export interface LongTaskTimingThresholds {
  /** Minimum non-monitor in-flight command duration to flag as notable anomaly. */
  readonly longInFlightMs: number;
  /** Minimum recent failure or unknown-outcome duration (or union wall-clock) to flag as notable anomaly. */
  readonly longFailureMs: number;
  /** Minimum recent completed zero-exit command duration to surface as a slow iteration block on patrol/callback. */
  readonly slowSuccessMs: number;
  /** Minimum recent failures to flag as repeated failure anomaly. */
  readonly repeatedFailureCount: number;
  /** Lookback window for active risk/anomaly and patrol/callback surfacing. */
  readonly recentWindowMs: number;
  /** Default active lookback window for aggregate coverage when no explicit cutoff is supplied. */
  readonly defaultWindowMs: number;
}

const DEFAULT_LONG_TASK_TIMING_THRESHOLDS: LongTaskTimingThresholds = {
  longInFlightMs: 5 * 60 * 1000,
  longFailureMs: 5 * 60 * 1000,
  slowSuccessMs: 5 * 60 * 1000,
  repeatedFailureCount: 3,
  recentWindowMs: 60 * 60 * 1000,
  defaultWindowMs: 2 * 60 * 60 * 1000,
};

export interface CommandFailureSummary {
  readonly itemId: TurnItemId;
  readonly runId: RunId | null;
  readonly ordinal: number;
  readonly status: OrchestrationV2TurnItemStatus;
  readonly exitCode: number | null;
  readonly outputIndicatesFailure: boolean;
  readonly durationMs: number;
  readonly endedAtMs: number;
}

export interface UnknownOutcomeCommandSummary {
  readonly itemId: TurnItemId;
  readonly runId: RunId | null;
  readonly ordinal: number;
  readonly durationMs: number;
  readonly endedAtMs: number;
}

export interface InFlightCommandSummary {
  readonly itemId: TurnItemId;
  readonly runId: RunId | null;
  readonly ordinal: number;
  readonly status: OrchestrationV2TurnItemStatus;
  /** Command `startedAt` when recorded; otherwise `updatedAt` lower-bound observation timestamp. */
  readonly startedAtMs: number;
  /** True when `startedAt` was present on the command item; false when only `updatedAt` was available. */
  readonly timingExact: boolean;
  /** Measured `now - startedAt` when `timingExact`, else lower-bound `now - updatedAt`. */
  readonly elapsedMs: number;
  /** Enclosing run elapsed time as an upper bound when `timingExact` is false, else `null`. */
  readonly runUpperBoundMs: number | null;
}

export interface SlowSuccessCommandSummary {
  readonly itemId: TurnItemId;
  readonly runId: RunId | null;
  readonly ordinal: number;
  readonly durationMs: number;
  readonly endedAtMs: number;
}

export interface ThreadTimingSummary {
  readonly threadId: ThreadId;
  readonly label: string;
  readonly tracks: ReadonlyArray<string>;
  readonly totalCommandCount: number;
  readonly totalWallClockMs: number;
  readonly failedCount: number;
  readonly failedWallClockMs: number;
  readonly mostRecentFailure: CommandFailureSummary | null;
  readonly recentFailedCount: number;
  readonly recentFailedWallClockMs: number;
  readonly recentMostRecentFailure: CommandFailureSummary | null;
  readonly unknownOutcomeCount: number;
  readonly unknownOutcomeWallClockMs: number;
  readonly mostRecentUnknownOutcome: UnknownOutcomeCommandSummary | null;
  readonly recentUnknownOutcomeCount: number;
  readonly recentUnknownOutcomeWallClockMs: number;
  readonly recentMostRecentUnknownOutcome: UnknownOutcomeCommandSummary | null;
  readonly slowSuccessCommands: ReadonlyArray<SlowSuccessCommandSummary>;
  readonly slowSuccessWallClockMs: number;
  /** Slow-ok blocks newly completed since the coordinator's last completed callback/patrol boundary. */
  readonly reportableSlowSuccessCommands: ReadonlyArray<SlowSuccessCommandSummary>;
  readonly inFlightCommands: ReadonlyArray<InFlightCommandSummary>;
  readonly longestInFlightMs: number;
  /** Statistical timestamp of the latest completed zero-exit command; does NOT prove prior failures passed. */
  readonly lastCompletedZeroExitAtMs: number | null;
  readonly sinceLastCleanResultMs: number | null;
  readonly hasNotableAnomaly: boolean;
}

export interface LongTaskTimingReport {
  readonly nowMs: number;
  readonly windowStartMs: number;
  readonly coverage: "complete" | "incomplete";
  readonly incompleteReasons: ReadonlyArray<LongTaskTimingIncompleteReason>;
  readonly coordinator: ThreadTimingSummary | null;
  readonly owners: ReadonlyArray<ThreadTimingSummary>;
  readonly hasNotableAnomaly: boolean;
}

export interface EvaluateLongTaskTimingInput {
  readonly store: LongTaskTimingStore;
  readonly coordinatorThreadId: ThreadId;
  readonly coordinatorThread: LongTaskTimingThread;
  readonly binding: LongTaskMetaBinding | undefined;
  readonly nowMs: number;
  readonly windowStartMs?: number;
  readonly thresholds?: Partial<LongTaskTimingThresholds>;
}

type Interval = readonly [startMs: number, endMs: number];

function resolveTimingThresholds(
  overrides?: Partial<LongTaskTimingThresholds>,
): LongTaskTimingThresholds {
  return {
    longInFlightMs: overrides?.longInFlightMs ?? DEFAULT_LONG_TASK_TIMING_THRESHOLDS.longInFlightMs,
    longFailureMs: overrides?.longFailureMs ?? DEFAULT_LONG_TASK_TIMING_THRESHOLDS.longFailureMs,
    slowSuccessMs: overrides?.slowSuccessMs ?? DEFAULT_LONG_TASK_TIMING_THRESHOLDS.slowSuccessMs,
    repeatedFailureCount:
      overrides?.repeatedFailureCount ?? DEFAULT_LONG_TASK_TIMING_THRESHOLDS.repeatedFailureCount,
    recentWindowMs: overrides?.recentWindowMs ?? DEFAULT_LONG_TASK_TIMING_THRESHOLDS.recentWindowMs,
    defaultWindowMs:
      overrides?.defaultWindowMs ?? DEFAULT_LONG_TASK_TIMING_THRESHOLDS.defaultWindowMs,
  };
}

export function isLocallyIsolatedThread(
  thread: LongTaskTimingThread,
  expectedId: ThreadId,
): boolean {
  return (
    thread.id === expectedId &&
    thread.guestShare == null &&
    thread.workflowRun == null &&
    thread.delegatedFrom == null &&
    !(thread.linkOrigin && !thread.linkOrigin.adopted)
  );
}

export type LocalDescendantVerificationResult = "verified" | "unverified" | "read-failed";

function isDirectLocalChildEdge(
  parentId: ThreadId,
  childThread: LongTaskTimingThread,
  parentAppOwnedIds: ReadonlySet<ThreadId>,
): boolean {
  return (
    (childThread.lineage.parentThreadId === parentId &&
      childThread.lineage.relationshipToParent === "subagent") ||
    parentAppOwnedIds.has(childThread.id)
  );
}

/**
 * Verifies that `targetThread` is a locally isolated descendant of `ancestorThreadId` within 1 or 2
 * hops (`coordinator -> owner` or `coordinator -> owner -> reviewer`), checking every edge against
 * `Pthreads.lineage` and `Psubagents.origin = 'app_owned'`.
 */
export function verifyLocalDescendantLineage(input: {
  readonly store: Pick<LongTaskTimingStore, "findThread" | "listAppOwnedChildThreadIds">;
  readonly ancestorThreadId: ThreadId;
  readonly targetThread: LongTaskTimingThread;
  readonly ancestorAppOwnedIds?: ReadonlySet<ThreadId>;
  readonly ancestorAppOwnedReadFailed?: boolean;
  readonly candidateMiddleIds?: ReadonlyArray<ThreadId>;
  readonly threadCache?: Map<ThreadId, LongTaskTimingThread | null>;
  readonly childIdsCache?: Map<ThreadId, ReadonlySet<ThreadId>>;
}): Effect.Effect<LocalDescendantVerificationResult> {
  return Effect.gen(function* () {
    const { ancestorThreadId, targetThread } = input;
    if (
      targetThread.id === ancestorThreadId ||
      !isLocallyIsolatedThread(targetThread, targetThread.id)
    ) {
      return "unverified" as const;
    }

    const threadCache = input.threadCache ?? new Map<ThreadId, LongTaskTimingThread | null>();
    const childIdsCache = input.childIdsCache ?? new Map<ThreadId, ReadonlySet<ThreadId>>();
    let sawReadError = input.ancestorAppOwnedReadFailed === true;

    const loadThread = (
      id: ThreadId,
    ): Effect.Effect<{ readonly ok: boolean; readonly thread: LongTaskTimingThread | null }> => {
      if (threadCache.has(id)) {
        return Effect.succeed({ ok: true, thread: threadCache.get(id) ?? null });
      }
      return input.store.findThread(id).pipe(
        Effect.map((thread) => {
          threadCache.set(id, thread);
          return { ok: true, thread };
        }),
        Effect.orElseSucceed(() => ({ ok: false, thread: null })),
      );
    };

    const loadAppOwnedChildren = (
      id: ThreadId,
    ): Effect.Effect<{ readonly ok: boolean; readonly ids: ReadonlySet<ThreadId> }> => {
      const cached = childIdsCache.get(id);
      if (cached !== undefined) {
        return Effect.succeed({ ok: true, ids: cached });
      }
      return input.store.listAppOwnedChildThreadIds(id).pipe(
        Effect.map((ids) => {
          const set = new Set<ThreadId>(ids);
          childIdsCache.set(id, set);
          return { ok: true, ids: set };
        }),
        Effect.orElseSucceed(() => ({ ok: false, ids: new Set<ThreadId>() })),
      );
    };

    let ancestorAppOwnedIds = input.ancestorAppOwnedIds;
    if (ancestorAppOwnedIds === undefined) {
      const loaded = yield* loadAppOwnedChildren(ancestorThreadId);
      if (!loaded.ok) sawReadError = true;
      ancestorAppOwnedIds = loaded.ids;
    } else if (!childIdsCache.has(ancestorThreadId)) {
      childIdsCache.set(ancestorThreadId, ancestorAppOwnedIds);
    }

    // Hop 1: coordinator -> direct child
    if (isDirectLocalChildEdge(ancestorThreadId, targetThread, ancestorAppOwnedIds)) {
      return "verified" as const;
    }

    // Hop 2a: lineage-linked middle node (coordinator -> owner -> reviewer)
    const lineageParentId =
      targetThread.lineage.relationshipToParent === "subagent"
        ? targetThread.lineage.parentThreadId
        : null;
    if (
      lineageParentId !== null &&
      lineageParentId !== ancestorThreadId &&
      lineageParentId !== targetThread.id
    ) {
      const middleResult = yield* loadThread(lineageParentId);
      if (!middleResult.ok) {
        sawReadError = true;
      } else if (
        middleResult.thread !== null &&
        isLocallyIsolatedThread(middleResult.thread, lineageParentId) &&
        isDirectLocalChildEdge(ancestorThreadId, middleResult.thread, ancestorAppOwnedIds)
      ) {
        return "verified" as const;
      }
    }

    // Hop 2b: app_owned-linked middle node (Psubagents.origin = 'app_owned')
    const candidateMiddles = new Set<ThreadId>();
    for (const id of ancestorAppOwnedIds) {
      if (id !== ancestorThreadId && id !== targetThread.id) candidateMiddles.add(id);
    }
    for (const id of input.candidateMiddleIds ?? []) {
      if (id !== ancestorThreadId && id !== targetThread.id) candidateMiddles.add(id);
    }
    for (const middleId of candidateMiddles) {
      const middleResult = yield* loadThread(middleId);
      if (!middleResult.ok) {
        sawReadError = true;
        continue;
      }
      const middleThread = middleResult.thread;
      if (
        middleThread === null ||
        !isLocallyIsolatedThread(middleThread, middleId) ||
        !isDirectLocalChildEdge(ancestorThreadId, middleThread, ancestorAppOwnedIds)
      ) {
        continue;
      }
      const middleChildren = yield* loadAppOwnedChildren(middleId);
      if (!middleChildren.ok) {
        sawReadError = true;
        continue;
      }
      if (isDirectLocalChildEdge(middleId, targetThread, middleChildren.ids)) {
        return "verified" as const;
      }
    }

    return sawReadError ? ("read-failed" as const) : ("unverified" as const);
  });
}

/**
 * Walks up to 2 verified local subagent hops from `thread` (`reviewer -> owner -> coordinator`),
 * returning locally isolated ancestors ordered root-most first.
 */
export function resolveVerifiedAncestorsWithinTwoHops(input: {
  readonly store: Pick<LongTaskTimingStore, "findThread">;
  readonly thread: LongTaskTimingThread;
}): Effect.Effect<ReadonlyArray<LongTaskTimingThread>> {
  return Effect.gen(function* () {
    const { thread } = input;
    if (!isLocallyIsolatedThread(thread, thread.id)) return [];
    if (
      thread.lineage.relationshipToParent !== "subagent" ||
      thread.lineage.parentThreadId === null ||
      thread.lineage.parentThreadId === thread.id
    ) {
      return [];
    }
    const parentId = thread.lineage.parentThreadId;
    const parentThread = yield* input.store
      .findThread(parentId)
      .pipe(Effect.orElseSucceed(() => null));
    if (parentThread === null || !isLocallyIsolatedThread(parentThread, parentId)) {
      return [];
    }
    if (
      parentThread.lineage.relationshipToParent === "subagent" &&
      parentThread.lineage.parentThreadId !== null &&
      parentThread.lineage.parentThreadId !== parentId &&
      parentThread.lineage.parentThreadId !== thread.id
    ) {
      const grandparentId = parentThread.lineage.parentThreadId;
      const grandparentThread = yield* input.store
        .findThread(grandparentId)
        .pipe(Effect.orElseSucceed(() => null));
      if (grandparentThread !== null && isLocallyIsolatedThread(grandparentThread, grandparentId)) {
        return [grandparentThread, parentThread];
      }
    }
    return [parentThread];
  });
}

/** Deduplicated wall-clock union of possibly overlapping `[startMs, endMs]` intervals. */
export function unionDurationMs(intervals: ReadonlyArray<Interval>): number {
  const valid: Interval[] = [];
  for (const [start, end] of intervals) {
    if (Number.isFinite(start) && Number.isFinite(end) && end > start) {
      valid.push([start, end]);
    }
  }
  if (valid.length === 0) {
    return 0;
  }
  valid.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  let total = 0;
  let curStart = valid[0]![0];
  let curEnd = valid[0]![1];
  for (let i = 1; i < valid.length; i += 1) {
    const [start, end] = valid[i]!;
    if (start <= curEnd) {
      if (end > curEnd) {
        curEnd = end;
      }
    } else {
      total += curEnd - curStart;
      curStart = start;
      curEnd = end;
    }
  }
  total += curEnd - curStart;
  return total;
}

export function formatDurationMs(ms: number): string {
  const totalSec = Math.max(0, Math.round(ms / 1000));
  if (totalSec < 60) {
    return `${totalSec}s`;
  }
  const hours = Math.floor(totalSec / 3600);
  const minutes = Math.floor((totalSec % 3600) / 60);
  const seconds = totalSec % 60;
  if (hours === 0) {
    return `${minutes}m${String(seconds).padStart(2, "0")}s`;
  }
  return seconds === 0
    ? `${hours}h${String(minutes).padStart(2, "0")}m`
    : `${hours}h${String(minutes).padStart(2, "0")}m${String(seconds).padStart(2, "0")}s`;
}

function isInFlightStatus(status: OrchestrationV2TurnItemStatus): boolean {
  return status === "running" || status === "pending" || status === "waiting";
}

function isFailedCommand(item: ProjectionCommandTiming): boolean {
  if (item.status === "failed" || item.status === "cancelled" || item.status === "interrupted") {
    return true;
  }
  if (item.status === "completed") {
    return item.outputIndicatesFailure || (item.exitCode !== null && item.exitCode !== 0);
  }
  return false;
}

function isCleanZeroExitCommand(item: ProjectionCommandTiming): boolean {
  return item.status === "completed" && item.exitCode === 0 && !item.outputIndicatesFailure;
}

function isUnknownOutcomeCommand(item: ProjectionCommandTiming): boolean {
  return item.status === "completed" && item.exitCode === null && !item.outputIndicatesFailure;
}

function clampInterval(
  startMs: number,
  endMs: number,
  windowStartMs: number,
  nowMs: number,
): Interval | null {
  const clampedStart = Math.max(windowStartMs, Math.min(startMs, nowMs));
  const clampedEnd = Math.max(clampedStart, Math.min(endMs, nowMs));
  return clampedEnd > clampedStart ? [clampedStart, clampedEnd] : null;
}

interface FailedCommandRecord {
  readonly summary: CommandFailureSummary;
  readonly clampedInterval: Interval | null;
}

interface UnknownOutcomeRecord {
  readonly summary: UnknownOutcomeCommandSummary;
  readonly clampedInterval: Interval | null;
}

export function summarizeThreadCommands(
  commands: ReadonlyArray<ProjectionCommandTiming>,
  options: {
    readonly threadId: ThreadId;
    readonly label: string;
    readonly tracks: ReadonlyArray<string>;
    readonly nowMs: number;
    readonly windowStartMs: number;
    readonly lastDecisionBoundaryCompletedAtMs?: number | null;
    readonly thresholds?: Partial<LongTaskTimingThresholds>;
  },
): ThreadTimingSummary {
  const thresholds = resolveTimingThresholds(options.thresholds);
  const { nowMs, windowStartMs } = options;
  const recentCutoffMs = Math.max(windowStartMs, nowMs - thresholds.recentWindowMs);

  const allIntervals: Interval[] = [];
  const failedRecords: FailedCommandRecord[] = [];
  const unknownRecords: UnknownOutcomeRecord[] = [];
  const slowSuccessCommands: SlowSuccessCommandSummary[] = [];
  const slowSuccessIntervals: Interval[] = [];
  const inFlightCommands: InFlightCommandSummary[] = [];

  let totalCommandCount = 0;
  let lastCompletedZeroExitAtMs: number | null = null;

  for (const cmd of commands) {
    if (cmd.monitor) {
      continue;
    }

    if (isInFlightStatus(cmd.status)) {
      const timingExact = cmd.startedAt !== null;
      const startMs = timingExact
        ? DateTime.toEpochMillis(cmd.startedAt!)
        : DateTime.toEpochMillis(cmd.updatedAt);
      const elapsedMs = Math.max(0, nowMs - startMs);
      const runStartSource = cmd.runStartedAt ?? cmd.runRequestedAt;
      const runUpperBoundMs =
        !timingExact && runStartSource !== null
          ? Math.max(elapsedMs, nowMs - DateTime.toEpochMillis(runStartSource))
          : null;
      totalCommandCount += 1;
      inFlightCommands.push({
        itemId: cmd.itemId,
        runId: cmd.runId,
        ordinal: cmd.ordinal,
        status: cmd.status,
        startedAtMs: startMs,
        timingExact,
        elapsedMs,
        runUpperBoundMs,
      });
      const interval = clampInterval(startMs, Math.max(startMs, nowMs), windowStartMs, nowMs);
      if (interval !== null) {
        allIntervals.push(interval);
      }
      continue;
    }

    const endMs = DateTime.toEpochMillis(cmd.completedAt ?? cmd.updatedAt);
    if (endMs < windowStartMs) {
      continue;
    }
    const rawStartMs = cmd.startedAt !== null ? DateTime.toEpochMillis(cmd.startedAt) : endMs;
    const startMs = Math.min(rawStartMs, endMs);
    const durationMs = Math.max(0, endMs - startMs);
    const clamped = clampInterval(startMs, endMs, windowStartMs, nowMs);

    totalCommandCount += 1;
    if (clamped !== null) {
      allIntervals.push(clamped);
    }

    if (isCleanZeroExitCommand(cmd)) {
      if (lastCompletedZeroExitAtMs === null || endMs > lastCompletedZeroExitAtMs) {
        lastCompletedZeroExitAtMs = endMs;
      }
      if (durationMs >= thresholds.slowSuccessMs && endMs >= recentCutoffMs) {
        slowSuccessCommands.push({
          itemId: cmd.itemId,
          runId: cmd.runId,
          ordinal: cmd.ordinal,
          durationMs,
          endedAtMs: endMs,
        });
        if (clamped !== null) {
          slowSuccessIntervals.push(clamped);
        }
      }
    } else if (isFailedCommand(cmd)) {
      failedRecords.push({
        summary: {
          itemId: cmd.itemId,
          runId: cmd.runId,
          ordinal: cmd.ordinal,
          status: cmd.status,
          exitCode: cmd.exitCode,
          outputIndicatesFailure: cmd.outputIndicatesFailure,
          durationMs,
          endedAtMs: endMs,
        },
        clampedInterval: clamped,
      });
    } else if (isUnknownOutcomeCommand(cmd)) {
      unknownRecords.push({
        summary: {
          itemId: cmd.itemId,
          runId: cmd.runId,
          ordinal: cmd.ordinal,
          durationMs,
          endedAtMs: endMs,
        },
        clampedInterval: clamped,
      });
    }
  }

  slowSuccessCommands.sort(
    (a, b) =>
      b.durationMs - a.durationMs || b.ordinal - a.ordinal || a.itemId.localeCompare(b.itemId),
  );
  // Deduplicate completed slow-ok steps strictly against the last completed decision-boundary run
  // (callback/patrol that actually had a display opportunity), never ordinary human Q&A turns.
  // Failures, unknown outcomes, and in-flight risks are never suppressed by this cursor.
  const lastBoundaryMs = options.lastDecisionBoundaryCompletedAtMs ?? null;
  const reportableSlowSuccessCommands =
    lastBoundaryMs === null
      ? slowSuccessCommands
      : slowSuccessCommands.filter((cmd) => cmd.endedAtMs > lastBoundaryMs);
  inFlightCommands.sort(
    (a, b) =>
      b.elapsedMs - a.elapsedMs || b.ordinal - a.ordinal || a.itemId.localeCompare(b.itemId),
  );
  const longestInFlightMs = inFlightCommands[0]?.elapsedMs ?? 0;

  const pickMostRecent = <T extends { readonly endedAtMs: number; readonly itemId: TurnItemId }>(
    records: ReadonlyArray<{ readonly summary: T }>,
  ): T | null => {
    let latest: T | null = null;
    for (const { summary } of records) {
      if (
        latest === null ||
        summary.endedAtMs > latest.endedAtMs ||
        (summary.endedAtMs === latest.endedAtMs && summary.itemId.localeCompare(latest.itemId) > 0)
      ) {
        latest = summary;
      }
    }
    return latest;
  };

  const failedWallClockMs = unionDurationMs(
    failedRecords.map((r) => r.clampedInterval).filter((i): i is Interval => i !== null),
  );
  const mostRecentFailure = pickMostRecent(failedRecords);

  const recentFailedRecords = failedRecords.filter((r) => r.summary.endedAtMs >= recentCutoffMs);
  const recentFailedCount = recentFailedRecords.length;
  const recentFailedWallClockMs = unionDurationMs(
    recentFailedRecords.map((r) => r.clampedInterval).filter((i): i is Interval => i !== null),
  );
  const recentMostRecentFailure = pickMostRecent(recentFailedRecords);

  const unknownOutcomeWallClockMs = unionDurationMs(
    unknownRecords.map((r) => r.clampedInterval).filter((i): i is Interval => i !== null),
  );
  const mostRecentUnknownOutcome = pickMostRecent(unknownRecords);

  const recentUnknownRecords = unknownRecords.filter((r) => r.summary.endedAtMs >= recentCutoffMs);
  const recentUnknownOutcomeCount = recentUnknownRecords.length;
  const recentUnknownOutcomeWallClockMs = unionDurationMs(
    recentUnknownRecords.map((r) => r.clampedInterval).filter((i): i is Interval => i !== null),
  );
  const recentMostRecentUnknownOutcome = pickMostRecent(recentUnknownRecords);

  const sinceLastCleanResultMs =
    lastCompletedZeroExitAtMs === null ? null : Math.max(0, nowMs - lastCompletedZeroExitAtMs);

  // Arbitrary zero-exit commands (e.g. `ls`, `git status`) NEVER clear a recent failure or unknown outcome.
  const hasNotableAnomaly =
    longestInFlightMs >= thresholds.longInFlightMs ||
    recentFailedWallClockMs >= thresholds.longFailureMs ||
    (recentMostRecentFailure !== null &&
      recentMostRecentFailure.durationMs >= thresholds.longFailureMs) ||
    recentFailedCount >= thresholds.repeatedFailureCount ||
    recentUnknownOutcomeWallClockMs >= thresholds.longFailureMs ||
    (recentMostRecentUnknownOutcome !== null &&
      recentMostRecentUnknownOutcome.durationMs >= thresholds.longFailureMs);

  return {
    threadId: options.threadId,
    label: options.label,
    tracks: options.tracks,
    totalCommandCount,
    totalWallClockMs: unionDurationMs(allIntervals),
    failedCount: failedRecords.length,
    failedWallClockMs,
    mostRecentFailure,
    recentFailedCount,
    recentFailedWallClockMs,
    recentMostRecentFailure,
    unknownOutcomeCount: unknownRecords.length,
    unknownOutcomeWallClockMs,
    mostRecentUnknownOutcome,
    recentUnknownOutcomeCount,
    recentUnknownOutcomeWallClockMs,
    recentMostRecentUnknownOutcome,
    slowSuccessCommands,
    slowSuccessWallClockMs: unionDurationMs(slowSuccessIntervals),
    reportableSlowSuccessCommands,
    inFlightCommands,
    longestInFlightMs,
    lastCompletedZeroExitAtMs,
    sinceLastCleanResultMs,
    hasNotableAnomaly,
  };
}

export function evaluateLongTaskTiming(
  input: EvaluateLongTaskTimingInput,
): Effect.Effect<LongTaskTimingReport | null> {
  const thresholds = resolveTimingThresholds(input.thresholds);
  const nowMs = input.nowMs;
  const windowStartMs = input.windowStartMs ?? Math.max(0, nowMs - thresholds.defaultWindowMs);
  const sinceOption = DateTime.make(windowStartMs);
  const queryOptions = Option.isSome(sinceOption) ? { since: sinceOption.value } : undefined;

  return Effect.gen(function* () {
    const incompleteReasons = new Set<LongTaskTimingIncompleteReason>();

    if (!isLocallyIsolatedThread(input.coordinatorThread, input.coordinatorThreadId)) {
      return {
        nowMs,
        windowStartMs,
        coverage: "incomplete" as const,
        incompleteReasons: ["coordinator-isolation-violation"] as const,
        coordinator: null,
        owners: [],
        hasNotableAnomaly: false,
      };
    }

    if (input.binding === undefined) {
      return {
        nowMs,
        windowStartMs,
        coverage: "incomplete" as const,
        incompleteReasons: ["missing-binding"] as const,
        coordinator: null,
        owners: [],
        hasNotableAnomaly: false,
      };
    }

    if (input.binding.role !== "coordinator") {
      return null;
    }

    const lastDecisionBoundaryCompletedAtMs =
      input.store.getLastCompletedDecisionBoundaryAt === undefined
        ? null
        : yield* input.store.getLastCompletedDecisionBoundaryAt(input.coordinatorThreadId).pipe(
            Effect.map((value) => (value === null ? null : DateTime.toEpochMillis(value))),
            Effect.orElseSucceed(() => null),
          );

    const coordinatorCommands = yield* input.store
      .listThreadCommandTimings(input.coordinatorThreadId, queryOptions)
      .pipe(
        Effect.map((items) => ({ ok: true as const, items })),
        Effect.orElseSucceed(() => ({ ok: false as const, items: [] as const })),
      );
    if (!coordinatorCommands.ok) {
      incompleteReasons.add("timing-read-failed");
    }
    const coordinatorSummary = coordinatorCommands.ok
      ? summarizeThreadCommands(coordinatorCommands.items, {
          threadId: input.coordinatorThreadId,
          label: "coordinator",
          tracks: [],
          nowMs,
          windowStartMs,
          lastDecisionBoundaryCompletedAtMs,
          thresholds,
        })
      : null;

    if (input.binding.leadIdentityConflict) {
      incompleteReasons.add("lead-identity-conflict");
      return {
        nowMs,
        windowStartMs,
        coverage: "incomplete" as const,
        incompleteReasons: [...incompleteReasons],
        coordinator: coordinatorSummary,
        owners: [],
        hasNotableAnomaly: coordinatorSummary?.hasNotableAnomaly ?? false,
      };
    }

    if (input.binding.hasCorruptOwnerSlots) {
      incompleteReasons.add("corrupt-owner-slot");
    }
    if (input.binding.hasExcludedOwners) {
      incompleteReasons.add("excluded-owner-conflict");
    }

    const ownersByThreadId = new Map<string, string[]>();
    const candidateMiddleIds: ThreadId[] = [];
    for (const owner of input.binding.owners) {
      if (owner.threadId === input.coordinatorThreadId) {
        continue;
      }
      candidateMiddleIds.push(ThreadId.make(owner.threadId));
      const tracks = ownersByThreadId.get(owner.threadId);
      if (tracks === undefined) {
        ownersByThreadId.set(owner.threadId, [owner.track]);
      } else if (!tracks.includes(owner.track)) {
        tracks.push(owner.track);
      }
    }
    for (const reviewer of input.binding.reviewers ?? []) {
      if (reviewer.threadId === input.coordinatorThreadId) {
        continue;
      }
      const label = reviewer.track === "reviewer" ? "reviewer" : `reviewer/${reviewer.track}`;
      const tracks = ownersByThreadId.get(reviewer.threadId);
      if (tracks === undefined) {
        ownersByThreadId.set(reviewer.threadId, [label]);
      } else if (!tracks.includes(label)) {
        tracks.push(label);
      }
    }

    const owners: ThreadTimingSummary[] = [];
    if (ownersByThreadId.size > 0) {
      const appOwnedChildResult = yield* input.store
        .listAppOwnedChildThreadIds(input.coordinatorThreadId)
        .pipe(
          Effect.map((ids) => ({ ok: true as const, ids: new Set<ThreadId>(ids) })),
          Effect.orElseSucceed(() => ({ ok: false as const, ids: new Set<ThreadId>() })),
        );
      if (!appOwnedChildResult.ok) {
        incompleteReasons.add("timing-read-failed");
      }
      const threadCache = new Map<ThreadId, LongTaskTimingThread | null>([
        [input.coordinatorThreadId, input.coordinatorThread],
      ]);
      const childIdsCache = new Map<ThreadId, ReadonlySet<ThreadId>>([
        [input.coordinatorThreadId, appOwnedChildResult.ids],
      ]);

      for (const [rawOwnerId, tracks] of ownersByThreadId.entries()) {
        const ownerThreadId = ThreadId.make(rawOwnerId);
        const ownerThreadResult = threadCache.has(ownerThreadId)
          ? { ok: true as const, thread: threadCache.get(ownerThreadId) ?? null }
          : yield* input.store.findThread(ownerThreadId).pipe(
              Effect.map((thread) => {
                threadCache.set(ownerThreadId, thread);
                return { ok: true as const, thread };
              }),
              Effect.orElseSucceed(() => ({ ok: false as const, thread: null })),
            );
        if (!ownerThreadResult.ok) {
          incompleteReasons.add("timing-read-failed");
          continue;
        }
        const ownerThread = ownerThreadResult.thread;
        if (ownerThread === null) {
          incompleteReasons.add("owner-thread-missing");
          continue;
        }
        if (!isLocallyIsolatedThread(ownerThread, ownerThreadId)) {
          incompleteReasons.add("owner-isolation-violation");
          continue;
        }
        const lineageStatus = yield* verifyLocalDescendantLineage({
          store: input.store,
          ancestorThreadId: input.coordinatorThreadId,
          targetThread: ownerThread,
          ancestorAppOwnedIds: appOwnedChildResult.ids,
          ancestorAppOwnedReadFailed: !appOwnedChildResult.ok,
          candidateMiddleIds,
          threadCache,
          childIdsCache,
        });
        if (lineageStatus === "read-failed") {
          incompleteReasons.add("timing-read-failed");
          continue;
        }
        if (lineageStatus !== "verified") {
          incompleteReasons.add("owner-lineage-unverified");
          continue;
        }

        const ownerCommands = yield* input.store
          .listThreadCommandTimings(ownerThreadId, queryOptions)
          .pipe(
            Effect.map((items) => ({ ok: true as const, items })),
            Effect.orElseSucceed(() => ({ ok: false as const, items: [] as const })),
          );
        if (!ownerCommands.ok) {
          incompleteReasons.add("timing-read-failed");
          continue;
        }

        owners.push(
          summarizeThreadCommands(ownerCommands.items, {
            threadId: ownerThreadId,
            label: tracks.join("/"),
            tracks,
            nowMs,
            windowStartMs,
            lastDecisionBoundaryCompletedAtMs,
            thresholds,
          }),
        );
      }
    }

    const hasNotableAnomaly =
      (coordinatorSummary?.hasNotableAnomaly ?? false) ||
      owners.some((owner) => owner.hasNotableAnomaly);

    return {
      nowMs,
      windowStartMs,
      coverage: incompleteReasons.size === 0 ? ("complete" as const) : ("incomplete" as const),
      incompleteReasons: [...incompleteReasons],
      coordinator: coordinatorSummary,
      owners,
      hasNotableAnomaly,
    };
  });
}

function formatFailureReason(failure: CommandFailureSummary): string {
  if (failure.exitCode !== null && failure.exitCode !== 0) {
    return `exit=${failure.exitCode}`;
  }
  if (failure.status === "cancelled" || failure.status === "interrupted") {
    return failure.status;
  }
  if (failure.outputIndicatesFailure) {
    return "输出异常";
  }
  return "失败";
}

function formatIncompleteReason(reason: LongTaskTimingIncompleteReason): string {
  switch (reason) {
    case "missing-binding":
      return "缺少任务绑定元数据";
    case "lead-identity-conflict":
      return "meta.md 中 main 与 coordinator 身份冲突";
    case "coordinator-isolation-violation":
      return "主控会话触发隔离边界";
    case "corrupt-owner-slot":
      return "meta.md 存在损坏的 owner 记录";
    case "excluded-owner-conflict":
      return "部分登记执行者存在角色冲突或跨任务复用已跳过";
    case "owner-thread-missing":
      return "部分登记执行者不在本地投影中";
    case "owner-isolation-violation":
      return "部分登记执行者触发隔离边界已跳过";
    case "owner-lineage-unverified":
      return "部分登记执行者缺少可核实本地父子或委派绑定已跳过";
    case "timing-read-failed":
      return "部分命令耗时元数据读取失败";
  }
}

function formatInFlightPart(
  inFlightCommands: ReadonlyArray<InFlightCommandSummary>,
): string | null {
  if (inFlightCommands.length === 0) {
    return null;
  }
  const longest = inFlightCommands[0]!;
  if (inFlightCommands.length === 1) {
    if (longest.timingExact) {
      return `当前在途 #${longest.ordinal} 已持续 ${formatDurationMs(longest.elapsedMs)}`;
    }
    const upper =
      longest.runUpperBoundMs !== null
        ? `，所属轮次已 ${formatDurationMs(longest.runUpperBoundMs)}`
        : "";
    return `当前在途 #${longest.ordinal}（缺命令开始时间，最近更新距今 ${formatDurationMs(longest.elapsedMs)}${upper}）`;
  }
  if (longest.timingExact) {
    return `当前 ${inFlightCommands.length} 条在途命令（最长 #${longest.ordinal} 已持续 ${formatDurationMs(longest.elapsedMs)}）`;
  }
  const upper =
    longest.runUpperBoundMs !== null
      ? `，所属轮次已 ${formatDurationMs(longest.runUpperBoundMs)}`
      : "";
  return `当前 ${inFlightCommands.length} 条在途命令（#${longest.ordinal} 缺命令开始时间，最近更新距今 ${formatDurationMs(longest.elapsedMs)}${upper}）`;
}

function formatThreadFeedbackLine(
  entry: ThreadTimingSummary,
  trigger: LongTaskTimingTrigger,
  thresholds: LongTaskTimingThresholds,
): string {
  const parts: string[] = [];

  const failure = entry.recentMostRecentFailure;
  if (failure !== null) {
    const reason = formatFailureReason(failure);
    if (entry.recentFailedCount > 1) {
      parts.push(
        `近期失败 ${entry.recentFailedCount} 次（去重耗时 ${formatDurationMs(entry.recentFailedWallClockMs)}，最近 #${failure.ordinal} ${formatDurationMs(failure.durationMs)}，${reason}）`,
      );
    } else {
      parts.push(
        `最近失败 #${failure.ordinal} 耗时 ${formatDurationMs(failure.durationMs)}（${reason}）`,
      );
    }
  }

  const unknown = entry.recentMostRecentUnknownOutcome;
  if (unknown !== null) {
    if (entry.recentUnknownOutcomeCount > 1) {
      parts.push(
        `近期结果未知 ${entry.recentUnknownOutcomeCount} 次（去重耗时 ${formatDurationMs(entry.recentUnknownOutcomeWallClockMs)}，最近 #${unknown.ordinal} ${formatDurationMs(unknown.durationMs)}，无退出码，不能视为通过或失败）`,
      );
    } else {
      parts.push(
        `结果未知命令 #${unknown.ordinal} 耗时 ${formatDurationMs(unknown.durationMs)}（无退出码，不能视为通过或失败）`,
      );
    }
  }

  const inFlightPart = formatInFlightPart(entry.inFlightCommands);
  if (inFlightPart !== null) {
    parts.push(inFlightPart);
  }

  if (entry.reportableSlowSuccessCommands.length > 0 && trigger !== "turn") {
    const list = entry.reportableSlowSuccessCommands
      .map((cmd) => `#${cmd.ordinal} ${formatDurationMs(cmd.durationMs)}`)
      .join("、");
    const repeatNote =
      entry.slowSuccessCommands.length > entry.reportableSlowSuccessCommands.length
        ? `；近期累计 ${entry.slowSuccessCommands.length} 条`
        : "";
    parts.push(
      `慢成功命令 ${entry.reportableSlowSuccessCommands.length} 条（${list}${repeatNote}）`,
    );
  }

  if (entry.lastCompletedZeroExitAtMs === null) {
    parts.push("窗口内无零退出命令");
  } else if (failure !== null && entry.lastCompletedZeroExitAtMs > failure.endedAtMs) {
    parts.push(
      `其后虽有零退出命令（距今 ${formatDurationMs(entry.sinceLastCleanResultMs ?? 0)}），不能自动证明此前失败已通过`,
    );
  } else if (
    entry.sinceLastCleanResultMs !== null &&
    entry.sinceLastCleanResultMs >= thresholds.longInFlightMs
  ) {
    parts.push(`距上次零退出命令已 ${formatDurationMs(entry.sinceLastCleanResultMs)}`);
  }

  const coverageSuffix =
    entry.totalWallClockMs > 0
      ? `（窗口命令墙钟覆盖 ${formatDurationMs(entry.totalWallClockMs)}）`
      : "";
  return `- ${entry.label}：${parts.join("，")}${coverageSuffix}。`;
}

function collectReportableEntries(
  report: LongTaskTimingReport,
  trigger: LongTaskTimingTrigger,
): {
  readonly reportable: ReadonlyArray<ThreadTimingSummary>;
  readonly actionableIncompleteReasons: ReadonlyArray<LongTaskTimingIncompleteReason>;
  readonly showIncomplete: boolean;
} {
  const isDecisionBoundary = trigger === "child-callback" || trigger === "scheduled-patrol";
  const reportable: ThreadTimingSummary[] = [];

  for (const owner of report.owners) {
    // Healthy fast commands stay 100% silent even if their aggregate wall-clock exceeds a threshold.
    const ownerReportableOnBoundary =
      isDecisionBoundary &&
      (owner.recentFailedCount > 0 ||
        owner.recentUnknownOutcomeCount > 0 ||
        owner.inFlightCommands.length > 0 ||
        owner.reportableSlowSuccessCommands.length > 0);
    if (owner.hasNotableAnomaly || ownerReportableOnBoundary) {
      reportable.push(owner);
    }
  }
  if (
    report.coordinator &&
    (report.coordinator.hasNotableAnomaly ||
      (isDecisionBoundary && report.coordinator.reportableSlowSuccessCommands.length > 0))
  ) {
    reportable.push(report.coordinator);
  }

  const actionableIncompleteReasons = report.incompleteReasons.filter(
    (reason) => reason !== "missing-binding",
  );
  const showIncomplete =
    actionableIncompleteReasons.length > 0 && (isDecisionBoundary || reportable.length > 0);

  return { reportable, actionableIncompleteReasons, showIncomplete };
}

/**
 * Formats an exception-only / decision-boundary execution feedback block.
 * Returns `undefined` on healthy fast turns to keep normal prompts completely silent.
 */
export function formatLongTaskTimingFeedback(
  report: LongTaskTimingReport | null,
  trigger: LongTaskTimingTrigger,
  thresholdOverrides?: Partial<LongTaskTimingThresholds>,
): string | undefined {
  if (report === null) {
    return undefined;
  }
  const thresholds = resolveTimingThresholds(thresholdOverrides);
  const isDecisionBoundary = trigger === "child-callback" || trigger === "scheduled-patrol";
  const { reportable, actionableIncompleteReasons, showIncomplete } = collectReportableEntries(
    report,
    trigger,
  );

  if (reportable.length === 0 && !showIncomplete) {
    return undefined;
  }

  const lines: string[] = ["执行反馈"];
  for (const entry of reportable) {
    lines.push(formatThreadFeedbackLine(entry, trigger, thresholds));
  }
  if (showIncomplete) {
    lines.push(
      `- 覆盖不完整：${actionableIncompleteReasons.map(formatIncompleteReason).join("；")}；未静默吸收无关线程数据。`,
    );
  }
  if (reportable.length > 0) {
    const hasRisk = reportable.some(
      (entry) =>
        entry.recentFailedCount > 0 ||
        entry.recentUnknownOutcomeCount > 0 ||
        entry.inFlightCommands.length > 0,
    );
    const hasSlowSuccessOnBoundary =
      isDecisionBoundary &&
      reportable.some((entry) => entry.reportableSlowSuccessCommands.length > 0);
    if (hasRisk && hasSlowSuccessOnBoundary) {
      lines.push(
        "若下一步仍依赖上述验证，先核对失败/未知结果与在途作业状态，并按 ordinal 核对慢成功步骤是否可复用或替换，再决定继续、替换或停止。",
      );
    } else if (hasRisk) {
      lines.push(
        "若下一步仍依赖上述验证，先核对失败/未知结果、在途作业状态与可替代验证入口，再决定继续、替换或停止。",
      );
    } else if (hasSlowSuccessOnBoundary) {
      lines.push(
        "上述慢成功命令虽已退出 0，仍可能拖慢迭代闭环；若后续还会重复执行，按 ordinal 核对是否可复用产物、缩短探针或改走更低成本路径。",
      );
    }
  }
  return lines.join("\n");
}

/**
 * Compact one-line fallback summary used only when the host's 16 KiB context budget is tight,
 * so optional telemetry never crowds out core task constraints.
 */
export function formatCompactLongTaskTimingFeedback(
  report: LongTaskTimingReport | null,
  trigger: LongTaskTimingTrigger,
): string | undefined {
  if (report === null) {
    return undefined;
  }
  const isDecisionBoundary = trigger === "child-callback" || trigger === "scheduled-patrol";
  const { reportable, showIncomplete } = collectReportableEntries(report, trigger);
  if (reportable.length === 0 && !showIncomplete) {
    return undefined;
  }
  const segments: string[] = [];
  for (const entry of reportable) {
    const tags: string[] = [];
    if (entry.recentMostRecentFailure !== null) {
      tags.push(
        `失败#${entry.recentMostRecentFailure.ordinal}(${formatDurationMs(entry.recentMostRecentFailure.durationMs)})`,
      );
    }
    if (entry.recentMostRecentUnknownOutcome !== null) {
      tags.push(
        `未知#${entry.recentMostRecentUnknownOutcome.ordinal}(${formatDurationMs(entry.recentMostRecentUnknownOutcome.durationMs)})`,
      );
    }
    if (entry.inFlightCommands.length > 0) {
      const top = entry.inFlightCommands[0]!;
      tags.push(
        top.timingExact
          ? `在途#${top.ordinal}(${formatDurationMs(top.elapsedMs)})`
          : `在途#${top.ordinal}(更新距今${formatDurationMs(top.elapsedMs)})`,
      );
    }
    if (isDecisionBoundary && entry.reportableSlowSuccessCommands.length > 0) {
      const top = entry.reportableSlowSuccessCommands[0]!;
      tags.push(`慢成功#${top.ordinal}(${formatDurationMs(top.durationMs)})`);
    }
    if (tags.length > 0) {
      segments.push(`${entry.label}:${tags.join("/")}`);
    }
  }
  if (showIncomplete) {
    segments.push("覆盖不完整");
  }
  return `执行反馈（精简）：${segments.join("；")}。详见 audit timing。`;
}
