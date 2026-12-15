import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import { createEnvironmentThreadShellAtoms } from "@t3tools/client-runtime/state/threads";
import {
  EnvironmentId,
  NodeId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ThreadId,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { Atom, AtomRegistry } from "effect/reactivity";
import { describe, expect, it } from "vite-plus/test";

import {
  evaluateSubagentVisibility,
  hiddenSubagentRemoteKey,
  isHiddenEntryEffective,
  remoteSubagentChildKey,
  useHiddenSubagentsStore,
} from "../hiddenSubagentsStore";
import { createRemoteSubagentShellsAtomFamily, selectThreadRelationshipShells } from "./entities";

const shell = (id: string, parentThreadId: string | null = null) =>
  ({
    id,
    forkedFrom: null,
    lineage: { parentThreadId, relationshipToParent: parentThreadId === null ? null : "fork" },
  }) as unknown as OrchestrationV2ThreadShell;

const threadId = "current" as OrchestrationV2ThreadShell["id"];

describe("selectThreadRelationshipShells", () => {
  it("keeps the thread, its parent, its children and the threads its projection names", () => {
    const threads = [
      shell("current", "parent"),
      shell("parent"),
      shell("child", "current"),
      shell("subagent-child"),
      shell("workflow-member"),
      shell("transfer-source"),
      shell("unrelated"),
      shell("grandchild", "child"),
    ];
    const projection = {
      thread: threads[0],
      subagents: [
        {
          childThreadId: "subagent-child",
          workflow: { agents: [{ childThreadId: "workflow-member" }, {}] },
        },
        { childThreadId: null },
      ],
      contextTransfers: [{ sourceThreadId: "transfer-source", targetThreadId: "current" }],
    } as unknown as Pick<
      OrchestrationV2ThreadProjection,
      "thread" | "subagents" | "contextTransfers"
    >;

    expect(
      selectThreadRelationshipShells(threadId, projection, threads).map((thread) => thread.id),
    ).toEqual([
      "current",
      "parent",
      "child",
      "subagent-child",
      "workflow-member",
      "transfer-source",
    ]);
  });
});

describe("createRemoteSubagentShellsAtomFamily", () => {
  it("retains completed remote shells on connected environments across completed -> running -> completed", () => {
    useHiddenSubagentsStore.setState(useHiddenSubagentsStore.getInitialState());
    const registry = AtomRegistry.make();
    const localEnv = EnvironmentId.make("local");
    const remoteEnv = EnvironmentId.make("remote");
    const parentId = ThreadId.make("parent");
    const remoteChildId = ThreadId.make("remote-child");
    const parentRef = scopeThreadRef(localEnv, parentId);
    const remoteChild = {
      environmentId: remoteEnv,
      threadId: remoteChildId,
      label: "Linked machine",
    };

    const makeRemoteThreadShell = (
      overrides: Partial<OrchestrationV2ThreadShell>,
    ): OrchestrationV2ThreadShell => ({
      id: remoteChildId,
      projectId: ProjectId.make("project-1"),
      title: "Remote reviewer",
      providerInstanceId: ProviderInstanceId.make("codex"),
      modelSelection: {
        instanceId: ProviderInstanceId.make("codex"),
        model: "gpt-6.3-astra",
      },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      lineage: {
        parentThreadId: null,
        relationshipToParent: null,
        rootThreadId: remoteChildId,
      },
      forkedFrom: null,
      activeProviderThreadId: null,
      delegatedFrom: {
        environmentId: localEnv,
        threadId: parentId,
        title: "Parent",
      },
      createdBy: "agent",
      creationSource: "mcp",
      latestRunId: RunId.make("run-1"),
      latestRunRequestedAt: DateTime.makeUnsafe("2026-12-15T10:00:00.000Z"),
      latestRunStartedAt: DateTime.makeUnsafe("2026-12-15T10:00:01.000Z"),
      latestRunCompletedAt: DateTime.makeUnsafe("2026-12-15T10:01:00.000Z"),
      activeRunId: null,
      activityRunStartedAt: null,
      activityRunStatus: null,
      status: "completed",
      pendingRuntimeRequest: null,
      latestVisibleMessage: null,
      latestUserMessageAt: DateTime.makeUnsafe("2026-12-15T10:00:00.000Z"),
      hasActionableProposedPlan: false,
      pendingBackgroundTasks: [],
      providerInstanceHistory: [],
      itemCount: 1,
      visibleItemCount: 1,
      createdAt: DateTime.makeUnsafe("2026-12-15T10:00:00.000Z"),
      updatedAt: DateTime.makeUnsafe("2026-12-15T10:01:00.000Z"),
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      deletedAt: null,
      ...overrides,
    });

    const remotePhaseAtom = Atom.make<"connected" | "offline">("connected");
    const remoteSnapshotAtom = Atom.make<{ threads: ReadonlyArray<OrchestrationV2ThreadShell> }>({
      threads: [makeRemoteThreadShell({})],
    });
    const shellAtoms = createEnvironmentThreadShellAtoms({
      catalogValueAtom: Atom.make({
        entries: new Map([
          [localEnv, { enabled: true }],
          [remoteEnv, { enabled: true }],
        ]),
      }) as never,
      connectionPhaseAtom: (envId) =>
        envId === remoteEnv ? remotePhaseAtom : Atom.make("connected"),
      snapshotAtom: (envId) =>
        (envId === remoteEnv ? remoteSnapshotAtom : Atom.make(null)) as never,
      shellStateAtom: () => Atom.make(null) as never,
      threadFamilyAtom: () => Atom.make(null) as never,
      hiddenThreadTagsAtom: () => Atom.make<readonly string[] | null>(null),
      threadGroupsEnabledAtom: () => Atom.make(false),
    });

    const remoteTask = {
      id: NodeId.make("remote-task-1"),
      status: "completed" as const,
      origin: "app_owned" as const,
      driver: "codex" as const,
      startedAt: DateTime.makeUnsafe("2026-12-15T10:00:01.000Z"),
      completedAt: DateTime.makeUnsafe("2026-12-15T10:01:00.000Z"),
      updatedAt: DateTime.makeUnsafe("2026-12-15T10:01:00.000Z"),
      remoteChild,
    };
    const remoteShellsFamily = createRemoteSubagentShellsAtomFamily({
      quietThreadAtom: () => Atom.make({ projection: { subagents: [remoteTask] } }),
      connectionPhaseAtom: (envId) =>
        envId === remoteEnv ? remotePhaseAtom : Atom.make("connected"),
      quietThreadShellAtom: shellAtoms.quietThreadShellAtom,
    });
    const remoteShellsAtom = remoteShellsFamily(threadKey(parentRef));
    const remoteKey = remoteSubagentChildKey(remoteChild);
    const itemKey = hiddenSubagentRemoteKey(remoteChild);

    // 1. Completed remote shell omits `connectionPhase` in threadShell.ts, yet is still returned.
    const quietShell1 = registry.get(shellAtoms.quietThreadShellAtom(remoteChild));
    expect(quietShell1?.connectionPhase).toBeUndefined();
    const resolvedShell1 = registry.get(remoteShellsAtom).get(remoteKey) ?? null;
    expect(resolvedShell1?.latestRunId).toBe("run-1");

    const hiddenAssessment = evaluateSubagentVisibility({
      itemKey,
      status: remoteTask.status,
      origin: remoteTask.origin,
      driver: remoteTask.driver,
      isRemote: true,
      subagent: remoteTask,
      childShell: resolvedShell1,
    });
    useHiddenSubagentsStore.getState().hideSubagent(parentRef, hiddenAssessment.fingerprint);
    const storedEntry =
      useHiddenSubagentsStore.getState().byThreadKey[`${localEnv}/${parentId}`]?.[itemKey] ??
      Object.values(useHiddenSubagentsStore.getState().byThreadKey)[0]?.[itemKey];
    expect(isHiddenEntryEffective(storedEntry, hiddenAssessment.fingerprint)).toBe(true);

    // 2. Direct reuse starts run-2 on the remote machine (`running`).
    registry.set(remoteSnapshotAtom, {
      threads: [
        makeRemoteThreadShell({
          status: "running",
          activityRunStatus: "running",
          activeRunId: RunId.make("run-2"),
          latestRunId: RunId.make("run-2"),
          latestRunRequestedAt: DateTime.makeUnsafe("2026-12-15T10:05:00.000Z"),
          latestRunStartedAt: DateTime.makeUnsafe("2026-12-15T10:05:01.000Z"),
          latestRunCompletedAt: null,
          latestUserMessageAt: DateTime.makeUnsafe("2026-12-15T10:05:00.000Z"),
        }),
      ],
    });
    const runningAssessment = evaluateSubagentVisibility({
      itemKey,
      status: remoteTask.status,
      origin: remoteTask.origin,
      driver: remoteTask.driver,
      isRemote: true,
      subagent: remoteTask,
      childShell: registry.get(remoteShellsAtom).get(remoteKey) ?? null,
    });
    expect(isHiddenEntryEffective(storedEntry, runningAssessment.fingerprint)).toBe(false);

    // 3. Run-2 finishes (`completed`); quiet shell omits `connectionPhase` again, yet stays revealed.
    registry.set(remoteSnapshotAtom, {
      threads: [
        makeRemoteThreadShell({
          status: "completed",
          activityRunStatus: null,
          activeRunId: null,
          latestRunId: RunId.make("run-2"),
          latestRunRequestedAt: DateTime.makeUnsafe("2026-12-15T10:05:00.000Z"),
          latestRunStartedAt: DateTime.makeUnsafe("2026-12-15T10:05:01.000Z"),
          latestRunCompletedAt: DateTime.makeUnsafe("2026-12-15T10:06:00.000Z"),
          latestUserMessageAt: DateTime.makeUnsafe("2026-12-15T10:05:00.000Z"),
        }),
      ],
    });
    const quietShell2 = registry.get(shellAtoms.quietThreadShellAtom(remoteChild));
    expect(quietShell2?.connectionPhase).toBeUndefined();
    const resolvedShell2 = registry.get(remoteShellsAtom).get(remoteKey) ?? null;
    expect(resolvedShell2?.latestRunId).toBe("run-2");
    const completedAssessment = evaluateSubagentVisibility({
      itemKey,
      status: remoteTask.status,
      origin: remoteTask.origin,
      driver: remoteTask.driver,
      isRemote: true,
      subagent: remoteTask,
      childShell: resolvedShell2,
    });
    expect(isHiddenEntryEffective(storedEntry, completedAssessment.fingerprint)).toBe(false);

    // 4. Offline remote environments do not expose stale shells.
    registry.set(remotePhaseAtom, "offline");
    expect(registry.get(remoteShellsAtom).get(remoteKey)).toBeUndefined();
  });
});
