import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, NodeId, RunId, RuntimeRequestId, ThreadId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { beforeEach, describe, expect, it } from "vite-plus/test";

import {
  evaluateSubagentVisibility,
  hiddenSubagentNodeKey,
  hiddenSubagentRemoteKey,
  hiddenSubagentThreadKey,
  isHiddenEntryEffective,
  selectLatestRemoteSubagents,
  useHiddenSubagentsStore,
  type SubagentVisibilityShell,
} from "./hiddenSubagentsStore";

function makeShell(overrides: Partial<SubagentVisibilityShell> = {}): SubagentVisibilityShell {
  return {
    lineage: {
      parentThreadId: ThreadId.make("parent"),
      relationshipToParent: "subagent",
      rootThreadId: ThreadId.make("parent"),
    },
    creationSource: "mcp",
    delegatedFrom: undefined,
    status: "completed",
    activityRunStatus: null,
    activityRunStartedAt: null,
    activeRunId: null,
    latestRunId: RunId.make("run-1"),
    latestRunRequestedAt: DateTime.makeUnsafe("2026-12-15T10:00:00.000Z"),
    latestRunStartedAt: DateTime.makeUnsafe("2026-12-15T10:00:01.000Z"),
    latestUserMessageAt: DateTime.makeUnsafe("2026-12-15T10:00:00.000Z"),
    pendingRuntimeRequest: null,
    pendingBackgroundTasks: [],
    runningSubagentCount: 0,
    blockedOnThreadWait: false,
    archivedAt: null,
    deletedAt: null,
    settledAt: null,
    settledOverride: null,
    ...overrides,
  };
}

describe("hiddenSubagentsStore", () => {
  beforeEach(() => {
    useHiddenSubagentsStore.setState(useHiddenSubagentsStore.getInitialState());
  });

  it("classifies definitively finished vs resumable, active, and waiting subagents conservatively", () => {
    // Codex and Claude native subagents can report `completed` between turns and later resume.
    const codexNativeCompleted = evaluateSubagentVisibility({
      itemKey: hiddenSubagentThreadKey(ThreadId.make("codex-native-done")),
      status: "completed",
      origin: "provider_native",
      driver: "codex",
      subagent: {
        id: NodeId.make("s-codex-native"),
        origin: "provider_native",
        driver: "codex",
        status: "completed",
        updatedAt: DateTime.makeUnsafe("2026-12-15T10:01:00.000Z"),
      },
      childShell: makeShell({ creationSource: "provider" }),
    });
    expect(codexNativeCompleted.canManuallyHide).toBe(true);
    expect(codexNativeCompleted.isDefinitivelyFinished).toBe(false);

    // Stopped/aborted/failed native subagents are definitively finished.
    const nativeCancelled = evaluateSubagentVisibility({
      itemKey: hiddenSubagentThreadKey(ThreadId.make("native-cancelled")),
      status: "cancelled",
      origin: "provider_native",
      driver: "codex",
      subagent: {
        id: NodeId.make("s-native-cancelled"),
        origin: "provider_native",
        driver: "codex",
        status: "cancelled",
        updatedAt: DateTime.makeUnsafe("2026-12-15T10:01:00.000Z"),
      },
      childShell: makeShell({ creationSource: "provider" }),
    });
    expect(nativeCancelled.canManuallyHide).toBe(true);
    expect(nativeCancelled.isDefinitivelyFinished).toBe(true);

    // ACP Registry / other native `completed` reviewers without closure evidence also stay manual-only.
    const acpRegistryNativeCompleted = evaluateSubagentVisibility({
      itemKey: hiddenSubagentThreadKey(ThreadId.make("acp-native-reviewer")),
      status: "completed",
      origin: "provider_native",
      driver: "acpRegistry",
      subagent: {
        id: NodeId.make("s-acp-native"),
        origin: "provider_native",
        driver: "acpRegistry",
        status: "completed",
        updatedAt: DateTime.makeUnsafe("2026-12-15T10:01:00.000Z"),
      },
      childShell: makeShell({ creationSource: "provider" }),
    });
    expect(acpRegistryNativeCompleted.canManuallyHide).toBe(true);
    expect(acpRegistryNativeCompleted.isDefinitivelyFinished).toBe(false);

    // A delegated reviewer after turn 1 is still resumable via follow-up messages.
    const resumableReviewer = evaluateSubagentVisibility({
      itemKey: hiddenSubagentThreadKey(ThreadId.make("reviewer")),
      status: "completed",
      origin: "app_owned",
      subagent: {
        id: NodeId.make("s-reviewer"),
        origin: "app_owned",
        status: "completed",
        completedAt: DateTime.makeUnsafe("2026-12-15T10:01:00.000Z"),
        updatedAt: DateTime.makeUnsafe("2026-12-15T10:01:00.000Z"),
      },
      childShell: makeShell(),
    });
    expect(resumableReviewer.canManuallyHide).toBe(true);
    expect(resumableReviewer.isDefinitivelyFinished).toBe(false);

    // An omitted idle app-owned child is also treated conservatively for batch hide.
    const omittedReviewer = evaluateSubagentVisibility({
      itemKey: hiddenSubagentThreadKey(ThreadId.make("omitted-reviewer")),
      status: "completed",
      origin: "app_owned",
      subagent: {
        id: NodeId.make("s-omitted"),
        origin: "app_owned",
        status: "completed",
        updatedAt: DateTime.makeUnsafe("2026-12-15T10:01:00.000Z"),
      },
      childShell: null,
    });
    expect(omittedReviewer.canManuallyHide).toBe(true);
    expect(omittedReviewer.isDefinitivelyFinished).toBe(false);

    // Explicitly settled or archived app-owned children are definitively finished.
    const settledAppOwned = evaluateSubagentVisibility({
      itemKey: hiddenSubagentThreadKey(ThreadId.make("settled-child")),
      status: "completed",
      origin: "app_owned",
      childShell: makeShell({
        settledAt: DateTime.makeUnsafe("2026-12-15T10:02:00.000Z"),
      }),
    });
    expect(settledAppOwned.canManuallyHide).toBe(true);
    expect(settledAppOwned.isDefinitivelyFinished).toBe(true);

    // Remote delegated tasks are manually hideable but never auto-hidden in batch.
    const remoteCompleted = evaluateSubagentVisibility({
      itemKey: hiddenSubagentRemoteKey({
        environmentId: EnvironmentId.make("remote-env"),
        threadId: ThreadId.make("remote-child"),
      }),
      status: "completed",
      origin: "app_owned",
      isRemote: true,
    });
    expect(remoteCompleted.canManuallyHide).toBe(true);
    expect(remoteCompleted.isDefinitivelyFinished).toBe(false);

    // Active and waiting-for-reply subagents are never hideable.
    const runningChild = evaluateSubagentVisibility({
      itemKey: hiddenSubagentThreadKey(ThreadId.make("running")),
      status: "running",
      origin: "provider_native",
    });
    expect(runningChild.canManuallyHide).toBe(false);
    expect(runningChild.isDefinitivelyFinished).toBe(false);

    const waitingForReply = evaluateSubagentVisibility({
      itemKey: hiddenSubagentThreadKey(ThreadId.make("waiting-request")),
      status: "completed",
      origin: "app_owned",
      childShell: makeShell({
        pendingRuntimeRequest: {
          id: RuntimeRequestId.make("req-1"),
          kind: "user_input",
          createdAt: DateTime.makeUnsafe("2026-12-15T10:01:00.000Z"),
        },
      }),
    });
    expect(waitingForReply.canManuallyHide).toBe(false);
    expect(waitingForReply.isDefinitivelyFinished).toBe(false);

    const idleNative = evaluateSubagentVisibility({
      itemKey: hiddenSubagentNodeKey("idle-native"),
      status: "idle",
      origin: "provider_native",
    });
    expect(idleNative.canManuallyHide).toBe(true);
    expect(idleNative.isDefinitivelyFinished).toBe(false);
  });

  it("auto-reveals a hidden reviewer when reused and keeps it visible after reuse finishes", () => {
    const parentRef = scopeThreadRef(EnvironmentId.make("local"), ThreadId.make("parent"));
    const reviewerId = ThreadId.make("reviewer");
    const itemKey = hiddenSubagentThreadKey(reviewerId);

    // Hide while omitted from live shells after turn 1 completes.
    const hiddenSnapshot = evaluateSubagentVisibility({
      itemKey,
      status: "completed",
      origin: "app_owned",
      subagent: {
        id: NodeId.make("s-1"),
        origin: "app_owned",
        status: "completed",
        completedAt: DateTime.makeUnsafe("2026-12-15T10:01:00.000Z"),
        updatedAt: DateTime.makeUnsafe("2026-12-15T10:01:00.000Z"),
      },
      childShell: null,
    });
    useHiddenSubagentsStore.getState().hideSubagent(parentRef, hiddenSnapshot.fingerprint);
    const stored =
      useHiddenSubagentsStore.getState().byThreadKey[scopedThreadKey(parentRef)]?.[itemKey];
    expect(isHiddenEntryEffective(stored, hiddenSnapshot.fingerprint)).toBe(true);

    // Loading the child shell for the same turn does not falsely unhide it.
    const sameRunLoaded = evaluateSubagentVisibility({
      itemKey,
      status: "completed",
      origin: "app_owned",
      subagent: {
        id: NodeId.make("s-1"),
        origin: "app_owned",
        status: "completed",
        completedAt: DateTime.makeUnsafe("2026-12-15T10:01:00.000Z"),
        updatedAt: DateTime.makeUnsafe("2026-12-15T10:01:00.000Z"),
      },
      childShell: makeShell({
        latestRunId: RunId.make("run-1"),
        latestRunRequestedAt: DateTime.makeUnsafe("2026-12-15T10:00:00.000Z"),
        latestRunStartedAt: DateTime.makeUnsafe("2026-12-15T10:00:01.000Z"),
        latestUserMessageAt: DateTime.makeUnsafe("2026-12-15T10:00:00.000Z"),
      }),
    });
    expect(isHiddenEntryEffective(stored, sameRunLoaded.fingerprint)).toBe(true);

    // Sending a follow-up reveals it immediately while running...
    const reusedRunning = evaluateSubagentVisibility({
      itemKey,
      status: "running",
      origin: "app_owned",
      childShell: makeShell({
        status: "running",
        activityRunStatus: "running",
        activeRunId: RunId.make("run-2"),
        latestRunId: RunId.make("run-2"),
        latestRunRequestedAt: DateTime.makeUnsafe("2026-12-15T10:05:00.000Z"),
        latestRunStartedAt: DateTime.makeUnsafe("2026-12-15T10:05:01.000Z"),
        latestUserMessageAt: DateTime.makeUnsafe("2026-12-15T10:05:00.000Z"),
      }),
    });
    expect(isHiddenEntryEffective(stored, reusedRunning.fingerprint)).toBe(false);

    // ...and keeps it visible even after the follow-up turn finishes.
    const reusedCompleted = evaluateSubagentVisibility({
      itemKey,
      status: "completed",
      origin: "app_owned",
      childShell: makeShell({
        status: "completed",
        latestRunId: RunId.make("run-2"),
        latestRunRequestedAt: DateTime.makeUnsafe("2026-12-15T10:05:00.000Z"),
        latestRunStartedAt: DateTime.makeUnsafe("2026-12-15T10:05:01.000Z"),
        latestUserMessageAt: DateTime.makeUnsafe("2026-12-15T10:05:00.000Z"),
      }),
    });
    expect(isHiddenEntryEffective(stored, reusedCompleted.fingerprint)).toBe(false);
  });

  it("supports single hide, batch hide, single restore, and restore all per thread", () => {
    const parentA = scopeThreadRef(EnvironmentId.make("local"), ThreadId.make("parent-a"));
    const parentB = scopeThreadRef(EnvironmentId.make("local"), ThreadId.make("parent-b"));
    const fp1 = evaluateSubagentVisibility({
      itemKey: hiddenSubagentThreadKey(ThreadId.make("c1")),
      status: "completed",
      origin: "provider_native",
    }).fingerprint;
    const fp2 = evaluateSubagentVisibility({
      itemKey: hiddenSubagentThreadKey(ThreadId.make("c2")),
      status: "completed",
      origin: "provider_native",
    }).fingerprint;

    useHiddenSubagentsStore.getState().hideSubagents(parentA, [fp1, fp2]);
    useHiddenSubagentsStore.getState().hideSubagent(parentB, fp1);

    useHiddenSubagentsStore.getState().restoreSubagent(parentA, fp1.itemKey);
    expect(
      Object.keys(useHiddenSubagentsStore.getState().byThreadKey[scopedThreadKey(parentA)] ?? {}),
    ).toEqual([fp2.itemKey]);
    expect(
      Object.keys(useHiddenSubagentsStore.getState().byThreadKey[scopedThreadKey(parentB)] ?? {}),
    ).toEqual([fp1.itemKey]);

    useHiddenSubagentsStore.getState().restoreAllSubagents(parentA);
    expect(
      useHiddenSubagentsStore.getState().byThreadKey[scopedThreadKey(parentA)],
    ).toBeUndefined();
    expect(
      Object.keys(useHiddenSubagentsStore.getState().byThreadKey[scopedThreadKey(parentB)] ?? {}),
    ).toEqual([fp1.itemKey]);
  });

  it("deduplicates remote tasks by child thread and keeps directly reused remote threads revealed after completion", () => {
    const remoteChild = {
      environmentId: EnvironmentId.make("remote-env"),
      threadId: ThreadId.make("remote-child"),
    };
    const olderTask = {
      id: NodeId.make("remote-task-1"),
      status: "completed",
      startedAt: DateTime.makeUnsafe("2026-12-15T10:00:00.000Z"),
      updatedAt: DateTime.makeUnsafe("2026-12-15T10:01:00.000Z"),
      remoteChild,
    };
    const newerTask = {
      id: NodeId.make("remote-task-2"),
      status: "completed",
      startedAt: DateTime.makeUnsafe("2026-12-15T10:02:00.000Z"),
      updatedAt: DateTime.makeUnsafe("2026-12-15T10:03:00.000Z"),
      remoteChild,
    };
    expect(selectLatestRemoteSubagents([olderTask, newerTask]).map((task) => task.id)).toEqual([
      newerTask.id,
    ]);

    const parentRef = scopeThreadRef(EnvironmentId.make("local"), ThreadId.make("parent"));
    const itemKey = hiddenSubagentRemoteKey(remoteChild);
    const hiddenSnapshot = evaluateSubagentVisibility({
      itemKey,
      status: "completed",
      origin: "app_owned",
      isRemote: true,
      subagent: newerTask,
      childShell: makeShell({
        latestRunId: RunId.make("remote-run-1"),
        latestRunRequestedAt: DateTime.makeUnsafe("2026-12-15T10:02:00.000Z"),
        latestRunStartedAt: DateTime.makeUnsafe("2026-12-15T10:02:05.000Z"),
        latestUserMessageAt: DateTime.makeUnsafe("2026-12-15T10:02:00.000Z"),
      }),
    });
    useHiddenSubagentsStore.getState().hideSubagent(parentRef, hiddenSnapshot.fingerprint);
    const stored =
      useHiddenSubagentsStore.getState().byThreadKey[scopedThreadKey(parentRef)]?.[itemKey];
    expect(isHiddenEntryEffective(stored, hiddenSnapshot.fingerprint)).toBe(true);

    // Direct reuse on the remote machine finishes a new run without creating a new parent subagent record.
    const directlyReusedCompleted = evaluateSubagentVisibility({
      itemKey,
      status: "completed",
      origin: "app_owned",
      isRemote: true,
      isReopenedRemote: false,
      subagent: newerTask,
      childShell: makeShell({
        status: "completed",
        latestRunId: RunId.make("remote-run-2"),
        latestRunRequestedAt: DateTime.makeUnsafe("2026-12-15T10:08:00.000Z"),
        latestRunStartedAt: DateTime.makeUnsafe("2026-12-15T10:08:02.000Z"),
        latestUserMessageAt: DateTime.makeUnsafe("2026-12-15T10:08:00.000Z"),
      }),
    });
    expect(isHiddenEntryEffective(stored, directlyReusedCompleted.fingerprint)).toBe(false);
  });
});
