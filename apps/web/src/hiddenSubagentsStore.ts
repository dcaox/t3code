import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  isSubagentShellActive,
  normalizeSubagentStatus,
} from "@t3tools/client-runtime/state/thread-subagents";
import { subagentRequest } from "@t3tools/client-runtime/state/threads";
import {
  isOrchestrationV2WorkActive,
  isProviderNativeSubagentThread,
  type OrchestrationV2RemoteTaskChild,
  type OrchestrationV2ThreadShell,
  type ScopedThreadRef,
  type ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";

import { resolveStorage } from "./lib/storage";

const MAX_STORED_THREADS = 200;

export interface HiddenSubagentEntry {
  readonly itemKey: string;
  /** Latest execution/message timestamp observed when hidden; newer activity auto-reveals. */
  readonly hiddenAtActivityMs: number;
  readonly subagentId: string | null;
  readonly latestRunId: string | null;
  readonly hiddenAtMs: number;
}

export interface SubagentVisibilityFingerprint {
  readonly itemKey: string;
  readonly active: boolean;
  readonly needsAttention: boolean;
  readonly activityMs: number;
  readonly subagentId: string | null;
  readonly latestRunId: string | null;
}

export interface SubagentVisibilityAssessment {
  readonly fingerprint: SubagentVisibilityFingerprint;
  readonly canManuallyHide: boolean;
  /** True only when state proves the child cannot receive follow-up work or was closed/settled. */
  readonly isDefinitivelyFinished: boolean;
}

export type SubagentVisibilityShell = Pick<
  OrchestrationV2ThreadShell,
  | "lineage"
  | "creationSource"
  | "delegatedFrom"
  | "status"
  | "activityRunStatus"
  | "activityRunStartedAt"
  | "activeRunId"
  | "latestRunId"
  | "latestRunRequestedAt"
  | "latestRunStartedAt"
  | "latestUserMessageAt"
  | "pendingRuntimeRequest"
  | "pendingBackgroundTasks"
  | "runningSubagentCount"
  | "blockedOnThreadWait"
  | "archivedAt"
  | "deletedAt"
  | "settledAt"
  | "settledOverride"
>;

export interface SubagentVisibilityInput {
  readonly itemKey: string;
  readonly status: string | null | undefined;
  readonly origin?: "provider_native" | "app_owned" | null | undefined;
  readonly driver?: string | null | undefined;
  readonly isRemote?: boolean | undefined;
  readonly isReopenedRemote?: boolean | undefined;
  readonly subtreeActive?: boolean | undefined;
  readonly subagent?:
    | {
        readonly id: string;
        readonly origin?: "provider_native" | "app_owned" | undefined;
        readonly driver?: string | null | undefined;
        readonly status?: string | null | undefined;
        readonly startedAt?: DateTime.Utc | string | null | undefined;
        readonly completedAt?: DateTime.Utc | string | null | undefined;
        readonly updatedAt?: DateTime.Utc | string | null | undefined;
      }
    | null
    | undefined;
  readonly childShell?: SubagentVisibilityShell | null | undefined;
}

export const EMPTY_HIDDEN_SUBAGENTS: Readonly<Record<string, HiddenSubagentEntry>> = {};

export function hiddenSubagentThreadKey(childThreadId: ThreadId): string {
  return `thread:${childThreadId}`;
}

export function hiddenSubagentRemoteKey(
  remoteChild: Pick<OrchestrationV2RemoteTaskChild, "environmentId" | "threadId">,
): string {
  return `remote:${remoteChild.environmentId}:${remoteChild.threadId}`;
}

export function hiddenSubagentNodeKey(subagentId: string): string {
  return `subagent:${subagentId}`;
}

export function remoteSubagentChildKey(
  remoteChild: Pick<OrchestrationV2RemoteTaskChild, "environmentId" | "threadId">,
): string {
  return `${remoteChild.environmentId}:${remoteChild.threadId}`;
}

function toEpochMs(value: DateTime.Utc | string | null | undefined): number {
  if (value == null) return 0;
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : 0;
  }
  const ms = DateTime.toEpochMillis(value);
  return Number.isFinite(ms) ? ms : 0;
}

function remoteSubagentRank(status: ReturnType<typeof normalizeSubagentStatus>): number {
  if (!isOrchestrationV2WorkActive(status)) return 0;
  return status === "pending" ? 1 : 2;
}

/** Deduplicates follow-up remote tasks sharing a remote child thread, matching threadSubagents.ts. */
export function selectLatestRemoteSubagents<
  Subagent extends {
    readonly id: string;
    readonly status: string | null | undefined;
    readonly startedAt: DateTime.Utc | null;
    readonly updatedAt: DateTime.Utc;
    readonly remoteChild: Pick<OrchestrationV2RemoteTaskChild, "environmentId" | "threadId">;
  },
>(subagents: ReadonlyArray<Subagent>): ReadonlyArray<Subagent> {
  const latestByRemoteKey = new Map<string, Subagent>();
  for (const candidate of subagents) {
    const key = remoteSubagentChildKey(candidate.remoteChild);
    const current = latestByRemoteKey.get(key);
    if (current === undefined) {
      latestByRemoteKey.set(key, candidate);
      continue;
    }
    const currentRank = remoteSubagentRank(normalizeSubagentStatus(current.status));
    const candidateRank = remoteSubagentRank(normalizeSubagentStatus(candidate.status));
    if (currentRank !== candidateRank) {
      if (candidateRank > currentRank) latestByRemoteKey.set(key, candidate);
      continue;
    }
    const candidateMs = toEpochMs(candidate.startedAt ?? candidate.updatedAt);
    const currentMs = toEpochMs(current.startedAt ?? current.updatedAt);
    if (candidateMs !== currentMs) {
      if (candidateMs > currentMs) latestByRemoteKey.set(key, candidate);
      continue;
    }
    const candidateUpdated = toEpochMs(candidate.updatedAt);
    const currentUpdated = toEpochMs(current.updatedAt);
    if (candidateUpdated !== currentUpdated) {
      if (candidateUpdated > currentUpdated) latestByRemoteKey.set(key, candidate);
      continue;
    }
    if (candidate.id >= current.id) {
      latestByRemoteKey.set(key, candidate);
    }
  }
  return [...latestByRemoteKey.values()];
}

export function evaluateSubagentVisibility(
  input: SubagentVisibilityInput,
): SubagentVisibilityAssessment {
  const normalizedStatus = normalizeSubagentStatus(input.status);
  const subagentStatus =
    input.subagent?.status != null ? normalizeSubagentStatus(input.subagent.status) : null;
  const shell = input.childShell ?? null;

  const active =
    isOrchestrationV2WorkActive(normalizedStatus) ||
    (subagentStatus !== null && isOrchestrationV2WorkActive(subagentStatus)) ||
    input.subtreeActive === true ||
    input.isReopenedRemote === true ||
    (shell !== null &&
      (isSubagentShellActive(shell) ||
        shell.activeRunId != null ||
        (shell.runningSubagentCount ?? 0) > 0));

  const needsAttention =
    shell !== null &&
    ((shell.lineage != null && subagentRequest(shell as OrchestrationV2ThreadShell) !== null) ||
      shell.pendingRuntimeRequest != null ||
      (shell.pendingBackgroundTasks?.length ?? 0) > 0 ||
      shell.blockedOnThreadWait === true);

  const activityMs = Math.max(
    toEpochMs(input.subagent?.startedAt),
    toEpochMs(input.subagent?.completedAt),
    toEpochMs(input.subagent?.updatedAt),
    toEpochMs(shell?.latestRunRequestedAt),
    toEpochMs(shell?.latestRunStartedAt),
    toEpochMs(shell?.activityRunStartedAt),
    toEpochMs(shell?.latestUserMessageAt),
  );

  const isProviderNative =
    input.origin === "provider_native" ||
    input.subagent?.origin === "provider_native" ||
    (shell !== null && shell.lineage != null && isProviderNativeSubagentThread(shell));

  const isExplicitlyClosedShell =
    shell !== null &&
    (shell.archivedAt != null ||
      shell.deletedAt != null ||
      shell.settledAt != null ||
      shell.settledOverride === "settled");

  // Native subagents across Codex, Claude, Antigravity, and ACP Registry can resume after
  // `completed`, so without an explicitly closed shell only aborted/failed native states count.
  const isNonResumableAbortedNativeStatus = (
    status: ReturnType<typeof normalizeSubagentStatus> | null,
  ) => status === "failed" || status === "cancelled" || status === "interrupted";
  const hasAbortedNativeStatus =
    isNonResumableAbortedNativeStatus(normalizedStatus) ||
    isNonResumableAbortedNativeStatus(subagentStatus);

  const canManuallyHide = !active && !needsAttention;
  const isDefinitivelyFinished =
    canManuallyHide &&
    (isExplicitlyClosedShell ||
      (isProviderNative && input.isRemote !== true && hasAbortedNativeStatus));

  return {
    fingerprint: {
      itemKey: input.itemKey,
      active,
      needsAttention,
      activityMs,
      subagentId: input.subagent?.id ?? null,
      latestRunId: shell?.latestRunId ?? null,
    },
    canManuallyHide,
    isDefinitivelyFinished,
  };
}

export function isHiddenEntryEffective(
  entry: HiddenSubagentEntry | undefined,
  fingerprint: SubagentVisibilityFingerprint,
): boolean {
  if (entry === undefined) return false;
  if (fingerprint.active || fingerprint.needsAttention) return false;
  if (
    entry.subagentId !== null &&
    fingerprint.subagentId !== null &&
    fingerprint.subagentId !== entry.subagentId
  ) {
    return false;
  }
  if (
    entry.latestRunId !== null &&
    fingerprint.latestRunId !== null &&
    fingerprint.latestRunId !== entry.latestRunId
  ) {
    return false;
  }
  if (fingerprint.activityMs > entry.hiddenAtActivityMs) {
    return false;
  }
  return true;
}

function pruneThreadBuckets(
  byThreadKey: Record<string, Record<string, HiddenSubagentEntry>>,
): Record<string, Record<string, HiddenSubagentEntry>> {
  const keys = Object.keys(byThreadKey);
  if (keys.length <= MAX_STORED_THREADS) return byThreadKey;
  const latestHiddenAt = (entries: Record<string, HiddenSubagentEntry>) =>
    Object.values(entries).reduce((best, entry) => Math.max(best, entry.hiddenAtMs), 0);
  const kept = keys
    .toSorted(
      (left, right) => latestHiddenAt(byThreadKey[right]!) - latestHiddenAt(byThreadKey[left]!),
    )
    .slice(0, MAX_STORED_THREADS);
  const next: Record<string, Record<string, HiddenSubagentEntry>> = {};
  for (const key of kept) {
    next[key] = byThreadKey[key]!;
  }
  return next;
}

interface HiddenSubagentsStoreState {
  byThreadKey: Record<string, Record<string, HiddenSubagentEntry>>;
  hideSubagent: (ref: ScopedThreadRef, fingerprint: SubagentVisibilityFingerprint) => void;
  hideSubagents: (
    ref: ScopedThreadRef,
    fingerprints: ReadonlyArray<SubagentVisibilityFingerprint>,
  ) => void;
  restoreSubagent: (ref: ScopedThreadRef, itemKey: string) => void;
  restoreAllSubagents: (ref: ScopedThreadRef) => void;
}

export const useHiddenSubagentsStore = create<HiddenSubagentsStoreState>()(
  persist(
    (set) => ({
      byThreadKey: {},
      hideSubagent: (ref, fingerprint) =>
        set((state) => {
          const key = scopedThreadKey(ref);
          const nowMs = Date.now();
          const current = state.byThreadKey[key] ?? {};
          const nextEntry: HiddenSubagentEntry = {
            itemKey: fingerprint.itemKey,
            hiddenAtActivityMs: fingerprint.activityMs,
            subagentId: fingerprint.subagentId,
            latestRunId: fingerprint.latestRunId,
            hiddenAtMs: nowMs,
          };
          return {
            byThreadKey: pruneThreadBuckets({
              ...state.byThreadKey,
              [key]: { ...current, [fingerprint.itemKey]: nextEntry },
            }),
          };
        }),
      hideSubagents: (ref, fingerprints) =>
        set((state) => {
          if (fingerprints.length === 0) return state;
          const key = scopedThreadKey(ref);
          const nowMs = Date.now();
          const nextEntries: Record<string, HiddenSubagentEntry> = {
            ...state.byThreadKey[key],
          };
          for (const fingerprint of fingerprints) {
            nextEntries[fingerprint.itemKey] = {
              itemKey: fingerprint.itemKey,
              hiddenAtActivityMs: fingerprint.activityMs,
              subagentId: fingerprint.subagentId,
              latestRunId: fingerprint.latestRunId,
              hiddenAtMs: nowMs,
            };
          }
          return {
            byThreadKey: pruneThreadBuckets({
              ...state.byThreadKey,
              [key]: nextEntries,
            }),
          };
        }),
      restoreSubagent: (ref, itemKey) =>
        set((state) => {
          const key = scopedThreadKey(ref);
          const current = state.byThreadKey[key];
          if (!current || !(itemKey in current)) return state;
          const { [itemKey]: _removed, ...remaining } = current;
          if (Object.keys(remaining).length === 0) {
            const { [key]: _removedThread, ...restThreads } = state.byThreadKey;
            return { byThreadKey: restThreads };
          }
          return {
            byThreadKey: {
              ...state.byThreadKey,
              [key]: remaining,
            },
          };
        }),
      restoreAllSubagents: (ref) =>
        set((state) => {
          const key = scopedThreadKey(ref);
          if (!(key in state.byThreadKey)) return state;
          const { [key]: _removed, ...restThreads } = state.byThreadKey;
          return { byThreadKey: restThreads };
        }),
    }),
    {
      name: "t3code:hidden-subagents:v1",
      version: 1,
      storage: createJSONStorage(() =>
        resolveStorage(typeof window !== "undefined" ? window.localStorage : undefined),
      ),
      partialize: (state) => ({
        byThreadKey: state.byThreadKey,
      }),
    },
  ),
);
